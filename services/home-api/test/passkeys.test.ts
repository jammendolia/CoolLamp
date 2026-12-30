import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { passkeySettings } from '../src/config.js';
import { schema } from '../src/db.js';
import { digest } from '../src/model.js';
import { createServer } from '../src/server.js';
import { device, signPhone } from './phone.js';
import { cluster, runtimePool } from './postgres.js';

const rpID = 'login.example.org';
const origin = `https://${rpID}`;
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest();

function authenticator() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const coseKey = isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')],
  ]));
  const id = randomBytes(32);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(id.byteLength);
  const fields = { id: id.toString('base64url'), rawId: id.toString('base64url'), type: 'public-key', clientExtensionResults: {} };
  const clientData = (type: string, challenge: string, at = origin) => Buffer.from(JSON.stringify({ type, challenge, origin: at }));
  const authData = (flags: number, count = 0) => {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(count);
    return Buffer.concat([sha256(rpID), Buffer.of(flags), counter]);
  };
  return {
    register(challenge: string) {
      const attestation = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, never>>([
        ['fmt', 'none'], ['attStmt', new Map<string, never>()], ['authData', Buffer.concat([authData(0x45), Buffer.alloc(16), length, id, coseKey])],
      ]));
      return { ...fields, response: { attestationObject: Buffer.from(attestation).toString('base64url'),
        clientDataJSON: clientData('webauthn.create', challenge).toString('base64url') } };
    },
    authenticate(challenge: string, accountId: string, count: number, at = origin, userVerified = true) {
      const data = clientData('webauthn.get', challenge, at);
      const binary = authData(userVerified ? 0x05 : 0x01, count);
      return { ...fields, response: { clientDataJSON: data.toString('base64url'), authenticatorData: binary.toString('base64url'),
        userHandle: Buffer.from(accountId).toString('base64url'),
        signature: sign('sha256', Buffer.concat([binary, sha256(data)]), privateKey).toString('base64url') } };
    },
  };
}

test('passkeys are opt-in and only accept an exact HTTPS relying party', () => {
  assert.equal(passkeySettings({}), undefined);
  assert.throws(() => passkeySettings({ COOLLAMP_PASSKEY_RP_ID: rpID }));
  assert.throws(() => passkeySettings({ COOLLAMP_PASSKEY_RP_ID: rpID, COOLLAMP_PASSKEY_ORIGIN: origin + '/elsewhere' }));
  assert.deepEqual(passkeySettings({ COOLLAMP_PASSKEY_RP_ID: rpID, COOLLAMP_PASSKEY_ORIGIN: origin }), { rpID, origin });
});

test('passkey login verifies the exact account and requires existing phone trust or email approval', async (t) => {
  const fixture = await cluster();
  let runtime: Awaited<ReturnType<typeof runtimePool>>;
  let api: Awaited<ReturnType<typeof createServer>>;
  t.after(async () => { await api?.close(); await runtime?.end(); await fixture.close(); });
  await schema(fixture.pool, true);
  runtime = await runtimePool(fixture);
  const inbox = new Map<string, string>();
  api = await createServer(runtime, randomBytes(32), { passkeys: { rpID, origin },
    mail: { async send(message) { inbox.set(message.challengeId, message.code); } } });
  const root = '/v1/auth/passkeys';
  const header = (token: string) => ({ authorization: 'Bearer ' + token });
  async function post(url: string, payload: object, status = 200, token = '') {
    const response = await api.inject({ method: 'POST', url, headers: header(token), payload });
    assert.equal(response.statusCode, status, url);
    return response.json();
  }
  async function signed(installation: ReturnType<typeof device>, purpose: string, subject: string) {
    const { nonce } = await post('/v1/auth/phone/challenge', { installation, purpose, subject });
    return { installation, proof: { nonce, ...signPhone(installation, nonce) } };
  }
  async function code(challengeId: string) {
    for (let i = 0; i < 120 && !inbox.has(challengeId); i++) await delay(50);
    const value = inbox.get(challengeId);
    assert.match(value ?? '', /^\d{8}$/);
    return value;
  }

  assert.deepEqual((await api.inject({ method: 'GET', url: root })).json(), { enabled: true });
  await post(root + '/register/options', {}, 401);
  const ownerPhone = device(), email = 'owner-passkey@example.org';
  const registration = await post('/v1/auth/register/start', { email, displayName: 'Test Owner',
    password: 'a useful long passphrase', installation: ownerPhone });
  const owner = await post('/v1/auth/register/verify', { challengeId: registration.challengeId,
    code: await code(registration.challengeId), ...(await signed(ownerPhone, 'registration', registration.challengeId)) });
  const passkey = authenticator();
  const setup = await post(root + '/register/options', {}, 200, owner.sessionToken);
  assert.equal(setup.options.rp.id, rpID);
  assert.deepEqual(setup.options.excludeCredentials, []);
  await post(root + '/register/verify', { challengeId: setup.challengeId, response: passkey.register(setup.options.challenge) }, 200, owner.sessionToken);
  await post(root + '/register/options', {}, 409, owner.sessionToken);

  await t.test('password and passkey refresh only the original session’s recent-auth window', async () => {
    const bearer = owner.sessionToken;
    const age = () => fixture.pool.query(
      `UPDATE sessions SET issued_at=now()-interval '20 minutes',reauthenticated_at=NULL
       WHERE digest=$1`, [digest(bearer)],
    );
    await age();
    const readSession = async () => {
      const response = await api.inject({ method: 'GET', url: '/v1/session', headers: header(bearer) });
      assert.equal(response.statusCode, 200);
      return response.json();
    };
    const sessionId = (await readSession()).sessions.find(({ current }: { current: boolean }) => current).id;
    const snapshot = async () => (await fixture.pool.query(
      'SELECT issued_at,expires_at,reauthenticated_at FROM sessions WHERE public_id=$1', [sessionId],
    )).rows[0];
    const initial = await snapshot();
    const createHome = (status: number) => post('/v1/homes', {
      requestId: randomBytes(16).toString('hex'), name: 'Reauthenticated test Home',
    }, status, bearer);
    assert.equal((await createHome(403)).code, 'sign-in-required');

    const passwordRoute = '/v1/auth/reauth/password';
    const password = 'a useful long passphrase';
    const passwordProof = async () => signed(ownerPhone, 'reauth-password', sessionId);
    assert.equal((await post(passwordRoute, { password: 'not the password', ...(await passwordProof()) }, 403, bearer)).code,
      'reauth-password-invalid');
    assert.equal((await snapshot()).reauthenticated_at, null);
    const credentials = { password, ...(await passwordProof()) };
    assert.deepEqual(await post(passwordRoute, credentials, 200, bearer), { version: 1, reauthenticated: true });
    await post(passwordRoute, credentials, 403, bearer);
    await createHome(200);
    const passwordRefresh = await snapshot();
    assert.ok(passwordRefresh.reauthenticated_at);
    assert.deepEqual(passwordRefresh.issued_at, initial.issued_at);
    assert.deepEqual(passwordRefresh.expires_at, initial.expires_at);

    await age();
    const another = await post('/v1/auth/login/password', { email, password, ...(await signed(ownerPhone, 'login', email)) });
    const options = await post(root + '/reauth/options', {}, 200, bearer);
    assert.equal(options.options.rpId, rpID);
    assert.equal(options.options.userVerification, 'required');
    const valid = passkey.authenticate(options.options.challenge, owner.account.id, 0);
    assert.deepEqual(options.options.allowCredentials.map(({ id }: { id: string }) => id), [valid.id]);
    const recheck = (challengeId: string, response: object, token: string, status: number) =>
      signed(ownerPhone, 'passkey', challengeId).then(fields => post(root + '/reauth/verify', {
        challengeId, response, ...fields,
      }, status, token));
    await recheck(options.challengeId, valid, another.sessionToken, 403);
    await recheck(options.challengeId, passkey.authenticate(options.options.challenge, owner.account.id, 0, origin, false),
      bearer, 403);
    await recheck(options.challengeId, valid, bearer, 403);
    assert.equal((await snapshot()).reauthenticated_at, null);
    const again = await post(root + '/reauth/options', {}, 200, bearer);
    assert.deepEqual(await recheck(again.challengeId, passkey.authenticate(again.options.challenge, owner.account.id, 0),
      bearer, 200), { version: 1, reauthenticated: true });
    assert.ok((await snapshot()).reauthenticated_at);
    assert.deepEqual((await snapshot()).expires_at, initial.expires_at);
    assert.equal((await readSession()).sessions.find(({ current }: { current: boolean }) => current).id, sessionId);
    await createHome(200);
  });

  await fixture.pool.query("UPDATE sessions SET last_seen=now()-interval '8 days' WHERE digest=$1", [digest(owner.sessionToken)]);
  assert.equal((await api.inject({ method: 'GET', url: '/v1/session', headers: header(owner.sessionToken) })).statusCode, 401);
  const first = await post(root + '/login/options', { installation: ownerPhone });
  assert.equal(first.options.rpId, rpID);
  assert.equal(first.options.userVerification, 'required');
  const submit = async (request: typeof first, phone: ReturnType<typeof device>, response: object, status = 200) =>
    post(root + '/login/verify', { challengeId: request.challengeId, response, ...(await signed(phone, 'passkey', request.challengeId)) }, status);
  const firstAssertion = passkey.authenticate(first.options.challenge, owner.account.id, 1);
  const signedIn = await submit(first, ownerPhone, firstAssertion);
  assert.equal(signedIn.account.id, owner.account.id);
  assert.equal(signedIn.installationId, ownerPhone.id);
  assert.equal((await api.inject({ method: 'GET', url: '/v1/session', headers: header(signedIn.sessionToken) })).statusCode, 200);
  await submit(first, ownerPhone, firstAssertion, 401);

  const wrongOrigin = await post(root + '/login/options', { installation: ownerPhone });
  await submit(wrongOrigin, ownerPhone, passkey.authenticate(wrongOrigin.options.challenge, owner.account.id, 2, 'https://other.example.org'), 401);
  await submit(wrongOrigin, ownerPhone, passkey.authenticate(wrongOrigin.options.challenge, owner.account.id, 2), 401);
  const missingVerification = await post(root + '/login/options', { installation: ownerPhone });
  await submit(missingVerification, ownerPhone, passkey.authenticate(missingVerification.options.challenge, owner.account.id, 2, origin, false), 401);

  const newPhone = device();
  const newLogin = await post(root + '/login/options', { installation: newPhone });
  const approval = await submit(newLogin, newPhone, passkey.authenticate(newLogin.options.challenge, owner.account.id, 2));
  assert.equal(approval.approvalRequired, true);
  assert.equal(approval.sessionToken, undefined);
  const approved = await post('/v1/auth/phone/approve', { challengeId: approval.challengeId, code: await code(approval.challengeId),
    ...(await signed(newPhone, 'enrollment', approval.challengeId)) });
  assert.equal(approved.account.id, owner.account.id);
  assert.equal(approved.installationId, newPhone.id);

  const reset = await post('/v1/auth/password-reset/start', { email });
  const password = 'a different useful passphrase';
  await post('/v1/auth/password-reset/complete', { challengeId: reset.challengeId, code: await code(reset.challengeId), password });
  const afterReset = await post(root + '/login/options', { installation: ownerPhone });
  await submit(afterReset, ownerPhone, passkey.authenticate(afterReset.options.challenge, owner.account.id, 3), 401);
  const passwordLogin = await post('/v1/auth/login/password', { email, password, ...(await signed(ownerPhone, 'login', email)) });
  assert.equal(passwordLogin.account.id, owner.account.id);
});
