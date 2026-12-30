import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { TrebleConnection, trebleId } from '../src/treble-connection.js';
import { COMMAND, CONTROL, SERVICE, STATE } from '../../mobile/src/protocol.js';

const uuid = '869abfa3-473f-4acc-93a3-fefadb2bfbda';
const anotherUuid = '8e4ae183-f61e-4042-8c3b-ee0ddbd79907';

function fixture({ identity = trebleId, firmware = '1.15.14', nativeAuthorized = false,
  deviceName = 'CoolLamp-100003', includeAnother = nativeAuthorized, anotherDeviceName = 'CoolLamp-123456',
  readRevision = value => ({ value }), storage, connectError } = {}) {
  const device = { deviceId: uuid, name: deviceName };
  const another = { name: anotherDeviceName, deviceId: anotherUuid };
  const writes = [];
  const endpoints = [];
  const removals = [];
  const updates = [];
  let authorized = nativeAuthorized;
  let pickerSelections = 0;
  let disconnect;
  let listener;
  let mode = 4;
  let power = true;
  let revisionReads = 0;
  let request;
  const visibleMode = () => Math.min(mode, 29);
  const state = id => new DataView(Uint8Array.of(1, id, 0, visibleMode(), 126,
    Number(power), 29, 255, 2, 0, 0, 0, 0, 0, 0, 0).buffer);
  function frame(reply, status = 200) {
    const capabilities = {
      version: 1, capabilities: ['control', 'current-state-v1'],
      maxRequest: 1024, maxResponse: 8192, pageBytes: 480, firmware
    };
    const response = reply ?? capabilities;
    const bytes = new TextEncoder().encode(typeof response === 'string' ? response : JSON.stringify(response));
    const offset = request?.offset || 0;
    const page = bytes.slice(offset, offset + 480);
    const data = new DataView(new Uint8Array(12 + page.length).buffer);
    data.setUint8(0, 1);
    data.setUint16(1, request?.tx || 0, true);
    data.setUint8(3, request?.endpoint || 0);
    data.setUint16(4, status, true);
    data.setUint16(6, bytes.length, true);
    data.setUint16(8, offset, true);
    data.setUint16(10, page.length, true);
    new Uint8Array(data.buffer).set(page, 12);
    return data;
  }
  const accessory = {
    async list() { return { supported: true, devices: [...(includeAnother ? [another] : []), ...(authorized ? [device] : [])] }; },
    async select() { pickerSelections++; authorized = true; return { ...device }; },
    async remove({ deviceId }) {
      removals.push(deviceId);
      assert.equal(deviceId, uuid);
      authorized = false;
      return { removed: true };
    }
  };
  const ble = {
    async initialize() { assert.equal(authorized, true); },
    async getDevices(uuids) { assert.deepEqual(uuids, [uuid]); return [{ ...device }]; },
    async connect(id, callback) {
      assert.equal(id, uuid);
      if (connectError) throw connectError;
      disconnect = callback;
    },
    async disconnect() { request = null; disconnect?.(); },
    async read(id, service, characteristic) {
      assert.equal(id, uuid);
      assert.equal(service, SERVICE);
      if (characteristic === STATE) return state(0);
      if (characteristic === CONTROL) {
        if (request?.endpoint === 45) {
          const revision = ++revisionReads;
          const { value, status } = await readRevision({ version: 1, target: identity, bootSession: '123456789abcdef0',
            nextCommandId: '123456789abcdef1', revision, mode, power, brightness: 126, syncRole: 0,
            currentColor: [0, 0, 0, 0], currentOptions: [55, 80, 0, 0, 0, 0] });
          return frame(value, status);
        }
        if (!request) return frame();
        return frame('Paged state and catalog are unavailable.', 503);
      }
      assert.equal(characteristic, '7b610006-6e2b-4f3d-9a71-28e45c001001');
      return new DataView(new TextEncoder().encode(identity).buffer);
    },
    async startNotifications(id, service, characteristic, callback) {
      assert.equal(characteristic, STATE);
      listener = callback;
    },
    async write(id, service, characteristic, command) {
      assert.equal(characteristic, COMMAND);
      const operation = command.getUint8(2);
      writes.push(operation);
      if (operation === 22) {
        const endpoint = command.getUint8(5);
        // Shipped 1.15.14 disconnects the client when it sends audio GET (8).
        if (endpoint === 8) { disconnect(); throw Error('Unsupported audio request dropped Bluetooth.'); }
        assert.ok([0, 1, 26, 45].includes(endpoint));
        if (endpoint) endpoints.push(endpoint);
        assert.equal(command.getUint8(6), endpoint ? 1 : 0);
        request = endpoint ? { endpoint, tx: command.getUint16(3, true), offset: 0 } : null;
      } else if (operation === 25) request.offset = command.getUint16(5, true);
      else assert.ok(operation === 23 || operation === 24);
      listener(state(command.getUint8(1)));
    }
  };
  const lamp = new TrebleConnection({ ble, accessory, storage, onChange: snapshot => updates.push(snapshot) });
  return { lamp, writes, endpoints, removals, updates, get revisionReads() { return revisionReads; },
    get pickerSelections() { return pickerSelections; }, changeLight(nextMode, nextPower, notify = true) {
    mode = nextMode;
    power = nextPower;
    if (notify) listener(state(0));
  }, loseConnection() { disconnect(); } };
}

test('paired Treble Clef follows actual effect, brightness and power through protected BLE', async () => {
  const f = fixture();
  try {
    const initial = await f.lamp.connect();
    assert.equal(initial.artworkFamily, 'treble-clef');
    assert.deepEqual(initial.effect, { id: 4, name: 'Fire', category: 'fire' });
    assert.equal(initial.brightness, 126);
    f.changeLight(1, true);
    assert.equal(f.updates.at(-1).effect.name, 'Fire');
    assert.equal((await f.lamp.refresh()).effect.name, 'Pacifica');
    const latest = f.updates.at(-1);
    f.changeLight(1, false, false);
    assert.equal((await f.lamp.refresh()).power, false);
    assert.equal(latest.power, true);
    f.loseConnection();
    assert.equal(f.updates.at(-1), null);
    assert.equal((await f.lamp.connect()).power, false);
    assert.equal(f.lamp.canForget, true);
    assert.deepEqual(await f.lamp.forget(), { removed: true, manual: false });
    assert.deepEqual(f.removals, [uuid]);
    assert.equal(f.lamp.canForget, false);
  } finally { await f.lamp.disconnect(); }
});

test('an app reload shows real VU Meter in one compact read even when paged state and catalog fail', async () => {
  const f = fixture({ nativeAuthorized: true });
  try {
    f.changeLight(46, true, false);
    assert.deepEqual((await f.lamp.connect()).effect, { id: 46, name: 'VU Meter', category: 'audio' });
    assert.equal(f.pickerSelections, 0);
    assert.deepEqual(f.updates.map(state => state?.effect.name), ['VU Meter']);
    assert.equal(f.revisionReads, 1);
    assert.deepEqual(f.endpoints, [45]);
    assert.deepEqual(f.writes, [22, 24, 22]);
    f.changeLight(44, true);
    // Both effects look like 29 in the legacy GATT packet. The automatic
    // protected revision still sees the change without waiting for a tap.
    await until(() => f.lamp.snapshot.effect.id === 44);
    f.changeLight(29, true);
    assert.equal((await f.lamp.refresh()).effect.name, 'Custom solid');
    f.changeLight(46, true);
    assert.equal((await f.lamp.refresh()).effect.name, 'VU Meter');
  } finally { await f.lamp.disconnect(); }
});

test('a temporary protected read refusal keeps the last verified effect and retries without pairing', async () => {
  let replies = 0;
  const f = fixture({ readRevision: value => {
    if (++replies !== 2) return { value };
    return { value: 'Read resources unavailable. Nothing changed.', status: 503 };
  } });
  try {
    await f.lamp.connect();
    f.changeLight(46, true);
    await assert.rejects(f.lamp.refresh(), { status: 503, confirmed: true });
    assert.equal(f.lamp.snapshot.effect.name, 'Fire');
    await until(() => f.lamp.snapshot.effect.id === 46);
    assert.equal(f.pickerSelections, 1);
    assert.equal(f.updates.includes(null), false);
  } finally { await f.lamp.disconnect(); }
});

test('an incorrect protected identity or revision target cannot acquire the icon or authorize removal', async () => {
  for (const options of [{ identity: '123456789abc' }, {
    readRevision: value => ({ value: { ...value, target: '123456789abc' } })
  }]) {
    const f = fixture(options);
    await assert.rejects(f.lamp.connect(), /identity|Invalid target revision/);
    if (options.identity) assert.equal(f.writes.length, 0);
    assert.equal(f.lamp.snapshot, null);
    assert.deepEqual(await f.lamp.forget(), { removed: false, manual: false });
    assert.deepEqual(f.removals, []);
  }
});

test('an unknown firmware version does not assume the scoped effect names or geometry', async () => {
  const f = fixture({ firmware: '1.15.17' });
  try {
    f.changeLight(46, true, false);
    const initial = await f.lamp.connect();
    assert.deepEqual(initial.effect, { id: 46, name: 'Effect 46', category: 'other' });
    assert.equal(initial.geometry, null);
    assert.equal(initial.power, true);
    assert.deepEqual(f.endpoints, [45]);
  } finally { await f.lamp.disconnect(); }
});

test('a sole generic native accessory reconnects after an app reload', async () => {
  const f = fixture({ nativeAuthorized: true, deviceName: 'CoolLamp', includeAnother: false });
  try {
    assert.equal((await f.lamp.connect()).id, trebleId);
    assert.equal(f.pickerSelections, 0);
  } finally { await f.lamp.disconnect(); }
});

test('a wrong sole candidate reports the identity problem without prompting, writing, or removing it', async () => {
  const f = fixture({ identity: '123456789abc', nativeAuthorized: true, deviceName: 'CoolLamp', includeAnother: false });
  await assert.rejects(f.lamp.connect(), /different lamp identity/);
  assert.equal(f.pickerSelections, 0);
  assert.deepEqual(f.writes, []);
  assert.equal(f.lamp.canForget, false);
  await f.lamp.forget();
  assert.deepEqual(f.removals, []);
});

test('multiple native accessories without an exact name still require a picker selection', async () => {
  const f = fixture({ nativeAuthorized: true, deviceName: 'CoolLamp' });
  try {
    await f.lamp.connect();
    assert.equal(f.pickerSelections, 1);
  } finally { await f.lamp.disconnect(); }
});

function previewStorage() {
  const records = new Map();
  return { records, getItem: key => records.get(key), setItem: (key, value) => records.set(key, value) };
}

test('automatic connections never open the picker for new or ambiguous authorizations', async () => {
  for (const [options, code] of [
    [{}, 'TREBLE_PAIRING_REQUIRED'],
    [{ nativeAuthorized: true, deviceName: 'CoolLamp' }, 'TREBLE_PAIRING_AMBIGUOUS']
  ]) {
    const f = fixture(options);
    await assert.rejects(f.lamp.connect({ allowPairing: false }), { code });
    assert.equal(f.pickerSelections, 0);
    assert.deepEqual(f.writes, []);
  }
});

test('a previously verified UUID outranks the authorized display name when reconnecting after reload', async () => {
  const storage = previewStorage();
  const first = fixture({ storage });
  await first.lamp.connect();
  await first.lamp.disconnect();
  assert.deepEqual([...storage.records.values()].map(JSON.parse), [{ kind: 'treble-clef', deviceId: uuid }]);

  const reloaded = fixture({ storage, nativeAuthorized: true, deviceName: 'CoolLamp', anotherDeviceName: 'CoolLamp-100003' });
  // Local storage alone never grants permission to remove the native pairing.
  assert.deepEqual(await reloaded.lamp.forget(), { removed: false, manual: false });
  assert.deepEqual(reloaded.removals, []);
  try {
    assert.equal((await reloaded.lamp.connect({ allowPairing: false })).id, trebleId);
    assert.equal(reloaded.pickerSelections, 0);
  } finally { await reloaded.lamp.disconnect(); }

  const missing = fixture({ storage, includeAnother: true });
  await assert.rejects(missing.lamp.connect({ allowPairing: false }), { code: 'TREBLE_AUTHORIZATION_MISSING' });
  assert.equal(missing.pickerSelections, 0);
});

test('successful forget clears the persisted UUID and prevents silent re-adoption', async () => {
  const storage = previewStorage();
  const first = fixture({ storage });
  await first.lamp.connect();
  await first.lamp.forget();
  assert.deepEqual([...storage.records.values()].map(JSON.parse), [{ kind: 'forgotten' }]);

  // The operating system may still list a native authorization during refresh.
  const reloaded = fixture({ storage, nativeAuthorized: true, includeAnother: false });
  await assert.rejects(reloaded.lamp.connect({ allowPairing: false }), { code: 'TREBLE_PAIRING_REQUIRED' });
  assert.equal(reloaded.pickerSelections, 0);
  try {
    await reloaded.lamp.connect({ allowPairing: true });
    assert.equal(reloaded.pickerSelections, 1);
    assert.deepEqual([...storage.records.values()].map(JSON.parse), [{ kind: 'treble-clef', deviceId: uuid }]);
  } finally { await reloaded.lamp.disconnect(); }
});

test('a stale native bond or wrong BLE identity stops both automatic and explicit reconnects', async () => {
  for (const [options, code] of [
    [{ connectError: new Error('Peer removed pairing information') }, 'PAIRING_KEYS_CHANGED'],
    [{ identity: '123456789abc' }, 'TREBLE_IDENTITY_MISMATCH']
  ]) {
    const f = fixture({ nativeAuthorized: true, includeAnother: false, ...options });
    for (const allowPairing of [false, true]) await assert.rejects(f.lamp.connect({ allowPairing }), { code });
    assert.equal(f.pickerSelections, 0);
    assert.equal(f.lamp.canForget, false);
    assert.deepEqual(f.writes, []);
  }
});

async function until(predicate) {
  const deadline = Date.now() + 2200;
  while (!predicate() && Date.now() < deadline) await wait(20);
  assert.ok(predicate(), 'Expected lamp state was not reached');
}

test('saved pairing stays connected in VU Meter and reads only the compact revision', async () => {
  const f = fixture({ nativeAuthorized: true });
  try {
    f.changeLight(46, true, false);
    const initial = await f.lamp.connect({ allowPairing: false });
    assert.equal(initial.effect.name, 'VU Meter');
    assert.deepEqual(initial.geometry, { leds: 59, midpoint: 20, motionPath: null });
    assert.equal(initial.effectSpeed, 55);
    await until(() => f.revisionReads === 2);
    assert.equal(f.lamp.snapshot.effect.name, 'VU Meter');
    assert.deepEqual(f.endpoints, [45, 45]);
    assert.equal(f.updates.includes(null), false);
    assert.equal(f.pickerSelections, 0);
  } finally { await f.lamp.disconnect(); }
});
