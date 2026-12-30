import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, createECDH } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { cluster, runtimePool } from './postgres.js';
import { schema } from '../src/db.js';
import { createServer } from '../src/server.js';
import { digest, id } from '../src/model.js';

import { device, signPhone } from './phone.js';
const password = 'a useful long passphrase';
const signup = (email: string) => ({ email, displayName: 'Test owner', password, installation: device() });
const tokenHeader = (token: string) => ({ authorization: 'Bearer ' + token });

test('Home API with an isolated PostgreSQL cluster', async (t) => {
  const instance = await cluster();
  const db = instance.pool,
    key = randomBytes(32);
  let runtime: Awaited<ReturnType<typeof runtimePool>>;
  t.after(async () => {
    await runtime?.end();
    await instance.close();
  });
  await schema(db, true);
  runtime = await runtimePool(instance);
  assert.deepEqual(
    (
      await runtime.query(
        `SELECT has_schema_privilege('public','CREATE') AS ddl,
      has_table_privilege('home_receipts','UPDATE,DELETE') AS rewrite,
      has_table_privilege('audit_events','UPDATE,DELETE') AS audit,
      has_table_privilege('schema_versions','UPDATE,DELETE') AS history`,
      )
    ).rows[0],
    { ddl: false, rewrite: false, audit: false, history: false },
  );
  const inbox = new Map<string, string>();
  let deferred = '';
  async function code(challengeId: string) {
    for (let i = 0; i < 100 && !inbox.has(challengeId); i++) await delay(50);
    const value = inbox.get(challengeId);
    assert.match(value ?? '', /^\d{8}$/);
    return value!;
  }
  const api = await createServer(runtime, key, {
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
  const phones = new Map<string, ReturnType<typeof device>>();
  async function signed(installation: ReturnType<typeof device>, purpose: string, subject: string) {
    const { nonce } = await post('/v1/auth/phone/challenge', { installation, purpose, subject });
    return { installation, proof: { nonce, ...signPhone(installation, nonce) } };
  }
  const start = async (input: ReturnType<typeof signup>) => {
    const res = await post('/v1/auth/register/start', input);
    assert.equal(res.developmentCode, undefined);
    assert.equal(res.code, undefined);
    phones.set(res.challengeId, input.installation);
    return res.challengeId as string;
  };
  const registration = async (challengeId: string, value: string) => ({
    challengeId,
    code: value,
    ...(await signed(phones.get(challengeId)!, 'registration', challengeId)),
  });
  const complete = async (challengeId: string, value: string, status = 200) =>
    post('/v1/auth/register/verify', await registration(challengeId, value), status);
  const login = async (input: ReturnType<typeof signup>, status = 200) => {
    const { email, password, installation } = input;
    const response = await post(
      '/v1/auth/login/password',
      { email, password, ...(await signed(installation, 'login', email)) },
      status,
    );
    if (!response.approvalRequired) return response;
    assert.equal(response.sessionToken, undefined);
    const { challengeId } = response;
    return post('/v1/auth/phone/approve', {
      challengeId,
      code: await code(challengeId),
      ...(await signed(installation, 'enrollment', challengeId)),
    });
  };
  const get = async (token: string, url = '/v1/session', status = 200) => {
    const res = await api.inject({ url, headers: tokenHeader(token) });
    assert.equal(res.statusCode, status, url);
    return res.json();
  };

  await t.test('missing adapters fail closed', async () => {
    const bare = await createServer(runtime, key);
    try {
      for (const url of [
        '/v1/auth/register/start',
        '/v1/auth/password-reset/start',
        '/v1/auth/login/provider',
      ]) {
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
      ids.map(async (challengeId, i) =>
        api.inject({
          method: 'POST',
          url: '/v1/auth/register/verify',
          payload: await registration(challengeId, codes[i]!),
        }),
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
    assert.equal(
      (await db.query("SELECT * FROM identities WHERE password_hash LIKE '$argon2id$%'")).rowCount,
      1,
    );
    assert.equal(
      JSON.stringify((await db.query('SELECT * FROM sessions')).rows).includes(winner.sessionToken),
      false,
    );
  });

  await t.test(
    'the preview client creates two Homes, joins once, and loses only revoked access',
    async () => {
      const { HouseholdServiceClient } = await import(
        pathToFileURL(resolve('../../mobile-v3/src/household-service.js')).href
      );
      async function client(address: string) {
        const installation = device();
        let token = '';
        const c = new HouseholdServiceClient({
          baseUrl,
          protectedApi: true,
          identity: {
            ensure: async () => installation,
            sign: (nonce: string) => signPhone(installation, nonce),
          },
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
        db.query('UPDATE home_grants SET home_id=$1 WHERE installation_id=$2 AND home_id=$3', [
          b,
          member.session.installationId,
          a,
        ]),
        { code: '23503' },
      );
      await member.refresh(a);
      const lamp = { id: '123456abcdef', kind: 'lamp', style: 'helix', room: 'Office', name: 'Reading' };
      const deviceId = lamp.id,
        installationId = member.session.installationId;
      await assert.rejects(owner.migrateExisting({ devices: [{ ...lamp, password: 'never' }] }), {
        status: 400,
      });
      await assert.rejects(owner.migrateExisting({ devices: [lamp, lamp] }), { status: 409 });
      await assert.rejects(member.migrateExisting({ devices: [lamp] }), { status: 403 });
      await member.refresh(a);
      await owner.migrateExisting({ devices: [lamp] });
      await owner.migrateExisting({ devices: [lamp] });
      await assert.rejects(owner.migrateExisting({ devices: [{ ...lamp, name: 'Replaced' }] }), {
        status: 409,
      });
      assert.equal(owner.view.devices.length, 1);
      assert.deepEqual((await get(owner.token, '/v1/homes/' + b)).devices, []);
      await member.refresh(a);
      assert.deepEqual(member.view.devices, [{ ...lamp, online: false, grantPhone: null }]);
      const point = () => createECDH('prime256v1').generateKeys().toString('base64url');
      const publicKey = point();
      const key = {
        installationId,
        keyId: digest(Buffer.from(publicKey, 'base64url')).toString('hex').slice(0, 32),
        keyGeneration: 1,
        publicKey,
      };
      await assert.rejects(owner.registerEnvelopeRecipient(key), { status: 409 });
      await assert.rejects(owner.startLampGrant(deviceId, installationId), { status: 409 });
      await member.registerEnvelopeRecipient(key);
      await member.registerEnvelopeRecipient(key);
      await assert.rejects(member.registerEnvelopeRecipient({ ...key, publicKey: point() }), { status: 409 });
      await assert.rejects(member.startLampGrant(deviceId, installationId), { status: 403 });
      await member.refresh(a);
      const expired = await owner.startLampGrant(deviceId, installationId);
      await db.query("UPDATE lamp_deliveries SET expires_at=now()-interval '1 second' WHERE id=$1", [
        expired.deliveryId,
      ]);
      const [cleanup] = await owner.grantDeliveryWork();
      assert.equal(cleanup.state, 'remove');
      assert.equal(cleanup.removalReason, 'setup-expired');
      assert.deepEqual(await member.grantEnvelopes(), []);
      await assert.rejects(member.confirmLampRemoval(expired.deliveryId, cleanup.revokeId), { status: 403 });
      await member.refresh(a);
      await owner.confirmLampRemoval(expired.deliveryId, cleanup.revokeId);
      const { deliveryId } = await owner.startLampGrant(deviceId, installationId);
      await assert.rejects(owner.startLampGrant(deviceId, installationId), { status: 409 });
      const [job] = await owner.grantDeliveryWork();
      assert.deepEqual(job.recipient, key);
      assert.equal(job.binding.phone, cleanup.binding.phone);
      assert.notEqual(job.binding.lampRequestId, cleanup.binding.lampRequestId);
      assert.equal(job.binding.invitationId, invite.id);
      const envelope = {
        version: 1,
        algorithm: 'P256-HKDF-SHA256-A256GCM',
        keyId: key.keyId,
        keyGeneration: 1,
        nonce: randomBytes(12).toString('base64url'),
        ephemeralPublicKey: point(),
        ciphertext: randomBytes(240).toString('base64url'),
      };
      const upload = { binding: job.binding, envelope };
      await assert.rejects(owner.uploadGrantEnvelope(deliveryId, { ...upload, secret: 'never' }), {
        status: 400,
      });
      await assert.rejects(
        owner.uploadGrantEnvelope(deliveryId, { ...upload, binding: { ...job.binding, homeId: b } }),
        { status: 409 },
      );
      await owner.uploadGrantEnvelope(deliveryId, upload);
      await assert.rejects(owner.uploadGrantEnvelope(deliveryId, upload), { status: 409 });
      assert.deepEqual(await owner.grantEnvelopes(), []);
      assert.deepEqual(await member.grantEnvelopes(), [upload]);
      const verified = {
        outcome: 'verified',
        lampBootSession: '1234567812345678',
        responseRequestId: '1234567812345679',
      };
      await assert.rejects(owner.confirmGrantDelivery(deliveryId, verified), { status: 409 });
      await member.confirmGrantDelivery(deliveryId, verified);
      await assert.rejects(member.confirmGrantDelivery(deliveryId, verified), { status: 409 });
      await member.refresh(a);
      assert.equal(member.view.devices[0].grantPhone, job.binding.phone);
      assert.deepEqual(await member.grantEnvelopes(), []);
      // A second installation of the member account cannot read the first one's
      // grant. Removing only this phone cancels its in-flight delivery.
      const otherMember = signup('member@example.org');
      const otherSession = (await login(otherMember)).sessionToken;
      const otherId = otherMember.installation.id;
      const otherPoint = point();
      const otherKey = digest(Buffer.from(otherPoint, 'base64url')).toString('hex').slice(0, 32);
      await post(
        '/v1/installations/envelope-key',
        {
          installationId: otherId,
          keyId: otherKey,
          keyGeneration: 1,
          publicKey: otherPoint,
        },
        200,
        otherSession,
      );
      const path = '/v1/homes/' + a;
      assert.equal((await get(otherSession, path)).devices[0].grantPhone, null);
      const issued = await owner.startLampGrant(deviceId, otherId);
      const work = async () =>
        (await owner.grantDeliveryWork()).find(
          (item: { binding: { deliveryId: string } }) => item.binding.deliveryId === issued.deliveryId,
        );
      const inFlight = await work();
      await owner.uploadGrantEnvelope(issued.deliveryId, {
        binding: inFlight.binding,
        envelope: { ...envelope, keyId: otherKey },
      });
      assert.deepEqual(await member.grantEnvelopes(), []);
      assert.equal((await get(otherSession, path + '/grant-envelopes')).deliveries.length, 1);
      await owner.revokePhone(otherId);
      await get(otherSession, path + '/grant-envelopes', 403);
      await post(path + '/grant-deliveries/' + issued.deliveryId + '/confirm', verified, 403, otherSession);
      const cancelled = await work();
      assert.equal(cancelled.state, 'remove');
      await owner.confirmLampRemoval(issued.deliveryId, cancelled.revokeId);
      await member.refresh(a);
      assert.equal(member.view.devices[0].grantPhone, job.binding.phone);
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
      const removal = await owner.revokePerson(member.session.account.id);
      assert.equal(removal.targetPropagation[0].status, 'removal-pending');
      await assert.rejects(member.grantEnvelopes(), { status: 403 });
      const [pending] = await owner.grantDeliveryWork();
      assert.equal(pending.state, 'remove');
      assert.equal(pending.removalReason, 'access-revoked');
      await assert.rejects(owner.confirmLampRemoval(deliveryId, '1234567812345679'), { status: 409 });
      await owner.confirmLampRemoval(deliveryId, pending.revokeId);
      assert.deepEqual(await owner.grantDeliveryWork(), []);
      await assert.rejects(member.refresh(a), { status: 403 });
      await member.passwordLogin({ email: 'member@example.org', password });
      assert.deepEqual(member.session.homes, []);
      const prior = owner.token;
      await owner.signOut();
      await get(prior, '/v1/session', 401);
      assert.ok((await db.query("SELECT * FROM outbox WHERE topic='home-access'")).rowCount);
    },
  );

  await t.test('a day-old owner session can share a durable lamp only with the intended phone', async () => {
    const register = async (email: string) => {
      const challenge = await start(signup(email));
      return complete(challenge, await code(challenge));
    };
    const owner = await register('offer-owner@example.org');
    const member = await register('offer-member@example.org');
    const { homeId } = await post('/v1/homes', { name: 'Offer Home', requestId: id() }, 200, owner.sessionToken);
    const home = '/v1/homes/' + homeId;
    const { id: invitation } = await post(home + '/invitations', {
      recipientName: 'Member', recipientEmail: 'offer-member@example.org', requestId: id(),
    }, 200, owner.sessionToken);
    await post('/v1/invitations/' + invitation + '/accept', { requestId: id() }, 200, member.sessionToken);
    const otherApproved = await login(signup('offer-member@example.org'));
    const deviceId = '0123456789ab';
    const installationId = member.installationId;
    await post(home + '/migrate-existing', {
      devices: [{ id: deviceId, kind: 'lamp', name: 'Reading lamp', style: 'helix', room: '' }], requestId: id(),
    }, 200, owner.sessionToken);
    const point = () => createECDH('prime256v1').generateKeys().toString('base64url');
    const publicKey = point();
    const keyId = digest(Buffer.from(publicKey, 'base64url')).toString('hex').slice(0, 32);
    await post('/v1/installations/envelope-key', {
      installationId, keyId, keyGeneration: 1, publicKey,
    }, 200, member.sessionToken);
    const envelope = {
      version: 1,
      algorithm: 'P256-HKDF-SHA256-A256GCM',
      keyId,
      keyGeneration: 1,
      nonce: randomBytes(12).toString('base64url'),
      ephemeralPublicKey: point(),
      ciphertext: randomBytes(240).toString('base64url'),
    };
    const ownerSession = await db.query(
      `UPDATE sessions SET issued_at=now()-interval '1 day',last_seen=now()-interval '1 day' WHERE digest=$1`,
      [digest(owner.sessionToken)],
    );
    assert.equal(ownerSession.rowCount, 1);
    const gated = await post(home + '/invitations', {
      recipientName: 'Another member', recipientEmail: 'unrelated@example.org', requestId: id(),
    }, 403, owner.sessionToken);
    assert.equal(gated.code, 'sign-in-required');

    const deliveries = home + '/grant-deliveries';
    await post(deliveries, { deviceId, installationId, mode: 'durable', requestId: id() }, 403, member.sessionToken);
    const offers = (token = member.sessionToken) => get(token, home + '/grant-offers');
    const inboxForMember = () => get(member.sessionToken, home + '/grant-envelopes');
    const work = async () => (await get(owner.sessionToken, deliveries)).deliveries[0];
    const decision = (deliveryId: string, action: 'accept' | 'cancel', token: string, status = 200, requestId = id()) =>
      post(deliveries + '/' + deliveryId + '/' + action, { requestId }, status, token);
    const confirmation = {
      outcome: 'verified',
      lampBootSession: '1234567812345678',
      responseRequestId: '1234567812345679',
    };
    const prepare = async () => {
      const { deliveryId } = await post(deliveries, { deviceId, installationId, mode: 'durable', requestId: id() },
        200, owner.sessionToken);
      const { binding, state } = await work();
      assert.equal(state, 'ready');
      assert.equal(binding.expiresAt, null);
      await decision(deliveryId, 'accept', member.sessionToken, 409);
      await post(deliveries + '/' + deliveryId + '/envelope', {
        binding: { ...binding, expiresAt: new Date().toISOString() }, envelope,
      }, 409, owner.sessionToken);
      await post(deliveries + '/' + deliveryId + '/envelope', { binding, envelope }, 403, member.sessionToken);
      await post(deliveries + '/' + deliveryId + '/envelope', { binding, envelope }, 200, owner.sessionToken);
      return { deliveryId, binding };
    };

    const canceled = await prepare();
    assert.equal((await work()).state, 'held');
    assert.deepEqual(await offers(), {
      offers: [{ deliveryId: canceled.deliveryId, deviceId, lampName: 'Reading lamp', state: 'held' }],
    });
    assert.deepEqual(await offers(otherApproved.sessionToken), { offers: [] });
    await get(owner.sessionToken, home + '/grant-offers', 409);
    assert.deepEqual(await inboxForMember(), { deliveries: [] });
    await post(deliveries + '/' + canceled.deliveryId + '/confirm', confirmation, 409, member.sessionToken);
    await decision(canceled.deliveryId, 'accept', otherApproved.sessionToken, 409);
    await decision(canceled.deliveryId, 'cancel', member.sessionToken, 403);
    const cancelRequest = id();
    const result = await decision(canceled.deliveryId, 'cancel', owner.sessionToken, 200, cancelRequest);
    assert.deepEqual(result, { homeId, outcome: 'canceled' });
    assert.deepEqual(await decision(canceled.deliveryId, 'cancel', owner.sessionToken, 200, cancelRequest), result);
    assert.deepEqual(await decision(canceled.deliveryId, 'cancel', owner.sessionToken), result);
    await decision(canceled.deliveryId, 'accept', member.sessionToken, 409);
    assert.deepEqual(await offers(), { offers: [] });
    assert.deepEqual(await inboxForMember(), { deliveries: [] });
    const cleanup = await work();
    assert.equal(cleanup.state, 'remove');
    assert.equal(cleanup.removalReason, 'offer-canceled');
    await post(deliveries + '/' + canceled.deliveryId + '/removed', { requestId: cleanup.revokeId }, 403, member.sessionToken);
    await post(deliveries + '/' + canceled.deliveryId + '/removed', { requestId: cleanup.revokeId }, 200, owner.sessionToken);
    assert.equal((await get(member.sessionToken, home)).viewer.role, 'member');

    let accepted = await prepare();
    const race = async () => Promise.all([
      ['accept', member.sessionToken],
      ['cancel', owner.sessionToken],
    ].map(([action, token]) => api.inject({
      method: 'POST',
      url: deliveries + '/' + accepted.deliveryId + '/' + action,
      headers: tokenHeader(token!),
      payload: { requestId: id() },
    })));
    const [memberDecision, ownerDecision] = await race();
    assert.deepEqual([memberDecision!.statusCode, ownerDecision!.statusCode].sort(), [200, 409]);
    if (ownerDecision!.statusCode === 200) {
      const removal = await work();
      await post(deliveries + '/' + accepted.deliveryId + '/removed', { requestId: removal.revokeId }, 200, owner.sessionToken);
      accepted = await prepare();
      await decision(accepted.deliveryId, 'accept', member.sessionToken);
    }
    const acceptRequest = id();
    const acceptedResult = await decision(accepted.deliveryId, 'accept', member.sessionToken, 200, acceptRequest);
    assert.deepEqual(acceptedResult, { homeId, outcome: 'accepted' });
    assert.deepEqual(
      await post('/v1/requests/' + acceptRequest + '/resolve', {}, 200, member.sessionToken),
      { status: 'applied', result: acceptedResult },
    );
    await decision(accepted.deliveryId, 'cancel', owner.sessionToken, 409);
    assert.equal((await work()).state, 'sealed');
    assert.deepEqual(await inboxForMember(), { deliveries: [{ binding: accepted.binding, envelope }] });
    await post(deliveries + '/' + accepted.deliveryId + '/confirm', confirmation, 409, otherApproved.sessionToken);
    await post(deliveries + '/' + accepted.deliveryId + '/confirm', confirmation, 200, member.sessionToken);
    assert.deepEqual(await offers(), { offers: [] });
    assert.deepEqual(await inboxForMember(), { deliveries: [] });
    assert.equal((await work()).state, 'verified');
    assert.equal((await get(member.sessionToken, home)).devices[0].grantPhone, accepted.binding.phone);
  });

  await t.test('one scoped Home invite queues only approved lamps and reconciles future lamps and revocation', async () => {
    const register = async (address: string) => {
      const registration = await start(signup(address));
      return complete(registration, await code(registration));
    };
    const selectedEmail = 'scoped-selected@example.org';
    const allEmail = 'scoped-all@example.org';
    const owner = await register('scoped-owner@example.org');
    const selected = await register(selectedEmail);
    const all = await register(allEmail);
    const { homeId } = await post('/v1/homes', { name: 'Scoped Home', requestId: id() }, 200, owner.sessionToken);
    const { homeId: differentHome } = await post('/v1/homes', { name: 'Different Home', requestId: id() }, 200, owner.sessionToken);
    const path = '/v1/homes/' + homeId;
    const [first, second, excluded, future, foreign] = ['123456780001', '123456780002', '123456780003', '123456780004', '123456780005'] as const;
    const link = (home: string, ids: string[]) => post(home + '/migrate-existing', {
      devices: ids.map((deviceId) => ({ id: deviceId, kind: 'lamp', style: 'helix', name: 'Fixture lamp', room: '' })),
      requestId: id(),
    }, 200, owner.sessionToken);
    await link(path, [first, second, excluded]);
    await link('/v1/homes/' + differentHome, [foreign]);
    assert.equal((await get(owner.sessionToken)).features.scopedLampInvitations, true);

    const invited = { recipientName: 'Selected member', recipientEmail: selectedEmail, requestId: id() };
    const invalid = await post(path + '/invitations', {
      ...invited, lampAccess: { mode: 'selected', deviceIds: [foreign] },
    }, 409, owner.sessionToken);
    assert.equal(invalid.code, 'lamp-scope-changed');
    const scope = { mode: 'selected', deviceIds: [first, second] };
    const selection = await post(path + '/invitations', {
      ...invited, lampAccess: { mode: 'selected', deviceIds: [second, first] },
    }, 200, owner.sessionToken);
    assert.deepEqual(selection.lampAccess, scope);
    assert.deepEqual(await post(path + '/invitations', { ...invited, lampAccess: scope }, 200, owner.sessionToken), selection);
    assert.deepEqual((await get(selected.sessionToken)).pendingInvitations[0].lampAccess, scope);
    assert.deepEqual((await get(owner.sessionToken, path)).invitations[0].lampAccess, scope);

    const point = () => createECDH('prime256v1').generateKeys().toString('base64url');
    function recipientFor(installationId: string) {
      const publicKey = point();
      const keyId = digest(Buffer.from(publicKey, 'base64url')).toString('hex').slice(0, 32);
      return { installationId, keyId, keyGeneration: 1, publicKey };
    }
    const deliveries = path + '/grant-deliveries';
    const work = async (installation: string) => (await get(owner.sessionToken, deliveries)).deliveries
      .filter((entry: { binding: { installationId: string } }) => entry.binding.installationId === installation);
    const currentDeviceIds = (view: { devices: Array<{ id: string }> }) => view.devices.map((entry) => entry.id).sort();
    const jobDeviceIds = (jobs: Array<{ binding: { deviceId: string } }>) => jobs.map((entry) => entry.binding.deviceId).sort();
    const recipient = recipientFor(selected.installationId);
    assert.deepEqual(await work(selected.installationId), []);
    await post(path + '/invitations', { ...invited, lampAccess: scope, lampRecipient: recipient }, 400, owner.sessionToken);
    const acceptPath = '/v1/invitations/' + selection.id + '/accept';
    const acceptRequest = { requestId: id(), lampRecipient: recipient };
    await post(acceptPath, { ...acceptRequest, lampRecipient: { ...recipient, installationId: all.installationId } },
      409, selected.sessionToken);
    assert.equal((await get(selected.sessionToken)).pendingInvitations[0].id, selection.id);
    assert.deepEqual(await work(selected.installationId), []);
    const accepted = await post(acceptPath, acceptRequest, 200, selected.sessionToken);
    assert.deepEqual(accepted.lampAccess, scope);
    assert.deepEqual(await post(acceptPath, acceptRequest, 200, selected.sessionToken), accepted);
    const selectedView = await get(selected.sessionToken, path);
    assert.deepEqual(selectedView.viewer.lampAccess, scope);
    assert.deepEqual(currentDeviceIds(selectedView), [first, second]);
    assert.equal(selectedView.devices[0].grantPhone, null);
    assert.deepEqual((await get(owner.sessionToken, path)).people.find((person: { id: string }) => person.id === selected.account.id).lampAccess, scope);
    assert.deepEqual(jobDeviceIds(await work(selected.installationId)), [first, second]);
    const job = (await work(selected.installationId))[0];
    assert.equal(job.automatic, true);
    assert.equal(job.state, 'ready');
    assert.equal(job.binding.expiresAt, null);
    await post(deliveries, { deviceId: excluded, installationId: selected.installationId, mode: 'durable', requestId: id() },
      409, owner.sessionToken);

    const confirmation = { outcome: 'verified', lampBootSession: '1234567812345678', responseRequestId: '1234567812345679' };
    await post(deliveries + '/' + job.binding.deliveryId + '/confirm', confirmation, 409, selected.sessionToken);
    const envelope = { version: 1, algorithm: 'P256-HKDF-SHA256-A256GCM', keyId: recipient.keyId, keyGeneration: 1,
      nonce: randomBytes(12).toString('base64url'), ephemeralPublicKey: point(), ciphertext: randomBytes(240).toString('base64url') };
    await post(deliveries + '/' + job.binding.deliveryId + '/envelope', { binding: job.binding, envelope }, 200, owner.sessionToken);
    assert.equal((await get(selected.sessionToken, path + '/grant-offers')).offers[0].state, 'accepted');
    assert.deepEqual((await get(selected.sessionToken, path + '/grant-envelopes')).deliveries, [{ binding: job.binding, envelope }]);
    await post(deliveries + '/' + job.binding.deliveryId + '/confirm', confirmation, 200, selected.sessionToken);
    const confirmed = (await get(selected.sessionToken, path)).devices.find((entry: { id: string }) => entry.id === job.binding.deviceId);
    assert.equal(confirmed.grantPhone, job.binding.phone);

    const allScope = { mode: 'all' };
    const allInvite = await post(path + '/invitations', {
      recipientName: 'All member', recipientEmail: allEmail, requestId: id(), lampAccess: allScope,
    }, 200, owner.sessionToken);
    await post('/v1/invitations/' + allInvite.id + '/accept', { requestId: id() }, 200, all.sessionToken);
    assert.deepEqual(await work(all.installationId), []);
    await post('/v1/installations/envelope-key', recipientFor(all.installationId), 200, all.sessionToken);
    assert.deepEqual(jobDeviceIds(await work(all.installationId)), [first, second, excluded]);
    await link(path, [future]);
    assert.deepEqual(jobDeviceIds(await work(all.installationId)), [first, second, excluded, future]);
    assert.deepEqual(jobDeviceIds(await work(selected.installationId)), [first, second]);
    const allView = await get(all.sessionToken, path);
    assert.deepEqual(allView.viewer.lampAccess, allScope);
    assert.deepEqual(currentDeviceIds(allView), [first, second, excluded, future]);

    await post(path + '/installations/' + all.installationId + '/revoke', { requestId: id() }, 200, owner.sessionToken);
    await get(all.sessionToken, path + '/grant-envelopes', 403);
    const cleanup = (await work(all.installationId))[0];
    assert.equal(cleanup.state, 'remove');
    await post(deliveries + '/' + cleanup.binding.deliveryId + '/removed', { requestId: cleanup.revokeId }, 200, owner.sessionToken);
    assert.equal((await work(all.installationId)).length, 3);
    assert.equal((await work(selected.installationId)).length, 2);
  });

  await t.test('login proof is scoped, expires and can only be used once', async () => {
    const data = signup('proof@example.org');
    const initial = await start(data);
    const first = await complete(initial, await code(initial));
    const path = '/v1/auth/login/password';
    const make = async () => ({
      email: data.email,
      password,
      ...(await signed(data.installation, 'login', data.email)),
    });
    await post(path, { email: data.email, password, installation: data.installation }, 400);
    const invalid = await make();
    invalid.proof.signature = signPhone(device(), invalid.proof.nonce).signature;
    await post(path, invalid, 403);
    const expired = await make();
    await db.query('UPDATE phone_challenges SET expires_at=now() WHERE nonce=$1', [expired.proof.nonce]);
    await post(path, expired, 403);
    const request = await make();
    await post(path, { ...request, email: 'other@example.org' }, 403);
    await post(path, { ...request, installation: { ...request.installation, id: id() } }, 403);
    const successful = await post(path, request);
    await post(path, request, 403);
    await db.query('UPDATE installations SET verified_at=NULL WHERE id=$1', [data.installation.id]);
    const legacy = await post(path, await make());
    assert.equal(legacy.approvalRequired, true);
    assert.equal(legacy.sessionToken, undefined);
    const pending = await code(legacy.challengeId);
    const reset = await post('/v1/auth/password-reset/start', { email: data.email });
    await post('/v1/auth/password-reset/complete', {
      challengeId: reset.challengeId,
      code: await code(reset.challengeId),
      password: 'a replacement passphrase',
    });
    await post(
      '/v1/auth/phone/approve',
      {
        challengeId: legacy.challengeId,
        code: pending,
        ...(await signed(data.installation, 'enrollment', legacy.challengeId)),
      },
      400,
    );
    await get(first.sessionToken, '/v1/session', 401);
    await get(successful.sessionToken, '/v1/session', 401);
  });

  await t.test('mutual remote logout serializes and revalidates the waiting session', async () => {
    const data = signup('mutual@example.org');
    const registration = await start(data);
    const left = await complete(registration, await code(registration));
    const right = await login(data);
    const sessions = (await get(left.sessionToken)).sessions;
    const attempts = await Promise.all(
      sessions.map((s: { id: string; current: boolean }) =>
        api.inject({
          method: 'POST',
          url: '/v1/sessions/' + s.id + '/revoke',
          headers: tokenHeader(s.current ? right.sessionToken : left.sessionToken),
        }),
      ),
    );
    assert.deepEqual(attempts.map((r: { statusCode: number }) => r.statusCode).sort(), [200, 401]);
    assert.equal(
      (await db.query('SELECT 1 FROM sessions WHERE account_id=$1 AND revoked_at IS NULL', [left.account.id]))
        .rowCount,
      1,
    );
  });

  await t.test('session inventory, scoped remote termination, recent sign-in and idle expiry', async () => {
    const data = signup('sessions@example.org');
    const initial = await start(data);
    const first = await complete(initial, await code(initial));
    const next = await login({ ...data, installation: device() });
    const inventory = (await get(first.sessionToken)).sessions;
    assert.equal(inventory.length, 2);
    const target = inventory.find((s: { current: boolean }) => !s.current);
    const path = '/v1/sessions/' + target.id + '/revoke';
    const unrelated = signup('isolated@example.org');
    const another = await start(unrelated);
    const outsider = await complete(another, await code(another));
    await post(path, {}, 200, outsider.sessionToken);
    await get(next.sessionToken);
    await post(path, {}, 200, first.sessionToken);
    await post(path, {}, 200, first.sessionToken);
    await get(next.sessionToken, '/v1/session', 401);
    assert.equal((await get(first.sessionToken)).sessions.length, 1);
    await db.query("UPDATE sessions SET issued_at=now()-interval '16 minutes' WHERE installation_id=$1", [
      first.installationId,
    ]);
    await post('/v1/homes', { requestId: id(), name: 'Now' }, 403, first.sessionToken);
    await get(first.sessionToken);
    await db.query("UPDATE sessions SET last_seen=now()-interval '8 days' WHERE installation_id=$1", [
      first.installationId,
    ]);
    await get(first.sessionToken, '/v1/session', 401);
  });

  await t.test(
    'Home receipts survive restart and serialize changes, cancellation and acceptance',
    async () => {
      const account = async (mail: string) => {
        const challengeId = await start(signup(mail));
        return (await complete(challengeId, await code(challengeId))).sessionToken as string;
      };
      const owner = await account('receipt@example.org'),
        guest = await account('guest@example.org');
      const requestId = id();
      const payload = { name: 'Primary', requestId };
      const create = () => post('/v1/homes', payload, 200, owner);
      const [first, second] = await Promise.all([create(), create()]);
      const h = first.homeId;
      assert.deepEqual(first, second);
      assert.equal((await get(owner)).homes.length, 1);
      assert.equal(
        (await db.query("SELECT id FROM audit_events WHERE home_id=$1 AND event='home.created'", [h]))
          .rowCount,
        1,
      );
      await post('/v1/homes', { ...payload, name: 'Different' }, 409, owner);
      const resolvePath = (key: string) => '/v1/requests/' + key + '/resolve';
      const reopened = await createServer(runtime, key);
      try {
        const response = await reopened.inject({
          method: 'POST',
          url: resolvePath(requestId),
          headers: tokenHeader(owner),
        });
        assert.deepEqual(response.json(), { status: 'applied', result: first });
      } finally {
        await reopened.close();
      }
      assert.equal((await post(resolvePath(requestId), {}, 200, guest)).status, 'not-applied');
      const unused = id();
      assert.equal((await post(resolvePath(unused), {}, 200, owner)).status, 'not-applied');
      await post('/v1/homes', { ...payload, requestId: unused }, 409, owner);
      const base = '/v1/homes/' + h + '/invitations';
      const invitation = { recipientEmail: 'guest@example.org', recipientName: 'Guest', requestId: id() };
      const issue = (rid = id()) => post(base, { ...invitation, requestId: rid }, 200, owner);
      const cancel = (inv: string) => base + '/' + inv + '/cancel';
      const accept = (inv: string) => '/v1/invitations/' + inv + '/accept';
      const old = await issue(invitation.requestId);
      assert.deepEqual(await issue(invitation.requestId), old);
      assert.equal(old.expiresAt, null);
      const fresh = await issue();
      await post(accept(old.id), { requestId: id() }, 403, guest);
      const [pendingForOwner] = (await get(owner, '/v1/homes/' + h)).invitations;
      assert.equal(pendingForOwner.recipientHint, 'g…@example.org');
      assert.equal(pendingForOwner.expiresAt, null);
      const [pendingForMember] = (await get(guest)).pendingInvitations;
      assert.equal(pendingForMember.id, fresh.id);
      assert.equal(pendingForMember.expiresAt, null);
      await post(cancel(fresh.id), { requestId: id() }, 403, guest);
      const close = { requestId: id() };
      await post(cancel(fresh.id), close, 200, owner);
      await post(cancel(fresh.id), close, 200, owner);
      await post(accept(fresh.id), { requestId: id() }, 403, guest);
      const expired = await issue();
      await db.query("UPDATE invitations SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.id]);
      assert.deepEqual((await get(owner, '/v1/homes/' + h)).invitations, []);
      assert.deepEqual((await get(guest)).pendingInvitations, []);
      await post(cancel(expired.id), { requestId: id() }, 409, owner);
      await post(accept(expired.id), { requestId: id() }, 403, guest);
      const race = await issue();
      const replies = await Promise.all(
        [
          [cancel(race.id), owner],
          [accept(race.id), guest],
        ].map(([url, token]) =>
          api.inject({
            method: 'POST',
            url: url!,
            headers: tokenHeader(token!),
            payload: { requestId: id() },
          }),
        ),
      );
      assert.equal(replies.filter((r) => r.statusCode === 200).length, 1);
      assert.ok([403, 409].includes(replies.find((r) => r.statusCode !== 200)!.statusCode));
      if (replies[0]!.statusCode === 200)
        await post(accept((await issue()).id), { requestId: id() }, 200, guest);
      const member = await get(guest);
      const revoke = '/v1/homes/' + h + '/people/' + member.account.id + '/revoke';
      const remove = { requestId: id() };
      const before = (await get(owner, '/v1/homes/' + h)).home.authorizationRevision;
      await post(revoke, remove, 200, owner);
      await post(revoke, remove, 200, owner);
      assert.equal((await get(owner, '/v1/homes/' + h)).home.authorizationRevision, before + 1);
      assert.equal(
        (await db.query("SELECT id FROM outbox WHERE home_id=$1 AND topic='home-access'", [h])).rowCount,
        2,
      );
      await get(guest, '/v1/homes/' + h, 403);
      const aged = await issue();
      await db.query(
        "UPDATE audit_events SET at=now()-interval '8 days' WHERE event='invitation.issued' AND target_id=$1",
        [aged.id],
      );
      const [stillPending] = (await get(guest)).pendingInvitations;
      assert.equal(stillPending.id, aged.id);
      await post(accept(aged.id), { requestId: id() }, 200, guest);
      assert.deepEqual((await get(guest)).pendingInvitations, []);
    },
  );

  await t.test('five bad attempts and expiry invalidate codes', async () => {
    const data = signup('attempts@example.org');
    const [locked, expired] = await Promise.all([start(data), start(data)]);
    const valid = await code(locked);
    const timedOut = await code(expired);
    await db.query("UPDATE challenges SET expires_at=now()-interval '1 minute' WHERE id=$1", [expired]);
    for (let i = 0; i < 5; i++) await complete(locked, valid === '12345678' ? '00000000' : '12345678', 400);
    await complete(locked, valid, 400);
    await complete(expired, timedOut, 400);
    assert.equal(
      (await db.query('SELECT pending FROM challenges WHERE id=$1', [locked])).rows[0].pending,
      null,
    );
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
    const requests = [
      reset,
      { ...reset, challengeId: other.challengeId, code: await code(other.challengeId) },
    ];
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
    const prove = () => signed(input.installation, 'provider', input.provider);
    await post(path, { ...input, ...(await prove()) }, 409);
    const a = await post(path, { ...input, ...(await prove()), authorization: 'p@example.org' });
    const b = await post(path, { ...input, ...(await prove()), authorization: 'changed@example.org' });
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
    const restarted = await createServer(runtime, key);
    try {
      assert.equal(
        (await restarted.inject({ url: '/v1/session', headers: tokenHeader(active.sessionToken) }))
          .statusCode,
        401,
      );
      const limited = await restarted.inject({
        url: '/v1/auth/login/password',
        method: 'POST',
        payload: {
          email: bad.email,
          password: bad.password,
          ...(await signed(bad.installation, 'login', bad.email)),
        },
      });
      assert.equal(limited.statusCode, 429);
    } finally {
      await restarted.close();
    }
  });
});
