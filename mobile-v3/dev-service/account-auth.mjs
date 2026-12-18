import { createHash, createHmac, randomBytes as systemRandomBytes, scrypt as systemScrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PROVIDERS = new Set(['apple', 'google', 'facebook']);
const COMMON_PASSWORDS = new Set(['password', 'password123', '123456789012345', 'qwertyuiopasdfg', 'letmeinletmein']);
const encoder = new TextEncoder();
const scrypt = promisify(systemScrypt);

const digest = value => createHash('sha256').update(value).digest('hex');
const clone = value => structuredClone(value);
const genericRegistration = 'If this address can be registered, a verification message has been sent.';
const genericReset = 'If this address has a password account, reset instructions have been sent.';

export class AuthError extends Error {
  constructor(status, code, message) { super(message); Object.assign(this, { status, code }); }
}

const fail = (status, code, message) => { throw new AuthError(status, code, message); };

export function normalizeAccountEmail(value) {
  const result = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!EMAIL.test(result) || encoder.encode(result).length > 254) fail(400, 'invalid-email', 'Enter a valid email address.');
  return result;
}

export function validateAccountPassword(value) {
  const length = typeof value === 'string' ? [...value].length : 0;
  if (length < 15 || length > 128) fail(400, 'password-policy', 'Use a password of at least 15 characters.');
  if (COMMON_PASSWORDS.has(value.toLowerCase())) fail(400, 'password-common', 'Choose a less common password.');
  return value;
}

export class DevelopmentPasswordHasher {
  constructor({ randomBytes = systemRandomBytes, cost = 16384, parallelization = 5 } = {}) { Object.assign(this, { randomBytes, cost, parallelization }); }
  async hash(password) {
    validateAccountPassword(password);
    const salt = this.randomBytes(16), derived = await scrypt(password, salt, 32, { N: this.cost, r: 8, p: this.parallelization, maxmem: 64 * 1024 * 1024 });
    return `scrypt$${this.cost}$8$${this.parallelization}$${salt.toString('base64url')}$${Buffer.from(derived).toString('base64url')}`;
  }
  async verify(password, record) {
    try {
      const [algorithm, rawCost, rawR, rawP, salt, expected] = String(record).split('$');
      if (algorithm !== 'scrypt' || !/^\d+$/.test(rawCost) || rawR !== '8' || !/^\d+$/.test(rawP) || Number(rawP) < 1 || Number(rawP) > 10) return false;
      const target = Buffer.from(expected, 'base64url');
      if (target.length !== 32) return false;
      const actual = Buffer.from(await scrypt(password, Buffer.from(salt, 'base64url'), 32,
        { N: Number(rawCost), r: 8, p: Number(rawP), maxmem: 64 * 1024 * 1024 }));
      return timingSafeEqual(actual, target);
    } catch { return false; }
  }
}

export class AccountAuth {
  constructor({ state, now = () => Date.now(), randomBytes = systemRandomBytes, passwordHasher = new DevelopmentPasswordHasher({ randomBytes }),
    verifyProvider = async () => fail(503, 'provider-unavailable', 'That sign-in provider is not configured.'), exposeDevelopmentCodes = false,
    deliverAuthMessage, challengeSecret, authorizeInstallation = () => {}, changed = () => {}, id, timestamp, validateInstallation } = {}) {
    Object.assign(this, { state, now, randomBytes, passwordHasher, verifyProvider, exposeDevelopmentCodes, changed, id, timestamp, validateInstallation });
    this.deliverAuthMessage = deliverAuthMessage || (exposeDevelopmentCodes ? async () => {} : async () => fail(503, 'mail-unavailable', 'Account email delivery is not configured.'));
    this.authorizeInstallation = authorizeInstallation;
    state.authIdentities ||= {}; state.authChallenges ||= {}; state.authRateLimits ||= {};
    this.challengeSecret = challengeSecret ? Buffer.from(challengeSecret) : randomBytes(32);
    if (this.challengeSecret.length < 32) throw Error('The account challenge secret must contain at least 32 bytes.');
  }

  accountByEmail(email) { return Object.values(this.state.accounts).find(row => row.email === email); }
  passwordIdentity(accountId) { return Object.values(this.state.authIdentities).find(row => row.accountId === accountId && row.provider === 'password' && row.status === 'active'); }
  identities(accountId) { return Object.values(this.state.authIdentities).filter(row => row.accountId === accountId && row.status === 'active'); }
  providerIdentity(provider, subject) { return Object.values(this.state.authIdentities).find(row => row.provider === provider && row.subject === subject && row.status === 'active'); }
  async providerAssertion(provider, authorization) {
    const assertion = await this.verifyProvider(provider, authorization);
    if (!assertion || assertion.provider !== provider || typeof assertion.subject !== 'string' || !assertion.subject ||
        encoder.encode(assertion.subject).length > 512 || /[\u0000-\u001f\u007f]/.test(assertion.subject) || assertion.emailVerified !== true) {
      fail(401, 'provider-invalid', 'The sign-in provider could not verify this account.');
    }
    return assertion;
  }
  codeDigest(id, code) { return createHmac('sha256', this.challengeSecret).update(`${id}:${code}`).digest('hex'); }

  code() {
    const ceiling = Math.floor(0x100000000 / 100000000) * 100000000;
    let value; do value = this.randomBytes(4).readUInt32BE(0); while (value >= ceiling);
    return String(value % 100000000).padStart(8, '0');
  }

  rate(email, action, success = false) {
    const key = digest(`${action}:${email}`), current = this.state.authRateLimits[key], windowMs = 15 * 60 * 1000;
    if (success) { delete this.state.authRateLimits[key]; return; }
    const row = !current || this.now() - current.startedAt >= windowMs ? { startedAt: this.now(), attempts: 0 } : current;
    if (++row.attempts > 10) fail(429, 'auth-rate-limited', 'Wait before trying again.');
    this.state.authRateLimits[key] = row;
  }

  async challenge({ purpose, email, payload, message }) {
    const id = this.id(), code = this.code();
    this.state.authChallenges[id] = { id, purpose, email, payload, codeDigest: this.codeDigest(id, code), attempts: 0,
      expiresAt: this.timestamp(10 * 60 * 1000), usedAt: null, createdAt: this.timestamp() };
    this.changed();
    try { await this.deliverAuthMessage({ version: 1, purpose, email, code, expiresAt: this.state.authChallenges[id].expiresAt }); }
    catch (error) {
      delete this.state.authChallenges[id]; this.changed();
      if (error instanceof AuthError) throw error;
      fail(503, 'mail-unavailable', 'Account email could not be sent.');
    }
    return { version: 1, challengeId: id, message, expiresAt: this.state.authChallenges[id].expiresAt,
      ...(this.exposeDevelopmentCodes ? { developmentCode: code } : {}) };
  }

  consume(challengeId, code, purpose) {
    const challenge = this.state.authChallenges[challengeId];
    if (!challenge || challenge.purpose !== purpose || challenge.usedAt || Date.parse(challenge.expiresAt) <= this.now()) {
      if (challenge && !challenge.usedAt) { challenge.usedAt = this.timestamp(); challenge.codeDigest = ''; challenge.payload = {}; this.changed(); }
      fail(400, 'challenge-invalid', 'That verification has expired. Start again.');
    }
    if (++challenge.attempts > 5) { challenge.usedAt = this.timestamp(); challenge.codeDigest = ''; challenge.payload = {}; this.changed(); fail(429, 'challenge-locked', 'Start again to receive a new verification.'); }
    const actual = Buffer.from(this.codeDigest(challenge.id, typeof code === 'string' ? code : ''), 'hex');
    const expected = Buffer.from(challenge.codeDigest, 'hex');
    if (!timingSafeEqual(actual, expected)) { this.changed(); fail(400, 'code-invalid', 'Enter the verification code from the latest email.'); }
    const consumed = { ...challenge, payload: clone(challenge.payload) };
    challenge.usedAt = this.timestamp(); challenge.codeDigest = ''; challenge.payload = {}; this.changed(); return consumed;
  }

  registerInstallation(account, raw) {
    const installation = this.validateInstallation(raw), saved = this.state.installations[installation.id];
    if (saved && (saved.accountId !== account.id || saved.publicKeyThumbprint !== installation.publicKeyThumbprint ||
        saved.credentialKeyId !== installation.credentialKeyId)) fail(409, 'installation-conflict', 'This phone is already registered to another account or key.');
    this.state.installations[installation.id] = { ...installation, accountId: account.id, status: 'active', changedAt: this.timestamp() };
    return this.state.installations[installation.id];
  }

  issueSession(account, installation) {
    const token = this.randomBytes(32).toString('hex');
    this.state.sessions[digest(token)] = { accountId: account.id, installationId: installation.id,
      createdAt: this.timestamp(), expiresAt: this.timestamp(30 * 86400000), revokedAt: null };
    this.changed();
    return { version: 1, sessionToken: token, account: clone(account), installationId: installation.id };
  }

  async beginRegistration({ email: rawEmail, password, displayName, installation }) {
    const email = normalizeAccountEmail(rawEmail); this.rate(email, 'register');
    const safeName = typeof displayName === 'string' ? displayName.trim() : '';
    if (!safeName || encoder.encode(safeName).length > 64 || /[\u0000-\u001f\u007f]/.test(safeName)) fail(400, 'invalid-name', 'Enter a valid name.');
    this.validateInstallation(installation); validateAccountPassword(password);
    const existing = this.accountByEmail(email), passwordHash = await this.passwordHasher.hash(password);
    const legacy = existing && this.identities(existing.id).length === 0;
    return this.challenge({ purpose: legacy ? 'legacy-registration' : existing ? 'registration-decoy' : 'registration', email,
      payload: existing && !legacy ? {} : { accountId: existing?.id || null, displayName: safeName, passwordHash, installation: clone(installation) }, message: genericRegistration });
  }

  verifyRegistration({ challengeId, code }) {
    const challenge = this.state.authChallenges[challengeId];
    if (challenge?.purpose === 'registration-decoy') { this.consume(challengeId, code, 'registration-decoy'); fail(409, 'account-exists', 'Sign in to the existing account for this email address.'); }
    const purpose = challenge?.purpose === 'legacy-registration' ? 'legacy-registration' : 'registration';
    const verified = this.consume(challengeId, code, purpose);
    let account = purpose === 'legacy-registration' ? this.state.accounts[verified.payload.accountId] : null;
    if (purpose === 'legacy-registration' && (!account || account.email !== verified.email || this.identities(account.id).length)) fail(409, 'account-exists', 'Sign in to the existing account for this email address.');
    if (!account) {
      if (this.accountByEmail(verified.email)) fail(409, 'account-exists', 'Sign in to the existing account for this email address.');
      account = { id: this.id(), email: verified.email, displayName: verified.payload.displayName, verified: true, createdAt: this.timestamp() };
      this.state.accounts[account.id] = account;
    }
    const identity = { id: this.id(), accountId: account.id, provider: 'password', subject: account.id,
      passwordHash: verified.payload.passwordHash, status: 'active', createdAt: this.timestamp(), changedAt: this.timestamp() };
    this.state.authIdentities[identity.id] = identity;
    const installation = this.registerInstallation(account, verified.payload.installation);
    this.authorizeInstallation(account, installation);
    this.rate(verified.email, 'register', true);
    return this.issueSession(account, installation);
  }

  async passwordLogin({ email: rawEmail, password, installation: rawInstallation }) {
    const email = normalizeAccountEmail(rawEmail); this.rate(email, 'login');
    const account = this.accountByEmail(email), identity = account ? this.passwordIdentity(account.id) : null;
    const supplied = typeof password === 'string' ? password : '';
    const valid = identity ? await this.passwordHasher.verify(supplied, identity.passwordHash) :
      (await this.passwordHasher.hash('CoolLamp invalid login padding value'), false);
    if (!account || !identity || !valid) { this.changed(); fail(401, 'login-invalid', 'The email or password was not accepted.'); }
    const installation = this.registerInstallation(account, rawInstallation); this.authorizeInstallation(account, installation); this.rate(email, 'login', true);
    return this.issueSession(account, installation);
  }

  async providerLogin({ provider, authorization, installation: rawInstallation }) {
    if (!PROVIDERS.has(provider)) fail(400, 'provider-invalid', 'Choose a supported sign-in provider.');
    const assertion = await this.providerAssertion(provider, authorization);
    const email = normalizeAccountEmail(assertion.email), linked = this.providerIdentity(provider, assertion.subject);
    let account = linked ? this.state.accounts[linked.accountId] : null;
    if (!account) {
      account = this.accountByEmail(email);
      if (account) fail(409, 'account-link-required', 'Sign in to the existing account before linking this provider.');
      const displayName = String(assertion.displayName || email.split('@')[0]).trim().slice(0, 64);
      if (!displayName || /[\u0000-\u001f\u007f]/.test(displayName)) fail(401, 'provider-invalid', 'The sign-in provider returned an invalid profile.');
      account = { id: this.id(), email, displayName, verified: true, createdAt: this.timestamp() };
      this.state.accounts[account.id] = account;
      const identity = { id: this.id(), accountId: account.id, provider, subject: assertion.subject,
        emailSnapshot: email, status: 'active', createdAt: this.timestamp(), changedAt: this.timestamp() };
      this.state.authIdentities[identity.id] = identity;
    }
    const installation = this.registerInstallation(account, rawInstallation);
    this.authorizeInstallation(account, installation);
    return this.issueSession(account, installation);
  }

  async linkProvider(identity, { provider, authorization }) {
    if (!PROVIDERS.has(provider)) fail(400, 'provider-invalid', 'Choose a supported sign-in provider.');
    const assertion = await this.providerAssertion(provider, authorization);
    const existing = this.providerIdentity(provider, assertion.subject);
    if (existing && existing.accountId !== identity.account.id) fail(409, 'provider-linked', 'That provider account is already linked elsewhere.');
    if (!existing) {
      const record = { id: this.id(), accountId: identity.account.id, provider, subject: assertion.subject,
        emailSnapshot: normalizeAccountEmail(assertion.email), status: 'active', createdAt: this.timestamp(), changedAt: this.timestamp() };
      this.state.authIdentities[record.id] = record; this.changed();
    }
    return { version: 1, provider, linked: true };
  }

  async beginPasswordReset({ email: rawEmail }) {
    const email = normalizeAccountEmail(rawEmail); this.rate(email, 'reset');
    const account = this.accountByEmail(email), identity = account ? this.passwordIdentity(account.id) : null;
    return this.challenge({ purpose: identity ? 'password-reset' : 'reset-decoy', email,
      payload: identity ? { accountId: account.id, identityId: identity.id } : {}, message: genericReset });
  }

  async completePasswordReset({ challengeId, code, password }) {
    validateAccountPassword(password);
    const challenge = this.state.authChallenges[challengeId];
    if (challenge?.purpose === 'reset-decoy') { this.consume(challengeId, code, 'reset-decoy'); return { version: 1, outcome: 'complete' }; }
    const verified = this.consume(challengeId, code, 'password-reset'), identity = this.state.authIdentities[verified.payload.identityId];
    if (!identity || identity.accountId !== verified.payload.accountId || identity.status !== 'active') fail(400, 'challenge-invalid', 'That reset is no longer valid.');
    identity.passwordHash = await this.passwordHasher.hash(password); identity.changedAt = this.timestamp();
    for (const session of Object.values(this.state.sessions)) if (session.accountId === identity.accountId && !session.revokedAt) session.revokedAt = this.timestamp();
    this.rate(verified.email, 'reset', true); this.changed();
    return { version: 1, outcome: 'complete' };
  }

  logout(session) {
    session.revokedAt ||= this.timestamp(); this.changed(); return { version: 1, signedOut: true };
  }
}
