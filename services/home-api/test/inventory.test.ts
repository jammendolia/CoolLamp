import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { schema, transact } from '../src/db.js';
import { grantActiveHomes } from '../src/homes.js';
import { digest, id } from '../src/model.js';
import { createServer } from '../src/server.js';
import { cluster, runtimePool } from './postgres.js';

async function approvePhone(db: Pool, accountId: string) {
  const installationId = id();
  const token = randomBytes(32).toString('hex');
  await transact(db, async (client) => {
    await client.query(
      `INSERT INTO installations(id,account_id,key_id,generation,thumbprint,display_name,verified_at)
       VALUES ($1,$2,$3,1,$4,'Test phone',now())`, [installationId, accountId, id(), id() + id()],
    );
    await client.query('INSERT INTO sessions(digest,installation_id,account_id,public_id) VALUES ($1,$2,$3,$4)',
      [digest(token), installationId, accountId, id()]);
    await grantActiveHomes(client, accountId, installationId);
  });
  return token;
}

test('restores owner inventory per Home without granting lamp access', async (t) => {
  const instance = await cluster();
  t.after(() => instance.close());
  await schema(instance.pool, true);
  const runtime = await runtimePool(instance);
  const api = await createServer(runtime, randomBytes(32));
  t.after(async () => {
    await api.close();
    await runtime.end();
  });

  function request(method: 'GET' | 'POST', url: string, token?: string, body?: object) {
    return api.inject({
      method, url,
      headers: token ? { authorization: 'Bearer ' + token } : {},
      ...(body ? { payload: body } : {}),
    });
  }

  async function account(name: string) {
    const accountId = id();
    const email = name + '@example.org';
    await instance.pool.query('INSERT INTO accounts(id,email,display_name) VALUES ($1,$2,$3)', [accountId, email, name]);
    return { accountId, email, token: await approvePhone(instance.pool, accountId) };
  }

  const owner = await account('owner');
  const member = await account('member');
  const other = await account('other');
  const homeResponse = await request('POST', '/v1/homes', owner.token, { name: 'Test Home', requestId: id() });
  assert.equal(homeResponse.statusCode, 200);
  const homeId = homeResponse.json().homeId as string;
  const home = '/v1/homes/' + homeId;
  const path = home + '/inventory';

  const lamp = { id: 'aaaabbccdd00', name: 'Helix', room: 'Den', style: 'helix' };
  const secondLamp = { id: 'aaaabbccdd01', name: 'Knot', room: '', style: 'knot' };
  const group = { leaderId: lamp.id, incarnation: id(), name: 'Quiet lights', memberIds: [secondLamp.id] };
  const snapshot = { lamps: [lamp, secondLamp], groups: [group] };
  const empty = { lamps: [], groups: [] };
  const read = (token: string) => request('GET', path, token);
  const write = (token: string, baseRevision: number, value: object) =>
    request('POST', path, token, { baseRevision, snapshot: value });

  assert.equal((await request('GET', path)).statusCode, 401);
  assert.equal((await read(other.token)).statusCode, 403);
  assert.equal((await write(other.token, 0, snapshot)).statusCode, 403);
  assert.equal((await request('GET', '/v1/session', owner.token)).json().features.inventoryRecovery, true);
  const initial = await read(owner.token);
  assert.equal(initial.statusCode, 200, initial.body);
  assert.equal(initial.headers['cache-control'], 'no-store');
  assert.deepEqual(initial.json(), { version: 1, revision: 0, snapshot: null });

  for (const invalid of [
    { ...snapshot, lamps: [{ ...lamp, wifiAddress: '192.168.1.10' }] },
    { ...snapshot, lamps: [{ ...lamp, accessoryId: id() }] },
    { ...snapshot, lamps: [{ ...lamp, password: 'test-value' }] },
    { ...snapshot, lamps: [{ ...lamp, name: 'é'.repeat(33) }] },
    { ...snapshot, lamps: [{ ...lamp, name: '\uD800' }] },
    { ...snapshot, lamps: [lamp, lamp] },
    { ...snapshot, lamps: Array(129).fill(lamp) },
    { ...snapshot, groups: [{ ...group, memberIds: [group.leaderId] }] },
    { ...snapshot, groups: [{ ...group, memberIds: ['aaaabbccdd02'] }] },
    { ...snapshot, groups: [group, { ...group, leaderId: secondLamp.id, memberIds: [] }] },
  ]) {
    assert.equal((await write(owner.token, 0, invalid)).statusCode, 400);
  }
  assert.deepEqual((await read(owner.token)).json(), initial.json());

  const invitation = await request('POST', home + '/invitations', owner.token, {
    recipientEmail: member.email, recipientName: 'Member', lampAccess: { mode: 'all' }, requestId: id(),
  });
  assert.equal(invitation.statusCode, 200, invitation.body);
  const joined = await request('POST', '/v1/invitations/' + invitation.json().id + '/accept', member.token, { requestId: id() });
  assert.equal(joined.statusCode, 200, joined.body);
  assert.equal((await read(member.token)).statusCode, 403);
  assert.equal((await write(member.token, 0, snapshot)).statusCode, 403);

  const first = await write(owner.token, 0, snapshot);
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.json(), { version: 1, revision: 1, snapshot });
  assert.deepEqual((await write(owner.token, 0, snapshot)).json(), first.json());
  assert.deepEqual((await write(owner.token, 1, snapshot)).json(), first.json());

  const restored = await approvePhone(instance.pool, owner.accountId);
  assert.deepEqual((await read(restored)).json(), first.json());
  assert.deepEqual((await request('GET', home, restored)).json().devices, []);
  assert.deepEqual((await request('GET', home, member.token)).json().devices, []);
  assert.equal((await instance.pool.query('SELECT 1 FROM lamp_deliveries WHERE home_id=$1', [homeId])).rowCount, 0);

  const standalone = { ...snapshot, groups: [{ ...group, memberIds: [] }] };
  const edits = await Promise.all([write(owner.token, 1, empty), write(restored, 1, standalone)]);
  assert.deepEqual(edits.map((response) => response.statusCode).sort(), [200, 409]);
  assert.equal(edits.find((response) => response.statusCode === 409)?.json().code, 'inventory-conflict');
  const saved = await write(restored, 2, standalone);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual((await read(restored)).json().snapshot, standalone);
  await assert.rejects(() => runtime.query('DELETE FROM home_inventory WHERE home_id=$1', [homeId]), { code: '42501' });

  const separate = await request('POST', '/v1/homes', owner.token, { name: 'Second Home', requestId: id() });
  assert.equal(separate.statusCode, 200);
  const otherPath = '/v1/homes/' + separate.json().homeId + '/inventory';
  assert.deepEqual((await request('GET', otherPath, owner.token)).json(), initial.json());

  const lamps = Array.from({ length: 128 }, (_, index) => ({
    ...lamp, id: index.toString(16).padStart(12, 'f'), name: 'a'.repeat(64), room: 'b'.repeat(48),
  }));
  const full = { lamps, groups: [] };
  const body = { baseRevision: 0, snapshot: full };
  assert.ok(Buffer.byteLength(JSON.stringify(body)) > 16384);
  assert.equal((await request('POST', otherPath, owner.token, body)).statusCode, 200);
  assert.deepEqual((await request('GET', otherPath, owner.token)).json().snapshot, full);
  assert.deepEqual((await read(restored)).json().snapshot, standalone);
});
