import { liveHomeApi, stagingHomeApi } from './home-api-endpoint.js';

const OPAQUE_ID = /^(?!0{32}$)[a-f0-9]{32}$/;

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
  constructor({ baseUrl, fetch: request = globalThis.fetch?.bind(globalThis), identity, sessions, protectedApi = baseUrl === liveHomeApi, storage = globalThis.localStorage } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/$/, '');
    this.live = [liveHomeApi, stagingHomeApi].includes(this.baseUrl);
    this.staging = this.baseUrl === stagingHomeApi;
    this.protectedApi = this.live || protectedApi;
    this.storage = storage;
    this.pending = null;
    this.fetch = request;
    this.identity = identity;
    this.sessions = sessions;
    this.token = '';
    this.session = null;
    this.view = null;
    this.listeners = new Set();
  }

  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  publish() { for (const listener of this.listeners) listener(this.state); }
  get state() { return Object.freeze({ session: this.session, view: this.view, signedIn: Boolean(this.token && this.session) }); }
  get homeId() { return this.view?.home.id || this.session?.homes?.[0]?.id || null; }

  async request(path, { method = 'GET', body, token = this.token } = {}) {
    let response;
    try {
      response = await this.fetch(this.baseUrl + path, { method, redirect: 'error', credentials: 'omit', cache: 'no-store',
        signal: AbortSignal.timeout(15000),
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body) });
    } catch { throw failure('The household service could not be reached.', { code: 'service-unavailable' }); }
    if (response.status === 401 && token && token === this.token) {
      this.token = ''; this.session = null; this.view = null; this.publish();
      await this.sessions.write('');
    }
    if (response.status === 429) throw failure('Too many requests. Wait a minute and try again.', { status: 429 });
    let result;
    try { result = await response.json(); } catch { throw failure('The household service returned an unreadable response.'); }
    if (response.status === 403 && result.code === 'permission-denied' && token && token === this.token &&
        this.session && path.startsWith('/v1/homes/')) {
      // Do not keep an unauthorized Home visible during a failed refresh.
      const deniedId = path.split('/')[3];
      if (this.view?.home.id === deniedId) this.view = null;
      this.session = { ...this.session, homes: this.session.homes.filter(home => home.id !== deniedId) };
      this.publish();
      try {
        const directory = await this.request('/v1/session', { token });
        if (token === this.token) { this.session = directory; this.publish(); }
      } catch { /* Keep the denied view cleared even when the directory is offline. */ }
    }
    if (!response.ok) throw failure(result.message || 'The household service rejected the request.', { code: result.code, status: response.status });
    return result;
  }

  async restore() {
    this.token = await this.sessions.read();
    if (!this.token) return this.state;
    try {
      this.session = await this.request('/v1/session');
      if (this.session.homes.length) await this.refresh(this.session.homes[0].id);
    } catch (error) {
      if (error.status === 401) { this.token = ''; this.session = null; this.view = null; await this.sessions.write(''); }
      else throw error;
    }
    this.publish();
    return this.state;
  }

  async acceptAuthentication(result) {
    if (typeof result?.sessionToken !== 'string' || !result.sessionToken) throw failure('The account service returned an invalid session.');
    this.token = result.sessionToken;
    await this.sessions.write(this.token);
    this.session = await this.request('/v1/session');
    if (this.session.homes.length) await this.refresh(this.session.homes[0].id);
    else { this.view = null; this.publish(); }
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

  async providerLogin(provider, authorization) {
    const installation = await this.identity.ensure();
    return this.acceptAuthentication(await this.request('/v1/auth/login/provider', { method: 'POST', token: '', body: { provider, authorization, installation, ...await this.phoneProof('provider', provider, installation) } }));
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
    const session = await this.request('/v1/session');
    if (!token || this.token !== token) throw failure('Sign in again.');
    const id = homeId || session.homes[0]?.id;
    if (id && !session.homes.some(home => home.id === id)) {
      this.view = null; this.session = session; this.publish();
      throw failure('This Home is no longer available.', { status: 403 });
    }
    const view = id ? await this.request(`/v1/homes/${id}`) : null;
    if (this.token !== token) throw failure('Sign in again.');
    this.session = session; this.view = view; this.publish();
    return view;
  }

  async signOut() {
    const token = this.token;
    this.token = ''; this.session = null; this.view = null; this.publish();
    const remote = token ? this.request('/v1/session/logout', { method: 'POST', token })
      .then(result => result?.signedOut === true, error => error.status === 401) : Promise.resolve(false);
    await this.sessions.write('');
    return { confirmed: await remote };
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
    this.view = await this.request(`/v1/homes/${this.homeId}/migrate-existing`, { method: 'POST', body: { name, devices, groups } });
    this.publish(); return this.view;
  }
  async createHome(name) {
    return this.changeHome('/v1/homes', { name }, true);
  }
  async selectHome(homeId) { return this.refresh(homeId); }
  async invite(recipientEmail, recipientName) {
    return this.changeHome(`/v1/homes/${this.homeId}/invitations`, { recipientEmail, recipientName });
  }
  async accept(invitationId) {
    return this.changeHome(`/v1/invitations/${invitationId}/accept`, undefined, true);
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
  async read(id) { const device = this.device(id); if (!device) throw failure('This device is not available in the selected Home.'); return this.result(device); }
  async effects(id) { const device = this.device(id); if (!device) throw failure('This device is not available in the selected Home.'); return device.catalog; }
  async change(id, action, value) {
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
