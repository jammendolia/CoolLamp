import { liveHomeApi } from './home-api-endpoint.js';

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
    this.id = baseUrl === liveHomeApi ? 'coollamp-live-home-session-v1' : 'coollamp-home-service-session-v1';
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
  constructor({ baseUrl, fetch: request = globalThis.fetch?.bind(globalThis), identity, sessions } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/$/, '');
    this.live = this.baseUrl === liveHomeApi;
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
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body) });
    } catch { throw failure('The household service could not be reached.', { code: 'service-unavailable' }); }
    if (response.status === 429) throw failure('Too many requests. Wait a minute and try again.', { status: 429 });
    let result;
    try { result = await response.json(); } catch { throw failure('The household service returned an unreadable response.'); }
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

  async verifyRegistration(challengeId, code) {
    return this.acceptAuthentication(await this.request('/v1/auth/register/verify', { method: 'POST', token: '', body: { challengeId, code } }));
  }

  async passwordLogin({ email, password }) {
    const installation = await this.identity.ensure();
    return this.acceptAuthentication(await this.request('/v1/auth/login/password', { method: 'POST', token: '', body: { email, password, installation } }));
  }

  async providerLogin(provider, authorization) {
    const installation = await this.identity.ensure();
    return this.acceptAuthentication(await this.request('/v1/auth/login/provider', { method: 'POST', token: '', body: { provider, authorization, installation } }));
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
    if (!homeId) { this.view = null; this.publish(); return null; }
    this.view = await this.request(`/v1/homes/${homeId}`);
    this.session = await this.request('/v1/session');
    this.publish();
    return this.view;
  }

  async signOut() {
    if (this.token) await this.request('/v1/session/logout', { method: 'POST' }).catch(() => {});
    this.token = ''; this.session = null; this.view = null;
    await this.sessions.write('');
    this.publish();
  }

  async migrateExisting({ name = 'Primary home', devices, groups = [] }) {
    this.view = await this.request(`/v1/homes/${this.homeId}/migrate-existing`, { method: 'POST', body: { name, devices, groups } });
    this.publish(); return this.view;
  }
  async createHome(name) {
    const result = await this.request('/v1/homes', { method: 'POST', body: { name } });
    await this.refresh(result.homeId); return result;
  }
  async selectHome(homeId) { return this.refresh(homeId); }
  async invite(recipientEmail, recipientName) {
    const result = await this.request(`/v1/homes/${this.homeId}/invitations`, { method: 'POST', body: { recipientEmail, recipientName } });
    await this.refresh(); return result;
  }
  async accept(invitationId) {
    const result = await this.request(`/v1/invitations/${invitationId}/accept`, { method: 'POST' });
    await this.refresh(result.homeId); return result;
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
    const result = await this.request(`/v1/homes/${this.homeId}/installations/${installationId}/revoke`, { method: 'POST' });
    await this.refresh(); return result;
  }
  async revokePerson(accountId) {
    const result = await this.request(`/v1/homes/${this.homeId}/people/${accountId}/revoke`, { method: 'POST' });
    await this.refresh(); return result;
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
