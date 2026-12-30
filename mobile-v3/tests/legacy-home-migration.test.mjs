import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeviceInventory } from '../src/device-inventory.js';
import { HomeDirectory } from '../src/home-directory.js';
import { readLegacyHomeMigration } from '../src/legacy-home-migration.js';

const leader = 'aabbccdd0011', follower = 'aabbccdd0022', other = 'aabbccdd0033';
const peripheral = '2dcef59a-1716-420a-8729-111111111111';
const address = 'http://192.168.90.34';
const observedKey = 'coollamp.preview.directory.observed.v1';
const savedKey = 'coollamp.preview.devices.v1';

function store(source = {}) {
  const entries = new Map(Object.entries(source).map(([key, value]) => [key, JSON.stringify(value)]));
  return { getItem: key => entries.get(key) ?? null, setItem: (key, text) => entries.set(key, text), entries };
}

function directory(storage, options = {}) {
  return new HomeDirectory({ storage, inventory: new DeviceInventory({ storage }),
    legacyHome: readLegacyHomeMigration({ storage, localPersonal: true }), ...options });
}

test('shipping inventory and Guide preferences provide only canonical personal hints', () => {
  const storage = store({
    'coollamp-lamps': [
      { id: leader, name: '  Left lamp  ', room: 'Stored room', deviceId: peripheral.toUpperCase(), accessoryManaged: true,
        address, firmwareVersion: '1.15.26', phoneLampStyle: 'sonata', password: 'discard-me', token: 'discard-me', sync: { role: 1 } },
      { id: follower, name: 'Right lamp', phoneLampStyle: 'helix' },
      { id: `ble:${peripheral}`, deviceId: peripheral, name: 'Authorization placeholder' },
      { id: other, name: 'Old bridge', role: 'bridge' }
    ],
    'coollamp-device': { deviceId: peripheral, name: 'Old Bluetooth selection' },
    'coollamp-app2': { rooms: { [leader]: 'Older guide room', [follower]: 'Office' }, groups: { [leader]: 'Lamp pair', [other]: 'Old group' } }
  });
  const source = [...storage.entries];
  const migrated = readLegacyHomeMigration({ storage, localPersonal: true });
  assert.equal(migrated.personalScope, true);
  assert.deepEqual(migrated.devices, [
    { id: leader, name: 'Left lamp', room: 'Stored room', style: 'sonata', firmwareVersion: '1.15.26', reconnectAddress: address,
      legacyAccessoryId: peripheral, legacyAccessoryManaged: true },
    { id: follower, name: 'Right lamp', room: 'Office', style: 'helix', firmwareVersion: null, reconnectAddress: null,
      legacyAccessoryId: null, legacyAccessoryManaged: false }
  ]);
  assert.deepEqual(migrated.groupNames, { [leader]: 'Lamp pair' });
  assert.deepEqual([...storage.entries], source);
  const home = directory(storage);
  assert.equal(home.entry(leader).group, null);
  assert.equal(home.entry(leader).wifiAddress, null);
  assert.equal(home.entry(leader).accessoryId, null);
  assert.equal(home.entry(leader).factoryWifiAccess, false);
  assert.deepEqual(home.legacyBluetoothDevices(), [{ deviceId: peripheral, accessoryManaged: true }]);
});

test('uncertain inventory and ambiguous Home ownership fail closed', () => {
  const lamps = [{ id: leader, name: 'Known lamp' }];
  const local = { id: 'local-home', mode: 'local-only' };
  const eligible = store({ 'coollamp-lamps': lamps, 'coollamp-ecosystem-v1': { version: 1, activeHomeId: local.id, homes: [local] } });
  assert.equal(readLegacyHomeMigration({ storage: eligible }).personalScope, false);
  assert.equal(directory(eligible).rows.length, 1);
  for (const homes of [[local, { id: 'other-home', mode: 'local-only' }], [{ ...local, mode: 'hybrid' }]]) {
    const storage = store({ 'coollamp-lamps': lamps, 'coollamp-ecosystem-v1': { version: 1, activeHomeId: local.id, homes } });
    assert.deepEqual(directory(storage).rows, []);
  }
  const damaged = store({ 'coollamp-lamps': lamps, [savedKey]: [{ forgottenId: leader }, { id: leader }] });
  assert.deepEqual(directory(damaged).rows, []);
  damaged.setItem(savedKey, 'null');
  assert.deepEqual(directory(damaged).rows, []);
  damaged.setItem(savedKey, '[{"forgottenId":');
  assert.deepEqual(directory(damaged).rows, []);
});

test('newer names and room edits win while forgotten identities and cross-Home hints stay hidden', () => {
  const storage = store({ 'coollamp-lamps': [
    { id: leader, name: 'Old name', room: 'Old room', deviceId: peripheral, accessoryManaged: true },
    { id: follower, name: 'Forgotten lamp' }
  ], [savedKey]: [
    { id: leader, name: 'New name', room: '', accessoryId: null, wifiAddress: address, setupComplete: true }, { forgottenId: follower }
  ] });
  const inventory = new DeviceInventory({ storage });
  const home = directory(storage, { inventory });
  assert.equal(home.rows.length, 1);
  assert.equal(home.entry(leader).name, 'New name');
  assert.equal(home.entry(leader).room, '');
  assert.equal(home.entry(leader).legacyAccessoryId, peripheral);
  home.setRoom(leader, 'New room');
  assert.equal(directory(storage).entry(leader).room, 'New room');
  assert.equal(home.entry(follower), null);
  home.setSharedDevices([{ id: leader, name: 'Shared name', room: '', online: true }], { hidePersonal: true, hideLegacy: true });
  assert.equal(home.entry(leader).name, 'Shared name');
  assert.equal(home.entry(leader).room, '');
  assert.deepEqual(home.legacyBluetoothDevices(), []);
  home.setSharedDevices([], { hideLegacy: true });
  assert.equal(home.entry(leader).legacyAccessoryId, null);
  home.setSharedDevices([]);
  assert.equal(home.entry(leader).legacyAccessoryId, peripheral);
  inventory.forget(leader);
  assert.deepEqual(home.rows, []);
  assert.deepEqual(directory(storage).rows, []);
});

test('colliding hints are never used as routes and cannot override existing BLE ownership', () => {
  const storage = store({ 'coollamp-lamps': [
    { id: leader, name: 'Lamp A', address, deviceId: peripheral, accessoryManaged: true },
    { id: follower, name: 'Lamp B', address, deviceId: peripheral, accessoryManaged: true },
    { id: other, name: 'Bad address', address: 'http://lamp:secret@192.168.90.35' }
  ] });
  const home = directory(storage);
  assert.equal(home.rows.length, 3);
  assert.ok(home.rows.every(row => !row.reconnectAddress && !row.legacyAccessoryId));
  storage.setItem('coollamp-lamps', JSON.stringify([{ id: leader, name: 'Old lamp', deviceId: peripheral }]));
  storage.setItem(savedKey, JSON.stringify([{ id: follower, name: 'New lamp', room: '', accessoryId: peripheral }]));
  assert.deepEqual(directory(storage).legacyBluetoothDevices(), []);
});

test('a legacy address proves identity with factory access before exposing LAN or group controls', async () => {
  const storage = store({ 'coollamp-lamps': [{ id: leader, name: 'Named on phone', address }],
    'coollamp-app2': { groups: { [leader]: 'Our lights' } } });
  let wrongTarget = true, credentialCalls = 0;
  const headers = [];
  const options = {
    credential: async () => { credentialCalls += 1; return { value: 'private-vault-value' }; },
    http: { request: async ({ url, headers: requestHeaders }) => {
      headers.push(requestHeaders.Authorization);
      return { status: 200, url, data: { deviceId: wrongTarget ? other : leader, name: 'CoolLamp-001122',
        sync: { role: 1, leader, active: true, paused: false, version: 3 } } };
    } }
  };
  const rejected = directory(storage, options);
  await rejected.refresh();
  assert.equal(rejected.entry(leader).wifiAddress, null);
  assert.equal(rejected.entry(leader).reconnectAddress, null);
  assert.equal(rejected.entry(leader).group, null);
  wrongTarget = false;
  const home = directory(storage, options);
  await home.refresh();
  assert.equal(home.entry(leader).wifiAddress, address);
  assert.equal(home.entry(leader).status, 'online');
  assert.equal(home.entry(leader).group.active, true);
  assert.equal(home.entry(leader).groupName, 'Our lights');
  assert.equal(home.entry(leader).name, 'Named on phone');
  assert.equal(home.inventory.get(leader), null);
  assert.equal(credentialCalls, 0);
  assert.deepEqual(headers, [`Basic ${btoa('lamp:coollamp')}`, `Basic ${btoa('lamp:coollamp')}`]);
});

test('previously confirmed native preview lamps recover as last-seen with no active routes', async () => {
  const storage = store({ [observedKey]: [
    { id: leader, name: 'Preview leader', wifiAddress: address, lastSeenAt: 4000,
      group: { role: 1, leader, active: true, paused: false, version: 3 } },
    { id: follower, name: 'Future observation', wifiAddress: '192.168.90.36', lastSeenAt: 6000 },
    { id: other, name: 'Missing verified address', lastSeenAt: 4000 }
  ] });
  const home = directory(storage, { now: () => 5000,
    http: { request: async () => ({ status: 401 }) } });
  assert.deepEqual(home.rows.map(row => row.id), [leader]);
  assert.equal(home.entry(leader).group.role, 1);
  assert.equal(home.entry(leader).group.active, null);
  assert.equal(home.entry(leader).group.paused, null);
  assert.equal(home.entry(leader).wifiAddress, null);
  await home.refresh();
  assert.equal(home.entry(leader).status, 'needs-access');
  assert.equal(home.entry(leader).wifiAddress, null);
  assert.equal(home.entry(leader).reconnectAddress, address);
  home.setSharedDevices([], { hideLegacy: true });
  assert.deepEqual(home.rows, []);
});

test('regular app upgrade keeps personal group names, rooms and pairing hints separate from Accounts', async () => {
  const leaderAddress = address, followerAddress = 'http://192.168.90.35';
  const legacyLamps = [
    { id: leader, name: 'Left lamp', address: leaderAddress, room: 'Front room', deviceId: peripheral, accessoryManaged: true },
    { id: follower, name: 'Right lamp', address: followerAddress }
  ];
  const preferences = { rooms: { [follower]: 'Front room' }, groups: { [leader]: 'Front pair' } };
  const storage = store({ 'coollamp-lamps': legacyLamps, 'coollamp-app2': preferences });
  const makeDirectory = () => directory(storage, {
    inventory: new DeviceInventory({ storage: null }),
    http: { request: async ({ url }) => {
      const isLeader = url.startsWith(leaderAddress);
      return { status: 200, url, data: { deviceId: isLeader ? leader : follower,
        sync: { role: isLeader ? 1 : 2, leader, active: true, paused: false, version: 3, incarnation: '2'.repeat(32) } } };
    } }
  });
  const home = makeDirectory();
  home.selectLocalHome(null, { personal: true });
  await home.refresh();
  assert.deepEqual(home.rows.map(row => [row.name, row.room, row.group.role]), [
    ['Left lamp', 'Front room', 1], ['Right lamp', 'Front room', 2]
  ]);
  assert.equal(home.entry(leader).groupName, 'Front pair');
  assert.equal(home.entry(follower).group.leader, leader);
  assert.deepEqual(home.legacyBluetoothDevices(), [{ deviceId: peripheral, accessoryManaged: true }]);

  home.setGroupName(leader, '2'.repeat(32), 'Personal pair');
  home.selectLocalHome('stage.phone.home');
  home.setSharedDevices([], { hideLegacy: true });
  assert.equal(home.rows.length, 0);
  assert.deepEqual(home.legacyBluetoothDevices(), []);
  home.selectLocalHome(null, { personal: true });
  home.setSharedDevices([]);
  await home.refresh();
  assert.equal(home.entry(leader).groupName, 'Personal pair');
  assert.equal(storage.getItem('coollamp-lamps'), JSON.stringify(legacyLamps));
  assert.equal(storage.getItem('coollamp-app2'), JSON.stringify(preferences));
  const reopened = makeDirectory();
  reopened.selectLocalHome(null, { personal: true });
  assert.equal(reopened.entry(leader).room, 'Front room');
  assert.equal(reopened.entry(leader).legacyAccessoryId, peripheral);
});
