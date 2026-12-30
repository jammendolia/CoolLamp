import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { schema } from '../src/db.js';
import { digest, id } from '../src/model.js';
import { createServer } from '../src/server.js';
import { cluster, runtimePool } from './postgres.js';

async function phoneSession(db: Pool, accountId: string) {
  const installationId = id();
  const sessionToken = randomBytes(32).toString('hex');
  await db.query(
    `INSERT INTO installations(id,account_id,key_id,generation,thumbprint,display_name,verified_at)
     VALUES ($1,$2,$3,1,$4,'Test phone',now())`, [installationId, accountId, id(), id() + id()],
  );
  await db.query('INSERT INTO sessions(digest,installation_id,account_id,public_id) VALUES ($1,$2,$3,$4)',
    [digest(sessionToken), installationId, accountId, id()]);
  return { installationId, sessionToken };
}

async function account(db: Pool, label: string) {
  const accountId = id();
  const email = label + '@example.org';
  await db.query('INSERT INTO accounts(id,email,display_name) VALUES ($1,$2,$3)', [accountId, email, label]);
  return { accountId, email, ...await phoneSession(db, accountId) };
}

test('self-service deletion on the runtime role', async (t) => {
  const instance = await cluster();
  const db = instance.pool;
  t.after(() => instance.close());
  await schema(db, true);
  const runtime = await runtimePool(instance);
  const api = await createServer(runtime, randomBytes(32));
  t.after(async () => {
    await api.close();
    await runtime.end();
  });

  function request(method: 'GET' | 'POST', url: string, token?: string, body?: object) {
    const headers = token ? { authorization: 'Bearer ' + token } : {};
    return api.inject({ method, url, headers, ...(body ? { payload: body } : {}) });
  }
  const deletePath = '/v1/auth/account/delete';
  const remove = (token?: string, body = { confirm: true }) => request('POST', deletePath, token, body);
  const session = (token: string) => request('GET', '/v1/session', token);
  async function home(token: string, name: string) {
    const response = await request('POST', '/v1/homes', token, { name, requestId: id() });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().homeId as string;
  }
  async function invite(token: string, homeId: string, email: string) {
    const response = await request('POST', '/v1/homes/' + homeId + '/invitations', token,
      { recipientEmail: email, recipientName: 'Test person', requestId: id(), lampAccess: { mode: 'all' } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().id as string;
  }
  async function join(homeInvite: string, token: string) {
    const response = await request('POST', '/v1/invitations/' + homeInvite + '/accept', token, { requestId: id() });
    assert.equal(response.statusCode, 200, response.body);
  }

  await t.test('requires consent and recent sign-in and erases credentials and a sole owner’s cloud Home', async () => {
    const leaving = await account(db, 'leaving');
    const other = await account(db, 'independent');
    const otherPhone = await phoneSession(db, leaving.accountId);
    const emptyHome = await home(leaving.sessionToken, 'Empty Home');
    const unrelatedHome = await home(other.sessionToken, 'Independent Home');
    await db.query("INSERT INTO home_lamps VALUES ($1,'aaaaaa112234','Owned lamp','Room','helix')", [emptyHome]);
    const inventory = await request('POST', '/v1/homes/' + emptyHome + '/inventory', leaving.sessionToken, {
      baseRevision: 0,
      snapshot: { lamps: [{ id: 'aaaaaa112234', name: 'Owned lamp', room: 'Room', style: 'helix' }], groups: [] },
    });
    assert.equal(inventory.statusCode, 200, inventory.body);
    const leftInvite = await invite(leaving.sessionToken, emptyHome, other.email);
    const incomingInvite = await invite(other.sessionToken, unrelatedHome, leaving.email);
    await db.query(`INSERT INTO identities(provider,subject,account_id,password_hash)
      VALUES ('password',$1::text,$1::text,'unused-test-hash'),('apple','apple-test-subject',$1,NULL)`, [leaving.accountId]);
    await db.query(`INSERT INTO account_passkeys(credential_id,account_id,public_key,sign_count)
      VALUES ('testpasskey',$1,decode('01','hex'),0)`, [leaving.accountId]);
    const challengeId = id();
    await db.query(`INSERT INTO challenges(id,purpose,email,account_id) VALUES ($1,'reset',$2,$3)`,
      [challengeId, leaving.email, leaving.accountId]);
    await db.query(`INSERT INTO outbox(topic,challenge_id) VALUES ('auth-mail',$1)`, [challengeId]);
    await db.query(`INSERT INTO provider_registrations(id,provider,subject,installation)
      VALUES ($1,'apple','apple-test-subject','{}')`, [id()]);
    assert.equal((await session(leaving.sessionToken)).json().features.accountDeletion, true);
    assert.equal((await remove()).statusCode, 401);
    assert.equal((await remove(leaving.sessionToken, { confirm: false })).statusCode, 400);
    assert.equal((await request('POST', deletePath, leaving.sessionToken, { confirm: true, accountId: other.accountId })).statusCode, 400);
    await db.query("UPDATE sessions SET issued_at=now()-interval '16 minutes' WHERE digest=$1", [digest(leaving.sessionToken)]);
    const stale = await remove(leaving.sessionToken);
    assert.equal(stale.statusCode, 403);
    assert.equal(stale.json().code, 'sign-in-required');
    await db.query('UPDATE sessions SET reauthenticated_at=now() WHERE digest=$1', [digest(leaving.sessionToken)]);

    const attempts = await Promise.all([remove(leaving.sessionToken), remove(leaving.sessionToken)]);
    for (const response of attempts) {
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json(), { deleted: true, appleRevocation: 'manual-required' });
    }
    assert.equal((await session(leaving.sessionToken)).statusCode, 401);
    assert.equal((await session(otherPhone.sessionToken)).statusCode, 401);
    assert.equal((await remove(otherPhone.sessionToken)).statusCode, 401);
    assert.equal((await session(other.sessionToken)).statusCode, 200);
    assert.deepEqual((await session(other.sessionToken)).json().homes, [{ id: unrelatedHome, name: 'Independent Home' }]);
    for (const table of ['identities', 'installations', 'sessions', 'account_passkeys', 'challenges', 'home_receipts']) {
      assert.equal((await db.query('SELECT 1 FROM ' + table + ' WHERE account_id=$1', [leaving.accountId])).rowCount, 0);
    }
    assert.equal((await db.query('SELECT 1 FROM accounts WHERE id=$1', [leaving.accountId])).rowCount, 0);
    assert.equal((await db.query('SELECT 1 FROM homes WHERE id=$1', [emptyHome])).rowCount, 0);
    assert.equal((await db.query('SELECT 1 FROM home_lamps WHERE home_id=$1', [emptyHome])).rowCount, 0);
    assert.equal((await db.query('SELECT 1 FROM home_inventory WHERE home_id=$1', [emptyHome])).rowCount, 0);
    assert.equal((await db.query('SELECT 1 FROM outbox WHERE challenge_id=$1', [challengeId])).rowCount, 0);
    assert.equal((await db.query('SELECT 1 FROM invitations WHERE id IN ($1,$2)', [leftInvite, incomingInvite])).rowCount, 0);
    assert.equal((await db.query("SELECT 1 FROM provider_registrations WHERE subject='apple-test-subject'")).rowCount, 0);
    await assert.rejects(() => runtime.query('DELETE FROM accounts WHERE id=$1', [other.accountId]), { code: '42501' });
  });

  await t.test('protects the shared Home and waits for owner-confirmed removal of a member lamp credential', async () => {
    const owner = await account(db, 'owner');
    const member = await account(db, 'member');
    const other = await account(db, 'othermember');
    const homeId = await home(owner.sessionToken, 'Shared Home');
    const path = '/v1/homes/' + homeId;
    const share = await invite(owner.sessionToken, homeId, member.email);
    await join(share, member.sessionToken);
    const otherShare = await invite(owner.sessionToken, homeId, other.email);
    await join(otherShare, other.sessionToken);
    const fixtureLamp = 'aaaaaa112233';
    const deliveryId = id();
    const revokeId = id().slice(0, 16);
    await db.query(`INSERT INTO home_lamps VALUES ($1,$2,'Spare','Test room','helix')`, [homeId, fixtureLamp]);
    await db.query(`INSERT INTO lamp_recipients VALUES ($1,$2,'unrelated-test-public-key')`, [member.installationId, id()]);
    await db.query(`INSERT INTO lamp_deliveries(id,home_id,device_id,grant_id,installation_id,phone,request_id,revoke_id,confirmed_at)
      SELECT $1,g.home_id,$3,g.id,g.installation_id,$5,$6,$7,now() FROM home_grants g WHERE g.home_id=$2 AND g.installation_id=$4`,
      [deliveryId, homeId, fixtureLamp, member.installationId, id().slice(0, 16), id().slice(0, 16), revokeId]);

    const ownerDeletion = await remove(owner.sessionToken);
    assert.equal(ownerDeletion.statusCode, 409);
    assert.equal(ownerDeletion.json().code, 'account-delete-home-owner');
    assert.equal((await session(owner.sessionToken)).json().homes.length, 1);

    const pending = await remove(member.sessionToken);
    assert.equal(pending.statusCode, 409, pending.body);
    assert.equal(pending.json().code, 'account-delete-lamp-access-pending');
    assert.deepEqual((await session(member.sessionToken)).json().homes, []);
    assert.equal((await request('GET', path, other.sessionToken)).statusCode, 200);
    const work = await request('GET', path + '/grant-deliveries', owner.sessionToken);
    assert.equal(work.statusCode, 200, work.body);
    assert.equal(work.json().deliveries[0].state, 'remove');
    assert.equal(work.json().deliveries[0].removalReason, 'access-revoked');
    assert.equal((await remove(member.sessionToken)).json().code, 'account-delete-lamp-access-pending');
    const removed = await request('POST', path + '/grant-deliveries/' + deliveryId + '/removed',
      owner.sessionToken, { requestId: revokeId });
    assert.equal(removed.statusCode, 200, removed.body);
    const result = await remove(member.sessionToken);
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(result.json(), { deleted: true });
    assert.equal((await session(member.sessionToken)).statusCode, 401);
    const preserved = (await request('GET', path, owner.sessionToken)).json();
    assert.deepEqual(preserved.people.map((entry: { id: string }) => entry.id).sort(), [owner.accountId, other.accountId].sort());
    assert.equal(preserved.devices[0].id, fixtureLamp);
    assert.equal((await db.query('SELECT 1 FROM invitations WHERE id=$1', [share])).rowCount, 0);
    assert.equal((await db.query('SELECT 1 FROM invitations WHERE id=$1', [otherShare])).rowCount, 1);

    const otherDelivery = id();
    const otherRevokeId = id().slice(0, 16);
    await db.query(`INSERT INTO lamp_recipients VALUES ($1,$2,'other-test-public-key')`, [other.installationId, id()]);
    await db.query(`INSERT INTO lamp_deliveries(id,home_id,device_id,grant_id,installation_id,phone,request_id,revoke_id,confirmed_at)
      SELECT $1,g.home_id,$3,g.id,g.installation_id,$5,$6,$7,now() FROM home_grants g WHERE g.home_id=$2 AND g.installation_id=$4`,
      [otherDelivery, homeId, fixtureLamp, other.installationId, id().slice(0, 16), id().slice(0, 16), otherRevokeId]);
    const revoked = await request('POST', path + '/people/' + other.accountId + '/revoke',
      owner.sessionToken, { requestId: id() });
    assert.equal(revoked.statusCode, 200, revoked.body);
    assert.equal((await remove(owner.sessionToken)).json().code, 'account-delete-home-owner');
    const otherRemoved = await request('POST', path + '/grant-deliveries/' + otherDelivery + '/removed',
      owner.sessionToken, { requestId: otherRevokeId });
    assert.equal(otherRemoved.statusCode, 200, otherRemoved.body);
    const ownerDeleted = await remove(owner.sessionToken);
    assert.equal(ownerDeleted.statusCode, 200, ownerDeleted.body);
    assert.deepEqual(ownerDeleted.json(), { deleted: true });
    assert.equal((await session(other.sessionToken)).statusCode, 200);
    assert.equal((await db.query('SELECT 1 FROM homes WHERE id=$1', [homeId])).rowCount, 0);
  });
});
