import { createHash, randomBytes as systemRandomBytes } from 'node:crypto';
import { AccountAuth } from './account-auth.mjs';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEVICE_ID = /^(?!0{12}$)[a-f0-9]{12}$/;
const OPAQUE_ID = /^(?!0{32}$)[a-f0-9]{32}$/;
const TRANSACTION_ID = /^(?!0{16}$)[a-f0-9]{16}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const encoder = new TextEncoder();

export class ServiceError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}

const fail = (status, code, message) => { throw new ServiceError(status, code, message); };
const digest = value => createHash('sha256').update(value).digest('hex');
const cleanEmail = value => {
  const result = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!EMAIL.test(result) || encoder.encode(result).length > 254) fail(400, 'invalid-email', 'Enter a valid email address.');
  return result;
};
const cleanName = (value, label = 'name') => {
  const result = typeof value === 'string' ? value.trim() : '';
  if (!result || encoder.encode(result).length > 64 || /[\u0000-\u001f\u007f]/.test(result)) fail(400, `invalid-${label}`, `Enter a valid ${label}.`);
  return result;
};
const clone = value => structuredClone(value);
const decoded = value => {
  if (typeof value !== 'string' || !value.length || !BASE64URL.test(value)) return null;
  try { return Buffer.from(value, 'base64url'); } catch { return null; }
};
const point = value => { const raw = decoded(value); return raw?.length === 65 && raw[0] === 4; };

function emptyState() {
  return {
    version: 1, accounts: {}, installations: {}, sessions: {}, homes: {}, memberships: {},
    grants: {}, invitations: {}, devices: {}, groups: {}, commandReceipts: {}, grantDeliveries: {}
  };
}

function exactInstallation(value) {
  if (!value || !OPAQUE_ID.test(value.id || '') || !OPAQUE_ID.test(value.credentialKeyId || '') ||
      value.id === value.credentialKeyId || !/^[a-f0-9]{64}$/.test(value.publicKeyThumbprint || '') ||
      value.credentialGeneration !== 1) fail(400, 'invalid-installation', 'This phone returned an invalid access identity.');
  return {
    id: value.id, credentialKeyId: value.credentialKeyId, credentialGeneration: 1,
    publicKeyThumbprint: value.publicKeyThumbprint, displayName: cleanName(value.displayName, 'phone name')
  };
}

function exactRecipient(value, installationId) {
  if (!value || Object.keys(value).sort().join('|') !== ['installationId', 'keyGeneration', 'keyId', 'publicKey'].sort().join('|') ||
      value.installationId !== installationId || !OPAQUE_ID.test(value.keyId || '') || value.keyGeneration !== 1 ||
      !point(value.publicKey)) {
    fail(400, 'invalid-envelope-key', 'This phone returned an invalid household envelope key.');
  }
  return clone(value);
}

function exactEnvelope(value, key) {
  if (!value || Object.keys(value).sort().join('|') !== ['algorithm', 'ciphertext', 'ephemeralPublicKey', 'keyGeneration', 'keyId', 'nonce', 'version'].sort().join('|') ||
      value.version !== 1 || value.algorithm !== 'P256-HKDF-SHA256-A256GCM' || value.keyId !== key.keyId || value.keyGeneration !== key.keyGeneration ||
      decoded(value.nonce)?.length !== 12 || !point(value.ephemeralPublicKey) || !decoded(value.ciphertext) ||
      decoded(value.ciphertext).length < 17 || decoded(value.ciphertext).length > 3072) {
    fail(400, 'invalid-grant-envelope', 'The encrypted household grant is invalid.');
  }
  return clone(value);
}

export class HouseholdDevelopmentService {
  constructor({ state = emptyState(), now = () => Date.now(), randomBytes = systemRandomBytes, onChange = () => {},
    passwordHasher, verifyProvider, deliverAuthMessage, challengeSecret, exposeDevelopmentCodes = false } = {}) {
    if (state?.version !== 1) throw Error('Unsupported development Home database.');
    this.state = clone(state);
    this.state.grantDeliveries ||= {};
    this.now = now;
    this.randomBytes = randomBytes;
    this.onChange = onChange;
    this.auth = new AccountAuth({ state: this.state, now, randomBytes, changed: () => this.changed(), id: () => this.id(),
      timestamp: offset => this.timestamp(offset), validateInstallation: exactInstallation,
      passwordHasher, verifyProvider, deliverAuthMessage, challengeSecret, exposeDevelopmentCodes,
      authorizeInstallation: (account, installation) => this.authorizeInstallationForMemberships(account, installation) });
  }

  id() {
    let value;
    do value = this.randomBytes(16).toString('hex'); while (!OPAQUE_ID.test(value));
    return value;
  }

  transactionId() {
    let value;
    do value = this.randomBytes(8).toString('hex'); while (!TRANSACTION_ID.test(value));
    return value;
  }

  timestamp(offset = 0) { return new Date(this.now() + offset).toISOString(); }
  changed() { this.onChange(clone(this.state)); }
  snapshot() { return clone(this.state); }

  accountByEmail(email) { return Object.values(this.state.accounts).find(row => row.email === email); }
  membership(homeId, accountId) {
    return Object.values(this.state.memberships).find(row => row.homeId === homeId && row.accountId === accountId && row.status === 'active');
  }
  grant(homeId, installationId) {
    return Object.values(this.state.grants).find(row => row.homeId === homeId && row.installationId === installationId && row.status === 'active');
  }

  signIn({ email: rawEmail, displayName, installation: rawInstallation }) {
    const email = cleanEmail(rawEmail), installation = exactInstallation(rawInstallation);
    let account = this.accountByEmail(email);
    if (!account) {
      account = { id: this.id(), email, displayName: cleanName(displayName), verified: true, createdAt: this.timestamp() };
      this.state.accounts[account.id] = account;
    } else if (displayName) account.displayName = cleanName(displayName);

    const saved = this.state.installations[installation.id];
    if (saved && (saved.accountId !== account.id || saved.publicKeyThumbprint !== installation.publicKeyThumbprint ||
        saved.credentialKeyId !== installation.credentialKeyId)) {
      fail(409, 'installation-conflict', 'This phone is already registered to another account or key.');
    }
    this.state.installations[installation.id] = {
      ...installation, accountId: account.id, status: 'active', changedAt: this.timestamp()
    };

    if (!Object.keys(this.state.homes).length) this.createFirstHome(account, installation);
    const token = this.randomBytes(32).toString('hex');
    this.state.sessions[digest(token)] = {
      accountId: account.id, installationId: installation.id, expiresAt: this.timestamp(30 * 86400000), revokedAt: null
    };
    this.changed();
    return { version: 1, sessionToken: token, account: clone(account), installationId: installation.id,
      pendingInvitations: this.pendingInvitations(account.email) };
  }

  beginRegistration(value) { return this.auth.beginRegistration(value); }
  verifyRegistration(value) { return this.auth.verifyRegistration(value); }
  passwordLogin(value) { return this.auth.passwordLogin(value); }
  providerLogin(value) { return this.auth.providerLogin(value); }
  beginPasswordReset(value) { return this.auth.beginPasswordReset(value); }
  completePasswordReset(value) { return this.auth.completePasswordReset(value); }
  linkProvider(token, value) { return this.auth.linkProvider(this.authenticate(token), value); }
  logout(token) { return this.auth.logout(this.authenticate(token).session); }

  createFirstHome(account, installation) {
    const home = { id: this.id(), name: 'Primary home', revision: 1, authorizationRevision: 1, createdAt: this.timestamp() };
    const membership = { id: this.id(), homeId: home.id, accountId: account.id, role: 'owner', status: 'active', changedAt: this.timestamp() };
    const grant = { id: this.id(), homeId: home.id, membershipId: membership.id, installationId: installation.id,
      permissions: ['control', 'organize', 'automations', 'people', 'device-care', 'integrations'], status: 'active', authorizationRevision: 1 };
    Object.assign(this.state.homes, { [home.id]: home });
    Object.assign(this.state.memberships, { [membership.id]: membership });
    Object.assign(this.state.grants, { [grant.id]: grant });
  }

  authorizeInstallationForMemberships(account, installation) {
    for (const membership of Object.values(this.state.memberships).filter(row => row.accountId === account.id && row.status === 'active')) {
      const previous = Object.values(this.state.grants).find(row => row.membershipId === membership.id && row.installationId === installation.id);
      if (previous) continue; // A revoked per-Home phone grant is a durable fence.
      const home = this.state.homes[membership.homeId];
      if (!home) continue;
      home.authorizationRevision++; home.revision++;
      for (const grant of Object.values(this.state.grants)) if (grant.homeId === home.id && grant.status === 'active') grant.authorizationRevision = home.authorizationRevision;
      const permissions = membership.role === 'owner' ? ['control', 'organize', 'automations', 'people', 'device-care', 'integrations'] :
        membership.role === 'admin' ? ['control', 'organize', 'automations', 'people'] : ['control', 'automations'];
      const grant = { id: this.id(), homeId: home.id, membershipId: membership.id, installationId: installation.id,
        permissions, status: 'active', authorizationRevision: home.authorizationRevision };
      this.state.grants[grant.id] = grant;
      for (const device of Object.values(this.state.devices)) if (device.homeId === home.id && device.online) device.authorizationRevision = home.authorizationRevision;
    }
  }

  createHome(token, { name = 'My home' } = {}) {
    const { account, installation } = this.authenticate(token);
    const home = { id: this.id(), name: cleanName(name, 'Home name'), revision: 1, authorizationRevision: 1, createdAt: this.timestamp() };
    const membership = { id: this.id(), homeId: home.id, accountId: account.id, role: 'owner', status: 'active', changedAt: this.timestamp() };
    const grant = { id: this.id(), homeId: home.id, membershipId: membership.id, installationId: installation.id,
      permissions: ['control', 'organize', 'automations', 'people', 'device-care', 'integrations'], status: 'active', authorizationRevision: 1 };
    this.state.homes[home.id] = home; this.state.memberships[membership.id] = membership; this.state.grants[grant.id] = grant;
    this.changed();
    return { version: 1, homeId: home.id, home: clone(home) };
  }

  authenticate(token) {
    const session = typeof token === 'string' ? this.state.sessions[digest(token)] : null;
    if (!session || session.revokedAt || Date.parse(session.expiresAt) <= this.now()) fail(401, 'session-invalid', 'Sign in again to continue.');
    const account = this.state.accounts[session.accountId], installation = this.state.installations[session.installationId];
    if (!account || !installation || installation.status !== 'active') fail(401, 'session-invalid', 'Sign in again to continue.');
    return { session, account, installation };
  }

  sessionView(token) {
    const { account, installation } = this.authenticate(token);
    return { version: 1, account: clone(account), installationId: installation.id,
      homes: Object.values(this.state.homes).filter(home => this.membership(home.id, account.id) && this.grant(home.id, installation.id)).map(home => ({ id: home.id, name: home.name })),
      pendingInvitations: this.pendingInvitations(account.email) };
  }

  registerEnvelopeRecipient(token, recipient) {
    const { installation } = this.authenticate(token);
    const value = exactRecipient(recipient, installation.id), saved = installation.envelopeRecipient;
    if (saved && JSON.stringify(saved) !== JSON.stringify(value)) fail(409, 'envelope-key-conflict', 'This installation already has a different household envelope key.');
    installation.envelopeRecipient = value;
    this.changed();
    return { version: 1, recipient: clone(value) };
  }

  pendingInvitations(email) {
    return Object.values(this.state.invitations).filter(row => row.recipientEmail === email && row.state === 'issued' &&
      (row.expiresAt === null || Date.parse(row.expiresAt) > this.now()))
      .map(row => ({ id: row.id, homeId: row.homeId, homeName: this.state.homes[row.homeId]?.name, inviterName: row.inviterName,
        recipientName: row.recipientName, role: row.role, expiresAt: row.expiresAt }));
  }

  requireHome(token, homeId, permission) {
    if (!OPAQUE_ID.test(homeId || '') || !this.state.homes[homeId]) fail(404, 'home-not-found', 'Home not found.');
    const identity = this.authenticate(token), membership = this.membership(homeId, identity.account.id), grant = this.grant(homeId, identity.installation.id);
    if (!membership || !grant || grant.membershipId !== membership.id || grant.authorizationRevision !== this.state.homes[homeId].authorizationRevision) {
      fail(403, 'home-access-denied', 'This phone does not have access to this Home.');
    }
    if (permission && !grant.permissions.includes(permission)) fail(403, 'permission-denied', 'Your Home role does not allow this action.');
    return { ...identity, home: this.state.homes[homeId], membership, grant };
  }

  migrateExistingHome(token, homeId, { name, devices = [], groups = [] }) {
    const context = this.requireHome(token, homeId, 'device-care');
    if (context.membership.role !== 'owner') fail(403, 'owner-required', 'Only the Home owner can connect an existing installation.');
    if (name) context.home.name = cleanName(name, 'Home name');
    const seen = new Set();
    for (const raw of devices) {
      if (!DEVICE_ID.test(raw?.id || '') || seen.has(raw.id)) fail(400, 'invalid-device', 'The existing device inventory contains an invalid or duplicate identity.');
      seen.add(raw.id);
      const existing = this.state.devices[raw.id];
      if (existing && existing.homeId !== homeId) fail(409, 'device-wrong-home', 'A device is already bound to another Home.');
      this.state.devices[raw.id] = {
        id: raw.id, homeId, kind: ['lamp', 'superlamp', 'strip', 'matrix', 'bridge', 'coordinator'].includes(raw.kind) ? raw.kind : 'lamp',
        name: cleanName(raw.name, 'device name'), room: typeof raw.room === 'string' ? raw.room.trim().slice(0, 64) : '',
        style: typeof raw.style === 'string' ? raw.style : 'generic', online: raw.online !== false,
        catalog: Array.isArray(raw.catalog) && raw.catalog.length ? raw.catalog.slice(0, 64).map(effect => ({ id: Number(effect.id), name: cleanName(effect.name, 'effect name') })) :
          [{ id: 0, name: 'Fire' }, { id: 1, name: 'Confetti' }, { id: 2, name: 'Rainbow' }],
        state: { power: raw.state?.power !== false, brightness: Number.isInteger(raw.state?.brightness) ? raw.state.brightness : 160,
          mode: Number.isInteger(raw.state?.mode) ? raw.state.mode : 0, revision: existing?.state?.revision ?? 1 },
        authorizationRevision: context.home.authorizationRevision
      };
    }
    for (const raw of groups) {
      const members = [...new Set(Array.isArray(raw.members) ? raw.members : [])];
      if (!OPAQUE_ID.test(raw?.id || '') || !DEVICE_ID.test(raw.leaderDeviceId || '') || !members.length ||
          members.some(id => !seen.has(id) && this.state.devices[id]?.homeId !== homeId)) fail(400, 'invalid-group', 'The existing group inventory is invalid.');
      this.state.groups[raw.id] = { id: raw.id, homeId, name: cleanName(raw.name, 'group name'), room: raw.room?.trim?.() || '',
        leaderDeviceId: raw.leaderDeviceId, members, revision: 1 };
    }
    context.home.revision++;
    this.changed();
    return this.homeView(token, homeId);
  }

  invite(token, homeId, { recipientEmail: rawEmail, recipientName }) {
    const context = this.requireHome(token, homeId, 'people'), recipientEmail = cleanEmail(rawEmail);
    if (!['owner', 'admin'].includes(context.membership.role)) fail(403, 'permission-denied', 'Members cannot invite or manage people.');
    const invitation = { id: this.id(), homeId, recipientEmail, recipientName: cleanName(recipientName), inviterName: context.account.displayName,
      role: 'member', permissions: ['control', 'automations'], state: 'issued', issuedAt: this.timestamp(), expiresAt: null, consumedAt: null };
    this.state.invitations[invitation.id] = invitation;
    context.home.revision++;
    this.changed();
    return clone(invitation);
  }

  acceptInvitation(token, invitationId) {
    const identity = this.authenticate(token), invitation = this.state.invitations[invitationId];
    if (!invitation) fail(404, 'invitation-not-found', 'Invitation not found.');
    if (invitation.recipientEmail !== identity.account.email) fail(403, 'wrong-recipient', 'This invitation belongs to another verified account.');
    if (invitation.state !== 'issued') fail(409, 'invitation-used', 'This invitation has already been used or cancelled.');
    if (invitation.expiresAt !== null && Date.parse(invitation.expiresAt) <= this.now()) {
      invitation.state = 'expired'; this.changed();
      fail(410, 'invitation-expired', 'This invitation has expired. Ask the owner to send a new one.');
    }
    const home = this.state.homes[invitation.homeId];
    let membership = this.membership(home.id, identity.account.id);
    if (!membership) {
      membership = { id: this.id(), homeId: home.id, accountId: identity.account.id, role: 'member', status: 'active', changedAt: this.timestamp() };
      this.state.memberships[membership.id] = membership;
    }
    home.authorizationRevision++;
    for (const grant of Object.values(this.state.grants)) if (grant.homeId === home.id && grant.status === 'active') grant.authorizationRevision = home.authorizationRevision;
    const grant = { id: this.id(), homeId: home.id, membershipId: membership.id, installationId: identity.installation.id,
      permissions: [...invitation.permissions], status: 'active', authorizationRevision: home.authorizationRevision };
    this.state.grants[grant.id] = grant;
    invitation.state = 'accepted'; invitation.consumedAt = this.timestamp(); invitation.acceptedInstallationId = identity.installation.id;
    home.revision++;
    const targetPropagation = Object.values(this.state.devices).filter(row => row.homeId === home.id).map(device => {
      if (device.online) device.authorizationRevision = home.authorizationRevision;
      let grantDelivery = null;
      if (identity.installation.envelopeRecipient && ['lamp', 'superlamp'].includes(device.kind)) {
        const id = this.id();
        grantDelivery = { id, homeId: home.id, invitationId: invitation.id, grantId: grant.id, installationId: identity.installation.id,
          deviceId: device.id, phone: this.transactionId(), lampRequestId: this.transactionId(),
          state: device.online ? 'awaiting-owner' : 'target-unavailable', expiresAt: this.timestamp(2 * 60 * 1000), envelope: null,
          createdAt: this.timestamp(), deliveredAt: null };
        this.state.grantDeliveries[id] = grantDelivery;
      }
      return { deviceId: device.id, outcome: grantDelivery?.state || (device.online ? 'applied' : 'unavailable'),
        appliedAuthorizationRevision: device.authorizationRevision, grantDeliveryId: grantDelivery?.id || null };
    });
    this.changed();
    return { version: 1, outcome: 'applied', homeId: home.id, membershipId: membership.id, grantId: grant.id, targetPropagation };
  }

  deliveryBinding(delivery) {
    const recipient = this.state.installations[delivery.installationId]?.envelopeRecipient;
    if (!recipient) fail(409, 'envelope-key-missing', 'The invited phone has no household envelope key.');
    return { version: 1, homeId: delivery.homeId, deliveryId: delivery.id, invitationId: delivery.invitationId,
      deviceId: delivery.deviceId, installationId: delivery.installationId, phone: delivery.phone,
      lampRequestId: delivery.lampRequestId, keyId: recipient.keyId, keyGeneration: recipient.keyGeneration, expiresAt: delivery.expiresAt };
  }

  grantDeliveryWork(token, homeId) {
    const context = this.requireHome(token, homeId, 'people');
    if (!['owner', 'admin'].includes(context.membership.role)) fail(403, 'permission-denied', 'Members cannot provision lamp access.');
    return { version: 1, deliveries: Object.values(this.state.grantDeliveries)
      .filter(row => row.homeId === homeId && row.state === 'awaiting-owner' && Date.parse(row.expiresAt) > this.now())
      .map(row => ({ binding: this.deliveryBinding(row), recipient: clone(this.state.installations[row.installationId].envelopeRecipient) })) };
  }

  uploadGrantEnvelope(token, homeId, deliveryId, request) {
    this.requireHome(token, homeId, 'people');
    const delivery = this.state.grantDeliveries[deliveryId];
    if (!delivery || delivery.homeId !== homeId) fail(404, 'delivery-not-found', 'Household grant delivery not found.');
    const binding = this.deliveryBinding(delivery);
    if (Date.parse(delivery.expiresAt) <= this.now()) { delivery.state = 'expired'; delivery.envelope = null; this.changed(); fail(410, 'delivery-expired', 'This household grant delivery expired.'); }
    if (JSON.stringify(request?.binding) !== JSON.stringify(binding)) fail(409, 'delivery-binding-changed', 'The household grant delivery binding changed.');
    const recipient = this.state.installations[delivery.installationId].envelopeRecipient;
    const envelope = exactEnvelope(request?.envelope, recipient);
    if (delivery.state === 'awaiting-recipient') {
      if (JSON.stringify(delivery.envelope) !== JSON.stringify(envelope)) fail(409, 'delivery-envelope-conflict', 'A different encrypted grant is already waiting.');
      return { version: 1, outcome: 'stored', deliveryId };
    }
    if (delivery.state !== 'awaiting-owner') fail(409, 'delivery-state', 'This household grant delivery is no longer waiting for the owner.');
    delivery.envelope = envelope; delivery.state = 'awaiting-recipient'; delivery.storedAt = this.timestamp();
    this.changed();
    return { version: 1, outcome: 'stored', deliveryId };
  }

  recipientGrantEnvelopes(token, homeId) {
    const context = this.requireHome(token, homeId, 'control');
    return { version: 1, deliveries: Object.values(this.state.grantDeliveries)
      .filter(row => row.homeId === homeId && row.installationId === context.installation.id && row.state === 'awaiting-recipient' && Date.parse(row.expiresAt) > this.now())
      .map(row => ({ binding: this.deliveryBinding(row), envelope: clone(row.envelope) })) };
  }

  confirmGrantDelivery(token, homeId, deliveryId, confirmation) {
    const context = this.requireHome(token, homeId, 'control'), delivery = this.state.grantDeliveries[deliveryId];
    if (!delivery || delivery.homeId !== homeId || delivery.installationId !== context.installation.id) fail(404, 'delivery-not-found', 'Household grant delivery not found.');
    if (!confirmation || Object.keys(confirmation).sort().join('|') !== ['lampBootSession', 'outcome', 'responseRequestId'].sort().join('|') ||
        confirmation.outcome !== 'verified' || !TRANSACTION_ID.test(confirmation.lampBootSession || '') || !TRANSACTION_ID.test(confirmation.responseRequestId || '')) {
      fail(400, 'invalid-delivery-confirmation', 'The verified lamp readback is invalid.');
    }
    if (delivery.state === 'delivered') return { version: 1, outcome: 'verified', deliveryId };
    if (Date.parse(delivery.expiresAt) <= this.now()) { delivery.state = 'expired'; delivery.envelope = null; this.changed(); fail(410, 'delivery-expired', 'This household grant delivery expired.'); }
    if (delivery.state !== 'awaiting-recipient') fail(409, 'delivery-state', 'This household grant is not waiting for the invited phone.');
    delivery.state = 'delivered'; delivery.deliveredAt = this.timestamp(); delivery.confirmation = clone(confirmation); delivery.envelope = null;
    this.changed();
    return { version: 1, outcome: 'verified', deliveryId };
  }

  homeView(token, homeId) {
    const context = this.requireHome(token, homeId);
    const memberships = Object.values(this.state.memberships).filter(row => row.homeId === homeId);
    const people = memberships.map(row => {
      const account = this.state.accounts[row.accountId];
      return { id: account.id, displayName: account.displayName, role: row.role, status: row.status,
        phones: Object.values(this.state.grants).filter(grant => grant.membershipId === row.id).map(grant => {
          const phone = this.state.installations[grant.installationId];
          return { id: phone.id, displayName: phone.displayName, status: grant.status, isThisPhone: phone.id === context.installation.id };
        }) };
    });
    const invitations = Object.values(this.state.invitations).filter(row => row.homeId === homeId && row.state === 'issued')
      .map(row => ({ id: row.id, displayName: row.recipientName, role: row.role, status: row.state, expiresAt: row.expiresAt }));
    const devices = Object.values(this.state.devices).filter(row => row.homeId === homeId).map(row => clone(row));
    const groups = Object.values(this.state.groups).filter(row => row.homeId === homeId).map(row => clone(row));
    return { version: 1, home: clone(context.home), viewer: { accountId: context.account.id, installationId: context.installation.id,
      role: context.membership.role, canManagePeople: context.grant.permissions.includes('people') }, people, invitations, devices, groups };
  }

  command(token, homeId, request) {
    const context = this.requireHome(token, homeId, 'control');
    if (!OPAQUE_ID.test(request?.requestId || '')) fail(400, 'invalid-request', 'Invalid command request.');
    const canonical = JSON.stringify({ homeId, installationId: context.installation.id, deviceId: request.deviceId, action: request.action, value: request.value });
    const requestDigest = digest(canonical), previous = this.state.commandReceipts[request.requestId];
    if (previous) {
      if (previous.requestDigest !== requestDigest) fail(409, 'request-conflict', 'This request ID was already used for different content.');
      return clone(previous);
    }
    const device = this.state.devices[request.deviceId];
    if (!device || device.homeId !== homeId) fail(404, 'wrong-home-target', 'The requested device is not in this Home.');
    if (!device.online) fail(503, 'target-unavailable', `${device.name} is offline. No change was queued.`);
    if (device.authorizationRevision !== context.home.authorizationRevision) fail(409, 'authorization-pending', `${device.name} still needs the access update.`);
    if (request.action === 'effect') {
      if (!device.catalog.some(effect => effect.id === request.value)) fail(400, 'effect-unavailable', 'That effect is not available on this device.');
      device.state.mode = request.value;
    } else if (request.action === 'power' && typeof request.value === 'boolean') device.state.power = request.value;
    else if (request.action === 'brightness' && Number.isInteger(request.value) && request.value >= 1 && request.value <= 255) device.state.brightness = request.value;
    else fail(400, 'command-unsupported', 'This command is not supported.');
    device.state.revision++;
    const receipt = { version: 1, requestId: request.requestId, requestDigest, homeId, installationId: context.installation.id,
      deviceId: device.id, outcome: 'applied', executed: true, recordedAt: this.timestamp(), state: clone(device.state) };
    this.state.commandReceipts[request.requestId] = receipt;
    this.changed();
    return clone(receipt);
  }

  commandReceipt(token, homeId, requestId) {
    this.requireHome(token, homeId, 'control');
    const receipt = this.state.commandReceipts[requestId];
    if (!receipt || receipt.homeId !== homeId) fail(404, 'receipt-not-found', 'No saved result was found for that command.');
    return clone(receipt);
  }

  revokeInstallation(token, homeId, installationId) {
    const context = this.requireHome(token, homeId, 'people');
    const grants = Object.values(this.state.grants).filter(row => row.homeId === homeId && row.installationId === installationId && row.status === 'active');
    if (!grants.length) fail(404, 'installation-not-found', 'That phone does not have access.');
    if (grants.some(grant => this.state.memberships[grant.membershipId]?.role === 'owner')) {
      const otherOwnerPhone = Object.values(this.state.grants).some(grant => grant.homeId === homeId && grant.installationId !== installationId &&
        grant.status === 'active' && this.state.memberships[grant.membershipId]?.role === 'owner');
      if (!otherOwnerPhone) fail(400, 'owner-phone-protected', 'The last owner phone needs the separate owner-recovery flow.');
    }
    for (const grant of grants) grant.status = 'revoked';
    context.home.authorizationRevision++;
    for (const grant of Object.values(this.state.grants)) if (grant.homeId === homeId && grant.status === 'active') grant.authorizationRevision = context.home.authorizationRevision;
    for (const device of Object.values(this.state.devices)) if (device.homeId === homeId && device.online) device.authorizationRevision = context.home.authorizationRevision;
    for (const session of Object.values(this.state.sessions)) if (session.installationId === installationId) session.revokedAt = this.timestamp();
    for (const delivery of Object.values(this.state.grantDeliveries)) if (delivery.homeId === homeId && delivery.installationId === installationId && delivery.state !== 'delivered') { delivery.state = 'revoked'; delivery.envelope = null; }
    this.changed();
    return { version: 1, outcome: 'applied', installationId };
  }

  revokeMembership(token, homeId, accountId) {
    const context = this.requireHome(token, homeId, 'people'), membership = this.membership(homeId, accountId);
    if (!membership || membership.role === 'owner') fail(400, 'membership-not-removable', 'That membership cannot be removed.');
    membership.status = 'revoked'; membership.changedAt = this.timestamp();
    const installationIds = [];
    for (const grant of Object.values(this.state.grants)) if (grant.membershipId === membership.id && grant.status === 'active') {
      grant.status = 'revoked'; installationIds.push(grant.installationId);
    }
    context.home.authorizationRevision++;
    for (const grant of Object.values(this.state.grants)) if (grant.homeId === homeId && grant.status === 'active') grant.authorizationRevision = context.home.authorizationRevision;
    for (const device of Object.values(this.state.devices)) if (device.homeId === homeId && device.online) device.authorizationRevision = context.home.authorizationRevision;
    for (const session of Object.values(this.state.sessions)) if (installationIds.includes(session.installationId)) session.revokedAt = this.timestamp();
    for (const delivery of Object.values(this.state.grantDeliveries)) if (delivery.homeId === homeId && installationIds.includes(delivery.installationId) && delivery.state !== 'delivered') { delivery.state = 'revoked'; delivery.envelope = null; }
    this.changed();
    return { version: 1, outcome: 'applied', membershipId: membership.id, installationIds };
  }
}

export function newDevelopmentState() { return emptyState(); }
