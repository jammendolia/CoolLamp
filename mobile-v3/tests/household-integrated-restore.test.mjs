import assert from 'node:assert/strict';
import test from 'node:test';
import { HouseholdServiceClient } from '../src/household-service.js';
import { DeviceInventory } from '../src/device-inventory.js';
import { HomeDirectory } from '../src/home-directory.js';
import { OfflineHouseholdView } from '../src/household-offline-home.js';
import { stagingHomeApi, liveHomeApi } from '../src/home-api-endpoint.js';

const phone = 'a'.repeat(32);
const home = { id: 'b'.repeat(32), name: 'Shared' };
const other = { id: 'c'.repeat(32), name: 'Other' };
const view = { home, viewer: { installationId: phone, role: 'member' }, people: [], groups: [], devices: [] };
const session = { account: { id: 'd'.repeat(32) }, installationId: phone, homes: [other, home] };

async function fixture(fetch) {
  const values = new Map();
  const identity = { ensure: async () => ({ id: phone }) };
  const credential = async ({ id, value }) => {
    if (value !== undefined) values.set(id, value);
    return { value: values.get(id) };
  };
  const cache = origin => new OfflineHouseholdView({ credential, identity, origin });
  const offlineView = cache(stagingHomeApi);
  await offlineView.write(view);
  let token = 'session';
  const sessions = { read: async () => token, write: async value => { token = value; } };
  const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi, identity, sessions, offlineView, fetch });
  return { client, sessions, offlineView, cache };
}

test('protected restore preserves the selected Home across reconnect without mixing staging and live', async () => {
  const f = await fixture(async url => {
    if (url.endsWith('/session')) return Response.json(session);
    assert.equal(url, stagingHomeApi + '/v1/homes/' + home.id);
    return Response.json(view);
  });
  await f.cache(liveHomeApi).write({ ...view, home: other });
  const seen = [];
  f.client.subscribe(state => seen.push(state));
  await f.client.restore();
  assert.equal(seen[0].cachedView, true);
  assert.equal(f.client.state.cachedView, false);
  assert.equal(f.client.homeId, home.id);
  assert.equal((await f.cache(liveHomeApi).read()).home.id, other.id);
});

test('an invalid session removes both saved credentials and cached Home during startup', async () => {
  const f = await fixture(async () => Response.json({}, { status: 401 }));
  await f.client.restore();
  assert.equal(f.client.state.signedIn, false);
  assert.equal(f.client.view, null);
  assert.equal(await f.offlineView.read(), null);
  assert.equal(await f.sessions.read(), '');
});

test('reconnecting after membership removal clears cached access even if the next Home fails to load', async () => {
  const f = await fixture(async url => {
    if (url.endsWith('/session')) return Response.json({ ...session, homes: [other] });
    throw Error('offline again');
  });
  await assert.rejects(f.client.restore(), { code: 'service-unavailable' });
  assert.equal(f.client.view, null);
  assert.equal(await f.offlineView.read(), null);
});

test('a delayed restore cannot re-open a cached Home after local sign out', async () => {
  const reply = Promise.withResolvers();
  const started = Promise.withResolvers();
  const f = await fixture(async url => {
    if (url.endsWith('/logout')) return Response.json({ signedOut: true });
    started.resolve();
    return reply.promise;
  });
  const loading = f.client.restore();
  await started.promise;
  assert.equal(f.client.state.cachedView, true);
  await f.client.signOut();
  reply.resolve(Response.json(session));
  await loading;
  assert.equal(f.client.state.signedIn, false);
  assert.equal(f.client.view, null);
  assert.equal(await f.offlineView.read(), null);
});

test('local owner inventory, room labels and dismissals stay with their installation and Home', () => {
  const values = new Map();
  const storage = { getItem: k => values.get(k), setItem: (k, v) => values.set(k, v) };
  const inventory = new DeviceInventory({ storage });
  const directory = new HomeDirectory({ storage, inventory });
  const client = new HouseholdServiceClient({ baseUrl: liveHomeApi });
  const lamp = { id: 'aabbccddeeff', accessoryId: null, setupComplete: true, name: 'Desk',
    wifiAddress: 'http://desk.local', room: '' };
  inventory.saveVerified({ ...lamp, name: 'Original preview' }, lamp.id);
  function select(selected, role = 'owner', installationId = phone) {
    client.view = { home: selected, viewer: { role, installationId } };
    directory.selectLocalHome(client.localScope);
  }
  select(home);
  assert.equal(directory.rows.length, 0);
  inventory.saveVerified(lamp, lamp.id);
  directory.setRoom(lamp.id, 'Study');
  select(other);
  assert.equal(inventory.get(lamp.id), null);
  inventory.saveVerified({ ...lamp, name: 'Other lamp' }, lamp.id);
  assert.equal(directory.entry(lamp.id).room, '');
  inventory.forget(lamp.id);
  select(home, 'member');
  assert.equal(inventory.get(lamp.id), null);
  assert.throws(() => inventory.saveVerified(lamp, lamp.id), /owner Home/);
  select(home, 'owner', 'e'.repeat(32));
  assert.equal(directory.rows.length, 0);
  select(home);
  assert.equal(directory.entry(lamp.id).room, 'Study');
  assert.equal(inventory.wasForgotten(lamp.id), false);
  select(other);
  assert.equal(inventory.wasForgotten(lamp.id), true);
  assert.equal(new DeviceInventory({ storage }).get(lamp.id).name, 'Original preview');
});

test('an out-of-order Home response cannot overwrite a newer selection', async () => {
  const delayed = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture(async url => {
    if (url.endsWith('/session')) return Response.json(session);
    if (url.endsWith(home.id)) { started.resolve(); return delayed.promise; }
    return Response.json({ ...view, home: other });
  });
  f.client.token = 'session';
  const first = f.client.selectHome(home.id);
  await started.promise;
  await f.client.selectHome(other.id);
  delayed.resolve(Response.json(view));
  await assert.rejects(first, /Access changed/);
  assert.equal(f.client.homeId, other.id);
  assert.equal((await f.offlineView.read()).home.id, other.id);
});
