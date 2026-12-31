import { liveHomeApi, stagingHomeApi } from './home-api-endpoint.js';

const OPAQUE_ID = /^(?!0{32}$)[a-f0-9]{32}$/;
const PROVIDERS = ['apple', 'google', 'facebook'];

function failure(message, details = {}) { return Object.assign(Error(message), details); }
function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
}

export class PreviewInstallationIdentity {
  constructor({ native, isNative, storage = globalThis.localStorage } = {}) {
    Object.assign(this, { native, isNative, storage });
  }
  async sign(nonce) {
    if (!this.isNative || !OPAQUE_ID.test(nonce)) throw failure('This build cannot verify your phone.');
    return this.native.proveHomeInstallation({ nonce });
  }
  async ensure() {
    if (this.isNative) {
      const value = await this.native.homeInstallationIdentity();
      return { id: value.installationId, credentialKeyId: value.credentialKeyId,
        credentialGeneration: value.credentialGeneration, publicKeyThumbprint: value.publicKeyThumbprint,
        displayName: value.displayName };
    }
    const key = 'coollamp.preview.home-installation.v1';
    try {
      const saved = JSON.parse(this.storage?.getItem(key) || 'null');
      if (OPAQUE_ID.test(saved?.id || '') && OPAQUE_ID.test(saved?.credentialKeyId || '') && /^[a-f0-9]{64}$/.test(saved?.publicKeyThumbprint || '')) return saved;
    } catch { /* Replace malformed preview-only identity. */ }
    const identity = { id: randomId(), credentialKeyId: randomId(), credentialGeneration: 1,
      publicKeyThumbprint: randomId() + randomId(), displayName: 'This iPhone' };
    this.storage?.setItem(key, JSON.stringify(identity));
    return identity;
  }
}

export class HouseholdSessionStore {
  constructor({ credential, isNative, storage = globalThis.localStorage, baseUrl } = {}) {
    Object.assign(this, { credential, isNative, storage });
    this.id = baseUrl === liveHomeApi ? 'coollamp-live-home-session-v1'
      : baseUrl === stagingHomeApi ? 'coollamp-staging-home-session-v1' : 'coollamp-home-service-session-v1';
  }
  async read() {
    if (this.isNative) return (await this.credential({ id: this.id }))?.value || '';
    return this.storage?.getItem('coollamp.preview.home-session.v1') || '';
  }
  async write(value) {
    if (this.isNative) await this.credential({ id: this.id, value });
    else if (value) this.storage?.setItem('coollamp.preview.home-session.v1', value);
    else this.storage?.removeItem('coollamp.preview.home-session.v1');
  }
}

export class HouseholdServiceClient {
  constructor({ baseUrl, fetch: request = globalThis.fetch?.bind(globalThis), identity, sessions, offlineView, protectedApi = baseUrl === liveHomeApi, storage = globalThis.localStorage } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/$/, '');
    this.live = [liveHomeApi, stagingHomeApi].includes(this.baseUrl);
    this.staging = this.baseUrl === stagingHomeApi;
    this.protectedApi = this.live || protectedApi;
    this.storage = storage;
    this.pending = null;
    this.fetch = request;
    this.identity = identity;
    this.sessions = sessions;
    this.offlineView = offlineView;
    this.cachedView = false;
    this.cacheWrite = Promise.resolve();
    this.refreshVersion = 0;
    this.token = '';
    this.session = null;
    this.view = null;
    this.listeners = new Set();
  }

  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  publish() { for (const listener of this.listeners) listener(this.state); }
  get state() { return Object.freeze({ session: this.session, view: this.view, cachedView: this.cachedView, signedIn: Boolean(this.token && (this.session || this.cachedView)) }); }
  get localScope() {
    const { home, viewer } = this.view ?? {};
    if (!this.live || viewer?.role !== 'owner' || !OPAQUE_ID.test(home?.id) || !OPAQUE_ID.test(viewer.installationId)) return null;
    return [this.staging ? 'stage' : 'live', viewer.installationId, home.id].join('.');
  }
  get homeId() { return this.view?.home.id || this.session?.homes?.[0]?.id || null; }

  async request(path, { method = 'GET', body, token = this.token, signal } = {}) {
    let response;
    try {
      response = await this.fetch(this.baseUrl + path, { method, redirect: 'error', credentials: 'omit', cache: 'no-store',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body) });
    } catch { throw failure('The household service could not be reached.', { code: 'service-unavailable' }); }
    if (response.status === 401 && token && token === this.token) {
      await this.clearLocalSession();
    }
    if (response.status === 429) throw failure('Too many requests. Wait a minute and try again.', { status: 429 });
    let result;
    try { result = await response.json(); } catch { throw failure('The household service returned an unreadable response.'); }
    if (response.status === 403 && result.code === 'permission-denied' && token && token === this.token &&
        path.startsWith('/v1/homes/')) {
      // Do not keep an unauthorized Home visible during a failed refresh.
      const deniedId = path.split('/')[3];
      if (this.session) this.session = { ...this.session, homes: this.session.homes.filter(home => home.id !== deniedId) };
      if (this.view?.home.id === deniedId) {
        this.refreshVersion++;
        await this.setView(null);
      } else this.publish();
      try {
        const directory = await this.request('/v1/session', { token });
        if (token === this.token) { this.session = directory; this.publish(); }
      } catch { /* Keep the denied view cleared even when the directory is offline. */ }
    }
    if (!response.ok) throw failure(result.message || 'The household service rejected the request.', { code: result.code, status: response.status });
    return result;
  }

  async setView(view) {
    this.view = view;
    this.cachedView = false;
    // Serialize native writes so a slow previous save cannot undo sign-out or removal.
    const token = this.token;
    this.viewCheckedAt = Date.now();
    this.cacheWrite = this.cacheWrite.then(async () => {
      await this.sharedLamps?.cache(view,token).catch(() => {});
      await this.offlineView?.write(view);
    }).catch(() => {});
    this.publish();
    await this.cacheWrite;
  }

  async clearLocalSession() {
    this.refreshVersion++;
    this.token = '';
    this.session = null;
    await Promise.all([this.setView(null), this.sessions.write('')]);
  }

  async restore({ onSessionRead } = {}) {
    const version = ++this.refreshVersion;
    const token = await this.sessions.read();
    if (version !== this.refreshVersion) return this.state;
    this.token = token || '';
    onSessionRead?.();
    if (!token) return this.state;
    const saved = await this.offlineView?.read().catch(() => null);
    if (version !== this.refreshVersion || token !== this.token) return this.state;
    if (saved) {
      this.view = saved;
      this.cachedView = true;
      this.publish();
    }
    try {
      await this.refresh(null);
    } catch (error) {
      if (token !== this.token || error.status === 401) return this.state;
      if (this.cachedView && (error.status === 403 || error.status === 404)) await this.setView(null);
      throw error;
    }
    return this.state;
  }

  async acceptAuthentication(result) {
    if (typeof result?.sessionToken !== 'string' || !result.sessionToken) throw failure('The account service returned an invalid session.');
    this.refreshVersion++;
    this.token = result.sessionToken;
    this.session = null;
    await Promise.all([this.setView(null), this.sessions.write(this.token)]);
    await this.refresh(null);
    return this.state;
  }

  async beginRegistration({ email, password, displayName }) {
    const installation = await this.identity.ensure();
    return this.request('/v1/auth/register/start', { method: 'POST', token: '', body: { email, password, displayName, installation } });
  }

  async phoneProof(purpose, subject, installation) {
    if (!this.protectedApi) return {};
    const { nonce } = await this.request('/v1/auth/phone/challenge', {
      method: 'POST', token: '', body: { purpose, subject, installation }
    });
    const { publicKey, signature } = await this.identity.sign(nonce);
    return { installation, proof: { nonce, publicKey, signature } };
  }

  async verifyRegistration(challengeId, code, enrollment = false) {
    const proof = this.protectedApi
      ? await this.phoneProof(enrollment ? 'enrollment' : 'registration', challengeId, await this.identity.ensure())
      : {};
    const path = enrollment ? '/v1/auth/phone/approve' : '/v1/auth/register/verify';
    return this.acceptAuthentication(await this.request(path, { method: 'POST', token: '', body: { challengeId, code, ...proof } }));
  }

  async passwordLogin({ email, password }) {
    const installation = await this.identity.ensure();
    const proof = await this.phoneProof('login', email, installation);
    const result = await this.request('/v1/auth/login/password', { method: 'POST', token: '', body: { email, password, installation, ...proof } });
    if (result.approvalRequired) return result;
    return this.acceptAuthentication(result);
  }

  async passkeyAvailable() {
    if (!this.live) return false;
    const result = await this.request('/v1/auth/passkeys', { token: '' });
    return result?.enabled === true;
  }

  passkeyChallenge(challenge, purpose) {
    const rpId = new URL(this.baseUrl).hostname;
    const options = challenge?.options;
    const requested = purpose === 'register' ? options?.rp?.id : options?.rpId;
    const verification = purpose === 'register' ? options?.authenticatorSelection?.userVerification : options?.userVerification;
    if (!this.live || !OPAQUE_ID.test(challenge?.challengeId || '') || requested !== rpId || verification !== 'required') {
      throw failure('The account service returned an invalid passkey request.');
    }
    return { rpId, options };
  }

  async registerPasskey(native) {
    const token = this.token;
    if (!token) throw failure('Sign in before adding a passkey.');
    const challenge = await this.request('/v1/auth/passkeys/register/options', { method: 'POST', body: {}, token });
    const response = await native.createHomePasskey(this.passkeyChallenge(challenge, 'register'));
    if (token !== this.token) throw failure('The account changed. Sign in again to add a passkey.');
    return this.request('/v1/auth/passkeys/register/verify', { method: 'POST', token,
      body: { challengeId: challenge.challengeId, response } });
  }

  async passkeyLogin(native) {
    const installation = await this.identity.ensure();
    const challenge = await this.request('/v1/auth/passkeys/login/options', { method: 'POST', token: '', body: { installation } });
    const response = await native.getHomePasskey(this.passkeyChallenge(challenge, 'login'));
    const proof = await this.phoneProof('passkey', challenge.challengeId, installation);
    const result = await this.request('/v1/auth/passkeys/login/verify', { method: 'POST', token: '',
      body: { challengeId: challenge.challengeId, response, ...proof } });
    return result.approvalRequired ? result : this.acceptAuthentication(result);
  }

  async confirmHomeChange({ password, native }) {
    const token = this.token;
    const sessionId = this.session?.sessions?.find(session => session.current)?.id;
    if (!token || !OPAQUE_ID.test(sessionId || '')) throw failure('Refresh your account before confirming.');
    const installation = await this.identity.ensure();
    const guard = () => {
      if (token !== this.token || sessionId !== this.session?.sessions?.find(session => session.current)?.id)
        throw failure('The signed-in account changed.');
    };
    guard();
    let result;
    if (native) {
      const challenge = await this.request('/v1/auth/passkeys/reauth/options', { method: 'POST', token, body: {} });
      guard();
      const response = await native.getHomePasskey(this.passkeyChallenge(challenge, 'login'));
      guard();
      const proof = await this.phoneProof('passkey', challenge.challengeId, installation);
      guard();
      result = await this.request('/v1/auth/passkeys/reauth/verify', { method: 'POST', token,
        body: { challengeId: challenge.challengeId, response, ...proof } });
    } else {
      const proof = await this.phoneProof('reauth-password', sessionId, installation);
      guard();
      result = await this.request('/v1/auth/reauth/password', { method: 'POST', token, body: { password, ...proof } });
    }
    guard();
    if (result?.reauthenticated !== true) throw failure('Couldn’t confirm your sign-in.');
  }

  async availableProviders({ nativeApple = false } = {}) {
    if (!this.live || (nativeApple && !this.staging)) return [];
    const result = await this.request('/v1/auth/providers', { token: '' });
    if (nativeApple) return result?.appleNative === true ? ['apple'] : [];
    if (!Array.isArray(result?.providers)) return [];
    return PROVIDERS.filter(provider => result.providers.includes(provider));
  }

  async authorizeProvider(provider, native, { link = false, nativeApple = false } = {}) {
    if (!this.live || !PROVIDERS.includes(provider)) throw failure('That sign-in provider is unavailable.');
    if (nativeApple && (!this.staging || provider !== 'apple' || link)) throw failure('Native Apple signup is available in its staging test profile only.');
    const token = link ? this.token : '';
    if (link && !token) throw failure('Sign in before linking a provider.');
    const completionVerifier = randomId() + randomId();
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(completionVerifier));
    const completionChallenge = btoa(String.fromCharCode(...new Uint8Array(hash)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const { attemptId, url, nonce } = await this.request(`/v1/auth/providers/${provider}/start`, { method: 'POST', token,
      body: { mode: link ? 'link' : 'login', completionChallenge, ...(nativeApple ? { transport: 'native' } : {}) } });
    if (nativeApple) {
      if (!OPAQUE_ID.test(attemptId || '') || typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{22,128}$/.test(nonce)) {
        throw failure('The account service returned an invalid Apple signup request.');
      }
      const { identityToken } = await native.startNativeAppleHomeProvider({ nonce });
      if (typeof identityToken !== 'string' || identityToken.length > 8192 ||
        !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(identityToken)) {
        throw failure('Apple didn’t return a valid sign-in response.');
      }
      await this.request('/v1/auth/providers/apple/native/complete', { method: 'POST', token: '',
        body: { attemptId, completionVerifier, identityToken } });
      return { attemptId, completionVerifier };
    }
    if (!OPAQUE_ID.test(attemptId) || url !== `${this.baseUrl}/v1/auth/providers/${provider}/open?attempt=${attemptId}`) {
      throw failure('The account service returned an invalid provider sign-in.');
    }
    try {
      const result = await native.startHomeProvider({ provider, url });
      if (result?.completed !== true) throw failure('The provider sign-in could not finish.');
    } catch (error) {
      if (provider !== 'facebook' || link || error?.code !== 'provider_failed') throw error;
      // The server can verify the callback for this exact attempt even if iOS
      // failed to deliver the final handoff.
    }
    if (link && token !== this.token) throw failure('The CoolLamp account changed. Sign in again to link this provider.');
    return { attemptId, completionVerifier };
  }

  async providerLogin(provider, authorization) {
    const installation = await this.identity.ensure();
    const subject = OPAQUE_ID.test(authorization?.attemptId || '') ? authorization.attemptId : provider;
    const result = await this.request('/v1/auth/login/provider', { method: 'POST', token: '',
      body: { provider, authorization, installation, ...await this.phoneProof('provider', subject, installation) } });
    if (result.profileRequired) {
      if (!this.live || result.approvalRequired || result.sessionToken || !OPAQUE_ID.test(result.registrationId || ''))
        throw failure('The account service returned an invalid sign-up request.');
      return result;
    }
    return result.approvalRequired ? result : this.acceptAuthentication(result);
  }

  async beginProviderRegistration({ registrationId, email, displayName }) {
    if (!this.live || !OPAQUE_ID.test(registrationId || '')) throw failure('Start provider sign-in again.');
    const installation = await this.identity.ensure();
    const proof = await this.phoneProof('provider', registrationId, installation);
    const result = await this.request('/v1/auth/providers/register/request', { method: 'POST', token: '',
      body: { registrationId, email, displayName, ...proof } });
    if (this.staging && result?.sessionToken) return this.acceptAuthentication(result);
    if (!OPAQUE_ID.test(result?.challengeId || '')) throw failure('The account service returned an invalid verification request.');
    return result;
  }

  async beginEmailVerification() {
    if (!this.staging || !this.token || this.session?.account?.emailVerified !== false) {
      throw failure('Email verification is unavailable for this account.');
    }
    const result = await this.request('/v1/auth/email/verify/start', { method: 'POST', body: {} });
    if (!OPAQUE_ID.test(result?.challengeId || '')) throw failure('The account service returned an invalid verification request.');
    return result;
  }

  async completeEmailVerification(challengeId, code) {
    const token = this.token;
    if (!this.staging || !token || this.session?.account?.emailVerified !== false || !OPAQUE_ID.test(challengeId || '')) {
      throw failure('Start email verification again.');
    }
    const proof = await this.phoneProof('email-verification', challengeId, await this.identity.ensure());
    if (token !== this.token) throw failure('Access changed. Start email verification again.');
    const result = await this.request('/v1/auth/email/verify/complete', {
      method: 'POST', token, body: { challengeId, code, ...proof }
    });
    if (token !== this.token) throw failure('Access changed. Sign in again.');
    if (result?.emailVerified !== true) throw failure('The account service could not confirm your email.');
    // Keep the confirmed result when a separate refresh for pending invitations fails.
    this.session = { ...this.session, account: { ...this.session.account, emailVerified: true } };
    this.publish();
    await this.refresh().catch(error => {
      if (token !== this.token) throw error;
    });
    return result;
  }

  async linkProvider(provider, authorization) {
    return this.request(`/v1/auth/providers/${provider}/link`, { method: 'POST', body: { authorization } });
  }

  async beginPasswordReset(email) {
    return this.request('/v1/auth/password-reset/start', { method: 'POST', token: '', body: { email } });
  }

  async completePasswordReset(challengeId, code, password) {
    return this.request('/v1/auth/password-reset/complete', { method: 'POST', token: '', body: { challengeId, code, password } });
  }

  async registerEnvelopeRecipient(recipient) {
    return this.request('/v1/installations/envelope-key', { method: 'POST', body: recipient });
  }

  async refresh(homeId = this.homeId) {
    const token = this.token;
    const version = ++this.refreshVersion;
    const current = () => token && token === this.token && version === this.refreshVersion;
    const session = await this.request('/v1/session', { token });
    if (!current()) throw failure('Access changed. Refresh to check.');
    const existing = session.homes.find(home => home.id === this.view?.home.id);
    const id = homeId || existing?.id || session.homes[0]?.id;
    // Retire a removed Home before a second network request can fail.
    const unavailable = id && !session.homes.some(home => home.id === id);
    if ((this.view && !existing) || unavailable) {
      this.session = session;
      await this.setView(null);
      if (!current()) throw failure('Access changed. Refresh to check.');
      if (unavailable) {
        throw failure('This Home is no longer available.', { status: 403 });
      }
    }
    const view = id ? await this.request(`/v1/homes/${id}`, { token }) : null;
    if (!current()) throw failure('Access changed. Refresh to check.');
    this.session = session;
    await this.setView(view);
    return view;
  }

  async signOut() {
    const token = this.token;
    const cleared = this.clearLocalSession();
    const remote = token ? this.request('/v1/session/logout', { method: 'POST', token })
      .then(result => result?.signedOut === true, error => error.status === 401) : Promise.resolve(false);
    await cleared;
    return { confirmed: await remote };
  }

  async deleteAccount() {
    const token = this.token;
    const accountId = this.session?.account?.id;
    if (!token || !this.session?.features?.accountDeletion) throw failure('Refresh your account before deleting it.');
    if (this.writing || this.pendingChange) throw failure('Check the previous Home change before continuing.');
    this.writing = true;
    try {
      let result;
      try {
        result = await this.request('/v1/auth/account/delete', { method: 'POST', token, body: { confirm: true } });
        if (result?.deleted !== true) throw failure('Deletion was not confirmed.');
      } catch (error) {
        if (error.code === 'account-delete-lamp-access-pending' && token === this.token) {
          // The server has already revoked Home memberships. Drop cached access now.
          this.refreshVersion++;
          await this.setView(null);
          await this.refresh(null).catch(() => {});
        }
        if (error.status >= 400 && error.status < 500) throw error;
        if (token === this.token) await this.clearLocalSession().catch(() => {});
        throw failure('Deletion could not be confirmed. Sign in again to check your account.', { code: 'account-delete-unconfirmed' });
      }
      let localCleared = true;
      if (token === this.token) {
        const cleared = await Promise.allSettled([
          this.clearLocalSession(), this.recovery?.purgeAccount(accountId)
        ]);
        localCleared = cleared.every(result => result.status === 'fulfilled');
      }
      return { deleted: true, appleRevocation: result.appleRevocation, localCleared };
    } finally { this.writing = false; }
  }

  async endSession(id) {
    if (!OPAQUE_ID.test(id)) throw failure('Select a session.');
    await this.request(`/v1/sessions/${id}/revoke`, { method: 'POST' });
    await this.refresh();
    if (this.session.sessions.some(s => s.id === id)) throw failure('Session status is not confirmed. Refresh to check.');
  }

  get pendingKey() {
    return this.protectedApi && this.session
      ? `coollamp.pending.v1.${this.staging ? 'stage' : 'live'}.${this.session.account.id}.${this.session.installationId}` : '';
  }
  get pendingChange() {
    const key = this.pendingKey;
    return key && (this.storage?.getItem(key) || (this.pending?.key === key && this.pending.id));
  }
  rememberChange(key, id) {
    if (id) this.storage?.setItem(key, id);
    else this.storage?.removeItem(key);
    this.pending = id ? { key, id } : null;
    this.publish();
  }
  async resolveChange() {
    if (this.writing) throw failure('A change is still in progress.');
    const key = this.pendingKey, id = this.pendingChange;
    if (!id || !OPAQUE_ID.test(id)) throw failure('No change to check.');
    this.writing = true;
    try {
      const answer = await this.request(`/v1/requests/${id}/resolve`, { method: 'POST' });
      if (!['applied','not-applied','access-ended'].includes(answer.status)) throw failure('Could not confirm the change.');
      if (key !== this.pendingKey) throw failure('Sign in again.');
      await this.refresh(answer.result?.homeId || null);
      this.rememberChange(key, '');
      return answer.status;
    } finally { this.writing = false; }
  }

  async changeHome(path, payload, selectResult = false) {
    if (!this.protectedApi) {
      const result = await this.request(path, { method: 'POST', body: payload });
      await this.refresh(selectResult ? result.homeId : this.homeId);
      return result;
    }
    if (this.writing || this.pendingChange) throw failure('Check the previous Home change before continuing.');
    const key = this.pendingKey;
    if (!key) throw failure('Sign in again.');
    const requestId = randomId();
    this.writing = true;
    try {
      this.rememberChange(key, requestId);
      let result;
      try {
        result = await this.request(path, { method: 'POST', body: { ...payload, requestId } });
      } catch (error) {
        if ([400,401,403,404,409,429].includes(error.status)) {
          this.rememberChange(key, '');
          throw error;
        }
        throw failure('Change not confirmed. Check its status before trying again.', { uncertain: true });
      }
      if (key !== this.pendingKey) throw failure('Sign in again.');
      try { await this.refresh(selectResult ? result.homeId : this.homeId); }
      catch { throw failure('Change saved. Check its status to refresh your Home.', { uncertain: true }); }
      this.rememberChange(key, '');
      return result;
    } finally { this.writing = false; }
  }

  async cancelInvite(id) {
    return this.changeHome(`/v1/homes/${this.homeId}/invitations/${id}/cancel`);
  }
  async migrateExisting({ name = 'Primary home', devices, groups = [] }) {
    if (this.protectedApi) return this.changeHome(`/v1/homes/${this.homeId}/migrate-existing`, { devices });
    const view = await this.request(`/v1/homes/${this.homeId}/migrate-existing`, { method: 'POST', body: { name, devices, groups } });
    await this.setView(view); return view;
  }
  async createHome(name) {
    return this.changeHome('/v1/homes', { name }, true);
  }
  async selectHome(homeId) { return this.refresh(homeId); }
  async invite(recipientEmail, recipientName, lampAccess) {
    return this.changeHome(`/v1/homes/${this.homeId}/invitations`,
      { recipientEmail, recipientName, ...(lampAccess && { lampAccess }) });
  }
  async accept(invitationId, lampRecipient) {
    return this.changeHome(`/v1/invitations/${invitationId}/accept`, lampRecipient ? { lampRecipient } : undefined, true);
  }
  async lampWork() { return this.request(`/v1/homes/${this.homeId}/grant-deliveries`); }
  async startLampGrant(deviceId, installationId, { durable = false } = {}) {
    return this.changeHome(`/v1/homes/${this.homeId}/grant-deliveries`, { deviceId, installationId,
      ...(durable ? { mode: 'durable' } : {}) });
  }
  async lampOffers() { return (await this.request(`/v1/homes/${this.homeId}/grant-offers`)).offers; }
  async acceptLampOffer(deliveryId) {
    return this.changeHome(`/v1/homes/${this.homeId}/grant-deliveries/${deliveryId}/accept`);
  }
  async cancelLampOffer(deliveryId) {
    return this.changeHome(`/v1/homes/${this.homeId}/grant-deliveries/${deliveryId}/cancel`);
  }
  async confirmLampRemoval(deliveryId, requestId) {
    return this.request(`/v1/homes/${this.homeId}/grant-deliveries/${deliveryId}/removed`, { method: 'POST', body: { requestId } });
  }
  async grantDeliveryWork() { return (await this.request(`/v1/homes/${this.homeId}/grant-deliveries`)).deliveries; }
  async uploadGrantEnvelope(deliveryId, value) {
    return this.request(`/v1/homes/${this.homeId}/grant-deliveries/${deliveryId}/envelope`, { method: 'POST', body: value });
  }
  async grantEnvelopes() { return (await this.request(`/v1/homes/${this.homeId}/grant-envelopes`)).deliveries; }
  async confirmGrantDelivery(deliveryId, confirmation) {
    return this.request(`/v1/homes/${this.homeId}/grant-deliveries/${deliveryId}/confirm`, { method: 'POST', body: confirmation });
  }
  async revokePhone(installationId) {
    return this.changeHome(`/v1/homes/${this.homeId}/installations/${installationId}/revoke`);
  }
  async revokePerson(accountId) {
    return this.changeHome(`/v1/homes/${this.homeId}/people/${accountId}/revoke`);
  }

  directoryDevices() {
    return (this.view?.devices || []).map(device => ({ ...device, factoryWifiAccess: false, setupComplete: true,
      status: device.online ? 'online' : 'offline', accessSource: 'household', wifiAddress: null, group: null }));
  }
  hasDevice(id) { return this.view?.devices.some(device => device.id === id) === true; }
  device(id) { return this.view?.devices.find(device => device.id === id) || null; }
  result(device) {
    return { device: { ...device, setupComplete: true, provisional: false, accessSource: 'household' }, route: 'household',
      state: { ...device.state, group: { role: 0, leader: null, active: false, paused: false, canControl: true } } };
  }
  remoteDevice(id) {
    if (this.cachedView) throw failure('Local access is unavailable for this phone.', { code: 'service-unavailable' });
    const device = this.device(id);
    if (!device) throw failure('This device is not available in the selected Home.');
    return device;
  }
  async read(id) { return this.result(this.remoteDevice(id)); }
  async effects(id) { return this.remoteDevice(id).catalog; }
  async change(id, action, value) {
    if (this.cachedView) throw failure('The household service is unavailable.', { code: 'service-unavailable' });
    const requestId = randomId();
    let receipt;
    try { receipt = await this.request(`/v1/homes/${this.homeId}/commands`, { method: 'POST', body: { requestId, deviceId: id, action, value } }); }
    catch (error) {
      if (error.status) throw error;
      try { receipt = await this.request(`/v1/homes/${this.homeId}/commands/${requestId}`); }
      catch { throw failure('The result is uncertain. Check the device’s current state before trying again.', { uncertain: true }); }
    }
    await this.refresh();
    const device = this.device(id);
    if (receipt.outcome !== 'applied' || !device || device.state.revision !== receipt.state.revision) throw failure('The result is uncertain. Check the device’s current state before trying again.', { uncertain: true });
    return this.result(device);
  }
  setPower(id, value) { return this.change(id, 'power', value); }
  setBrightness(id, value) { return this.change(id, 'brightness', value); }
  selectEffect(id, value) { return this.change(id, 'effect', value); }
}
