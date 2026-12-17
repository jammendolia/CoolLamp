import { createHash, randomBytes as systemRandomBytes } from 'node:crypto';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEVICE_ID = /^(?!0{12}$)[a-f0-9]{12}$/;
const OPAQUE_ID = /^(?!0{32}$)[a-f0-9]{32}$/;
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

function emptyState() {
  return {
    version: 1, accounts: {}, installations: {}, sessions: {}, homes: {}, memberships: {},
    grants: {}, invitations: {}, devices: {}, groups: {}, commandReceipts: {}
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

export class HouseholdDevelopmentService {
  constructor({ state = emptyState(), now = () => Date.now(), randomBytes = systemRandomBytes, onChange = () => {} } = {}) {
    if (state?.version !== 1) throw Error('Unsupported development Home database.');
    this.state = clone(state);
    this.now = now;
    this.randomBytes = randomBytes;
    this.onChange = onChange;
  }

  id() {
    let value;
    do value = this.randomBytes(16).toString('hex'); while (!OPAQUE_ID.test(value));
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

  createFirstHome(account, installation) {
    const home = { id: this.id(), name: 'Primary home', revision: 1, authorizationRevision: 1, createdAt: this.timestamp() };
    const membership = { id: this.id(), homeId: home.id, accountId: account.id, role: 'owner', status: 'active', changedAt: this.timestamp() };
    const grant = { id: this.id(), homeId: home.id, membershipId: membership.id, installationId: installation.id,
      permissions: ['control', 'organize', 'automations', 'people', 'device-care', 'integrations'], status: 'active', authorizationRevision: 1 };
    Object.assign(this.state.homes, { [home.id]: home });
    Object.assign(this.state.memberships, { [membership.id]: membership });
    Object.assign(this.state.grants, { [grant.id]: grant });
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
      homes: Object.values(this.state.homes).filter(home => this.membership(home.id, account.id)).map(home => ({ id: home.id, name: home.name })),
      pendingInvitations: this.pendingInvitations(account.email) };
  }

  pendingInvitations(email) {
    return Object.values(this.state.invitations).filter(row => row.recipientEmail === email && row.state === 'issued' && Date.parse(row.expiresAt) > this.now())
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
      role: 'member', permissions: ['control', 'automations'], state: 'issued', issuedAt: this.timestamp(), expiresAt: this.timestamp(7 * 86400000), consumedAt: null };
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
    if (Date.parse(invitation.expiresAt) <= this.now()) { invitation.state = 'expired'; this.changed(); fail(410, 'invitation-expired', 'This invitation has expired. Ask the owner to send a new one.'); }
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
      return { deviceId: device.id, outcome: device.online ? 'applied' : 'unavailable', appliedAuthorizationRevision: device.authorizationRevision };
    });
    this.changed();
    return { version: 1, outcome: 'applied', homeId: home.id, membershipId: membership.id, grantId: grant.id, targetPropagation };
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
      fail(400, 'owner-phone-protected', 'Owner phone removal needs the separate owner-recovery flow.');
    }
    for (const grant of grants) grant.status = 'revoked';
    context.home.authorizationRevision++;
    for (const grant of Object.values(this.state.grants)) if (grant.homeId === homeId && grant.status === 'active') grant.authorizationRevision = context.home.authorizationRevision;
    for (const device of Object.values(this.state.devices)) if (device.homeId === homeId && device.online) device.authorizationRevision = context.home.authorizationRevision;
    for (const session of Object.values(this.state.sessions)) if (session.installationId === installationId) session.revokedAt = this.timestamp();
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
    this.changed();
    return { version: 1, outcome: 'applied', membershipId: membership.id, installationIds };
  }
}

export function newDevelopmentState() { return emptyState(); }
