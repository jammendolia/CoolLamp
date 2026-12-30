import assert from 'node:assert/strict';
import test from 'node:test';
import { trebleId } from '../src/treble-connection.js';
import { TrebleWifi } from '../src/treble-wifi.js';

const host = 'treble-clef.local';
const address = '192.168.12.34';
const newAddress = '192.168.12.90';
const pairedStatus = { deviceId: trebleId, connected: true, address, hostname: host, usingDefaultPassword: true,
  firmware: '1.15.14', bootSession: '1'.repeat(16) };
const otherId = '123456789abc';

function fixture() {
  const requests = [];
  const credentials = [];
  const saved = new Map();
  let discoveries = 0;
  const storage = {
    getItem: key => saved.get(key),
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key)
  };
  const state = {
    version: 1, target: trebleId, bootSession: '1'.repeat(16), revision: 3,
    nextCommandId: '2'.repeat(16), mode: 46, brightness: 100, power: true,
    currentColor: [0, 0, 0, 0], currentOptions: [60, 80, 0, 0, 0, 0], syncRole: 0
  };
  const descriptor = (id, firmwareVersion) => ({
    descriptorVersion: 2, deviceId: id, firmwareVersion,
    state: { ...state, target: id },
    model: { version: 1, id: 'treble-clef', displayName: 'Treble Clef', artworkFamily: 'treble-clef', hardwareRevision: 'rev-a', preconfigured: true },
    limits: { groupMembers: 32, legacyGroupMembers: 9, localPresence: 16, forwardingHops: 4,
      bleConnections: 1, bleBonds: 3, requestBytes: 1024, responseBytes: 8192, schemaPageEntries: 4,
      schemaPageBytes: 4096, receipts: 8, receiptLifetimeMs: 120000, appearanceWriteIntervalMs: 2000 },
    capabilities: { catalogVersions: [1, 2], sceneVersions: [2, 3], control: ['http-auth'],
      persistence: [], updates: [], commissioning: [] }
  });
  const values = { firmware: '1.15.14', id: trebleId, credential: '', lamps: [], async beforeRequest() {} };
  const http = { async request(options) {
    const url = new URL(options.url);
    assert.equal(options.method, 'GET');
    assert.equal(options.disableRedirects, true);
    const isVault = Boolean(values.credential);
    const authorized = options.headers.Authorization === 'Basic ' + btoa('lamp:' + values.credential);
    requests.push({ host: url.hostname, path: url.pathname, ...(isVault ? { authorized } : {}) });
    const response = await values.beforeRequest(url);
    if (response) return response;
    const data = url.pathname === '/api/descriptor' ? descriptor(values.id, values.firmware) : { ...state, target: values.id };
    return { status: 200, data: JSON.stringify(data) };
  } };
  const native = {
    async credential({ id }) { credentials.push(id); return { value: values.credential }; },
    async discover() { discoveries++; return { lamps: values.lamps }; }
  };
  return { connection: new TrebleWifi({ http, native, storage }), http, native, storage, state, values, requests,
    credentials, saved, discoveries: () => discoveries };
}

test('only verified paired metadata enables an automatic factory Wi-Fi read', async () => {
  const f = fixture();
  f.connection.rememberBluetoothWifi({ ...pairedStatus, deviceId: otherId });
  assert.equal(await f.connection.read(), null);
  assert.equal(f.requests.length, 0);
  f.connection.rememberBluetoothWifi(pairedStatus);
  assert.equal((await f.connection.read()).effect.name, 'VU Meter');
  f.state.mode = 4;
  assert.equal((await f.connection.read()).effect.name, 'Fire');
  assert.deepEqual(f.requests, [
    { host: address, path: '/api/revision' }, { host: address, path: '/api/revision' }
  ]);
  const reopened = new TrebleWifi({ http: f.http, native: f.native, storage: f.storage });
  assert.equal((await reopened.read()).effect.name, 'Fire');
  assert.deepEqual(f.requests.at(-1), { host: address, path: '/api/revision' });
  assert.deepEqual(f.credentials, []);
});

test('uses a vaulted credential for a paired lamp with a custom Wi-Fi password', async () => {
  const f = fixture();
  f.connection.rememberBluetoothWifi({ ...pairedStatus, usingDefaultPassword: false });
  assert.equal(await f.connection.read(), null);
  assert.equal(f.requests.length, 0);
  f.values.credential = 'synthetic-local-fixture';
  assert.equal((await f.connection.read()).id, trebleId);
  assert.deepEqual(f.requests, [{ host: address, path: '/api/revision', authorized: true }]);
  assert.deepEqual(f.credentials, [trebleId, trebleId]);
  assert.doesNotMatch([...f.saved.values()].join(), /synthetic-local-fixture/);
});

test('wrong identities and unsafe addresses are ignored while a matching discovery can recover', async () => {
  const f = fixture();
  f.connection.rememberBluetoothWifi(pairedStatus);
  f.values.id = otherId;
  f.values.lamps = [
    { id: trebleId, address: 'https://outside.example.test' },
    { id: otherId, name: 'Treble Clef', address: '192.168.12.72' },
    { id: trebleId, address: newAddress }
  ];
  assert.equal(await f.connection.read(), null);
  assert.equal(f.discoveries(), 1);
  assert.equal(f.requests.some(request => request.host === newAddress), false);
  await new Promise(resolve => setImmediate(resolve));
  f.values.id = trebleId;
  f.values.beforeRequest = async url => url.hostname === address ? { status: 404 } : null;
  assert.equal((await f.connection.read()).id, trebleId);
  assert.deepEqual(f.requests.at(-1), { host: newAddress, path: '/api/revision' });
  assert.equal(f.requests.some(request => ['outside.example.test', '192.168.12.72'].includes(request.host)), false);
});

test('a dropped active Wi-Fi route yields to Bluetooth before trying alternate Wi-Fi addresses', async () => {
  const f = fixture();
  f.connection.rememberBluetoothWifi(pairedStatus);
  assert.equal((await f.connection.read()).id, trebleId);
  f.values.beforeRequest = async url => url.hostname === address ? { status: 503 } : null;
  assert.equal(await f.connection.read(), null);
  assert.deepEqual(f.requests, [
    { host: address, path: '/api/revision' }, { host: address, path: '/api/revision' }
  ]);
  assert.equal((await f.connection.read()).id, trebleId);
  assert.deepEqual(f.requests.at(-1), { host, path: '/api/revision' });
});

test('renegotiates firmware on the next boot and fences late reads when forgotten', async () => {
  const f = fixture();
  f.connection.rememberBluetoothWifi(pairedStatus);
  assert.equal((await f.connection.read()).effect.name, 'VU Meter');
  f.state.bootSession = '3'.repeat(16);
  f.values.firmware = '1.15.15';
  assert.equal((await f.connection.read()).effect.name, 'Effect 46');
  assert.deepEqual(f.requests.map(({ path }) => path), ['/api/revision', '/api/revision', '/api/descriptor']);
  let release;
  const awaitingReply = new Promise(resolve => { release = resolve; });
  f.values.beforeRequest = () => awaitingReply;
  const late = f.connection.read();
  await new Promise(resolve => setImmediate(resolve));
  f.connection.clear();
  release(null);
  assert.equal(await late, null);
  assert.equal(await f.connection.read(), null);
  assert.equal(f.saved.size, 0);
});
