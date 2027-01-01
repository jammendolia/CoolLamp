import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceInventory, LampDeviceSetup } from '../src/device-inventory.js';
import { CATALOG } from '../../mobile/src/catalog.js';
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

function fixture({ setupGrant, extendedCatalog = false, credential, authorization, onInitialize, model, currentState = false,
  entryCatalog = false } = {}) {
  const data = new Map();
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  const wifi = { version: 1, phase: 0, error: 0, scanId: 2, count: 1, connected: false, ssid: '', address: '0.0.0.0',
    hostname: 'coollamp-100011.local', deviceId: id, usingDefaultPassword: true };
  const network = { version: 1, scanId: 2, index: 0, ssid: 'Test network', rssi: -29, open: false };
  const lamp = { id, lanId: id, name, groupRole: 0, mode: 1, power: false, brightness: 83, lanternOnline: true,
    loseReply: false, ignoreBrightness: false, active: false, paused: false, visualCount: 0, leader: otherId,
    groupPageFailures: 0, groupPost: null, bootSession, token: 'fixture-token', incarnation, wifiSetupSupported: true };
  const entries = [
    { id: 1, name: 'Pacifica', category: 'calm', speed: true },
    { id: 2, name: 'Hidden on this lamp', category: 'other', speed: false, available: false },
    { id: 3, name: 'Fire', category: 'fire', speed: true }
  ];
  if (extendedCatalog || entryCatalog) {
    for (let slot = 4; slot <= (entryCatalog ? 56 : 47); slot++) {
      entries.push({ id: slot, name: `Effect ${slot}`, category: 'other', speed: true });
    }
  }
  const deviceState = () => ({ bootSession: lamp.bootSession, version: 1, nextCommandId: '0000000000000005', target: lamp.id, revision: 4,
    power: lamp.power, mode: lamp.mode, brightness: lamp.brightness, syncRole: lamp.groupRole });
  const descriptor = () => ({ descriptorVersion: 2, deviceId: lamp.id, firmwareVersion: '1.15.19', state: deviceState(),
    model: model ?? { version: 1, id: 'treble-clef', displayName: 'Treble Clef', artworkFamily: 'treble-clef', hardwareRevision: 'rev-a', preconfigured: true },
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
  const nameWrites = [];
  const nameWriteAttempts = [];
  const wifiNameWrites = [];
  const nameStateReads = [];
  const catalogEntryReads = [];
  lamp.bluetoothCatalogAttempts = 0;
  const syncStatus = () => ({ version: lamp.groupVersion ?? 3, role: lamp.groupRole, active: lamp.active, paused: lamp.paused, count: lamp.visualCount,
    leader: lamp.groupRole === 2 ? lamp.leader : lamp.groupRole === 1 ? lamp.id : '', incarnation: lamp.incarnation,
    ...(lamp.coordinatorSoloV1 && { coordinatorSoloV1: true }) });
  function applyLight(fields, route) {
    assert.equal(fields.target, lamp.id);
    assert.equal(fields.bootSession, lamp.bootSession);
    assert.equal(fields.individual, lamp.coordinatorSoloV1 && lamp.groupRole === 1 && lamp.paused ? '1' : undefined);
    lightChanges.push({ fields, route });
    if (fields.mode) lamp.mode = Number(fields.mode);
    if (fields.power) lamp.power = Number(fields.power) === 1;
    if (fields.brightness && !lamp.ignoreBrightness) lamp.brightness = Number(fields.brightness);
    return { version: 1, target: lamp.id, bootSession: lamp.bootSession, requestBoot: lamp.bootSession, revision: 5,
      commandId: fields.commandId, outcome: 'executed', executed: true, persisted: false, httpStatus: 200 };
  }
  function applyGroup(fields, route) {
    assert.equal(fields.expectedIncarnation, lamp.incarnation);
    assert(lamp.groupRole === 2 || lamp.groupRole === 1 && lamp.coordinatorSoloV1);
    groupChanges.push({ ...fields, route });
    lamp.paused = fields.action === 'pause';
    lamp.active = lamp.groupRole === 1 && !lamp.paused;
    lamp.visualCount = 0;
    return 'Group state saved.';
  }
  let listener, disconnect, request, networkDetails, wifiReply, catalogSlot;
  let advertisedEffectCount = 29;
  const binaryState = (seq, result = 0) => new DataView(Uint8Array.of(1, seq, result, Math.min(lamp.mode, advertisedEffectCount), lamp.brightness,
    Number(lamp.power), advertisedEffectCount, lamp.wifiSetupSupported ? 255 : 191, 2, 0, 0, 0, 0, 0, 0, 0).buffer);
  function page(response, status = 200) {
    const bytes = encoder.encode(typeof response === 'string' ? response : JSON.stringify(response));
    const offset = request?.offset || 0;
    const chunk = bytes.slice(offset, offset + 480);
    const packet = new DataView(new ArrayBuffer(chunk.length + 12));
    packet.setUint8(0, 1);
    packet.setUint16(1, request?.tx || 0, true);
    packet.setUint8(3, request?.endpoint || 0);
    packet.setUint16(4, status, true);
    packet.setUint16(6, bytes.length, true);
    packet.setUint16(8, offset, true);
    packet.setUint16(10, chunk.length, true);
    new Uint8Array(packet.buffer).set(chunk, 12);
    return packet;
  }

  const ble = {
    async initialize() { onInitialize?.(); },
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
      if (characteristic === WIFI_SETUP) {
        if (lamp.loseWifiReply) throw Error('Read timeout.');
        return asData(JSON.stringify(wifiReply));
      }
      if (characteristic === identityCharacteristic) {
        proof.push('protected identity');
        return asData(lamp.id);
      }
      if (characteristic === CATALOG) {
        assert(catalogSlot);
        catalogEntryReads.push(catalogSlot);
        return asData(JSON.stringify(entries[catalogSlot - 1]));
      }
      assert.equal(characteristic, CONTROL);
      if (!request) return page({ version: 1, capabilities: ['control', ...(currentState ? ['current-state-v1'] : [])],
        maxRequest: 1024, maxResponse: 8192, pageBytes: 480, firmware: '1.15.19' });
      assert.equal(request.committed, true);
      if (request.endpoint === 1) {
        assert.equal(request.method, 1);
        nameStateReads.push(decoder.decode(Uint8Array.from(request.body)));
        if (lamp.nameReadError) return page('Name status unavailable', lamp.nameReadError);
        return page({ deviceId: lamp.nameReplyId ?? lamp.id, name: lamp.name });
      }
      if (request.endpoint === 45) {
        if (lamp.bluetoothRevisionReplies?.length) {
          const status = lamp.bluetoothRevisionReplies.shift();
          if (status !== 200) return page('Could not read lamp status.', status);
        }
        return page(deviceState());
      }
      if (request.endpoint === 26) {
        if (!request.offset) lamp.bluetoothCatalogAttempts++;
        if (lamp.bluetoothCatalogAttempts <= (lamp.bluetoothCatalogFailures ?? 0)) {
          return page('Effect catalog incomplete. Nothing changed.', 503);
        }
        return page(entries);
      }
      if (request.endpoint === 40) return page(descriptor());
      if (request.endpoint === 2) return page(syncStatus());
      const fields = Object.fromEntries(new URLSearchParams(decoder.decode(Uint8Array.from(request.body))));
      if (request.endpoint === 42) return page(request.reply ??= applyLight(fields, 'bluetooth'));
      if (request.endpoint === 4) return page(request.reply ??= applyGroup(fields, 'bluetooth'));
      assert.equal(request.endpoint, 13);
      assert.equal(request.method, 2);
      nameWriteAttempts.push(fields);
      if (lamp.nameWriteRefusals > 0) {
        lamp.nameWriteRefusals--;
        return page('Control resources unavailable. No command executed.', 503);
      }
      if (lamp.genericNameWriteRefusal) return page('Lamp is busy.', 503);
      nameWrites.push(fields);
      if (fields.contract) return page('Check the names, then try again.', 400);
      if (!lamp.ignoreNameWrite) lamp.name = fields.name;
      if (lamp.loseNameReply) throw Error('Read timeout');
      if (lamp.nameReplyUnavailable) return page('Control response unavailable; reconcile any submitted mutation.', 507);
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
      else if (op === 12) {
        assert.equal(bytes[3], 3);
        advertisedEffectCount = entries.length;
      } else if (op === 13 && !request) {
        assert(bytes[3] >= 1 && bytes[3] <= advertisedEffectCount);
        catalogSlot = bytes[3];
      } else if (op === 14) {
        if (bytes[3] === 0) lamp.onWifiStatusRead?.(wifi);
        if (bytes[3] === 2) lamp.wifiCancelCount = (lamp.wifiCancelCount || 0) + 1;
        if (bytes[3] === 1 && lamp.refuseWifiScan) {
          listener(binaryState(bytes[1], 3));
          return;
        }
        if (bytes[3] === 1) wifi.phase = 2;
        wifiReply = wifi;
      } else if (op === 15) wifiReply = network;
      else if (op === 16) networkDetails = { size: bytes[3], bytes: [] };
      else if (op === 17) networkDetails.bytes.push(...bytes.slice(4));
      else if (op === 18) {
        const ssid = decoder.decode(Uint8Array.from(networkDetails.bytes.slice(0, networkDetails.size)));
        if (lamp.onWifiCommit) lamp.onWifiCommit(wifi, ssid);
        else Object.assign(wifi, { ssid, phase: 4, address: '192.168.80.51', connected: true });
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
    if (path === '/api/state/current') return ok({ deviceId: lamp.lanId, name: lamp.name, token: lamp.token, stateView: 1,
      hostname: wifi.hostname, mode: lamp.mode, power: lamp.power, brightness: lamp.brightness, catalogVersion: 1, sync: syncStatus(),
      effects: entries.map(item => item.name), colors: entries.map(({ id: slot }) => slot === lamp.mode ? [0, 0, 0, 0] : null),
      effectOptions: entries.map(({ id: slot }) => slot === lamp.mode ? [55, 80, 0, 255, 255, 255] : null) });
    if (path === '/api/name') {
      assert.equal(method, 'POST');
      assert.equal(headers['X-Lamp-Token'], lamp.token);
      const fields = Object.fromEntries(new URLSearchParams(data));
      wifiNameWrites.push(fields);
      if (!lamp.ignoreNameWrite) lamp.name = fields.name;
      if (lamp.loseNameReply) throw Error('Reply was lost');
      return ok('Lamp name saved.');
    }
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
  return { inventory, setup: new LampDeviceSetup({ ble, http, inventory, credential, authorization }), storage, data, ble, http, lamp, wifi, writes, connections, disconnections,
    httpCalls, groupHttp, proof, lightChanges, groupChanges, nameWrites, nameWriteAttempts, wifiNameWrites, nameStateReads, catalogEntryReads,
    loseConnection() { disconnect(); } };
}

test('owner recovery verifies a saved LAN route and controls the lamp without Bluetooth', async () => {
  const password = 'fixture-custom-lamp-password';
  const credential = async options => {
    assert.deepEqual(options, { id });
    return { value: password };
  };
  const f = fixture({ credential });
  f.lamp.accessPassword = password;
  const metadata = { id, name: 'Restored lamp', room: 'Den', style: 'generic' };
  const route = { wifiAddress: 'http://192.168.80.51', factoryWifiAccess: false, accessoryId, accessoryManaged: true };
  const verified = await f.setup.restoreVerifiedRoute(metadata, route);
  assert.equal(verified, f.inventory.get(id));
  assert.deepEqual([verified.name, verified.room, verified.style], ['Restored lamp', 'Den', 'treble-clef']);
  assert.equal(verified.accessoryId, null);
  assert.deepEqual(f.httpCalls, [{ path: '/api/descriptor', method: 'GET' }, { path: '/api/revision', method: 'GET' }]);
  assert.equal((await f.setup.setPower(id, true)).state.power, true);
  assert.deepEqual(f.connections, []);
  const performedReads = f.httpCalls.length;
  assert.equal(await f.setup.restoreVerifiedRoute({ ...metadata, room: 'Obsolete' }, { ...route, wifiAddress: '192.168.80.70' }), verified);
  assert.equal(f.httpCalls.length, performedReads);
});

test('owner recovery keeps custom passwords off discovered addresses and rejects a different lamp', async () => {
  const metadata = { id, name: 'Restored lamp', room: '' };
  const route = { wifiAddress: '192.168.80.51', factoryWifiAccess: true };
  const custom = fixture({ credential: async () => ({ value: 'fixture-custom-secret' }) });
  await assert.rejects(custom.setup.restoreVerifiedRoute(metadata, route, { discovered: true }), { needsPassword: true });
  assert.deepEqual(custom.httpCalls, []);
  assert.deepEqual(custom.inventory.items, []);

  const f = fixture();
  f.lamp.accessPassword = 'coollamp';
  f.lamp.lanId = otherId;
  await assert.rejects(f.setup.restoreVerifiedRoute(metadata, route, { discovered: true }), /Invalid lamp descriptor/);
  assert.deepEqual(f.inventory.items, []);
  f.lamp.lanId = id;
  assert.equal((await f.setup.restoreVerifiedRoute(metadata, route, { discovered: true })).id, id);
});

test('owner recovery preserves explicit Forget and discards a proof when its Home changes', async () => {
  const metadata = { id, name: 'Restored lamp', room: '' };
  const route = { wifiAddress: '192.168.80.51', factoryWifiAccess: true };
  const f = fixture();
  const controller = new AbortController();
  const http = { async request(options) {
    const result = await f.http.request(options);
    if (new URL(options.url).pathname === '/api/revision') controller.abort(Error('Home changed'));
    return result;
  } };
  const setup = new LampDeviceSetup({ ble: f.ble, http, inventory: f.inventory });
  await assert.rejects(setup.restoreVerifiedRoute(metadata, route, { signal: controller.signal }), /Home changed/);
  assert.deepEqual(f.inventory.items, []);
  await f.setup.restoreVerifiedRoute(metadata, route);
  f.inventory.forget(id);
  const performedReads = f.httpCalls.length;
  await assert.rejects(f.setup.restoreVerifiedRoute(metadata, route), /not saved for recovery/);
  assert.equal(f.httpCalls.length, performedReads);
  assert.equal(f.inventory.wasForgotten(id), true);
});

const restoreAuthorization = {
  async reconnect(device, _signal, options) {
    assert.deepEqual([device.deviceId, options], [accessoryId, { requireAuthorized: true }]);
    return { ...device, name: 'Accessory list name', accessoryManaged: true, newAuthorization: false };
  },
  async choose() { assert.fail('Recovery must not open the pairing picker.'); },
  radioReady() {}
};

test('restores a currently authorized Bluetooth lamp with its state and Wi-Fi route through protected reads', async () => {
  const f = fixture({ authorization: restoreAuthorization, currentState: true });
  Object.assign(f.lamp, { name: 'Name from the lamp', power: true, brightness: 50, mode: 3, groupRole: 2, active: true });
  Object.assign(f.wifi, { connected: true, address: '192.168.80.51', ssid: 'Test network' });
  const result = await f.setup.restoreBluetooth(candidate);
  assert.equal(result.device, f.inventory.get(id));
  assert.equal(result.device.name, 'Name from the lamp');
  assert.equal(result.device.wifiAddress, 'http://192.168.80.51');
  assert.equal(result.device.setupComplete, true);
  assert.equal(result.device.accessoryId, accessoryId);
  assert.equal(result.device.accessoryManaged, true);
  assert.deepEqual([result.state.target, result.state.power, result.state.brightness, result.state.mode], [id, true, 50, 3]);
  assert.deepEqual([result.state.group.role, result.state.group.leader, result.state.group.incarnation], [2, otherId, incarnation]);
  assert.equal(result.route, 'bluetooth');
  assert.deepEqual(f.connections, [accessoryId]);
  assert.deepEqual(f.httpCalls, []);
  assert.deepEqual([...f.nameWrites, ...f.groupChanges, ...f.lightChanges], []);
  assert.equal(f.proof.includes('button check'), false);
});

test('Bluetooth recovery stops when authorization, inventory, identity or Home changes', async t => {
  await t.test('no accessory authorization', async () => {
    const f = fixture();
    await assert.rejects(f.setup.restoreBluetooth(candidate), /already authorized/);
    const revoked = fixture({ authorization: { ...restoreAuthorization, async reconnect() { throw Error('Authorization revoked'); } } });
    await assert.rejects(revoked.setup.restoreBluetooth(candidate), /revoked/);
    assert.deepEqual([...f.connections, ...revoked.connections], []);
  });
  await t.test('existing UUID belongs to another device', async () => {
    const f = fixture({ authorization: restoreAuthorization });
    const saved = f.inventory.saveVerified({ id: otherId, name, room: '', accessoryId, setupComplete: true }, otherId);
    await assert.rejects(f.setup.restoreBluetooth(candidate), /already saved/);
    assert.equal(f.inventory.get(otherId), saved);
    assert.deepEqual(f.connections, []);
  });
  await t.test('protected identity was forgotten', async () => {
    const f = fixture({ authorization: restoreAuthorization });
    f.inventory.saveVerified({ id, name, room: '', accessoryId, setupComplete: true }, id);
    f.inventory.forget(id);
    await assert.rejects(f.setup.restoreBluetooth(candidate), /removed from this app/);
    assert.equal(f.inventory.wasForgotten(id), true);
    assert.deepEqual(f.inventory.items, []);
    assert.equal(f.writes.includes(14), false);
  });
  await t.test('Home changes during Wi-Fi readback', async () => {
    const f = fixture({ authorization: restoreAuthorization });
    const controller = new AbortController();
    f.lamp.onWifiStatusRead = () => {
      controller.abort(Error('Home changed'));
      f.inventory.selectStorage({ getItem: () => '[]', setItem: () => assert.fail('Saved in a different Home.') });
    };
    await assert.rejects(f.setup.restoreBluetooth(candidate, { signal: controller.signal }), /Home changed/);
    assert.deepEqual(f.inventory.items, []);
  });
});

test('restores a standalone Wi-Fi lamp only at its discovered address with authenticated name', async () => {
  const f = fixture({ credential: async () => assert.fail('Discovery must not use a saved credential.') });
  f.lamp.accessPassword = 'coollamp';
  f.lamp.name = 'Name from the lamp';
  const result = await f.setup.restoreWifi({ id, name: 'Discovery name', address: '192.168.80.51' });
  assert.equal(result.device, f.inventory.get(id));
  assert.deepEqual([result.device.name, result.device.wifiAddress, result.device.accessoryId, result.device.factoryWifiAccess],
    ['Name from the lamp', 'http://192.168.80.51', null, true]);
  assert.equal(result.device.setupComplete, true);
  assert.equal(result.route, 'wifi');
  assert.deepEqual(f.httpCalls, [{ path: '/api/descriptor', method: 'GET' }, { path: '/api/state/current', method: 'GET' }]);
  assert.deepEqual(f.connections, []);
});

test('standalone Wi-Fi recovery rejects changed routes, grouped lamps and a concurrent saved device', async t => {
  const locator = { id, name: 'Discovery name', address: '192.168.80.51' };
  await t.test('wrong identity or group', async () => {
    const f = fixture();
    f.lamp.lanId = otherId;
    await assert.rejects(f.setup.restoreWifi(locator), /Invalid lamp descriptor/);
    Object.assign(f.lamp, { lanId: id, groupRole: 2 });
    await assert.rejects(f.setup.restoreWifi(locator), { code: 'lamp-in-group' });
    assert.deepEqual(f.inventory.items, []);
  });
  await t.test('private password', async () => {
    const f = fixture({ credential: async () => assert.fail('Discovery must not use a saved credential.') });
    f.lamp.accessPassword = 'fixture-private-password';
    await assert.rejects(f.setup.restoreWifi(locator), { needsPassword: true });
    assert.deepEqual(f.inventory.items, []);
  });
  await t.test('unexpected response address', async () => {
    const f = fixture();
    const request = f.http.request;
    f.http.request = async options => {
      assert.equal(options.disableRedirects, true);
      return { ...await request(options), url: 'http://192.168.80.52/api/descriptor' };
    };
    await assert.rejects(f.setup.restoreWifi(locator), /address changed/);
    assert.deepEqual(f.inventory.items, []);
  });
  await t.test('record created during the final read', async () => {
    const f = fixture();
    const request = f.http.request;
    let saved;
    f.http.request = async options => {
      const response = await request(options);
      if (options.url.endsWith('/api/state/current')) {
        saved = f.inventory.saveVerified({ id, accessoryId, name, room: '', setupComplete: true }, id);
      }
      return response;
    };
    await assert.rejects(f.setup.restoreWifi(locator), /already saved/);
    assert.equal(f.inventory.get(id), saved);
    f.inventory.forget(id);
    await assert.rejects(f.setup.restoreWifi(locator), /removed from this app/);
    assert.equal(f.inventory.wasForgotten(id), true);
  });
});

test('inventory subscribers see completed saves and forgets without observing scope switches', async () => {
  const { inventory, data, storage } = fixture();
  inventory.subscribe(() => { throw Error('Subscriber error'); });
  const snapshots = [];
  const unsubscribe = inventory.subscribe(() => snapshots.push([inventory.items.length, JSON.parse([...data.values()][0]).length]));
  inventory.saveVerified({ id, name, room: '', accessoryId, setupComplete: true }, id);
  inventory.selectStorage(storage);
  inventory.forget(id);
  unsubscribe();
  inventory.saveVerified({ id, name, room: '', accessoryId, setupComplete: true }, id);
  assert.deepEqual(snapshots, [[1, 1], [0, 1]]);
});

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
  await f.setup.pair({ candidate: announcement });
  assert.equal(f.inventory.items.length, 1);
  assert.equal(f.proof.includes('button check'), false);
  const known = new DeviceInventory({ storage: f.storage });
  assert.equal(known.get(id).accessoryId, accessoryId);
});

test('the iPhone picker authorizes the selected accessory before protected Bluetooth access', async () => {
  const events = [];
  const authorization = {
    async available() { return true; },
    async choose() {
      events.push('authorized');
      return { deviceId: accessoryId, name: 'Kitchen lamp', accessoryManaged: true, newAuthorization: true };
    },
    radioReady() { events.push('ready'); }
  };
  const f = fixture({ authorization, onInitialize() { events.push('initialize'); } });
  await assert.rejects(f.setup.pair({ candidate }), /Find lamp picker/);
  assert.deepEqual(events, []);
  const paired = await f.setup.pairAuthorized();
  assert.deepEqual(events, ['authorized', 'initialize', 'ready']);
  assert.equal(paired.device.id, id);
  assert.equal(paired.device.accessoryId, accessoryId);
  assert.equal(paired.device.accessoryManaged, true);
  assert.deepEqual(f.proof, ['protected state', 'protected identity']);
});

test('a first-setup scan refused while the lamp is joining does not cancel the join', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  Object.assign(f.wifi, { phase: 3, ssid: 'Fixture network' });
  f.lamp.refuseWifiScan = true;
  await assert.rejects(f.setup.scanWifi({ id }));
  assert.equal(f.lamp.wifiCancelCount, undefined);
  assert.equal(f.wifi.phase, 3);
});

test('a reopened first setup waits for protected Wi-Fi readback without sending credentials or pairing again', async () => {
  let pickerCalls = 0;
  const authorization = {
    async available() { return true; },
    async choose() { pickerCalls++; return { ...candidate, accessoryManaged: true, newAuthorization: true }; },
    async reconnect(saved) { return saved; },
    radioReady() {}
  };
  const f = fixture({ authorization });
  await f.setup.pairAuthorized();
  await f.setup.disconnect();
  const inventory = new DeviceInventory({ storage: f.storage });
  const reopened = new LampDeviceSetup({ ble: f.ble, http: f.http, authorization, inventory });

  Object.assign(f.wifi, { phase: 3, connected: true, ssid: 'Fixture network', address: '192.168.80.51' });
  const provisional = await reopened.read(id);
  assert.deepEqual(provisional.wifi, { connected: false, name: 'Fixture network', joining: true });
  assert.equal(provisional.device.wifiAddress, null);

  let checks = 0;
  f.lamp.onWifiStatusRead = wifi => { if (++checks === 2) wifi.phase = 4; };
  const before = f.writes.length;
  const joined = await reopened.resumeWifiJoin(id);
  assert.deepEqual(joined.wifi, { connected: true, name: 'Fixture network' });
  assert.equal(joined.device.wifiAddress, 'http://192.168.80.51');
  assert.equal(joined.device.accessoryId, accessoryId);
  assert.deepEqual(f.writes.slice(before), [14, 14]);
  assert.equal(f.lamp.wifiCancelCount, undefined);
  assert.equal(pickerCalls, 1);
});

test('an interrupted first setup reports a rejected join and can submit a corrected password', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  f.lamp.onWifiCommit = wifi => Object.assign(wifi, { phase: 5, error: 2, wifiReason: 202 });
  const wrong = 'fixture-wrong-password';
  await assert.rejects(f.setup.configureWifi({ id, ssid: 'Fixture network', password: wrong }), /verify the password/i);
  assert.equal(f.inventory.get(id).wifiAddress, null);
  Object.assign(f.wifi, { phase: 3, ssid: 'Fixture network' });
  await f.setup.disconnect();

  const reopened = new LampDeviceSetup({ ble: f.ble, http: f.http, inventory: new DeviceInventory({ storage: f.storage }) });
  assert.equal((await reopened.read(id)).wifi.joining, true);
  f.lamp.onWifiStatusRead = wifi => Object.assign(wifi, { phase: 5, error: 2, wifiReason: 202, ssid: '' });
  const rejected = await reopened.resumeWifiJoin(id);
  assert.match(rejected.wifiJoinError, /verify the password/i);
  assert.equal(rejected.device.accessoryId, accessoryId);
  assert.equal(rejected.device.wifiAddress, null);
  assert.equal(JSON.stringify([...f.data.values()]).includes(wrong), false);

  delete f.lamp.onWifiStatusRead;
  delete f.lamp.onWifiCommit;
  const joined = await reopened.configureWifi({ id, ssid: 'Fixture network', password: 'fixture-correct-password' });
  assert.equal(joined.wifi.connected, true);
  assert.equal(joined.device.accessoryId, accessoryId);
  assert.equal(f.connections.length, 2);
  assert.equal(f.writes.filter(op => op === 18).length, 2);
});

async function pairedWifiLamp() {
  let pickerCalls = 0;
  const authorization = {
    async available() { return true; },
    async choose() { pickerCalls++; return { ...candidate, accessoryManaged: true, newAuthorization: true }; },
    async reconnect(saved) { return saved; },
    radioReady() {}
  };
  const f = fixture({ authorization });
  await f.setup.pairAuthorized();
  await f.setup.configureWifi({ id, ssid: 'Previous network', password: 'fixture-old-credentials' });
  await f.setup.finish({ id, name: 'Spare lamp', room: 'Studio' });
  f.lamp.groupRole = 2;
  f.lamp.active = true;
  f.reopen = () => new LampDeviceSetup({ ble: f.ble, http: f.http, authorization,
    inventory: new DeviceInventory({ storage: f.storage }) });
  f.pickerCalls = () => pickerCalls;
  return f;
}

test('changing Wi-Fi reconnects the same accessory and preserves lamp settings and membership', async () => {
  const f = await pairedWifiLamp();
  await f.setup.disconnect();
  assert.equal(f.setup.canChangeWifi(id), true);
  assert.deepEqual(await f.setup.scanWifi({ id, change: true }), [{ ssid: 'Test network', rssi: -29, open: false }]);
  const baseline = f.inventory.get(id);
  const key = 'fixture-new-credentials';
  const result = await f.setup.changeWifi({ id, ssid: 'New network', password: key });

  assert.equal(result.outcome, 'changed');
  assert.deepEqual(result.wifi, { connected: true, name: 'New network' });
  assert.equal(result.route, 'wifi');
  assert.equal(result.device.wifiAddress, 'http://coollamp-100011.local');
  assert.equal(result.device.wifiConfigured, true);
  assert.deepEqual([result.device.id, result.device.accessoryId, result.device.name, result.device.room, result.device.style],
    [baseline.id, baseline.accessoryId, baseline.name, baseline.room, baseline.style]);
  assert.deepEqual([result.state.group.role, result.state.group.leader, result.state.group.incarnation], [2, otherId, incarnation]);
  assert.equal(f.pickerCalls(), 1);
  assert.equal(f.setup.getPendingWifiChange(id), false);
  assert.equal(JSON.stringify([...f.data.values()]).includes(key), false);
  assert.equal(f.writes.filter(op => op === 18).length, 2);
  await f.setup.disconnect();
  assert.equal((await f.setup.reconnect(id)).device.wifiAddress, 'http://coollamp-100011.local');
});

test('a rejected Wi-Fi password retains the previous network and can be corrected without pairing again', async () => {
  const f = await pairedWifiLamp();
  f.lamp.onWifiCommit = wifi => Object.assign(wifi, { phase: 5, error: 2, connected: false, address: '0.0.0.0' });
  const restored = await f.setup.changeWifi({ id, ssid: 'New network', password: 'fixture-wrong-password' });
  assert.equal(restored.outcome, 'restored');
  assert.equal(restored.previousNetwork, 'Previous network');
  assert.deepEqual(restored.wifi, { connected: false, name: 'Previous network' });
  assert.equal(f.setup.getPendingWifiChange(id), false);
  assert.equal(restored.route, 'bluetooth');
  delete f.lamp.onWifiCommit;
  assert.equal((await f.setup.changeWifi({ id, ssid: 'New network', password: 'fixture-right-password' })).outcome, 'changed');
  assert.equal(f.pickerCalls(), 1);
  assert.equal(f.writes.filter(op => op === 18).length, 3);
});

test('an old-network reply amid a lost commit stays pending without sending a second join or a scan cancel', async () => {
  const f = await pairedWifiLamp();
  f.lamp.refuseWifiScan = true;
  await assert.rejects(f.setup.scanWifi({ id, change: true }));
  assert.equal(f.lamp.wifiCancelCount, undefined);
  f.lamp.onWifiCommit = () => { f.lamp.loseWifiReply = true; };
  assert.equal((await f.setup.changeWifi({ id, ssid: 'New network', password: 'fixture-unknown-credentials' })).outcome, 'unknown');
  f.lamp.loseWifiReply = false;
  const reopened = f.reopen();
  assert.equal((await reopened.checkWifiChange({ id })).outcome, 'pending');
  await assert.rejects(reopened.changeWifi({ id, ssid: 'New network', password: 'fixture-new-credentials' }), /check the last/i);
  await assert.rejects(reopened.configureWifi({ id, ssid: 'New network', password: 'fixture-new-credentials' }), /check the last/i);
  assert.equal(f.writes.filter(op => op === 18).length, 2);
});

test('a lost commit reply reconciles after reopening and never adopts a different Wi-Fi identity', async () => {
  const f = await pairedWifiLamp();
  const key = 'fixture-unknown-credentials';
  f.lamp.onWifiCommit = (wifi, ssid) => {
    Object.assign(wifi, { ssid, phase: 4, address: '192.168.73.2', connected: true });
    f.lamp.loseWifiReply = true;
  };
  assert.equal((await f.setup.changeWifi({ id, ssid: 'New network', password: key })).outcome, 'unknown');
  assert.equal(f.inventory.get(id).wifiAddress, null);
  assert.equal(JSON.stringify([...f.data.values()]).includes(key), false);
  const reopened = f.reopen();
  assert.equal(reopened.getPendingWifiChange(id), true);
  f.lamp.loseWifiReply = false;
  f.lamp.lanId = otherId;
  const joined = await reopened.checkWifiChange({ id });
  assert.equal(joined.outcome, 'changed');
  assert.equal(joined.route, 'bluetooth');
  assert.equal(joined.device.wifiAddress, null);
  assert.equal(joined.device.wifiConfigured, true);
  assert.equal(reopened.getPendingWifiChange(id), false);
  f.lamp.lanId = id;
  const result = await reopened.read(id);
  assert.equal(result.route, 'wifi');
  assert.equal(result.device.wifiAddress, 'http://coollamp-100011.local');
  assert.equal(f.pickerCalls(), 1);
  assert.equal(f.writes.filter(op => op === 18).length, 2);
});

test('the same Wi-Fi name, incompatible firmware, and a changed Bluetooth identity refuse credential writes', async () => {
  const f = await pairedWifiLamp();
  await assert.rejects(f.setup.changeWifi({ id, ssid: 'Previous network', password: 'fixture-wrong-password' }), /different Wi-Fi network/);
  await f.setup.disconnect();
  f.lamp.wifiSetupSupported = false;
  await assert.rejects(f.setup.scanWifi({ id, change: true }), /firmware does not support/);
  await f.setup.disconnect();
  f.lamp.wifiSetupSupported = true;
  f.lamp.id = otherId;
  await assert.rejects(f.setup.changeWifi({ id, ssid: 'New network', password: 'fixture-new-credentials' }), /identity did not match/);
  assert.equal(f.writes.filter(op => op === 16).length, 1);
  assert.equal(f.writes.filter(op => op === 17).length, 3);
  assert.equal(f.writes.filter(op => op === 18).length, 1);
  assert.equal(f.pickerCalls(), 1);
});

test('repair through the iPhone picker keeps the expected lamp identity', async () => {
  const f = fixture({ authorization: {
    async available() { return true; },
    radioReady() {},
    async choose() { return { deviceId: accessoryId, name, accessoryManaged: true, newAuthorization: true }; }
  } });
  await assert.rejects(f.setup.pairAuthorized({ expectedId: otherId }), /identity did not match/i);
  assert.deepEqual(f.inventory.items, []);
  assert.deepEqual(f.writes, []);
  const result = await f.setup.pairAuthorized({ expectedId: id });
  assert.equal(result.device.id, id);
  assert.equal(f.inventory.items.length, 1);
});

test('an imported Bluetooth-only lamp reconnects with its saved association and verifies the identity', async () => {
  const legacy = { id, accessoryId, name: 'Gift lamp', room: 'Den', style: 'treble-clef', accessoryManaged: true };
  const authorizations = [];
  const authorization = {
    async reconnect(device) { authorizations.push(device); return device; },
    radioReady() {}
  };
  const correct = fixture({ authorization });
  const result = await correct.setup.rememberBluetooth(legacy);
  assert.deepEqual(authorizations, [{ deviceId: accessoryId, name: legacy.name, accessoryManaged: true }]);
  assert.equal(result.route, 'bluetooth');
  assert.equal(result.device.setupComplete, true);
  assert.equal(result.device.name, legacy.name);
  assert.equal(result.device.room, legacy.room);
  assert.equal(result.device.style, legacy.style);
  assert.equal(result.device.accessoryManaged, true);
  const wrong = fixture();
  wrong.lamp.id = otherId;
  await assert.rejects(wrong.setup.rememberBluetooth(legacy), /identity did not match/i);
  assert.deepEqual(wrong.inventory.items, []);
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

test('onboarding retries a native connect timeout before blink and still requires the physical click', async () => {
  let pressed = false;
  const f = fixture({ setupGrant: () => Number(pressed) });
  const connect = f.ble.connect;
  const attempts = [];
  f.ble.connect = async (selected, onDisconnect, options) => {
    attempts.push([selected, options]);
    if (attempts.length === 1) throw Error('Connection timeout.');
    return connect(selected, onDisconnect);
  };
  const phases = [];
  const paired = await f.setup.pairNearby({ candidate: announcement,
    onReconnecting() {
      phases.push('reconnect');
      assert.deepEqual(f.proof, []);
      assert.deepEqual(f.inventory.items, []);
    },
    onBlink() {
      phases.push('blink');
      assert.deepEqual(f.proof, ['button check']);
      assert.deepEqual(f.writes, []);
      pressed = true;
    },
    onPairing() { phases.push('pairing'); }
  });
  assert.deepEqual(attempts, Array.from({ length: 2 }, () => [accessoryId, { skipDescriptorDiscovery: true }]));
  assert.deepEqual(phases, ['reconnect', 'blink', 'pairing']);
  assert.deepEqual(f.proof, ['button check', 'button check', 'protected state', 'protected identity']);
  assert.equal(paired.device.id, id);
  assert.equal(paired.device.setupComplete, false);
  await f.setup.disconnect();
  await f.setup.reconnect(id);
  assert.deepEqual(attempts.at(-1), [accessoryId, undefined]);
});

test('onboarding retries the exact manual and iOS selections without repeating selection on native timeout', async () => {
  for (const authorized of [false, true]) {
    let pickerCalls = 0;
    const f = fixture({ authorization: authorized ? {
      async choose() { pickerCalls++; return { ...candidate, accessoryManaged: true, newAuthorization: true }; },
      radioReady() {}
    } : undefined });
    const connect = f.ble.connect;
    const attempted = [];
    f.ble.connect = async (selected, onDisconnect, options) => {
      attempted.push(selected);
      assert.equal(options.skipDescriptorDiscovery, true);
      if (attempted.length === 1) throw Error('Connection timeout');
      return connect(selected, onDisconnect);
    };
    const paired = await (authorized ? f.setup.pairAuthorized() : f.setup.pair({ candidate }));
    assert.deepEqual(attempted, [accessoryId, accessoryId]);
    assert.equal(pickerCalls, Number(authorized));
    assert.equal(paired.device.id, id);
    assert.equal(paired.device.accessoryManaged === true, authorized);
    assert.deepEqual(f.proof, ['protected state', 'protected identity']);
    assert.deepEqual(f.nameWriteAttempts, []);
  }
});

test('onboarding caps cold connection retries and stops for cancellation or stale keys before a physical click', async () => {
  for (const failure of ['Connection timeout.', 'cancelled', 'Peer removed pairing information']) {
    const abort = new AbortController();
    const f = fixture({ setupGrant: () => assert.fail('No link was established') });
    let attempts = 0;
    f.ble.connect = async (selected, _disconnect, options) => {
      assert.equal(selected, accessoryId);
      assert.equal(options.skipDescriptorDiscovery, true);
      attempts++;
      if (failure === 'cancelled') abort.abort(new DOMException('User cancelled.', 'AbortError'));
      throw Error(failure === 'cancelled' ? 'Connection timeout' : failure);
    };
    await assert.rejects(f.setup.pairNearby({ candidate: announcement, signal: abort.signal }),
      failure === 'cancelled' ? { name: 'AbortError' } : Error(failure));
    assert.equal(attempts, failure === 'Connection timeout.' ? 2 : 1);
    assert.deepEqual(f.proof, []);
    assert.deepEqual(f.inventory.items, []);
    assert.deepEqual(f.writes, []);
  }
});

test('onboarding reconnects after protected identity and a notification timeout with the same expected lamp', async () => {
  for (const wrongIdentity of [false, true]) {
    const f = fixture();
    const listen = f.ble.startNotifications;
    f.ble.startNotifications = async (...args) => {
      if (f.connections.length === 1) {
        assert.deepEqual(f.proof, ['protected state', 'protected identity']);
        if (wrongIdentity) f.lamp.id = otherId;
        throw Error('Set notifications timeout.');
      }
      return listen(...args);
    };
    const paired = f.setup.pair({ candidate });
    if (wrongIdentity) {
      await assert.rejects(paired, /identity did not match/i);
      assert.deepEqual(f.inventory.items, []);
    } else {
      assert.equal((await paired).device.id, id);
      assert.equal(f.inventory.items.length, 1);
    }
    assert.deepEqual(f.connections, [accessoryId, accessoryId]);
    assert.deepEqual(f.nameWriteAttempts, []);
  }
});

test('manual onboarding recovers a timeout on the first protected read without reselecting the lamp', async () => {
  for (const authorized of [false, true]) {
    let pickerCalls = 0;
    const f = fixture({ authorization: authorized ? {
      async choose() { pickerCalls++; return { ...candidate, accessoryManaged: true, newAuthorization: true }; },
      radioReady() {}
    } : undefined });
    const read = f.ble.read;
    const stateReads = [];
    f.ble.read = async (device, service, characteristic, options) => {
      if (characteristic === STATE) {
        stateReads.push({ device, timeout: options.timeout });
        if (stateReads.length === 1) throw Error('Read timeout.');
      }
      return read(device, service, characteristic, options);
    };
    let recoveries = 0;
    const options = { candidate, expectedId: id, onReconnecting() {
      recoveries++;
      assert.deepEqual(f.disconnections, [accessoryId]);
      assert.deepEqual(f.inventory.items, []);
      assert.deepEqual(f.writes, []);
    } };
    const paired = await (authorized ? f.setup.pairAuthorized(options) : f.setup.pair(options));
    assert.equal(paired.device.id, id);
    assert.equal(pickerCalls, Number(authorized));
    assert.equal(recoveries, 1);
    assert.deepEqual(f.connections, [accessoryId, accessoryId]);
    assert.deepEqual(stateReads.slice(0, 2), Array.from({ length: 2 }, () => ({ device: accessoryId, timeout: 25000 })));
    assert.deepEqual(f.proof, ['protected state', 'protected identity']);
  }
});

test('first protected read recovery is bounded and stops on cancellation, denial or a changed identity', async () => {
  for (const failure of ['Read timeout.', 'Not connected to device.', 'Insufficient authentication.', 'Peer removed pairing information', 'cancelled']) {
    const abort = new AbortController();
    const f = fixture();
    const read = f.ble.read;
    f.ble.read = async (...args) => {
      if (args[2] !== STATE) return read(...args);
      if (failure === 'Read timeout.' && f.connections.length === 2) return read(...args);
      if (failure === 'cancelled') abort.abort(new DOMException('User cancelled.', 'AbortError'));
      throw Error(failure === 'cancelled' ? 'Read timeout.' : failure);
    };
    const paired = f.setup.pair({ candidate, expectedId: id, signal: abort.signal,
      onReconnecting() { if (failure === 'Read timeout.') f.lamp.id = otherId; } });
    await assert.rejects(paired, failure === 'Read timeout.' ? /identity did not match/i :
      failure === 'cancelled' ? { name: 'AbortError' } : Error(failure));
    const recoverable = failure === 'Read timeout.' || failure === 'Not connected to device.';
    assert.deepEqual(f.connections, recoverable ? [accessoryId, accessoryId] : [accessoryId]);
    assert.deepEqual(f.inventory.items, []);
    assert.deepEqual(f.writes, []);
  }
});

test('onboarding keeps a native stale-bond error from the manual protected identity read', async () => {
  const f = fixture();
  const read = f.ble.read;
  f.ble.read = async (...args) => {
    if (args[2] === identityCharacteristic) throw Object.assign(Error('Peer removed pairing information'), { code: 'PAIRING_KEYS_CHANGED' });
    return read(...args);
  };
  await assert.rejects(f.setup.pair({ candidate, expectedId: id }), { code: 'PAIRING_KEYS_CHANGED' });
  assert.deepEqual(f.connections, [accessoryId]);
  assert.deepEqual(f.inventory.items, []);
  assert.deepEqual(f.writes, []);
});

test('renames a Wi-Fi-only lamp and saves the verified name without changing its setup', async () => {
  const f = fixture();
  const original = f.inventory.saveVerified({
    id, name, room: 'Studio', style: 'treble-clef', firmwareVersion: '1.15.19',
    accessoryId: null, setupComplete: true, wifiAddress: '192.168.80.51', factoryWifiAccess: true
  }, id);
  const chosen = '🛋'.repeat(12);
  for (const invalid of ['', 'Bad\nName', '🛋'.repeat(13), '\ud800']) {
    await assert.rejects(f.setup.rename({ id, name: invalid }), /48 UTF-8 bytes/);
  }
  assert.deepEqual(f.httpCalls, []);
  const renamed = await f.setup.rename({ id, name: '  ' + chosen + '  ' });
  assert.deepEqual(renamed, { ...original, name: chosen });
  assert.deepEqual(new DeviceInventory({ storage: f.storage }).get(id), renamed);
  assert.equal(f.lamp.name, chosen);
  assert.deepEqual(f.wifiNameWrites, [{ name: chosen }]);
  assert.deepEqual(f.connections, []);
  await f.setup.rename({ id, name: chosen });
  assert.deepEqual(f.wifiNameWrites, [{ name: chosen }]);
});

test('renames a saved Bluetooth lamp without starting setup or reopening pairing', async () => {
  const f = fixture({ currentState: true });
  await f.setup.pair({ candidate });
  const { device: original } = await f.setup.finish({ name, room: 'Studio' });
  await f.setup.disconnect();
  const authorization = {
    reconnect: async device => device,
    choose: () => assert.fail('Renaming a saved lamp must not start a new pairing'),
    radioReady() {}
  };
  const reopened = new LampDeviceSetup({ ble: f.ble, http: f.http, inventory: f.inventory, authorization });
  const renamed = await reopened.rename({ id, name: 'Reading Lamp' });
  assert.deepEqual(renamed, { ...original, name: 'Reading Lamp' });
  assert.deepEqual(f.nameWrites, [{ name: 'Reading Lamp' }]);
  assert.deepEqual(f.nameStateReads, ['view=current', 'view=current']);
  assert.deepEqual(f.httpCalls, []);
});

test('rename verifies a LAN lamp before writing and reconciles a lost reply without Bluetooth replay', async () => {
  const f = fixture();
  const original = f.inventory.saveVerified({
    id, name, room: '', accessoryId, setupComplete: true, wifiAddress: '192.168.80.51', factoryWifiAccess: true
  }, id);
  f.lamp.lanId = otherId;
  f.lamp.id = otherId;
  await assert.rejects(f.setup.rename({ id, name: 'Reading Lamp' }));
  assert.deepEqual(f.wifiNameWrites, []);
  assert.deepEqual(f.nameWrites, []);
  assert.equal(f.inventory.get(id), original);

  f.lamp.id = id;
  f.lamp.lanId = id;
  f.lamp.loseNameReply = true;
  assert.equal((await f.setup.rename({ id, name: 'Reading Lamp' })).name, 'Reading Lamp');
  assert.deepEqual(f.wifiNameWrites, [{ name: 'Reading Lamp' }]);
  assert.deepEqual(f.nameWrites, []);
  const successful = f.inventory.get(id);

  f.lamp.ignoreNameWrite = true;
  await assert.rejects(f.setup.rename({ id, name: 'Different Lamp' }), { uncertain: true });
  assert.deepEqual(f.wifiNameWrites, [{ name: 'Reading Lamp' }, { name: 'Different Lamp' }]);
  assert.deepEqual(f.nameWrites, []);
  assert.equal(f.inventory.get(id), successful);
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
  assert.deepEqual(f.nameWrites, [{ name: 'Music Room Lamp' }]);
  assert.deepEqual(f.nameStateReads, ['', '']);
  assert.deepEqual([completed.device.name, completed.device.room, completed.device.style, completed.device.setupComplete],
    ['Music Room Lamp', 'Music Room', 'treble-clef', true]);
  assert.equal([...f.data.values()].join().includes(key), false);
  assert.equal(JSON.stringify(joined).includes(key), false);
});

test('a reopened incomplete setup saves the entered name and room using the existing Bluetooth accessory', async () => {
  const f = fixture({ currentState: true });
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.disconnect();
  const inventory = new DeviceInventory({ storage: f.storage });
  const reopened = new LampDeviceSetup({ ble: f.ble, http: f.http, inventory,
    authorization: { reconnect: async device => ({ deviceId: device.deviceId, name: device.name }),
      choose: () => assert.fail('Resuming setup must not start a new pairing'), radioReady() {} } });
  const fields = { id, name: 'CoolLampTestttt', room: 'Testroom' };
  const completed = await reopened.finish(fields);
  assert.deepEqual(f.nameWrites, [{ name: fields.name }]);
  assert.deepEqual(f.nameStateReads, ['view=current', 'view=current']);
  assert.equal(completed.device.name, fields.name);
  assert.equal(completed.device.room, fields.room);
  assert.equal(completed.device.accessoryId, accessoryId);
  assert.equal(completed.device.wifiAddress, 'http://192.168.80.51');
  assert.equal(completed.device.setupComplete, true);
});

test('one Continue recovers a confirmed name write refusal without executing the name twice', async () => {
  const f = fixture({ currentState: true });
  await f.setup.pair({ candidate });
  f.lamp.nameWriteRefusals = 1;

  const fields = { name: 'Studio lamp', room: 'Studio' };
  const completed = await f.setup.finish(fields);

  assert.deepEqual(f.nameWriteAttempts, [{ name: fields.name }, { name: fields.name }]);
  assert.deepEqual(f.nameWrites, [{ name: fields.name }]);
  assert.equal(f.nameStateReads.length, 3);
  assert.equal(completed.device.name, fields.name);
  assert.equal(completed.device.room, fields.room);
  assert.equal(completed.device.setupComplete, true);
});

test('an unclassified name write refusal does not retry automatically', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  f.lamp.genericNameWriteRefusal = true;
  await assert.rejects(f.setup.finish({ name: 'Studio lamp' }), /Lamp is busy/);
  assert.equal(f.nameWriteAttempts.length, 1);
  assert.equal(f.nameWrites.length, 0);
  assert.equal(f.inventory.get(id).setupComplete, false);
});

test('a save that does not appear on the lamp keeps setup incomplete until the user retries', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  f.lamp.ignoreNameWrite = true;
  const fields = { name: 'Studio lamp', room: 'Studio' };
  await assert.rejects(f.setup.finish(fields), /confirm the lamp’s name/);
  assert.equal(f.nameWrites.length, 1);
  assert.equal(f.inventory.get(id).setupComplete, false);
  assert.equal(f.inventory.get(id).room, '');
  // If the lamp later confirms the first save, Continue uses it without writing again.
  f.lamp.name = fields.name;
  await f.setup.finish(fields);
  assert.deepEqual(f.nameWrites, [{ name: fields.name }]);
  assert.equal(f.inventory.get(id).room, fields.room);
});

test('an uncertain name write finishes from readback without sending the write again', async () => {
  for (const failure of ['loseNameReply', 'nameReplyUnavailable']) {
    const f = fixture();
    await f.setup.pair({ candidate });
    f.lamp[failure] = true;
    const completed = await f.setup.finish({ name: 'Studio lamp', room: 'Studio' });
    assert.equal(f.nameWrites.length, 1);
    assert.equal(completed.device.setupComplete, true);
  }
});

test('an unavailable or mismatched name state never authorizes a save', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  const fields = { name: 'Reading lamp', room: 'Den' };
  f.lamp.nameReadError = 503;
  await assert.rejects(f.setup.finish(fields), /Name status unavailable/);
  assert.deepEqual(f.nameWrites, []);
  f.lamp.nameReadError = null;
  f.lamp.nameReplyId = otherId;
  await assert.rejects(f.setup.finish(fields), /verify the lamp’s current name/);
  assert.deepEqual(f.nameWrites, []);
  f.lamp.nameReplyId = id;
  const completed = await f.setup.finish(fields);
  assert.deepEqual(f.nameWrites, [{ name: fields.name }]);
  assert.equal(completed.device.name, fields.name);
});

test('a Bluetooth-only lamp keeps its picker-approved pairing when adding Wi-Fi in the discovery preview', async () => {
  let pickerVisits = 0;
  const f = fixture({
    authorization: {
      available: async () => true,
      choose: async () => {
        pickerVisits++;
        return { ...candidate, accessoryManaged: true, newAuthorization: true };
      },
      radioReady() {}
    }
  });
  await f.setup.pairAuthorized();
  await f.setup.finish({ name: 'Reading lamp', room: 'Den' });
  await f.setup.disconnect();

  const inventory = new DeviceInventory({ storage: f.storage });
  const reopened = new LampDeviceSetup({ ble: f.ble, inventory });
  const saved = inventory.get(id);
  assert.equal(saved.wifiAddress, null);
  assert.equal(saved.accessoryManaged, true);
  f.proof.length = 0;

  assert.deepEqual(await reopened.scanWifi({ id }), [{ ssid: 'Test network', rssi: -29, open: false }]);
  const joined = await reopened.configureWifi({ id, ssid: 'Test network', password: 'fixture-network-secret' });

  assert.equal(pickerVisits, 1);
  assert.deepEqual(f.connections, [accessoryId, accessoryId]);
  assert.deepEqual(f.proof, ['protected state', 'protected identity']);
  assert.equal(joined.wifi.connected, true);
  assert.equal(joined.device.wifiAddress, 'http://192.168.80.51');
  assert.deepEqual(inventory.items, [{ ...saved, wifiAddress: joined.device.wifiAddress }]);
});

test('authorized Clover setup joins Wi-Fi and reopens as one saved Clover', async () => {
  const f = fixture({
    model: { version: 1, id: 'clover-v1', displayName: 'CoolLamp Clover', artworkFamily: 'clover',
      hardwareRevision: 'unspecified', preconfigured: true },
    authorization: {
      available: async () => true,
      choose: async () => ({ ...candidate, accessoryManaged: true, newAuthorization: true }),
      radioReady() {}
    }
  });
  await f.setup.pairAuthorized();
  await f.setup.scanWifi();
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.finish({ name: 'Clover', room: 'Living room' });
  await f.setup.disconnect();

  const inventory = new DeviceInventory({ storage: f.storage });
  assert.equal(inventory.items.length, 1);
  assert.deepEqual([inventory.get(id).name, inventory.get(id).room, inventory.get(id).style], ['Clover', 'Living room', 'clover']);
  const reopened = new LampDeviceSetup({ ble: f.ble, http: f.http, inventory });
  assert.equal((await reopened.read(id)).route, 'wifi');
  assert.equal(f.connections.length, 1);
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

test('a known Wi-Fi loss uses the saved Bluetooth connection for reads and controls immediately', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.finish({ name: 'Desk Lamp' });
  await f.setup.disconnect();
  let wifiAvailable = true;
  const setup = new LampDeviceSetup({ ble: f.ble, http: f.http, inventory: f.inventory, wifiAvailable: () => wifiAvailable });
  assert.equal((await setup.read(id)).route, 'wifi');
  await setup.effects(id, { prepareControl: true });
  f.httpCalls.length = 0;
  const device = f.inventory.get(id);
  assert(device.wifiAddress);
  const read = f.ble.read;
  const connect = f.ble.connect;
  const connectionOptions = [];
  f.ble.connect = async (id, onDisconnect, options) => {
    connectionOptions.push(options);
    return connect(id, onDisconnect);
  };
  let revisions = 0;
  let wifiSettingsReads = 0;
  f.ble.read = async (...args) => {
    const value = await read(...args);
    if (args[2] === WIFI_SETUP) wifiSettingsReads++;
    if (args[2] === CONTROL && value.getUint8(3) === 45 && value.getUint16(8, true) === 0) revisions++;
    return value;
  };

  wifiAvailable = false;
  assert.equal((await setup.read(id)).route, 'bluetooth');
  assert.deepEqual(connectionOptions, [{ skipDescriptorDiscovery: true }]);
  assert.equal(revisions, 1);
  assert.equal(wifiSettingsReads, 0);
  f.lamp.brightness = 102;
  assert.equal((await setup.read(id)).state.brightness, 102);
  assert.equal(revisions, 2);
  assert.equal(wifiSettingsReads, 0);
  assert.deepEqual((await setup.effects(id, { prepareControl: true })).map(effect => effect.id), [1, 3]);
  const catalogRequests = f.lamp.bluetoothCatalogAttempts;
  const effect = await setup.selectEffect(id, 3);
  assert.deepEqual([effect.route, effect.state.mode], ['bluetooth', 3]);
  assert.equal(f.lamp.bluetoothCatalogAttempts, catalogRequests);
  assert.deepEqual(f.catalogEntryReads, [3]);
  assert.equal((await setup.setBrightness(id, 128)).route, 'bluetooth');
  assert.deepEqual(f.httpCalls, []);
  assert.deepEqual(f.connections, [accessoryId, accessoryId]);
  assert.deepEqual(f.inventory.get(id), device);

  wifiAvailable = true;
  assert.equal((await setup.read(id)).route, 'wifi');
});

test('a cancelled Wi-Fi status read releases the queue before the native request returns', { timeout: 2000 }, async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.finish({ name: 'Desk Lamp' });
  await f.setup.disconnect();
  let wifiAvailable = true;
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const setup = new LampDeviceSetup({ ble: f.ble, inventory: f.inventory, wifiAvailable: () => wifiAvailable,
    http: { request() { started.resolve(); return reply.promise; } } });
  const abort = new AbortController();
  const read = setup.read(id, { signal: abort.signal });
  await started.promise;

  wifiAvailable = false;
  abort.abort();
  await assert.rejects(read, { name: 'AbortError' });
  assert.equal((await setup.read(id)).route, 'bluetooth');
  reply.resolve({ status: 200, data: null });
});

test('losing the Wi-Fi path moves a pending status read to Bluetooth without cancelling its caller', { timeout: 2000 }, async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.finish({ name: 'Desk Lamp' });
  await f.setup.disconnect();
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const path = new AbortController();
  const caller = new AbortController();
  const setup = new LampDeviceSetup({ ble: f.ble, inventory: f.inventory, wifiAvailable: () => !path.signal.aborted,
    wifiReadSignal: () => path.signal, http: { request() { started.resolve(); return reply.promise; } } });
  const read = setup.read(id, { signal: caller.signal });
  await started.promise;

  path.abort();
  assert.equal((await read).route, 'bluetooth');
  assert.equal(caller.signal.aborted, false);
  assert.deepEqual(f.connections, [accessoryId, accessoryId]);
  assert.deepEqual(f.disconnections, [accessoryId]);
  reply.resolve({ status: 200, data: null });
});

test('a saved Bluetooth handoff retries a busy revision on the same connection', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.finish({ name: 'Desk Lamp' });
  await f.setup.disconnect();
  f.lamp.bluetoothRevisionReplies = [503, 200];
  const setup = new LampDeviceSetup({ ble: f.ble, inventory: f.inventory, wifiAvailable: () => false });

  assert.equal((await setup.read(id)).route, 'bluetooth');
  assert.deepEqual(f.lamp.bluetoothRevisionReplies, []);
  assert.deepEqual(f.connections, [accessoryId, accessoryId]);
  assert.deepEqual(f.disconnections, [accessoryId]);
  assert.deepEqual(f.lightChanges, []);
});

test('a denied Bluetooth revision ends the attempt without a retry', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.finish({ name: 'Desk Lamp' });
  await f.setup.disconnect();
  f.lamp.bluetoothRevisionReplies = [403, 200];
  const setup = new LampDeviceSetup({ ble: f.ble, inventory: f.inventory, wifiAvailable: () => false });

  await assert.rejects(setup.read(id), { status: 403 });
  assert.deepEqual(f.lamp.bluetoothRevisionReplies, [200]);
  assert.deepEqual(f.connections, [accessoryId, accessoryId]);
  assert.deepEqual(f.disconnections, [accessoryId, accessoryId]);
  assert.deepEqual(f.lightChanges, []);
});

test('an effect catalog read automatically retries a temporary Bluetooth resource refusal', async () => {
  const f = fixture({ extendedCatalog: true });
  await f.setup.pair({ candidate });
  await f.setup.finish({ name: 'Desk Lamp' });
  f.lamp.bluetoothCatalogFailures = 1;
  const effects = await f.setup.effects(id);
  assert.equal(effects.length, 46);
  assert.equal(effects.at(-1).id, 47);
  assert.equal(f.lamp.bluetoothCatalogAttempts, 2);
});

test('a lamp that cannot build its full Bluetooth catalog returns protected entries and can select its last effect', async () => {
  const f = fixture({ entryCatalog: true });
  await f.setup.pair({ candidate });
  await f.setup.finish({ name: 'Desk Lamp' });
  f.lamp.bluetoothCatalogFailures = Infinity;
  const effects = await f.setup.effects(id);
  assert.equal(effects.length, 55);
  assert.equal(effects.some(effect => effect.id === 2), false);
  assert.equal(effects.at(-1).id, 56);
  assert.deepEqual(f.catalogEntryReads, Array.from({ length: 56 }, (_, index) => index + 1));

  assert.equal((await f.setup.selectEffect(id, 56)).state.mode, 56);
  assert.equal(f.lamp.bluetoothCatalogAttempts, 2);
  assert.deepEqual(f.catalogEntryReads.slice(56), [56]);
  assert.equal(f.writes.filter(opcode => opcode === 12).length, 1);
  assert.deepEqual(f.lightChanges.map(({ fields, route }) => [fields.mode, route]), [['56', 'bluetooth']]);
  assert.deepEqual(f.connections, [accessoryId]);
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

test('a busy Wi-Fi catalog retries the verified read without connecting over Bluetooth', async () => {
  const f = fixture();
  await f.setup.rememberLan({ id, name: 'Fixture lamp A', address: '192.168.80.51' });
  const calls = [];
  const http = { async request(options) {
    const { pathname } = new URL(options.url);
    calls.push(`${options.method} ${pathname}`);
    if (calls.length === 2 && pathname === '/api/effects') {
      return { status: 503, data: 'Another response is pending. This request was not executed.' };
    }
    return f.http.request(options);
  } };
  const setup = new LampDeviceSetup({ ble: f.ble, http, inventory: f.inventory });

  assert.deepEqual((await setup.effects(id)).map(effect => effect.id), [1, 3]);
  assert.deepEqual(calls, ['GET /api/revision', 'GET /api/effects', 'GET /api/revision', 'GET /api/effects', 'GET /api/revision']);
  assert.deepEqual(f.connections, []);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.lightChanges, []);
});

test('a malformed Wi-Fi catalog falls back to the saved Bluetooth connection', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.disconnect();
  const http = { async request(options) {
    assert.equal(options.method, 'GET');
    if (new URL(options.url).pathname === '/api/effects') {
      return { status: 200, data: [{ id: 2, name: 'Non-dense catalog', category: 'other', speed: false }] };
    }
    return f.http.request(options);
  } };
  const setup = new LampDeviceSetup({ ble: f.ble, http, inventory: f.inventory });

  assert.deepEqual((await setup.effects(id)).map(effect => effect.id), [1, 3]);
  assert.deepEqual(f.connections, [accessoryId, accessoryId]);
  assert.deepEqual(f.lightChanges, []);
  assert.deepEqual(f.groupChanges, []);
});

test('a slow Wi-Fi catalog loads and is fetched only once per effect change', async () => {
  const f = fixture({ extendedCatalog: true });
  await f.setup.rememberLan({ id, name: 'Fixture lamp A', address: '192.168.80.51' });
  const calls = [];
  const minimumReadMs = { '/api/effects': 6100, '/api/state/current': 3900 };
  const http = { async request(options) {
    const { pathname } = new URL(options.url);
    const { method, connectTimeout, readTimeout } = options;
    calls.push(`${method} ${pathname}`);
    if (Object.hasOwn(minimumReadMs, pathname) && !(connectTimeout >= 100 && readTimeout >= minimumReadMs[pathname])) {
      throw Error('The fixture response would time out.');
    }
    return f.http.request(options);
  } };
  const setup = new LampDeviceSetup({ ble: f.ble, http, inventory: f.inventory });

  assert.equal((await setup.effects(id)).at(-1).id, 47);
  assert.deepEqual(calls, ['GET /api/revision', 'GET /api/effects', 'GET /api/revision']);
  assert.deepEqual(f.lightChanges, []);
  calls.length = 0;

  const result = await setup.selectEffect(id, 47);
  assert.equal(result.route, 'wifi');
  assert.equal(result.state.mode, 47);
  assert.equal(calls.filter(call => call === 'GET /api/effects').length, 1);
  assert.deepEqual(calls.filter(call => call.startsWith('POST ')), ['POST /api/state/patch']);
  assert.deepEqual(f.lightChanges.map(({ fields, route }) => [fields.mode, route]), [['47', 'wifi']]);
  assert.deepEqual(f.connections, []);
  assert.deepEqual(f.writes, []);
});

test('a prepared Wi-Fi effect change needs only two revisions and one control write', async () => {
  const f = fixture();
  await f.setup.rememberLan({ id, name: 'Fixture lamp A', address: '192.168.80.51' });
  assert.deepEqual((await f.setup.effects(id, { prepareControl: true })).map(effect => effect.id), [1, 3]);
  f.httpCalls.length = 0;

  const changed = await f.setup.selectEffect(id, 3);
  assert.deepEqual([changed.route, changed.state.mode], ['wifi', 3]);
  assert.deepEqual(f.httpCalls.map(({ method, path }) => `${method} ${path}`),
    ['GET /api/revision', 'POST /api/state/patch', 'GET /api/revision']);
  assert.deepEqual(f.lightChanges.map(({ fields }) => fields.mode), ['3']);
  assert.deepEqual(f.connections, []);
  assert.deepEqual(f.writes, []);
});

test('a lost prepared Wi-Fi effect reply remains uncertain without Bluetooth replay', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.disconnect();
  await f.setup.effects(id, { prepareControl: true });
  f.httpCalls.length = 0;
  f.writes.length = 0;
  f.lamp.loseReply = true;

  await assert.rejects(f.setup.selectEffect(id, 3), { uncertain: true });
  await assert.rejects(f.setup.selectEffect(id, 1), /Check the lamp’s current state/);
  assert.deepEqual(f.httpCalls.map(({ method, path }) => `${method} ${path}`),
    ['GET /api/revision', 'POST /api/state/patch']);
  assert.deepEqual(f.lightChanges.map(({ fields, route }) => [fields.mode, route]), [['3', 'wifi']]);
  assert.deepEqual(f.connections, [accessoryId]);
  assert.deepEqual(f.writes, []);
});

test('a confirmed firmware resource refusal allows a new explicit Wi-Fi control without a status check', async t => {
  const refusal = 'HTTP resources unavailable. No command was executed.';
  for (const prepareControl of [true, false]) {
    await t.test(prepareControl ? 'prepared effect' : 'regular power control', async () => {
      const f = fixture();
      await f.setup.pair({ candidate });
      await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
      await f.setup.disconnect();
      let attempts = 0;
      const http = { async request(options) {
        if (options.method === 'POST' && new URL(options.url).pathname === '/api/state/patch') {
          attempts++;
          if (attempts === 1) return { status: 503, data: refusal };
        }
        return f.http.request(options);
      } };
      const setup = new LampDeviceSetup({ ble: f.ble, http, inventory: f.inventory });
      if (prepareControl) await setup.effects(id, { prepareControl: true });
      f.writes.length = 0;
      f.httpCalls.length = 0;

      const change = prepareControl ? () => setup.selectEffect(id, 3) : () => setup.setPower(id, true);
      await assert.rejects(change(), { status: 503, confirmed: true, preexecution: true, uncertain: false });
      assert.equal(attempts, 1);
      assert.deepEqual(f.lightChanges, []);
      assert.deepEqual(f.connections, [accessoryId]);
      assert.deepEqual(f.writes, []);

      const result = await change();
      assert.equal(result.route, 'wifi');
      assert.equal(prepareControl ? result.state.mode : result.state.power, prepareControl ? 3 : true);
      assert.equal(attempts, 2);
      assert.deepEqual(f.lightChanges.map(({ route }) => route), ['wifi']);
      assert.deepEqual(f.connections, [accessoryId]);
      assert.deepEqual(f.writes, []);
      if (prepareControl) {
        // The wrapper supplies the refused POST itself, so the fixture omits it here.
        assert.deepEqual(f.httpCalls.map(({ method, path }) => `${method} ${path}`),
          ['GET /api/revision', 'GET /api/revision', 'POST /api/state/patch', 'GET /api/revision']);
      }
    });
  }
});

test('a confirmed busy Wi-Fi preflight sends no mutation and allows an explicit retry', async () => {
  const f = fixture();
  await f.setup.rememberLan({ id, name: 'Fixture lamp A', address: '192.168.80.51' });
  let busy = true;
  const http = { async request(options) {
    if (busy && new URL(options.url).pathname === '/api/state/current') {
      return { status: 503, data: 'HTTP resources unavailable. No command was executed.' };
    }
    return f.http.request(options);
  } };
  const setup = new LampDeviceSetup({ ble: f.ble, http, inventory: f.inventory });
  f.httpCalls.length = 0;

  await assert.rejects(setup.setPower(id, true), { status: 503, confirmed: true, preexecution: true });
  assert.equal(f.httpCalls.filter(({ method }) => method === 'POST').length, 0);
  assert.deepEqual(f.lightChanges, []);
  assert.deepEqual(f.connections, []);

  busy = false;
  const result = await setup.setPower(id, true);
  assert.deepEqual([result.route, result.state.power], ['wifi', true]);
  assert.deepEqual(f.httpCalls.filter(({ method }) => method === 'POST').map(({ path }) => path), ['/api/state/patch']);
  assert.deepEqual(f.lightChanges.map(({ route }) => route), ['wifi']);
  assert.deepEqual(f.connections, []);
});

test('a busy readback after an executed effect blocks another write until verified state is read', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.disconnect();
  const calls = [];
  let nextReadBusy = false;
  let handledBusy = false;
  const http = { async request(options) {
    const { pathname } = new URL(options.url);
    calls.push(`${options.method} ${pathname}`);
    if (pathname === '/api/state/patch' && !handledBusy) nextReadBusy = true;
    if (pathname === '/api/revision' && nextReadBusy) {
      nextReadBusy = false;
      handledBusy = true;
      return { status: 503, data: 'Read resources unavailable. Nothing changed.' };
    }
    return f.http.request(options);
  } };
  const setup = new LampDeviceSetup({ ble: f.ble, http, inventory: f.inventory });
  await setup.effects(id, { prepareControl: true });
  calls.length = 0;
  f.writes.length = 0;

  await assert.rejects(setup.selectEffect(id, 3), { uncertain: true });
  await assert.rejects(setup.selectEffect(id, 1), /Check the lamp’s current state/);
  assert.deepEqual(calls, ['GET /api/revision', 'POST /api/state/patch', 'GET /api/revision']);
  assert.deepEqual(f.lightChanges.map(({ fields }) => fields.mode), ['3']);
  assert.deepEqual(f.connections, [accessoryId]);
  assert.deepEqual(f.writes, []);

  assert.equal((await setup.read(id)).state.mode, 3);
  assert.equal((await setup.selectEffect(id, 1)).state.mode, 1);
  assert.deepEqual(f.lightChanges.map(({ fields, route }) => [fields.mode, route]), [['3', 'wifi'], ['1', 'wifi']]);
});

test('a prepared effect only treats an allowlisted HTTP 503 refusal as confirmed safe to retry', async t => {
  const cases = [
    { status: 503, data: 'Another response is pending.' },
    { status: 507, data: 'HTTP resources unavailable. No command was executed.' }
  ];
  for (const reply of cases) {
    await t.test(`uncertain response ${reply.status}`, async () => {
      const f = fixture();
      await f.setup.pair({ candidate });
      await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
      await f.setup.disconnect();
      let attempts = 0;
      const http = { async request(options) {
        if (options.method === 'POST' && new URL(options.url).pathname === '/api/state/patch') {
          attempts++;
          return reply;
        }
        return f.http.request(options);
      } };
      const setup = new LampDeviceSetup({ ble: f.ble, http, inventory: f.inventory });
      await setup.effects(id, { prepareControl: true });
      f.writes.length = 0;

      await assert.rejects(setup.selectEffect(id, 3), { uncertain: true });
      await assert.rejects(setup.selectEffect(id, 3), /Check the lamp’s current state/);
      assert.equal(attempts, 1);
      assert.deepEqual(f.lightChanges, []);
      assert.deepEqual(f.connections, [accessoryId]);
      assert.deepEqual(f.writes, []);
    });
  }
});

test('a reboot discards prepared effect access before a fresh Wi-Fi command', async () => {
  const f = fixture();
  const patchTokens = [];
  const http = { async request(options) {
    if (new URL(options.url).pathname === '/api/state/patch') patchTokens.push(options.headers['X-Lamp-Token']);
    return f.http.request(options);
  } };
  const setup = new LampDeviceSetup({ ble: f.ble, http, inventory: f.inventory });
  await setup.rememberLan({ id, name: 'Fixture lamp A', address: '192.168.80.51' });
  await setup.effects(id, { prepareControl: true });
  f.lamp.bootSession = '7'.repeat(16);
  f.lamp.token = 'new-fixture-token';
  f.httpCalls.length = 0;

  const changed = await setup.selectEffect(id, 3);
  assert.deepEqual([changed.route, changed.state.mode, changed.state.bootSession], ['wifi', 3, f.lamp.bootSession]);
  const routes = f.httpCalls.map(({ path }) => path);
  assert.deepEqual(routes.slice(0, 4), ['/api/revision', '/api/state/current', '/api/effects', '/api/descriptor']);
  assert.deepEqual(patchTokens, [f.lamp.token]);
  assert.equal(f.lightChanges.length, 1);
  assert.deepEqual(f.connections, []);
});

test('Wi-Fi can drop after the initial handshake and fall back before a control is sent', async () => {
  const f = fixture();
  await f.setup.pair({ candidate });
  await f.setup.configureWifi({ ssid: 'Test network', password: 'fixture-network-secret' });
  await f.setup.finish({ name: 'Desk Lamp' });
  await f.setup.disconnect();
  const http = { async request(options) {
    const { pathname } = new URL(options.url);
    if (pathname === '/api/revision') throw Error('Wi-Fi dropped before the write');
    return f.http.request(options);
  } };
  const setup = new LampDeviceSetup({ ble: f.ble, http, inventory: new DeviceInventory({ storage: f.storage }) });
  const result = await setup.setPower(id, true);
  assert.equal(result.route, 'bluetooth');
  assert.equal(result.state.power, true);
  assert.equal(f.httpCalls.filter(call => call.method === 'POST').length, 0);
  assert.deepEqual(f.lightChanges.map(change => change.route), ['bluetooth']);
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
  await assert.rejects(f.setup.resumeFollowing(id), /Check this lamp’s group/);
  await assert.rejects(f.setup.setPower(id, false), /Open the group/);
  assert.deepEqual(f.groupChanges, []);
  assert.deepEqual(f.lightChanges, []);

  await assert.rejects(f.setup.pauseFollowing(id, { expectedLeader: otherId, expectedIncarnation: '4'.repeat(32) }), /Check this lamp’s group/);
  assert.deepEqual(f.groupChanges, []);
  const detached = await f.setup.pauseFollowing(id, { expectedLeader: otherId, expectedIncarnation: incarnation });
  assert.equal(detached.groupChange.outcome, 'paused');
  assert.equal(detached.state.group.canControl, true);
  assert.equal(f.groupChanges.length, 1);
  await f.setup.resumeFollowing(id, { expectedLeader: otherId });
  f.groupChanges.length = 0;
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

for (const route of ['bluetooth', 'wifi']) {
  test('a coordinating lamp pauses and returns over ' + route + ' without losing membership', async () => {
    const f = fixture();
    Object.assign(f.lamp, { groupRole: 1, active: true });
    if (route === 'wifi') await f.setup.rememberLan({ id, name, address: '192.168.80.51' });
    else await f.setup.pair({ candidate });
    await assert.rejects(f.setup.pauseFollowing(id), /Check this lamp’s group/);
    assert.deepEqual(f.groupChanges, []);

    f.lamp.coordinatorSoloV1 = true;
    await f.setup.read(id);
    await assert.rejects(f.setup.setPower(id, true), /Open the group/);
    const groupIdentity = { expectedLeader: id, expectedIncarnation: incarnation };
    const solo = await f.setup.pauseFollowing(id, groupIdentity);
    assert.equal(solo.groupChange.outcome, 'paused');
    assert.equal(solo.state.group.canControl, true);
    assert.equal(solo.state.group.role, 1);
    assert.equal(solo.state.group.incarnation, incarnation);
    assert.equal((await f.setup.setPower(id, true)).state.power, true);
    assert.equal((await f.setup.setBrightness(id, 98)).state.brightness, 98);
    assert.equal((await f.setup.selectEffect(id, 3)).state.mode, 3);
    assert(f.lightChanges.every(change => change.route === route && change.fields.individual === '1'));

    const joined = await f.setup.resumeFollowing(id, groupIdentity);
    assert.equal(joined.groupChange.outcome, 'following');
    assert.equal(joined.state.group.canControl, false);
    assert.equal(joined.state.group.leader, id);
    assert.equal(joined.state.group.incarnation, incarnation);
    assert.deepEqual(f.groupChanges, ['pause', 'resume'].map(action => ({ action, expectedIncarnation: incarnation, route })));
    await assert.rejects(f.setup.setPower(id, false), /Open the group/);
  });
}

test('a standalone lamp selects extended effects over BLE using actual catalog and revision despite a legacy status byte', async () => {
  const f = fixture({ extendedCatalog: true });
  await f.setup.pair({ candidate });
  const result = await f.setup.selectEffect(id, 47);
  assert.equal(result.route, 'bluetooth');
  assert.equal(result.state.mode, 47);
  assert.equal(result.state.group.canControl, true);
  assert.equal(f.lightChanges[0].fields.mode, '47');
  assert.deepEqual(f.writes.filter(command => command === 3 || command === 12), [12]);
  assert.deepEqual(f.catalogEntryReads, [47]);
  assert.equal(f.lamp.bluetoothCatalogAttempts, 0);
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

  const paused = await f.setup.pauseFollowing(id, { expectedLeader: otherId });
  assert.equal(paused.groupChange.outcome, 'paused');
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

const followerLocator = { id, name: 'Fixture follower', room: 'Living room', address: '192.168.80.51' };
const followerAdmission = { provisional: true, expectedGroup: { leader: otherId, incarnation } };

test('an unsaved group follower can be saved using authenticated Wi-Fi reads alone', async () => {
  const credential = async () => assert.fail('Group admission must not look up lamp credentials.');
  const f = fixture({ credential });
  Object.assign(f.lamp, { groupRole: 2, paused: true, accessPassword: 'coollamp', name: 'Knot Wi-Fi name' });

  const result = await f.setup.rememberLan(followerLocator, followerAdmission);
  assert.equal(result.device, f.inventory.get(id));
  assert.equal(result.device.name, 'Knot Wi-Fi name');
  assert.deepEqual(new DeviceInventory({ storage: f.storage }).get(id), result.device);
  assert.deepEqual([result.device.accessoryId, result.device.factoryWifiAccess, result.device.room], [null, true, 'Living room']);
  assert.deepEqual(result.state.group, { role: 2, version: 3, leader: otherId, incarnation, active: false, paused: true, canControl: true });
  assert.deepEqual(f.httpCalls, [
    { path: '/api/descriptor', method: 'GET' }, { path: '/api/revision', method: 'GET' }, { path: '/api/state/current', method: 'GET' }
  ]);
  assert.deepEqual(f.connections, []);
});

test('group admission requires both the lamp identity and the exact current follower membership', async t => {
  for (const [reason, state, error] of [
    ['different lamp', { lanId: otherId }, /Invalid lamp descriptor/],
    ['solo playback without membership', { groupRole: 0 }, /verify the lamp in this group/],
    ['coordinator', { groupRole: 1 }, /verify the lamp in this group/],
    ['different leader', { leader: 'a'.repeat(12) }, /verify the lamp in this group/],
    ['different incarnation', { incarnation: '4'.repeat(32) }, /verify the lamp in this group/],
    ['older protocol', { groupVersion: 2 }, /verify the lamp in this group/]
  ]) await t.test(reason, async () => {
    const f = fixture();
    Object.assign(f.lamp, { groupRole: 2 }, state);
    await assert.rejects(f.setup.rememberLan(followerLocator, followerAdmission), error);
    assert.deepEqual(f.inventory.items, []);
    assert(f.httpCalls.every(({ method }) => method === 'GET'));
    assert.deepEqual(f.connections, []);
  });

  const f = fixture();
  f.lamp.groupRole = 2;
  const request = f.http.request;
  f.http.request = async options => {
    const response = await request(options);
    return options.url.endsWith('/api/state/current') ? { ...response, data: { ...response.data, deviceId: otherId } } : response;
  };
  await assert.rejects(f.setup.rememberLan(followerLocator, followerAdmission), /Wi-Fi identity did not match/);
  assert.deepEqual(f.inventory.items, []);
});

test('group admission uses only provisional factory access and leaves saved routes and Forget untouched', async () => {
  const credential = async () => assert.fail('Group admission must not read or store a custom password.');
  const f = fixture({ credential });
  f.lamp.groupRole = 2;
  await assert.rejects(f.setup.rememberLan(followerLocator, { ...followerAdmission, provisional: false }), /verify the lamp in this group/);
  await assert.rejects(f.setup.rememberLan(followerLocator, { ...followerAdmission, password: 'fixture-custom-access' }), /verify the lamp in this group/);
  const saved = f.inventory.saveVerified({ id, name, room: '', accessoryId, setupComplete: true }, id);
  await assert.rejects(f.setup.rememberLan(followerLocator, followerAdmission), /already saved/);
  assert.equal(f.inventory.get(id), saved);
  f.inventory.forget(id);
  await assert.rejects(f.setup.rememberLan(followerLocator, followerAdmission), /removed from this app/);
  assert.deepEqual(f.httpCalls, []);
  assert.equal(f.inventory.wasForgotten(id), true);

  const another = fixture({ credential });
  Object.assign(another.lamp, { groupRole: 2, accessPassword: 'fixture-custom-access' });
  await assert.rejects(another.setup.rememberLan(followerLocator, followerAdmission), { needsPassword: true });
  assert.deepEqual(another.inventory.items, []);
  assert.deepEqual(another.connections, []);
  assert.deepEqual(another.httpCalls, [{ path: '/api/descriptor', method: 'GET' }]);
});

test('group admission discards a fresh proof if another record appears, the lamp is forgotten, or its Home changes', async t => {
  for (const reason of ['saved', 'forgotten', 'Home changed']) await t.test(reason, async () => {
    const f = fixture();
    f.lamp.groupRole = 2;
    const controller = new AbortController();
    let saved;
    const request = f.http.request;
    f.http.request = async options => {
      const response = await request(options);
      if (options.url.endsWith('/api/state/current')) {
        if (reason === 'Home changed') {
          controller.abort(Error(reason));
          f.inventory.selectStorage({ getItem: () => '[]', setItem: () => assert.fail('Saved in a different Home.') });
        } else {
          saved = f.inventory.saveVerified({ id, name, room: '', accessoryId, setupComplete: true }, id);
          if (reason === 'forgotten') f.inventory.forget(id);
        }
      }
      return response;
    };
    await assert.rejects(f.setup.rememberLan(followerLocator, { ...followerAdmission, signal: controller.signal }),
      reason === 'Home changed' ? /Home changed/ : /saved setup changed/);
    assert.equal(f.inventory.get(id), reason === 'saved' ? saved : null);
    assert.equal(f.inventory.wasForgotten(id), reason === 'forgotten');
  });
});

test('a provisional legacy Wi-Fi address never receives a saved private password', async () => {
  const access = [];
  const password = 'fixture-private-access';
  const f = fixture({ credential(request) { access.push(request); return { value: password }; } });
  f.lamp.accessPassword = password;
  const legacy = { id, name: 'Saved lamp', address: '192.168.80.51' };
  await assert.rejects(f.setup.rememberLan(legacy, { provisional: true }), { needsPassword: true });
  assert.deepEqual(access, []);
  assert.deepEqual(f.inventory.items, []);
  const verified = await f.setup.rememberLan(legacy, { password });
  assert.equal(verified.device.id, id);
  assert.equal(verified.route, 'wifi');
  assert.deepEqual(access, [{ id, value: password }]);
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
