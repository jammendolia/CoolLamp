import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceInventory, LampDeviceSetup } from '../src/device-inventory.js';
import { SERVICE, COMMAND, CONTROL, STATE } from '../../mobile/src/protocol.js';
import { WIFI_SETUP } from '../../mobile/src/wifi-setup.js';

const accessoryId = 'aa9d9200-a859-4672-b3bd-66393c176ef0';
const otherAccessoryId = 'f97131d4-fa7e-484d-8f7c-75f598403ccb';
const id = '110010000002';
const otherId = 'ab4270625c18';
const name = 'CoolLamp-100011';
const candidate = { deviceId: accessoryId, name, rssi: -37 };
const announcement = { ...candidate, name: 'CoolLamp' };
const identityCharacteristic = '7b610006-6e2b-4f3d-9a71-28e45c001001';
const setupCharacteristic = '7b61000e-6e2b-4f3d-9a71-28e45c001001';
const bootSession = '2'.repeat(16);
const incarnation = '3'.repeat(32);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const asData = value => new DataView(encoder.encode(value).buffer);

function fixture({ setupGrant, extendedCatalog = false, credential } = {}) {
  const data = new Map();
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  const wifi = { version: 1, phase: 0, error: 0, scanId: 2, count: 1, connected: false, ssid: '', address: '0.0.0.0',
    hostname: 'coollamp-100011.local', deviceId: id, usingDefaultPassword: true };
  const network = { version: 1, scanId: 2, index: 0, ssid: 'Test network', rssi: -29, open: false };
  const lamp = { id, lanId: id, name, groupRole: 0, mode: 1, power: false, brightness: 83, lanternOnline: true,
    loseReply: false, ignoreBrightness: false, active: false, paused: false, visualCount: 0, leader: otherId,
    groupPageFailures: 0, groupPost: null, bootSession, token: 'fixture-token', incarnation };
  const entries = [
    { id: 1, name: 'Pacifica', category: 'calm', speed: true },
    { id: 2, name: 'Hidden on this lamp', category: 'other', speed: false, available: false },
    { id: 3, name: 'Fire', category: 'fire', speed: true }
  ];
  if (extendedCatalog) {
    for (let slot = 4; slot <= 47; slot++) entries.push({ id: slot, name: `Effect ${slot}`, category: 'other', speed: true });
  }
  const deviceState = () => ({ bootSession: lamp.bootSession, version: 1, nextCommandId: '0000000000000005', target: lamp.id, revision: 4,
    power: lamp.power, mode: lamp.mode, brightness: lamp.brightness, syncRole: lamp.groupRole });
  const descriptor = () => ({ descriptorVersion: 2, deviceId: lamp.id, firmwareVersion: '1.15.19', state: deviceState(),
    model: { version: 1, id: 'treble-clef', displayName: 'Treble Clef', artworkFamily: 'treble-clef', hardwareRevision: 'rev-a', preconfigured: true },
    limits: { groupMembers: 32, legacyGroupMembers: 9, localPresence: 16, forwardingHops: 4, bleConnections: 1, bleBonds: 3,
      requestBytes: 1024, responseBytes: 8192, schemaPageEntries: 4, schemaPageBytes: 4096, receipts: 8, receiptLifetimeMs: 120000, appearanceWriteIntervalMs: 2000 },
    capabilities: { catalogVersions: [1, 2], sceneVersions: [2, 3], control: ['command-receipts-v1'], persistence: [], updates: [], commissioning: [] } });
  const writes = [];
  const httpCalls = [];
  const groupHttp = [];
  const connections = [];
  const disconnections = [];
  const proof = [];
  const lightChanges = [];
  const groupChanges = [];
  const syncStatus = () => ({ version: 3, role: lamp.groupRole, active: lamp.active, paused: lamp.paused, count: lamp.visualCount,
    leader: lamp.groupRole === 2 ? lamp.leader : lamp.groupRole === 1 ? lamp.id : '', incarnation: lamp.incarnation });
  function applyLight(fields, route) {
    assert.equal(fields.target, lamp.id);
    assert.equal(fields.bootSession, bootSession);
    lightChanges.push({ fields, route });
    if (fields.mode) lamp.mode = Number(fields.mode);
    if (fields.power) lamp.power = Number(fields.power) === 1;
    if (fields.brightness && !lamp.ignoreBrightness) lamp.brightness = Number(fields.brightness);
    return { version: 1, target: lamp.id, bootSession, requestBoot: bootSession, revision: 5,
      commandId: fields.commandId, outcome: 'executed', executed: true, persisted: false, httpStatus: 200 };
  }
  function applyGroup(fields, route) {
    assert.equal(fields.expectedIncarnation, lamp.incarnation);
    assert.equal(lamp.groupRole, 2);
    groupChanges.push({ ...fields, route });
    lamp.paused = fields.action === 'pause';
    lamp.active = false;
    lamp.visualCount = 0;
    return 'Group state saved.';
  }
  let listener, disconnect, request, networkDetails, wifiReply;
  const binaryState = seq => new DataView(Uint8Array.of(1, seq, 0, Math.min(lamp.mode, 29), lamp.brightness,
    Number(lamp.power), 29, 255, 2, 0, 0, 0, 0, 0, 0, 0).buffer);
  function page(response) {
    const bytes = encoder.encode(typeof response === 'string' ? response : JSON.stringify(response));
    const offset = request?.offset || 0;
    const chunk = bytes.slice(offset, offset + 480);
    const packet = new DataView(new ArrayBuffer(chunk.length + 12));
    packet.setUint8(0, 1);
    packet.setUint16(1, request?.tx || 0, true);
    packet.setUint8(3, request?.endpoint || 0);
    packet.setUint16(4, 200, true);
    packet.setUint16(6, bytes.length, true);
    packet.setUint16(8, offset, true);
    packet.setUint16(10, chunk.length, true);
    new Uint8Array(packet.buffer).set(chunk, 12);
    return packet;
  }

  const ble = {
    async initialize() {},
    async getDevices(ids) { assert.deepEqual(ids, [accessoryId]); return [candidate]; },
    async connect(selected, onDisconnect) { assert.equal(selected, accessoryId); connections.push(selected); disconnect = onDisconnect; },
    async disconnect(selected) { disconnections.push(selected); request = null; disconnect?.(); },
    async startNotifications(selected, service, characteristic, callback) {
      assert.deepEqual([selected, service, characteristic], [accessoryId, SERVICE, STATE]);
      listener = callback;
    },
    async read(selected, service, characteristic) {
      assert.deepEqual([selected, service], [accessoryId, SERVICE]);
      if (characteristic === setupCharacteristic) {
        proof.push('button check');
        return new DataView(Uint8Array.of(setupGrant()).buffer);
      }
      if (characteristic === STATE) {
        proof.push('protected state');
        return binaryState(0);
      }
      if (characteristic === WIFI_SETUP) return asData(JSON.stringify(wifiReply));
      if (characteristic === identityCharacteristic) {
        proof.push('protected identity');
        return asData(lamp.id);
      }
      assert.equal(characteristic, CONTROL);
      if (!request) return page({ version: 1, capabilities: ['control'], maxRequest: 1024, maxResponse: 8192, pageBytes: 480, firmware: '1.15.19' });
      assert.equal(request.committed, true);
      if (request.endpoint === 45) return page(deviceState());
      if (request.endpoint === 26) return page(entries);
      if (request.endpoint === 40) return page(descriptor());
      if (request.endpoint === 2) return page(syncStatus());
      const fields = Object.fromEntries(new URLSearchParams(decoder.decode(Uint8Array.from(request.body))));
      if (request.endpoint === 42) return page(request.reply ??= applyLight(fields, 'bluetooth'));
      if (request.endpoint === 4) return page(request.reply ??= applyGroup(fields, 'bluetooth'));
      assert.equal(request.endpoint, 13);
      assert.equal(request.method, 2);
      lamp.name = fields.name;
      return page('Lamp name saved.');
    },
    async write(selected, service, characteristic, frame) {
      assert.deepEqual([selected, service, characteristic], [accessoryId, SERVICE, COMMAND]);
      const bytes = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength);
      const op = bytes[2];
      writes.push(op);
      if (op === 22) request = bytes[5] ? { tx: frame.getUint16(3, true), endpoint: bytes[5], method: bytes[6], body: [], offset: 0 } : null;
      else if (op === 23) request.body.push(...bytes.slice(7));
      else if (op === 24) request.committed = true;
      else if (op === 25) request.offset = frame.getUint16(5, true);
      else if (op === 14) {
        if (bytes[3] === 1) wifi.phase = 2;
        wifiReply = wifi;
      } else if (op === 15) wifiReply = network;
      else if (op === 16) networkDetails = { size: bytes[3], bytes: [] };
      else if (op === 17) networkDetails.bytes.push(...bytes.slice(4));
      else if (op === 18) {
        wifi.ssid = decoder.decode(Uint8Array.from(networkDetails.bytes.slice(0, networkDetails.size)));
        wifi.phase = 4;
        wifi.address = '192.168.80.51';
        wifi.connected = true;
        wifiReply = wifi;
      } else if (op === 1) lamp.power = bytes[3] === 1;
      else if (op === 2) { if (!lamp.ignoreBrightness) lamp.brightness = bytes[3]; }
      else if (op === 3) lamp.mode = bytes[3];
      else assert.fail(`Unexpected lamp command ${op}`);
      listener(binaryState(bytes[1]));
    }
  };
  const http = { async request({ url, method, headers, data, connectTimeout, readTimeout }) {
    const { pathname: path, origin } = new URL(url);
    httpCalls.push({ path, method });
    if (!lamp.lanternOnline) throw Error('Unavailable');
    if (lamp.accessPassword && headers?.Authorization !== 'Basic ' + Buffer.from('lamp:' + lamp.accessPassword).toString('base64')) {
      return { status: 401, data: 'Sign in.' };
    }
    const ok = value => ({ status: 200, data: value });
    if (path === '/api/revision') return ok({ ...deviceState(), target: lamp.lanId });
    if (path === '/api/descriptor') return ok({ ...descriptor(), deviceId: lamp.lanId });
    if (path === '/api/effects') return ok(entries);
    if (path === '/api/state/current') return ok({ deviceId: lamp.lanId, token: lamp.token, stateView: 1,
      hostname: wifi.hostname, mode: lamp.mode, power: lamp.power, brightness: lamp.brightness, catalogVersion: 1, sync: syncStatus(),
      effects: entries.map(item => item.name), colors: entries.map(({ id: slot }) => slot === lamp.mode ? [0, 0, 0, 0] : null),
      effectOptions: entries.map(({ id: slot }) => slot === lamp.mode ? [55, 80, 0, 255, 255, 255] : null) });
    if (path === '/api/state/patch') {
      assert.equal(headers['X-Lamp-Token'], lamp.token);
      const receipt = applyLight(Object.fromEntries(new URLSearchParams(data)), 'wifi');
      if (lamp.loseReply) throw Error('Reply was lost');
      return ok(receipt);
    }
    if (path === '/api/sync' || path === '/api/sync/page') {
      const validToken = headers['X-Lamp-Token'] === lamp.token;
      groupHttp.push({ path, origin, validToken, connectTimeout, readTimeout });
      if (!validToken) return { status: 403, data: 'Refresh the page and try again.' };
    }
    if (path === '/api/sync') {
      const fields = Object.fromEntries(new URLSearchParams(data));
      const apply = () => ok(applyGroup(fields, 'wifi'));
      return lamp.groupPost ? lamp.groupPost(apply) : apply();
    }
    if (path === '/api/sync/page') {
      assert.equal(data, 'cursor=0');
      if (lamp.groupPageFailures > 0 && httpCalls.some(call => call.path === '/api/sync')) {
        lamp.groupPageFailures--;
        return { status: 503, data: 'Another response is pending. This request was not executed.' };
      }
      return ok(syncStatus());
    }
    assert.fail(`Unexpected HTTP path ${path}`);
  } };
  const inventory = new DeviceInventory({ storage });
  return { inventory, setup: new LampDeviceSetup({ ble, http, inventory, credential }), storage, data, ble, http, lamp, writes, connections, disconnections,
    httpCalls, groupHttp, proof, lightChanges, groupChanges,
    loseConnection() { disconnect(); } };
}

test('explicit pairing verifies the protected ID before saving and deduplicates the directory', async () => {
  const f = fixture();
  assert.deepEqual(f.inventory.items, []);
  await assert.rejects(f.setup.pair({ candidate: { ...candidate, name: 'Unrelated' } }), /nearby CoolLamp/);
  await assert.rejects(f.setup.pair({ candidate, expectedId: otherId }), /identity did not match/i);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.inventory.items, []);
  const paired = await f.setup.pair({ candidate });
  assert.equal(paired.device.id, id);
  assert.equal(paired.device.setupComplete, false);
  assert.equal(paired.route, 'bluetooth');
  await f.setup.pair({ candidate });
  assert.equal(f.inventory.items.length, 1);
  assert.equal(f.proof.includes('button check'), false);
  const known = new DeviceInventory({ storage: f.storage });
  assert.equal(known.get(id).accessoryId, accessoryId);
});

test('nearby setup waits for the button before protected access and keeps the same connection for Wi-Fi', async () => {
  let pressed = false;
  let cues = 0;
  const f = fixture({ setupGrant: () => Number(pressed) });
  const paired = await f.setup.pairNearby({ candidate: announcement, onBlink() {
    cues++;
    assert.deepEqual(f.proof, ['button check']);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.inventory.items, []);
    pressed = true;
  } });
  assert.equal(cues, 1);
  assert.deepEqual(f.proof, ['button check', 'button check', 'protected state', 'protected identity']);
  assert.equal(paired.device.id, id);
  assert.equal(paired.device.setupComplete, false);
  const joined = await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  assert.equal(joined.wifi.connected, true);
  assert.deepEqual(f.connections, [accessoryId]);
});

test('leaving nearby setup stops before protected reads and manual pairing remains available', async () => {
  const f = fixture({ setupGrant: () => 0 });
  const abort = new AbortController();
  const opening = f.setup.pairNearby({ candidate: announcement, signal: abort.signal, onBlink() { abort.abort(); } });
  await assert.rejects(opening, { name: 'AbortError' });
  assert.deepEqual(f.inventory.items, []);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.proof, ['button check']);
  const paired = await f.setup.pair({ candidate });
  assert.equal(paired.device.id, id);
  assert.deepEqual(f.proof, ['button check', 'protected state', 'protected identity']);
});

test('disconnecting while the lamp blinks cancels the same-connection setup', async () => {
  const f = fixture({ setupGrant: () => 0 });
  const opening = f.setup.pairNearby({ candidate: announcement, onBlink() { f.loseConnection(); } });
  await assert.rejects(opening, /disconnected/);
  assert.deepEqual(f.proof, ['button check']);
  assert.deepEqual(f.inventory.items, []);
  assert.deepEqual(f.writes, []);
});

test('an unavailable nearby setup cue and an unexpected protected identity cannot add a device', async () => {
  let state = 2;
  const f = fixture({ setupGrant: () => state });
  await assert.rejects(f.setup.pairNearby({ candidate: announcement, onBlink() { assert.fail('Cue was never active'); } }));
  assert.deepEqual(f.proof, ['button check']);
  state = 0;
  await assert.rejects(f.setup.pairNearby({ candidate: announcement, expectedId: otherId, onBlink() { state = 1; } }), /identity did not match/i);
  assert.deepEqual(f.inventory.items, []);
  assert.deepEqual(f.writes, []);
});

test('nearby setup recovers once from a malformed initial state on the same peripheral without reopening setup', async () => {
  let pressed = false;
  const f = fixture({ setupGrant: () => Number(pressed) });
  const read = f.ble.read;
  f.ble.read = async (...args) => {
    const state = await read(...args);
    if (args[2] === STATE && f.connections.length === 1) return new DataView(new ArrayBuffer(1));
    return state;
  };
  const phases = [];
  const paired = await f.setup.pairNearby({ candidate: announcement,
    onBlink() { phases.push('blink'); pressed = true; },
    onPairing() { phases.push('pairing'); assert.deepEqual(f.proof, ['button check', 'button check']); },
    onReconnecting() {
      phases.push('reconnecting');
      assert.deepEqual(f.inventory.items, []);
      assert.deepEqual(f.writes, []);
    }
  });
  assert.deepEqual(phases, ['blink', 'pairing', 'reconnecting']);
  assert.deepEqual(f.connections, [accessoryId, accessoryId]);
  assert.deepEqual(f.proof, ['button check', 'button check', 'protected state', 'protected state', 'protected identity']);
  assert.equal(paired.device.id, id);
  assert.equal(paired.wifi.connected, false);
});

test('a known link loss during the protected read can recover, but a second failure stops', async () => {
  let pressed = false;
  let recoveries = 0;
  const f = fixture({ setupGrant: () => Number(pressed) });
  const read = f.ble.read;
  f.ble.read = async (...args) => {
    if (args[2] !== STATE) return read(...args);
    if (f.connections.length === 1) f.loseConnection();
    throw Error('Read timeout.');
  };
  await assert.rejects(f.setup.pairNearby({ candidate: announcement,
    onBlink() { pressed = true; }, onReconnecting() { recoveries++; }
  }), /Read timeout/);
  assert.equal(recoveries, 1);
  assert.deepEqual(f.connections, [accessoryId, accessoryId]);
  assert.deepEqual(f.proof, ['button check', 'button check']);
  assert.deepEqual(f.inventory.items, []);
  assert.deepEqual(f.writes, []);
});

test('a native characteristic error reading identity can recover without accepting a different known identity', async () => {
  let pressed = false;
  const f = fixture({ setupGrant: () => Number(pressed) });
  const read = f.ble.read;
  f.ble.read = async (...args) => {
    if (args[2] === identityCharacteristic && f.connections.length === 1) throw Error('Characteristic not found.');
    return read(...args);
  };
  const paired = await f.setup.pairNearby({ candidate: announcement, onBlink() { pressed = true; } });
  assert.equal(paired.device.id, id);
  assert.deepEqual(f.connections, [accessoryId, accessoryId]);

  const g = fixture({ setupGrant: () => Number(pressed) });
  pressed = false;
  const listen = g.ble.startNotifications;
  g.ble.startNotifications = async (...args) => {
    if (g.connections.length === 1) throw Error('Characteristic not found.');
    return listen(...args);
  };
  await assert.rejects(g.setup.pairNearby({ candidate: announcement, onBlink() { pressed = true; },
    onReconnecting() { g.lamp.id = otherId; }
  }), /identity did not match/i);
  assert.deepEqual(g.connections, [accessoryId, accessoryId]);
  assert.deepEqual(g.inventory.items, []);
  assert.deepEqual(g.writes, []);
});

test('after a button press, authorization failure, a plain timeout, and user cancellation never reconnect', async () => {
  const failures = ['Failed to encrypt the connection.', 'Read timeout.', 'user-cancelled'];
  for (const failure of failures) {
    let pressed = false;
    const abort = new AbortController();
    const f = fixture({ setupGrant: () => Number(pressed) });
    const read = f.ble.read;
    f.ble.read = async (...args) => {
      if (args[2] === STATE) throw Error(failure);
      return read(...args);
    };
    await assert.rejects(f.setup.pairNearby({ candidate: announcement, signal: abort.signal,
      onBlink() { pressed = true; }, onPairing() { if (failure === 'user-cancelled') abort.abort(); },
      onReconnecting() { assert.fail('A cancelled or unauthorized setup must not retry'); }
    }));
    assert.deepEqual(f.connections, [accessoryId]);
    assert.deepEqual(f.inventory.items, []);
    assert.deepEqual(f.writes, []);
  }
});

test('a disconnect does not obscure an explicit denial from the protected identity read', async () => {
  let pressed = false;
  const f = fixture({ setupGrant: () => Number(pressed) });
  const read = f.ble.read;
  f.ble.read = async (...args) => {
    if (args[2] !== identityCharacteristic) return read(...args);
    f.loseConnection();
    throw Error('Insufficient authorization.');
  };
  await assert.rejects(f.setup.pairNearby({ candidate: announcement, onBlink() { pressed = true; },
    onReconnecting() { assert.fail('A denied identity read must not retry'); }
  }));
  assert.deepEqual(f.connections, [accessoryId]);
  assert.deepEqual(f.inventory.items, []);
  assert.deepEqual(f.writes, []);
});

test('scans, joins, and stores a lamp name and room independently from the Wi-Fi password', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  assert.deepEqual(await f.setup.scanWifi(), [{ ssid: 'Test network', rssi: -29, open: false }]);
  const key = 'fixture-network-secret';
  const joined = await f.setup.configureWifi({ ssid: 'Test network', password: key });
  assert.equal(joined.wifi.connected, true);
  assert.equal(joined.device.wifiAddress, 'http://192.168.80.51');
  const completed = await f.setup.finish({ name: 'Music Room Lamp', room: 'Music Room' });
  assert.equal(f.lamp.name, 'Music Room Lamp');
  assert.deepEqual([completed.device.name, completed.device.room, completed.device.style, completed.device.setupComplete],
    ['Music Room Lamp', 'Music Room', 'treble-clef', true]);
  assert.equal([...f.data.values()].join().includes(key), false);
  assert.equal(JSON.stringify(joined).includes(key), false);
});

test('a stale LAN identity falls back to the saved Bluetooth connection without another pairing', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.finish({ name: 'Desk Lamp' });
  await f.setup.disconnect();
  const reopened = new LampDeviceSetup({ ble: f.ble, http: { async request() { return { status: 200, data: { target: otherId } }; } },
    inventory: new DeviceInventory({ storage: f.storage }) });
  assert.equal((await reopened.read(id)).state.target, id);
  assert.equal(f.connections.length, 2);
});

test('uses real effect availability and confirmed Wi-Fi controls before falling back to Bluetooth', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.finish({ name: 'Desk Lamp' });
  const fresh = await f.setup.read(id);
  assert.equal(fresh.route, 'wifi');
  assert.deepEqual((await f.setup.effects(id)).map(record => record.id), [1, 3]);
  await assert.rejects(f.setup.selectEffect(id, 2), /unavailable/);
  assert.equal((await f.setup.selectEffect(id, 3)).state.mode, 3);
  assert.equal((await f.setup.setPower(id, true)).state.power, true);
  assert.deepEqual(f.httpCalls.filter(call => call.method === 'POST').map(call => call.path), ['/api/state/patch', '/api/state/patch']);
  f.lamp.lanternOnline = false;
  const changed = await f.setup.setPower(id, false);
  assert.equal(changed.route, 'bluetooth');
  assert.equal(changed.state.power, false);
  f.lamp.groupRole = 2;
  await assert.rejects(f.setup.setPower(id, true), /Open the group/);
  assert.equal(f.lamp.power, false);
});

test('a lost command response requires readback and is never replayed over Bluetooth', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  f.lamp.loseReply = true;
  await assert.rejects(f.setup.setPower(id, true), { uncertain: true });
  assert.equal(f.lamp.power, true);
  assert.deepEqual(f.writes.filter(command => command === 1), []);
  await assert.rejects(f.setup.setPower(id, false), /Check the lamp’s current state/);
  assert.equal(f.httpCalls.filter(call => call.method === 'POST').length, 1);
  assert.equal((await f.setup.read(id)).state.power, true);
  f.lamp.loseReply = false;
  assert.equal((await f.setup.setPower(id, false)).state.power, false);
});

test('brightness uses confirmed device values over Wi-Fi and Bluetooth without turning an off lamp on', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  const posted = () => f.httpCalls.filter(call => call.method === 'POST').length;
  for (const level of [0, 256, 1.5, '128', NaN]) {
    await assert.rejects(f.setup.setBrightness(id, level), /Choose a brightness/);
  }
  assert.equal(posted(), 0);
  const lan = await f.setup.setBrightness(id, 255);
  assert.deepEqual([lan.route, lan.state.brightness, lan.state.power], ['wifi', 255, false]);
  assert.equal(posted(), 1);
  assert.deepEqual(f.writes.filter(command => command === 2), []);

  f.lamp.lanternOnline = false;
  const bluetooth = await f.setup.setBrightness(id, 1);
  assert.deepEqual([bluetooth.route, bluetooth.state.brightness, bluetooth.state.power], ['bluetooth', 1, false]);
  assert.deepEqual(f.lightChanges.map(({ route, fields }) => [route, fields.brightness]), [['wifi', '255'], ['bluetooth', '1']]);
  assert.deepEqual(f.writes.filter(command => command === 2), []);
  f.lamp.groupRole = 2;
  await assert.rejects(f.setup.setBrightness(id, 80), /Open the group/);
  assert.equal(f.lamp.brightness, 1);
});

test('a brightness acknowledgment with the wrong readback is uncertain and does not replay on Bluetooth', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  f.lamp.ignoreBrightness = true;
  await assert.rejects(f.setup.setBrightness(id, 117), { uncertain: true });
  await assert.rejects(f.setup.setBrightness(id, 118), /Check the lamp’s current state/);
  assert.equal(f.httpCalls.filter(call => call.method === 'POST').length, 1);
  assert.deepEqual(f.writes.filter(command => command === 2), []);
  assert.equal((await f.setup.read(id)).state.brightness, 83);
});

test('forget survives reopen, disconnects just the forgotten active lamp and sends no device command', async () => {
  const f = fixture();
  const { device } = await f.setup.pair({ candidate });
  const other = f.inventory.saveVerified({ ...device, id: otherId, accessoryId: otherAccessoryId }, otherId);
  const writes = [...f.writes];
  assert.equal(await f.setup.forget(otherId), other);
  assert.deepEqual(f.disconnections, []);
  assert.deepEqual(f.writes, writes);
  assert.deepEqual(new DeviceInventory({ storage: f.storage }).items, [device]);

  f.inventory.saveVerified(other, otherId);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(f.setup.forget(id, { signal: abort.signal }), { name: 'AbortError' });
  assert.deepEqual(f.disconnections, []);
  assert.equal(await f.setup.forget(id), device);
  assert.deepEqual(f.disconnections, [accessoryId]);
  assert.deepEqual(f.writes, writes);
  assert.deepEqual(f.httpCalls, []);
  assert.deepEqual(new DeviceInventory({ storage: f.storage }).items, [other]);
  await assert.rejects(f.setup.read(id), /Choose a lamp from Devices/);
});

test('a failed local save leaves the forgotten lamp available to reconnect', async () => {
  const f = fixture();
  const { device } = await f.setup.pair({ candidate });
  f.storage.setItem = () => { throw Error('Storage unavailable'); };
  await assert.rejects(f.setup.forget(id), /Storage unavailable/);
  assert.equal(f.inventory.get(id), device);
  assert.deepEqual(new DeviceInventory({ storage: f.storage }).items, [device]);
});

test('live Bluetooth participation distinguishes a follower handoff from waiting and a local pause', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  Object.assign(f.lamp, { groupRole: 2, active: false, visualCount: 2 });
  let state = (await f.setup.read(id)).state;
  assert.deepEqual(state.group, { role: 2, active: true, paused: false, leader: otherId, incarnation, canControl: false, version: 3 });
  await assert.rejects(f.setup.pauseFollowing(id), /Check this lamp’s group/);
  await assert.rejects(f.setup.setPower(id, false), /Open the group/);
  assert.deepEqual(f.groupChanges, []);
  assert.deepEqual(f.lightChanges, []);

  f.lamp.visualCount = 0;
  state = (await f.setup.read(id)).state;
  assert.deepEqual(state.group, { role: 2, active: false, paused: false, leader: otherId, incarnation, canControl: false, version: 3 });
  await assert.rejects(f.setup.setBrightness(id, 90), /Open the group/);
  await assert.rejects(f.setup.pauseFollowing(id, { expectedLeader: id }), /Check this lamp’s group/);
  const paused = await f.setup.pauseFollowing(id, { expectedLeader: otherId });
  assert.equal(paused.state.group.canControl, true);
  assert.equal((await f.setup.setBrightness(id, 90)).state.brightness, 90);
  assert.deepEqual(f.lightChanges.map(change => change.route), ['bluetooth']);
  assert.deepEqual(f.writes.filter(command => command <= 3), []);
  const resumed = await f.setup.resumeFollowing(id, { expectedLeader: otherId });
  assert.equal(resumed.state.group.paused, false);
  assert.deepEqual(f.groupChanges, [
    { action: 'pause', expectedIncarnation: incarnation, route: 'bluetooth' },
    { action: 'resume', expectedIncarnation: incarnation, route: 'bluetooth' }
  ]);
});

test('a standalone lamp selects extended effects over BLE using actual catalog and revision despite a legacy status byte', async () => {
  const f = fixture({ extendedCatalog: true });
  await f.setup.pair({ candidate });
  const result = await f.setup.selectEffect(id, 47);
  assert.equal(result.route, 'bluetooth');
  assert.equal(result.state.mode, 47);
  assert.equal(result.state.group.canControl, true);
  assert.equal(f.lightChanges[0].fields.mode, '47');
  assert.deepEqual(f.writes.filter(command => command === 3 || command === 12), []);
});

test('LAN-only admission verifies canonical identity, preserves the saved group, and never invents a Bluetooth route', async () => {
  const f = fixture();
  const locator = { id, name: 'Fixture lamp A', room: 'Living room', address: '192.168.80.51' };
  f.lamp.lanId = otherId;
  await assert.rejects(f.setup.rememberLan(locator), /Invalid lamp descriptor/);
  assert.deepEqual(f.inventory.items, []);
  f.lamp.lanId = id;
  Object.assign(f.lamp, { groupRole: 2, active: true, visualCount: 2 });
  const joined = await f.setup.rememberLan(locator);
  assert.equal(joined.device.accessoryId, null);
  assert.equal(joined.device.room, 'Living room');
  assert.equal(joined.state.group.active, true);
  assert.equal(joined.state.group.leader, otherId);
  const reloaded = new DeviceInventory({ storage: f.storage }).get(id);
  assert.equal(reloaded.accessoryId, null);
  assert.equal(reloaded.room, 'Living room');
  assert.equal((await f.setup.rememberLan({ ...locator, room: 'Another room' })).device.room, 'Living room');
  await assert.rejects(f.setup.setPower(id, false), /Open the group/);
  assert.deepEqual(f.lightChanges, []);

  Object.assign(f.lamp, { active: false, visualCount: 0 });
  const paused = await f.setup.pauseFollowing(id, { expectedLeader: otherId });
  assert.equal(paused.route, 'wifi');
  assert.equal(paused.state.group.canControl, true);
  assert.equal((await f.setup.selectEffect(id, 3)).state.mode, 3);
  assert.equal((await f.setup.resumeFollowing(id)).state.group.paused, false);
  assert.deepEqual(f.lightChanges.map(change => change.route), ['wifi']);
  assert.deepEqual(f.groupChanges.map(change => change.route), ['wifi', 'wifi']);
  f.lamp.lanternOnline = false;
  await assert.rejects(f.setup.read(id));
  await assert.rejects(f.setup.setBrightness(id, 30));
  assert.deepEqual(f.connections, []);
});

test('a lamp with a private access password resumes over Wi-Fi after reopening the preview', async () => {
  const saved = new Map();
  const credential = async ({ id, value }) => {
    if (value === undefined) return { value: saved.get(id) ?? '' };
    if (value) saved.set(id, value);
    else saved.delete(id);
  };
  const f = fixture({ credential });
  const lamp = { id, name: 'Fixture lamp A', address: '192.168.80.51' };
  const password = 'fixture-private-access';
  Object.assign(f.lamp, { accessPassword: password, groupRole: 2, active: false, paused: true, visualCount: 0 });

  await assert.rejects(f.setup.rememberLan(lamp), { needsPassword: true, wifiAddress: 'http://192.168.80.51' });
  await assert.rejects(f.setup.rememberLan(lamp, { password: 'fixture-wrong-access' }), { needsPassword: true });
  f.lamp.lanId = otherId;
  await assert.rejects(f.setup.rememberLan(lamp, { password }), /Invalid lamp descriptor/);
  assert.deepEqual([...saved.keys()], []);
  assert.deepEqual(f.inventory.items, []);
  assert.deepEqual(f.groupChanges, []);

  f.lamp.lanId = id;
  const connected = await f.setup.rememberLan(lamp, { password });
  assert.equal(connected.state.group.paused, true);
  assert.equal(connected.device.factoryWifiAccess, false);
  assert.equal(saved.has(id), true);
  const inventory = new DeviceInventory({ storage: f.storage });
  assert.equal(inventory.get(id).accessoryId, null);
  const reopened = new LampDeviceSetup({ ble: f.ble, http: f.http, inventory, credential });
  assert.equal((await reopened.read(id)).route, 'wifi');
  const result = await reopened.resumeFollowing(id, { expectedLeader: otherId });
  assert.equal(result.state.group.paused, false);
  assert.deepEqual(f.groupChanges, [{ action: 'resume', expectedIncarnation: incarnation, route: 'wifi' }]);
  assert.deepEqual(f.connections, []);
  assert.equal(JSON.stringify({ connected, result }).includes(password), false);
  assert.equal([...f.data.values()].join().includes(password), false);
  await reopened.forget(id);
  assert.equal(saved.has(id), false);
});

test('forget persists a tombstone that prevents LAN suggestions from silently recreating a lamp', async () => {
  const f = fixture();
  const locator = { id, name: 'Fixture lamp A', address: '192.168.80.51' };
  await f.setup.rememberLan(locator);
  await f.setup.forget(id);
  assert.equal(new DeviceInventory({ storage: f.storage }).wasForgotten(id), true);
  const calls = f.httpCalls.length;
  await assert.rejects(f.setup.rememberLan(locator), /removed from this app/);
  assert.equal(f.httpCalls.length, calls);
  await f.setup.pair({ candidate });
  assert.equal(f.inventory.wasForgotten(id), false);
  assert.equal(new DeviceInventory({ storage: f.storage }).get(id).accessoryId, accessoryId);
});

async function pausedLan(f) {
  Object.assign(f.lamp, { groupRole: 2, paused: true });
  await f.setup.rememberLan({ id, name: 'Fixture lamp A', address: '192.168.80.51' });
  f.httpCalls.length = 0;
}

test('return reuses exact-target access and reads only compact status before the single fenced command', async () => {
  const f = fixture();
  await pausedLan(f);
  f.lamp.groupPageFailures = 1;
  const result = await f.setup.resumeFollowing(id, { expectedLeader: otherId });
  const { action, outcome, delivery } = result.groupChange;
  assert.deepEqual([action, outcome, delivery.kind, delivery.status, delivery.fastPreflight], ['resume', 'rejoining', 'ack', 200, true]);
  assert.equal(delivery.elapsedMs % 10, 0);
  assert.equal(result.state.group.paused, false);
  assert.equal(result.state.group.active, false);
  assert.deepEqual(f.httpCalls.map(call => `${call.method} ${call.path}`), [
    'GET /api/revision', 'POST /api/sync/page', 'POST /api/sync', 'POST /api/sync/page', 'POST /api/sync/page', 'GET /api/revision'
  ]);
  assert.deepEqual(f.groupHttp.find(call => call.path === '/api/sync'), { path: '/api/sync', origin: 'http://192.168.80.51',
    validToken: true, connectTimeout: 6750, readTimeout: 6750 });
  assert.deepEqual(f.groupChanges, [{ action: 'resume', expectedIncarnation: incarnation, route: 'wifi' }]);
  assert.deepEqual(f.connections, []);
});

test('a native failure or 503 with readback still paused never replays Return to group', async () => {
  const cases = [['deadline', null, () => { throw Error('Native read timeout.'); }], ['http', 503, () => ({ status: 503, data: 'Busy' })]];
  for (const [kind, status, groupPost] of cases) {
    const f = fixture();
    await pausedLan(f);
    f.lamp.groupPost = groupPost;
    const result = await f.setup.resumeFollowing(id);
    const { action, outcome, delivery } = result.groupChange;
    assert.deepEqual([action, outcome, delivery.kind, delivery.status, delivery.fastPreflight], ['resume', 'unchanged', kind, status, true]);
    assert.equal(result.state.group.paused, true);
    assert.equal(f.httpCalls.filter(call => call.path === '/api/sync').length, 1);
    assert.deepEqual(f.groupChanges, []);
    assert.deepEqual(f.connections, []);
  }
});

test('lost acknowledgment with verified active readback reports following with no second command', async () => {
  const f = fixture();
  await pausedLan(f);
  f.lamp.groupPost = apply => {
    apply();
    Object.assign(f.lamp, { active: true, visualCount: 2 });
    throw Error('Native connection dropped after write.');
  };
  const resumed = await f.setup.resumeFollowing(id);
  assert.equal(resumed.groupChange.outcome, 'following');
  assert.equal(resumed.groupChange.delivery.kind, 'transport');
  assert.equal(resumed.state.group.active, true);
  assert.equal(f.httpCalls.filter(call => call.path === '/api/sync').length, 1);
});

test('accepted resume without readback stays pending until a fresh status check, which sends no mutation', async () => {
  const f = fixture();
  await pausedLan(f);
  f.lamp.groupPageFailures = 2;
  const result = await f.setup.resumeFollowing(id);
  assert.equal(result.groupChange.outcome, 'accepted');
  assert.equal(result.groupChange.delivery.kind, 'ack');
  assert.equal(result.state.group.paused, true);
  await assert.rejects(f.setup.pauseFollowing(id), /Check the lamp’s current state/);

  f.httpCalls.length = 0;
  Object.assign(f.lamp, { active: true, visualCount: 2 });
  const verified = await f.setup.checkFollowing(id, { expectedLeader: otherId });
  assert.equal(verified.state.group.paused, false);
  assert.equal(verified.state.group.active, true);
  assert.deepEqual(f.httpCalls, [{ path: '/api/revision', method: 'GET' }, { path: '/api/sync/page', method: 'POST' }]);
});

test('failure without verified status, a boot change, or a different LAN identity stays uncertain', async () => {
  for (const fault of ['unavailable', 'rebooted', 'different-target']) {
    const f = fixture();
    await pausedLan(f);
    f.lamp.groupPost = apply => {
      if (fault === 'unavailable') {
        f.lamp.groupPageFailures = 2;
        throw Error('Native read timeout.');
      }
      const reply = apply();
      if (fault === 'rebooted') f.lamp.bootSession = '4'.repeat(16);
      else f.lamp.lanId = otherId;
      return reply;
    };
    await assert.rejects(f.setup.resumeFollowing(id), { uncertain: true });
    assert.equal(f.httpCalls.filter(call => call.path === '/api/sync').length, 1);
    assert.deepEqual(f.connections, []);
  }
});

test('a new boot refreshes access before the one mutation without sending the old token', async () => {
  const f = fixture();
  await pausedLan(f);
  f.lamp.bootSession = '6'.repeat(16);
  f.lamp.token = 'replacement-token';
  const result = await f.setup.resumeFollowing(id);
  assert.equal(result.groupChange.outcome, 'rejoining');
  assert.equal(result.groupChange.delivery.fastPreflight, false);
  assert.deepEqual(f.httpCalls.map(call => call.path), [
    '/api/revision', '/api/state/current', '/api/revision', '/api/sync', '/api/sync/page', '/api/revision'
  ]);
  assert.equal(f.groupHttp.every(call => call.validToken), true);
  assert.equal(JSON.stringify(result).includes(f.lamp.token), false);
  assert.equal([...f.data.values()].join().includes(f.lamp.token), false);
  assert.equal(f.groupChanges.length, 1);
});

test('stale-group-token refusal refreshes only the read preflight', async () => {
  const f = fixture();
  await pausedLan(f);
  f.lamp.token = 'new-fixture-token';
  const resumed = await f.setup.resumeFollowing(id);
  assert.equal(resumed.groupChange.delivery.fastPreflight, false);
  assert.deepEqual(f.groupHttp.map(call => [call.path, call.validToken]), [
    ['/api/sync/page', false], ['/api/sync', true], ['/api/sync/page', true]
  ]);
});

test('a new LAN origin and wrong canonical identity cannot receive a cached token', async () => {
  const f = fixture();
  await pausedLan(f);
  f.lamp.lanId = otherId;
  await assert.rejects(f.setup.resumeFollowing(id), /Wi-Fi identity changed/);
  assert.deepEqual(f.groupHttp, []);

  f.lamp.lanId = id;
  const { device } = await f.setup.checkFollowing(id);
  f.inventory.saveVerified({ ...device, wifiAddress: 'http://192.168.80.52' }, id);
  f.lamp.token = 'new-origin-token';
  f.groupHttp.length = 0;
  const resumed = await f.setup.resumeFollowing(id);
  assert.equal(resumed.groupChange.delivery.fastPreflight, false);
  assert.deepEqual(f.groupHttp.map(call => [call.path, call.origin, call.validToken]), [
    ['/api/sync', 'http://192.168.80.52', true], ['/api/sync/page', 'http://192.168.80.52', true]
  ]);
});

test('a different incarnation cannot silently inherit a previously authorized return', async () => {
  const f = fixture();
  await pausedLan(f);
  f.lamp.incarnation = '8'.repeat(32);
  await assert.rejects(f.setup.resumeFollowing(id, { expectedLeader: otherId }), /saved group changed/);
  assert.deepEqual(f.groupChanges, []);
  assert.equal(f.httpCalls.some(call => call.path === '/api/sync'), false);
});
