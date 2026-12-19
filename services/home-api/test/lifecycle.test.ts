import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { cluster } from './postgres.js';
import { schema } from '../src/db.js';
import { createServer } from '../src/server.js';
import { id } from '../src/model.js';

const device = () => ({
  id: id(),
  credentialKeyId: id(),
  publicKeyThumbprint: id() + id(),
  credentialGeneration: 1,
  displayName: 'Test phone',
});
const password = 'a useful long passphrase';
const signup = (email: string) => ({ email, displayName: 'Test owner', password, installation: device() });
const tokenHeader = (token: string) => ({ authorization: 'Bearer ' + token });

test('Home API with an isolated PostgreSQL cluster', async (t) => {
  const instance = await cluster();
  const db = instance.pool,
    key = randomBytes(32);
  t.after(() => instance.close());
  await schema(db, true);
  const inbox = new Map<string, string>();
  let deferred = '';
  async function code(challengeId: string) {
    for (let i = 0; i < 100 && !inbox.has(challengeId); i++) await delay(50);
    const value = inbox.get(challengeId);
    assert.match(value ?? '', /^\d{8}$/);
    return value!;
  }
  const api = await createServer(db, key, {
    mail: {
      async send(message) {
        if (message.email === 'defer@example.org' && !deferred) {
          deferred = message.code;
          throw Error('simulated delay');
        }
        inbox.set(message.challengeId, message.code);
      },
    },
    providers: {
      async verify(provider, authorization) {
        return {
          provider,
          subject: 'fixture',
          email: authorization,
          emailVerified: true,
          displayName: 'Test provider',
        };
      },
    },
  });
  const baseUrl = await api.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => api.close());
  const post = async (url: string, payload: object, expected = 200, token = '') => {
    const res = await api.inject({ method: 'POST', url, payload, headers: tokenHeader(token) });
    assert.equal(res.statusCode, expected, url + ' ' + (res.statusCode >= 400 ? res.body : res.statusCode));
    return res.json();
  };
  const start = async (input: ReturnType<typeof signup>) => {
    const res = await post('/v1/auth/register/start', input);
    assert.equal(res.developmentCode, undefined);
    assert.equal(res.code, undefined);
    return res.challengeId as string;
  };
  const complete = (challengeId: string, value: string, status = 200) =>
    post('/v1/auth/register/verify', { challengeId, code: value }, status);
  const login = (input: ReturnType<typeof signup>, status = 200) =>
    post(
      '/v1/auth/login/password',
      { email: input.email, password: input.password, installation: input.installation },
      status,
    );
  const get = async (token: string, url = '/v1/session', status = 200) => {
    const res = await api.inject({ url, headers: tokenHeader(token) });
    assert.equal(res.statusCode, status, url);
    return res.json();
  };

  await t.test('missing adapters fail closed', async () => {
    const bare = await createServer(db, key);
    try {
      for (const url of ['/v1/auth/register/start', '/v1/auth/password-reset/start', '/v1/auth/login/provider']) {
        const response = await bare.inject({ method: 'POST', url, payload: {} });
        assert.equal(response.statusCode, url.endsWith('provider') ? 400 : 503);
      }
      assert.equal(
        (
          await bare.inject({
            method: 'POST',
            url: '/v1/auth/login/provider',
            payload: { provider: 'google', authorization: 'fixture', installation: device() },
          })
        ).statusCode,
        503,
      );
    } finally {
      await bare.close();
    }
  });

  await t.test('two registrations race, one account wins, failed installation rolls back', async () => {
    const one = signup('One@example.com');
    const ids = await Promise.all([
      start(one),
      start({ ...one, email: 'one@example.com', installation: device() }),
    ]);
    const codes = await Promise.all(ids.map(code));
    const replies = await Promise.all(
      ids.map((challengeId, i) =>
        api.inject({ method: 'POST', url: '/v1/auth/register/verify', payload: { challengeId, code: codes[i] } }),
      ),
    );
    assert.deepEqual(replies.map((r) => r.statusCode).sort(), [200, 409]);
    const winner = replies.find((r) => r.statusCode === 200)!.json();
    assert.deepEqual((await get(winner.sessionToken)).homes, []);
    assert.equal((await db.query('SELECT * FROM accounts')).rowCount, 1);
    const duplicate = await start(one);
    await complete(duplicate, await code(duplicate), 409);
    const conflict = await start({
      ...signup('other@example.com'),
      installation: { ...device(), id: winner.installationId },
    });
    await complete(conflict, await code(conflict), 409);
    assert.equal((await db.query('SELECT * FROM accounts')).rowCount, 1);
    assert.equal((await db.query("SELECT * FROM identities WHERE password_hash LIKE '$argon2id$%'")).rowCount, 1);
    assert.equal(
      JSON.stringify((await db.query('SELECT * FROM sessions')).rows).includes(winner.sessionToken),
      false,
    );
  });

  await t.test('the preview client creates two Homes, joins once, and loses only revoked access', async () => {
    const { HouseholdServiceClient } = await import(
      pathToFileURL(resolve('../../mobile-v3/src/household-service.js')).href
    );
    async function client(address: string) {
      const installation = device();
      let token = '';
      const c = new HouseholdServiceClient({
        baseUrl,
        identity: { ensure: async () => installation },
        sessions: {
          read: async () => token,
          write: async (value: string) => {
            token = value;
          },
        },
      });
      const begun = await c.beginRegistration({ email: address, password, displayName: 'Preview' });
      await c.verifyRegistration(begun.challengeId, await code(begun.challengeId));
      return c;
    }
    const owner = await client('owner@example.org');
    const a = (await owner.createHome('Home')).homeId;
    const b = (await owner.createHome('Cabin')).homeId;
    await owner.selectHome(a);
    await assert.rejects(owner.revokePhone(owner.session.installationId), { status: 409 });
    const invite = await owner.invite('member@example.org', 'Lisa');
    const member = await client('member@example.org');
    assert.equal(member.session.pendingInvitations[0].id, invite.id);
    await assert.rejects(owner.accept(invite.id), { status: 403 });
    const joined = await Promise.allSettled([member.accept(invite.id), member.accept(invite.id)]);
    assert.equal(joined.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(member.view.viewer.role, 'member');
    await assert.rejects(member.accept(invite.id), { status: 403 });
    await assert.rejects(member.invite('x@example.org', 'X'), { status: 403 });
    await assert.rejects(member.selectHome(b), { status: 403 });
    await assert.rejects(
      db.query(
        'UPDATE home_grants SET home_id=$1 WHERE installation_id=$2 AND home_id=$3',
        [b, member.session.installationId, a],
      ),
      { code: '23503' },
    );
    const second = { ...signup('owner@example.org'), installation: device() };
    const other = await login(second);
    assert.deepEqual(
      (await get(other.sessionToken)).homes.map((h: { id: string }) => h.id),
      [a, b],
    );
    await owner.revokePhone(second.installation.id);
    await get(other.sessionToken, '/v1/homes/' + a, 403);
    await get(other.sessionToken, '/v1/homes/' + b);
    const again = await login(second);
    assert.deepEqual((await get(again.sessionToken)).homes, [{ id: b, name: 'Cabin' }]);
    await owner.revokePerson(member.session.account.id);
    await assert.rejects(member.refresh(a), { status: 403 });
    await member.passwordLogin({ email: 'member@example.org', password });
    assert.deepEqual(member.session.homes, []);
    const prior = owner.token;
    await owner.signOut();
    await get(prior, '/v1/session', 401);
    assert.ok((await db.query("SELECT * FROM outbox WHERE topic='home-access'")).rowCount);
  });

  await t.test('five bad attempts and expiry invalidate codes', async () => {
    const data = signup('attempts@example.org');
    const [locked, expired] = await Promise.all([start(data), start(data)]);
    const valid = await code(locked);
    const timedOut = await code(expired);
    await db.query("UPDATE challenges SET expires_at=now()-interval '1 minute' WHERE id=$1", [expired]);
    for (let i = 0; i < 5; i++) await complete(locked, valid === '12345678' ? '00000000' : '12345678', 400);
    await complete(locked, valid, 400);
    await complete(expired, timedOut, 400);
    assert.equal((await db.query('SELECT pending FROM challenges WHERE id=$1', [locked])).rows[0].pending, null);
  });

  await t.test('deferred mail can retry without blocking other signups or changing the code', async () => {
    const first = await start(signup('defer@example.org'));
    const next = await start(signup('later@example.org'));
    await code(next);
    assert.ok(deferred);
    assert.equal(inbox.has(first), false);
    await db.query('UPDATE outbox SET available_at=now() WHERE challenge_id=$1', [first]);
    assert.equal(await code(first), deferred);
  });

  await t.test('reset invalidates all sessions and the old password', async () => {
    const data = signup('reset@example.org');
    const initial = await start(data);
    const first = await complete(initial, await code(initial)),
      second = await login({ ...data, installation: device() });
    const { challengeId } = await post('/v1/auth/password-reset/start', { email: data.email });
    const other = await post('/v1/auth/password-reset/start', { email: data.email });
    const reset = { challengeId, code: await code(challengeId), password: 'a different new passphrase' };
    const path = '/v1/auth/password-reset/complete';
    const requests = [reset, { ...reset, challengeId: other.challengeId, code: await code(other.challengeId) }];
    const responses = await Promise.all(
      requests.map((payload) => api.inject({ method: 'POST', url: path, payload })),
    );
    assert.deepEqual(responses.map((r) => r.statusCode).sort(), [200, 400]);
    await post('/v1/auth/password-reset/complete', reset, 400);
    await get(first.sessionToken, '/v1/session', 401);
    await get(second.sessionToken, '/v1/session', 401);
    await login(data, 401);
    const loggedIn = await login({ ...data, password: reset.password });
    assert.equal(loggedIn.account.email, data.email);
  });

  await t.test('provider requires explicit linking and keys by subject', async () => {
    const initial = await start(signup('existing@example.org'));
    await complete(initial, await code(initial));
    const input = { provider: 'google', authorization: 'existing@example.org', installation: device() };
    const path = '/v1/auth/login/provider';
    await post(path, input, 409);
    const a = await post(path, { ...input, authorization: 'p@example.org' });
    const b = await post(path, { ...input, authorization: 'changed@example.org' });
    assert.equal(a.account.id, b.account.id);
  });

  await t.test('login attempt limits and session expiration survive an API restart', async () => {
    const data = signup('limited@example.org');
    const initial = await start(data);
    const active = await complete(initial, await code(initial));
    await db.query("UPDATE sessions SET expires_at=now()-interval '1 minute' WHERE installation_id=$1", [
      active.installationId,
    ]);
    const bad = { ...data, password: 'wrong' };
    for (let i = 0; i < 10; i++) await login(bad, 401);
    const restarted = await createServer(db, key);
    try {
      assert.equal(
        (await restarted.inject({ url: '/v1/session', headers: tokenHeader(active.sessionToken) })).statusCode,
        401,
      );
      const limited = await restarted.inject({
        url: '/v1/auth/login/password',
        method: 'POST',
        payload: { email: bad.email, password: bad.password, installation: bad.installation },
      });
      assert.equal(limited.statusCode, 429);
    } finally {
      await restarted.close();
    }
  });
});
