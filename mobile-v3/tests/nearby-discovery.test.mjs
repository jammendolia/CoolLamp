import test from 'node:test';
import assert from 'node:assert/strict';
import { SERVICE } from '../../mobile/src/protocol.js';
import { confirmNearbyLamp, LampNearbyDiscovery, initializeBluetooth, lampSetupAnnouncement, shareLampRadio } from '../src/nearby-discovery.js';

const firstLamp = '09afb60a-2f37-46a6-bc72-343d12675831';
const secondLamp = '85476154-7858-4f3e-99a1-e933212030ff';
const confirmationCharacteristic = '7b61000e-6e2b-4f3d-9a71-28e45c001001';
const status = (...bytes) => new DataView(Uint8Array.of(...bytes).buffer);

function fakeRadio() {
  return {
    initializations: 0,
    scans: [],
    stops: 0,
    enabled: true,
    async initialize() { this.initializations++; },
    async isEnabled() { return this.enabled; },
    async requestLEScan(options, callback) { this.scans.push({ options, callback }); },
    async stopLEScan() { this.stops++; }
  };
}

test('uses only the unowned setup advertisement and refreshes its sighting without event noise', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const driver = fakeRadio();
  const discovery = new LampNearbyDiscovery(driver);
  const lamps = [];
  await discovery.startAnnounce(lamp => lamps.push(lamp));
  const { options, callback } = driver.scans[0];
  assert.deepEqual(options, { services: [lampSetupAnnouncement], allowDuplicates: true });

  callback({ device: { deviceId: firstLamp }, localName: 'Unknown', uuids: [SERVICE] });
  callback({ device: { deviceId: 'not-a-peripheral' }, uuids: [lampSetupAnnouncement] });
  callback({ device: { deviceId: firstLamp }, uuids: lampSetupAnnouncement });
  callback({ device: { deviceId: firstLamp }, localName: 'A spoofed name', uuids: [lampSetupAnnouncement.toUpperCase()], rssi: -53 });
  callback({ device: { deviceId: firstLamp.toUpperCase() }, uuids: [lampSetupAnnouncement], rssi: -20 });
  callback({ device: { deviceId: secondLamp }, uuids: [lampSetupAnnouncement], rssi: 127 });
  t.mock.timers.tick(1600);
  callback({ device: { deviceId: firstLamp }, uuids: [lampSetupAnnouncement], rssi: -42 });
  assert.deepEqual(lamps, [
    { deviceId: firstLamp, name: 'CoolLamp', rssi: -53 },
    { deviceId: secondLamp, name: 'CoolLamp', rssi: null },
    { deviceId: firstLamp, name: 'CoolLamp', rssi: -42 }
  ]);
});

test('manual pairing uses the existing service and an advertised CoolLamp name after stopping passive discovery', async () => {
  const driver = fakeRadio();
  const discovery = new LampNearbyDiscovery(driver);
  const lamps = [];
  await discovery.startAnnounce(() => assert.fail('A retired scan delivered an event'));
  const before = driver.scans[0].callback;
  await discovery.startPairing(lamp => lamps.push(lamp));
  assert.equal(driver.stops, 1);
  assert.deepEqual(driver.scans[1].options, { services: [SERVICE], allowDuplicates: true });

  before({ device: { deviceId: firstLamp }, uuids: [lampSetupAnnouncement] });
  const during = driver.scans[1].callback;
  during({ device: { deviceId: firstLamp, name: 'CoolLamp-100003' }, uuids: [lampSetupAnnouncement] });
  during({ device: { deviceId: firstLamp, name: 'CoolLamp-100003' }, localName: 'Unrelated', uuids: [SERVICE] });
  during({ device: { deviceId: firstLamp }, localName: 'CoolLamp-100003', uuids: [SERVICE], rssi: -45 });
  await discovery.stop();
  during({ device: { deviceId: secondLamp }, localName: 'CoolLamp-110002', uuids: [SERVICE] });
  assert.equal(driver.stops, 2);
  assert.deepEqual(lamps, [{ deviceId: firstLamp, name: 'CoolLamp-100003', rssi: -45 }]);
});

test('stopping while permission is pending does not leave a scan running', async () => {
  const driver = fakeRadio();
  let unblock;
  let preparing;
  const started = new Promise(resolve => { preparing = resolve; });
  driver.initialize = () => {
    preparing();
    return new Promise(resolve => { unblock = resolve; });
  };
  const discovery = new LampNearbyDiscovery(driver);
  const doing = discovery.startAnnounce(() => {});
  await started;
  const stopped = discovery.stop();
  unblock();
  await Promise.all([doing, stopped]);
  assert.equal(driver.scans.length, 0);
});

test('memoizes a shared central manager and can recover after permission is granted', async () => {
  const driver = fakeRadio();
  driver.initialize = async function() {
    this.initializations++;
    if (this.initializations === 1) throw Error('BLE permission denied');
  };
  const radio = shareLampRadio(driver);
  assert.equal(shareLampRadio(driver), radio);
  assert.equal(shareLampRadio(radio), radio);
  await assert.rejects(radio.initialize(), /permission denied/);
  const discovery = new LampNearbyDiscovery(radio);
  await Promise.all([radio.initialize(), initializeBluetooth(driver), discovery.startAnnounce(() => {})]);
  assert.equal(driver.initializations, 2);
  assert.equal(driver.scans.length, 1);
  await discovery.stop();
  driver.enabled = false;
  await assert.rejects(discovery.startPairing(() => {}), { code: 'BLUETOOTH_OFF' });
  assert.equal(driver.scans.length, 1);
});

test('asks for one press only after the selected lamp arms the same link and waits for its grant', async () => {
  const events = [];
  const states = [0, 0, 1];
  const driver = { async read(id, service, characteristic, options) {
    assert.equal(id, firstLamp);
    assert.equal(service, SERVICE);
    assert.equal(characteristic, confirmationCharacteristic);
    assert.ok(options.timeout > 0 && options.timeout <= 2000);
    const state = states.shift();
    events.push(state);
    return status(state);
  } };
  await confirmNearbyLamp(driver, { deviceId: firstLamp, onWaiting: () => events.push('press') });
  assert.deepEqual(events, [0, 'press', 0, 1]);
});

test('rejects a stale grant, a closed setup window, and malformed setup packets', async () => {
  const driver = { async read() { return status(1); } };
  const options = { deviceId: firstLamp, onWaiting: () => assert.fail('An unarmed session requested a press') };
  await assert.rejects(confirmNearbyLamp(driver, options), { code: 'SETUP_EXPIRED' });
  driver.read = async () => status(2);
  await assert.rejects(confirmNearbyLamp(driver, options), { code: 'SETUP_EXPIRED' });
  driver.read = async () => status(0, 1);
  await assert.rejects(confirmNearbyLamp(driver, options), { code: 'SETUP_UNAVAILABLE' });
  driver.read = async () => { throw Error('Characteristic not found.'); };
  await assert.rejects(confirmNearbyLamp(driver, options), { code: 'SETUP_UNAVAILABLE' });
});

test('cancels without reading from the radio again or authorizing setup', async () => {
  const cancel = new AbortController();
  const wait = Promise.withResolvers();
  let reads = 0;
  const driver = { async read() { return status(reads++ === 0 ? 0 : 1); } };
  const setup = confirmNearbyLamp(driver, { deviceId: firstLamp, signal: cancel.signal, onWaiting: wait.resolve });
  await wait.promise;
  cancel.abort();
  await assert.rejects(setup, { name: 'AbortError' });
  assert.equal(reads, 1);
});

test('the app stops polling at the deadline even if the lamp keeps returning pending', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const driver = { async read() { return status(0); } };
  const setup = confirmNearbyLamp(driver, { deviceId: firstLamp, onWaiting: () => { elapsed = 30_001; } });
  await assert.rejects(setup, { code: 'SETUP_EXPIRED' });
});
