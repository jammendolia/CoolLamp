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
const inventory = (items = []) => ({ items, wasForgotten: () => false });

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
