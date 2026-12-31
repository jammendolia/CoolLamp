import assert from 'node:assert/strict';
import test from 'node:test';
import { HomeDirectory } from '../src/home-directory.js';

const leader = '110010000002', follower = '120010000002', edison = '130010000002';
const factory = true;
const membership = (id, active = true) => ({
  role: id === leader ? 1 : 2, leader, active, paused: false, version: 2, incarnation: '1'.repeat(32)
});
const seeds = [
  { id: leader, name: 'Fixture lamp B', groupName: 'Fixture group', room: 'Den', wifiAddress: '192.168.80.222', factoryWifiAccess: factory },
  { id: follower, name: 'Fixture lamp A', room: 'Den', wifiAddress: '192.168.80.160', factoryWifiAccess: factory },
  { id: edison, name: 'Edison', room: 'Office', wifiAddress: '192.168.80.168', factoryWifiAccess: factory }
];

const store = () => ({
  values: new Map(), getItem(key) { return this.values.get(key); }, setItem(key, value) { this.values.set(key, value); }
});
const httpOk = (deviceId, properties) => ({ status: 200, data: { deviceId, ...properties } });
const inventory = (items = []) => ({ items, get: id => items.find(item => item.id === id), wasForgotten: () => false });

test('a targeted recovery supersedes only its own row in a concurrent directory refresh', async () => {
  const slowRead = Promise.withResolvers();
  let firstLeaderRead = true;
  const home = new HomeDirectory({ inventory: inventory(), seeds: seeds.slice(0, 2), storage: store(),
    http: { async request({ url }) {
      if (url.includes('.160/')) return httpOk(follower, { name: 'Verified follower' });
      if (firstLeaderRead) {
        firstLeaderRead = false;
        return slowRead.promise;
      }
      return httpOk(leader, { name: 'Recovered leader' });
    } }
  });
  const full = home.refresh();
  await new Promise(setImmediate);
  await home.refresh({ deviceId: leader });
  slowRead.resolve({ status: 503 });
  await full;
  assert.equal(home.entry(leader).status, 'online');
  assert.equal(home.entry(leader).name, 'Recovered leader');
  assert.equal(home.entry(follower).status, 'online');
});

test('an assigned room overrides the import and persists locally for a saved identity', () => {
  const storage = store();
  const options = { inventory: inventory(), seeds, storage };
  const home = new HomeDirectory(options);
  home.setRoom(leader, '  Upstairs Den  ');
  assert.equal(home.entry(leader).room, 'Upstairs Den');
  assert.equal(new HomeDirectory(options).entry(leader).room, 'Upstairs Den');
  assert.throws(() => home.setRoom('00aabbccddee', 'Hallway'), /saved lamp/);
  assert.throws(() => home.setRoom(leader, 'Invalid\nroom'), /room name/);
});

test('an owner can update and clear a linked lamp room while a shared-only room stays read-only', () => {
  const storage = store();
  const saved = inventory([{ ...seeds[0], room: 'Original room', setupComplete: true }]);
  const options = { inventory: saved, storage };
  const linked = [{ id: leader, name: 'Linked lamp', room: 'Shared room' }];
  const directory = new HomeDirectory(options);
  directory.setSharedDevices(linked);
  assert.equal(directory.entry(leader).room, 'Shared room');

  directory.setRoom(leader, '  Reading room  ');
  assert.equal(directory.entry(leader).room, 'Reading room');
  assert.equal(directory.recoveryInventory().lamps[0].room, 'Reading room');

  directory.setRoom(leader, '');
  const reopened = new HomeDirectory(options);
  reopened.setSharedDevices(linked);
  assert.equal(reopened.entry(leader).room, '');
  assert.equal(reopened.recoveryInventory().lamps[0].room, '');

  reopened.setSharedDevices(linked, { hidePersonal: true });
  assert.equal(reopened.entry(leader).room, 'Shared room');
  assert.throws(() => reopened.setRoom(leader, 'Different room'), /saved lamp/);
});

test('a created group name survives app reopen and belongs to the confirmed group incarnation', async () => {
  const storage = store();
  let sync = membership(leader);
  const options = { inventory: inventory(), seeds: [seeds[0]], storage,
    http: { request: async () => httpOk(leader, { name: seeds[0].name, sync }) } };
  const home = new HomeDirectory(options);
  await home.refresh();
  home.setGroupName(leader, sync.incarnation, '  Reading lights  ');
  assert.equal(home.entry(leader).groupName, 'Reading lights');
  const reopened = new HomeDirectory(options);
  assert.equal(reopened.entry(leader).groupName, 'Reading lights');
  sync = { ...sync, incarnation: '2'.repeat(32) };
  await reopened.refresh();
  assert.equal(reopened.entry(leader).groupName, 'Fixture group');
});

test('merges by identity, keeps the user’s room, and verifies online playback independently', async () => {
  const storage = store();
  const requested = [];
  const home = new HomeDirectory({
    inventory: inventory([{ ...seeds[1], name: 'My CoolLamp', room: 'Living Room', setupComplete: true }]),
    seeds: [...seeds, { ...seeds[1], room: 'Duplicate' }],
    storage,
    discover: () => assert.fail('known endpoints work without discovery'),
    http: { request(options) {
      requested.push(options);
      const lamp = seeds.find(seed => options.url === 'http://' + seed.wifiAddress + '/api/state/current');
      return httpOk(lamp.id, {
        name: lamp.id === edison ? 'Edison CoolLamp' : lamp.name,
        lampStyle: { model: { artworkFamily: 'helix' } }, firmware: { version: '1.15.26' },
        sync: lamp.id === edison ? { role: 0 } : { ...membership(lamp.id), key: 'private-group-key' },
        token: 'private-session-token'
      });
    } }
  });
  const rows = await home.refresh();
  assert.equal(rows.length, 3);
  assert.deepEqual(requested.map(row => row.method), ['GET', 'GET', 'GET']);
  assert.ok(requested.every(row => row.disableRedirects));
  assert.equal(home.entry(follower).room, 'Living Room');
  assert.equal(home.entry(follower).name, 'My CoolLamp');
  assert.equal(home.entry(follower).status, 'online');
  assert.equal(home.entry(follower).group.leader, leader);
  assert.equal(home.entry(leader).groupName, 'Fixture group');
  assert.equal(home.entry(edison).group.role, 0);
  assert.equal(home.entry(edison).name, 'Edison CoolLamp');
  assert.doesNotMatch(JSON.stringify([...storage.values]), /private-session-token|private-group-key/);
});

test('retains saved placement and the last verified timestamp when Wi-Fi goes offline', async () => {
  let reachable = true;
  const storage = store();
  const known = inventory();
  const http = { request() {
    if (!reachable) throw Error('disconnected');
    return httpOk(follower, { sync: membership(follower), name: 'Fixture lamp A' });
  } };
  const home = new HomeDirectory({ inventory: known, seeds: [seeds[1]], http, storage });
  await home.refresh();
  const lastSeenAt = home.entry(follower).lastSeenAt;
  reachable = false;
  await home.refresh();
  assert.equal(home.entry(follower).status, 'offline');
  assert.equal(home.entry(follower).lastSeenAt, lastSeenAt);
  assert.equal(home.entry(follower).group.leader, leader);
  const reopened = new HomeDirectory({ inventory: known, seeds: [seeds[1]], http, storage });
  assert.equal(reopened.entry(follower).status, 'checking');
  assert.equal(reopened.entry(follower).lastSeenAt, lastSeenAt);
  assert.equal(reopened.entry(follower).group.leader, leader);
});

test('a Wi-Fi change fences the old route while preserving room and group identity', async () => {
  const items = [{ ...seeds[1], wifiAddress: 'http://192.168.80.160', accessoryId: 'saved-accessory' }];
  const storage = store();
  const requests = [];
  const home = new HomeDirectory({ inventory: { ...inventory(items), get: id => items.find(item => item.id === id) },
    seeds: [seeds[1]], storage,
    discover() { assert.fail('a pending Wi-Fi change must not probe advertised addresses'); },
    http: { request({ url }) {
      requests.push(url);
      return httpOk(follower, { name: seeds[1].name, sync: membership(follower) });
    } } });
  home.setRoom(follower, 'Living Room');
  await home.refresh();
  assert.equal(home.entry(follower).status, 'online');

  items[0] = { ...items[0], wifiAddress: null, wifiConfigured: true, verifyWifiRoute: true,
    wifiChange: { previousNetwork: 'First network', targetNetwork: 'Second network' } };
  await home.refresh();
  assert.equal(home.entry(follower).wifiAddress, null);
  assert.equal(home.entry(follower).preview, null);
  assert.equal(home.entry(follower).room, 'Living Room');
  assert.equal(home.entry(follower).group.leader, leader);
  assert.equal(home.entry(follower).group.incarnation, membership(follower).incarnation);

  items[0] = { ...items[0], wifiChange: null };
  await home.refresh();
  assert.equal(home.entry(follower).wifiAddress, null);
  assert.equal(requests.length, 1);

  items[0] = { ...items[0], wifiAddress: 'http://lamp-new.local', verifyWifiRoute: false };
  assert.equal(home.entry(follower).wifiAddress, 'http://lamp-new.local');
  await home.refresh();
  assert.equal(home.entry(follower).status, 'online');
  assert.equal(home.entry(follower).group.leader, leader);
  assert.deepEqual(requests, ['http://192.168.80.160/api/state/current', 'http://lamp-new.local/api/state/current']);
});

test('lamp icon playback comes from verified live state and is never persisted', async () => {
  const storage = store();
  let reply = httpOk(follower, {
    name: 'Fixture lamp A', power: true, brightness: 128, mode: 2, effects: ['Fire', 'Rainbow'],
    colors: [null, [1, 255, 0, 45]], effectOptions: [null, [75, 60, 1, 10, 20, 30]],
    leds: 63, midpoint: 41, motionPath: 1,
    sync: { ...membership(follower), scene: 1, count: 2, position: 1,
      sceneSpeed: 70, sceneIntensity: 80, scenePrimary: [70, 220, 255], sceneSecondary: [255, 65, 170] }
  });
  const options = { inventory: inventory(), seeds: [seeds[1]], storage, http: { request: async () => reply } };
  const home = new HomeDirectory(options);
  await home.refresh();
  const preview = home.entry(follower).preview;
  assert.equal(preview.effect, 'Rainbow');
  assert.deepEqual(preview.state.currentColor, [1, 255, 0, 45]);
  assert.deepEqual(preview.state.geometry, { leds: 63, midpoint: 41, motionPath: 1 });
  assert.equal(preview.scene.name, 'Portal');
  assert.equal(preview.scene.position, 1);
  assert.equal(preview.scene.options.speed, 70);
  assert.doesNotMatch(JSON.stringify([...storage.values]), /Rainbow|sceneSpeed|currentColor/);
  assert.equal(new HomeDirectory(options).entry(follower).preview, null);

  reply = httpOk(follower, { ...reply.data, power: false, sync: { ...reply.data.sync, paused: true, active: false } });
  await home.refresh();
  assert.equal(home.entry(follower).preview.state.power, false);
  assert.equal(home.entry(follower).preview.scene, null);
  reply = httpOk(edison, { power: true, brightness: 99, mode: 1, effects: ['Fire'] });
  await home.refresh();
  assert.equal(home.entry(follower).preview, null);
});

test('rejects the wrong identity at a saved address and verifies a rediscovered DHCP address', async () => {
  const requested = [];
  const moved = 'http://192.168.80.150';
  const home = new HomeDirectory({
    inventory: inventory(), seeds: [seeds[1]], storage: store(),
    discover: async () => ({
      lamps: [{ id: follower, address: moved }, { id: edison, address: 'http://192.168.80.168' }]
    }),
    http: { request(options) {
      requested.push(options.url);
      return options.url.startsWith(moved) ?
        httpOk(follower, { name: 'Fixture lamp A', sync: membership(follower) }) :
        httpOk(edison, { name: 'Wrong Edison', sync: { role: 0 } });
    } }
  });
  const snapshots = [];
  await home.refresh({ onUpdate: rows => snapshots.push(rows[0]) });
  assert.equal(snapshots[0].status, 'offline');
  assert.equal(snapshots[0].wifiAddress, null);
  assert.equal(snapshots[0].name, 'Fixture lamp A');
  assert.equal(home.entry(follower).status, 'online');
  assert.equal(home.entry(follower).wifiAddress, moved);
  assert.equal(home.rows.length, 1);
  await home.refresh();
  assert.deepEqual(requested, [ 'http://192.168.80.160/api/state/current', moved + '/api/state/current', moved + '/api/state/current' ]);
});

test('keeps authorization failures candid and does not import unknown or forgotten lamps', async () => {
  const home = new HomeDirectory({
    inventory: { items: [], wasForgotten: id => id === follower },
    seeds, storage: store(),
    discover: async () => ({ lamps: [{ id: '00aabbccdde0', address: '192.168.80.60' }] }),
    http: { request(options) {
      if (options.url.includes('.222/')) return { status: 401 };
      throw Error('disconnected');
    } }
  });
  const rows = await home.refresh();
  assert.equal(rows.length, 2);
  assert.equal(home.entry(follower), null);
  assert.equal(home.entry(leader).status, 'needs-access');
  assert.equal(home.entry(leader).lastSeenAt, null);
  assert.equal(home.entry(edison).status, 'offline');
});

test('one explicit factory fallback may verify a known lamp without rewriting its saved keychain', async () => {
  const authorizations = [];
  const home = new HomeDirectory({
    inventory: inventory([{...seeds[1], factoryWifiAccess: false}]),
    seeds: [seeds[1]], storage: store(),
    credential(options) {
      assert.deepEqual(options, { id: follower });
      return { value: 'past-private-password' };
    },
    http: { request(options) {
      authorizations.push(options.headers.Authorization);
      return authorizations.length === 1 ? { status: 401 } : httpOk(follower, { sync: membership(follower) });
    } }
  });
  await home.refresh();
  assert.deepEqual(authorizations, [
    'Basic ' + btoa('lamp:past-private-password'),
    'Basic ' + btoa('lamp:coollamp')
  ]);
  assert.equal(home.entry(follower).status, 'online');
});

test('a Bonjour address hint never receives a saved custom password on later refreshes', async () => {
  const requests = [];
  const address = 'http://192.168.80.153';
  const home = new HomeDirectory({
    inventory: inventory([{ ...seeds[1], factoryWifiAccess: false }]),
    seeds: [{ ...seeds[1], factoryWifiAccess: false }], storage: store(),
    credential: () => ({ value: 'private-password' }),
    discover: async () => ({ lamps: [{ id: follower, address }] }),
    http: { request(options) {
      requests.push(options.url);
      throw Error('unreachable');
    } }
  });
  await home.refresh();
  await home.refresh();
  assert.deepEqual(requests, ['http://192.168.80.160/api/state/current']);
  assert.equal(home.entry(follower).status, 'needs-access');
  assert.equal(home.entry(follower).wifiAddress, address);
});

test('a Bluetooth-only device is saved with unconfirmed reachability', async () => {
  const home = new HomeDirectory({
    inventory: inventory([{ id: follower, name: 'Fixture lamp A', accessoryId: 'authorized-accessory', room: 'Den' }]),
    http: { request() { assert.fail('no LAN address is known'); } },
    storage: store()
  });
  await home.refresh();
  assert.equal(home.entry(follower).status, 'unknown');
  assert.equal(home.entry(follower).name, 'Fixture lamp A');
});

test('an abandoned read cannot publish its late response', async () => {
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const signal = new AbortController();
  const home = new HomeDirectory({
    inventory: inventory(), seeds: [seeds[1]], storage: store(),
    http: { request: () => response }
  });
  const pending = home.refresh({ signal: signal.signal });
  signal.abort();
  release(httpOk(follower, { name: 'Fixture lamp A', sync: membership(follower) }));
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(home.entry(follower).status, 'checking');
  assert.equal(home.entry(follower).lastSeenAt, null);
});

test('renaming a verified group persists its label without changing membership and backs up the new name', async () => {
  const storage = store();
  const opts = { inventory: inventory(seeds.slice(0, 2).map(lamp => ({ ...lamp, setupComplete: true }))),
    storage, http: { request: async ({ url }) => {
      const id = url.includes('.222/') ? leader : follower;
      return httpOk(id, { name: 'Verified lamp', sync: membership(id) });
    } } };
  const directory = new HomeDirectory(opts);
  await directory.refresh();
  const before = directory.entry(leader).group;
  assert.throws(() => directory.renameGroup(leader, '2'.repeat(32), 'Wrong group'), /changed/);
  directory.renameGroup(leader, before.incarnation, 'Evening lights');
  assert.equal(new HomeDirectory(opts).entry(leader).groupName, 'Evening lights');
  assert.deepEqual(directory.entry(leader).group, before);
  assert.deepEqual(directory.recoveryInventory().groups, [{ leaderId: leader, incarnation: before.incarnation,
    name: 'Evening lights', memberIds: [follower] }]);
  storage.setItem = () => { throw Error('full'); };
  assert.throws(() => directory.renameGroup(leader, before.incarnation, 'Won’t save'), /save/);
  assert.equal(directory.entry(leader).groupName, 'Evening lights');
});

test('a confirmed group deletion persists standalone membership through a late pre-deletion read', async () => {
  const stale = Promise.withResolvers();
  let stallLeader = false;
  const storage = store();
  const saved = inventory(seeds.slice(0, 2).map(lamp => ({ ...lamp, setupComplete: true })));
  const options = { inventory: saved, storage, http: { async request({ url }) {
    const id = url.includes('.222/') ? leader : follower;
    const old = httpOk(id, { name: saved.get(id).name, sync: membership(id) });
    if (stallLeader && id === leader) return stale.promise;
    return old;
  } } };
  const directory = new HomeDirectory(options);
  await directory.refresh();
  const { incarnation } = directory.entry(leader).group;
  directory.confirmGroupDeleted(leader, '2'.repeat(32));
  assert.equal(directory.entry(leader).group.role, 1);

  stallLeader = true;
  const earlierRead = directory.refresh({ deviceId: leader });
  await new Promise(setImmediate);
  directory.confirmGroupDeleted(leader, incarnation);
  stale.resolve(httpOk(leader, { name: saved.get(leader).name, sync: membership(leader) }));
  await earlierRead;

  for (const view of [directory, new HomeDirectory(options)]) {
    assert.equal(view.entry(leader).group.role, 0);
    assert.deepEqual(view.recoveryInventory().groups, []);
    assert(view.recoveryInventory().knownMembership.some(item => item.id === leader && item.role === 0));
    assert.deepEqual(view.rows.map(({ id, name, room }) => ({ id, name, room })),
      saved.items.map(({ id, name, room }) => ({ id, name, room })));
  }
});

test('a verified local name wins over the old linked label for the owner', () => {
  const saved = inventory([{ ...seeds[0], name: 'New lamp name', setupComplete: true }]);
  const directory = new HomeDirectory({ inventory: saved });
  const linked = [{ id: leader, name: 'Old linked name' }];
  directory.setSharedDevices(linked);
  assert.equal(directory.entry(leader).name, 'New lamp name');
  directory.setSharedDevices(linked, { hidePersonal: true });
  assert.equal(directory.entry(leader).name, 'Old linked name');
});
