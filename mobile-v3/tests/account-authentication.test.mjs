import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { HouseholdDevelopmentService, ServiceError } from '../dev-service/home-service.mjs';
import { AuthError, DevelopmentPasswordHasher } from '../dev-service/account-auth.mjs';

const installation = suffix => ({ id: '5'.repeat(31) + suffix, credentialKeyId: '6'.repeat(31) + suffix,
  credentialGeneration: 1, publicKeyThumbprint: suffix.repeat(64), displayName: suffix === '1' ? "Morgan's iPhone" : `Phone ${suffix}` });
const hasher = { hash: async value => `test$${createHash('sha256').update(value).digest('hex')}`,
  verify: async (value, saved) => saved === `test$${createHash('sha256').update(value).digest('hex')}` };

function serviceAt(extra = {}) {
  let counter = 0;
  const randomBytes = size => {
    const source = createHash('sha256').update(String(++counter)).digest();
    return Buffer.concat(Array.from({ length: Math.ceil(size / source.length) }, () => source)).subarray(0, size);
  };
  return new HouseholdDevelopmentService({ randomBytes, passwordHasher: hasher, exposeDevelopmentCodes: true, ...extra });
}

async function register(service, suffix = '1', email = 'morgan@example.com', password = 'a useful long passphrase') {
  const started = await service.beginRegistration({ email, password, displayName: 'Morgan', installation: installation(suffix) });
  return service.verifyRegistration({ challengeId: started.challengeId, code: started.developmentCode });
}

test('verified registration creates one account and installation but no implicit Home', async () => {
  const service = serviceAt();
  const started = await service.beginRegistration({ email: ' Morgan@Example.com ', password: 'a useful long passphrase', displayName: 'Morgan', installation: installation('1') });
  const serialized = JSON.stringify(service.snapshot());
  assert.equal(serialized.includes('a useful long passphrase'), false);
  assert.equal(serialized.includes(started.developmentCode), false);
  const created = service.verifyRegistration({ challengeId: started.challengeId, code: started.developmentCode });
  assert.deepEqual(service.snapshot().authChallenges[started.challengeId].payload, {});
  assert.equal(service.snapshot().authChallenges[started.challengeId].codeDigest, '');
  assert.equal(service.sessionView(created.sessionToken).homes.length, 0);

  const first = service.createHome(created.sessionToken, { name: 'Primary home' });
  const second = service.createHome(created.sessionToken, { name: 'Cabin' });
  assert.deepEqual(service.sessionView(created.sessionToken).homes.map(row => row.name), ['Primary home', 'Cabin']);
  assert.notEqual(first.homeId, second.homeId);

  const anotherPhone = await service.passwordLogin({ email: 'morgan@example.com', password: 'a useful long passphrase', installation: installation('2') });
  assert.equal(anotherPhone.account.id, created.account.id);
  assert.deepEqual(service.sessionView(anotherPhone.sessionToken).homes.map(row => row.id), [first.homeId, second.homeId]);
  assert.equal(service.homeView(anotherPhone.sessionToken, first.homeId).viewer.role, 'owner');
  assert.equal(Object.keys(service.snapshot().homes).length, 2, 'signing in on another phone must not create another Home');

  service.revokeInstallation(created.sessionToken, first.homeId, installation('2').id);
  const reenrolled = await service.passwordLogin({ email: 'morgan@example.com', password: 'a useful long passphrase', installation: installation('2') });
  assert.deepEqual(service.sessionView(reenrolled.sessionToken).homes.map(row => row.id), [second.homeId], 'a revoked per-Home phone grant must not be recreated by login');
});

test('password policy is length-based, accepts passphrases, and rejects common secrets', async () => {
  const service = serviceAt();
  await assert.rejects(service.beginRegistration({ email: 'morgan@example.com', password: 'Short1!', displayName: 'Morgan', installation: installation('1') }),
    error => error instanceof AuthError && error.code === 'password-policy');
  await assert.rejects(service.beginRegistration({ email: 'morgan@example.com', password: '123456789012345', displayName: 'Morgan', installation: installation('1') }),
    error => error.code === 'password-common');
  const hasher = new DevelopmentPasswordHasher();
  const saved = await hasher.hash('correct horse battery staple');
  assert.equal(await hasher.verify('correct horse battery staple', saved), true);
  assert.equal(await hasher.verify('wrong horse battery staple', saved), false);
});

test('registration and password-reset discovery stay generic, reset revokes sessions, and codes are bounded', async () => {
  const service = serviceAt(), first = await register(service);
  const duplicate = await service.beginRegistration({ email: 'morgan@example.com', password: 'another useful passphrase', displayName: 'Other', installation: installation('2') });
  assert.equal(duplicate.message, 'If this address can be registered, a verification message has been sent.');
  assert.throws(() => service.verifyRegistration({ challengeId: duplicate.challengeId, code: duplicate.developmentCode }), error => error.code === 'account-exists');

  await assert.rejects(service.passwordLogin({ email: 'missing@example.com', password: 'wrong password here', installation: installation('2') }),
    error => error.code === 'login-invalid' && error.message === 'The email or password was not accepted.');
  await assert.rejects(service.passwordLogin({ email: 'morgan@example.com', password: 'wrong password here', installation: installation('2') }),
    error => error.code === 'login-invalid' && error.message === 'The email or password was not accepted.');

  const unknown = await service.beginPasswordReset({ email: 'missing@example.com' });
  const reset = await service.beginPasswordReset({ email: 'morgan@example.com' });
  assert.equal(unknown.message, reset.message);
  await service.completePasswordReset({ challengeId: reset.challengeId, code: reset.developmentCode, password: 'the replacement passphrase' });
  assert.throws(() => service.sessionView(first.sessionToken), error => error instanceof ServiceError && error.code === 'session-invalid');
  await assert.rejects(service.passwordLogin({ email: 'morgan@example.com', password: 'a useful long passphrase', installation: installation('2') }), error => error.code === 'login-invalid');
  const reopened = await service.passwordLogin({ email: 'morgan@example.com', password: 'the replacement passphrase', installation: installation('2') });
  assert.equal(reopened.account.id, first.account.id);
});

test('provider subjects are stable identities and matching email never silently links accounts', async () => {
  const assertions = {
    googleMorgan: { provider: 'google', subject: 'google-subject-1', email: 'morgan@example.com', emailVerified: true, displayName: 'Morgan' },
    appleMorgan: { provider: 'apple', subject: 'apple-subject-1', email: 'morgan@example.com', emailVerified: true, displayName: 'Morgan' },
    googleChanged: { provider: 'google', subject: 'google-subject-1', email: 'new-address@example.com', emailVerified: true, displayName: 'Morgan' }
  };
  const service = serviceAt({ verifyProvider: async (provider, authorization) => {
    const value = assertions[authorization];
    if (!value || value.provider !== provider) throw new AuthError(401, 'provider-invalid', 'Provider rejected.');
    return value;
  } });
  const password = await register(service);
  await assert.rejects(service.providerLogin({ provider: 'google', authorization: 'googleMorgan', installation: installation('2') }),
    error => error.code === 'account-link-required');
  assert.deepEqual(await service.linkProvider(password.sessionToken, { provider: 'google', authorization: 'googleMorgan' }),
    { version: 1, provider: 'google', linked: true });
  const linked = await service.providerLogin({ provider: 'google', authorization: 'googleChanged', installation: installation('2') });
  assert.equal(linked.account.id, password.account.id);
  await assert.rejects(service.providerLogin({ provider: 'apple', authorization: 'appleMorgan', installation: installation('3') }),
    error => error.code === 'account-link-required');
});

test('sign out revokes the server session', async () => {
  const service = serviceAt(), created = await register(service);
  assert.deepEqual(service.logout(created.sessionToken), { version: 1, signedOut: true });
  assert.throws(() => service.sessionView(created.sessionToken), error => error.code === 'session-invalid');
});

test('registration cannot claim verification when the mail provider is absent', async () => {
  const service = serviceAt({ exposeDevelopmentCodes: false });
  await assert.rejects(service.beginRegistration({ email: 'morgan@example.com', password: 'a useful long passphrase',
    displayName: 'Morgan', installation: installation('1') }), error => error.code === 'mail-unavailable');
  assert.equal(Object.keys(service.snapshot().authChallenges).length, 0);

  const delivered = [];
  const configured = serviceAt({ exposeDevelopmentCodes: false, deliverAuthMessage: async message => { delivered.push(message); } });
  const result = await configured.beginRegistration({ email: 'morgan@example.com', password: 'a useful long passphrase',
    displayName: 'Morgan', installation: installation('1') });
  assert.equal(result.developmentCode, undefined);
  assert.equal(delivered.length, 1); assert.equal(delivered[0].email, 'morgan@example.com'); assert.match(delivered[0].code, /^\d{8}$/);
});

test('a verified email can migrate a legacy development account without duplicating its Homes', async () => {
  const service = serviceAt();
  const legacy = service.signIn({ email: 'legacy@example.com', displayName: 'Legacy owner', installation: installation('1') });
  const oldHomeId = service.sessionView(legacy.sessionToken).homes[0].id;
  const started = await service.beginRegistration({ email: 'legacy@example.com', password: 'a new migration passphrase',
    displayName: 'Legacy owner', installation: installation('2') });
  const migrated = service.verifyRegistration({ challengeId: started.challengeId, code: started.developmentCode });
  assert.equal(migrated.account.id, legacy.account.id);
  assert.deepEqual(service.sessionView(migrated.sessionToken).homes.map(row => row.id), [oldHomeId]);
  assert.equal(Object.keys(service.snapshot().accounts).length, 1);
});
