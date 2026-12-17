import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { TrebleRoutes } from '../src/treble-routes.js';

const fire = Object.freeze({ effect: { name: 'Fire' }, power: true });
const vu = Object.freeze({ effect: { name: 'VU Meter' }, power: true });

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wifi = {
    result: null,
    reads: [],
    clears: 0,
    async read({ signal }) {
      this.reads.push(signal);
      return this.result;
    },
    clear() { this.clears++; },
    rememberBluetoothWifi() {}
  };
  const bluetooth = {
    result: vu,
    snapshot: null,
    attempts: [],
    releases: 0,
    async connect({ allowPairing }) {
      this.attempts.push(allowPairing);
      this.snapshot = await this.result;
      return this.snapshot;
    },
    async disconnect() {
      this.releases++;
      this.snapshot = null;
      routes.bluetoothChanged(null);
    },
    async forget() {
      this.snapshot = null;
      return { removed: true };
    },
    async readWifiSetup() { return null; },
    async refresh() { return this.snapshot; }
  };
  const events = [];
  const routes = new TrebleRoutes({ wifi, bluetooth, onChange: () => {
    events.push({ route: routes.route, snapshot: routes.snapshot, pairingError: routes.pairingError });
  } });
  t.after(() => routes.pause());
  return {
    routes, wifi, bluetooth, events,
    async tick(ms = 0) {
      t.mock.timers.tick(ms);
      await setImmediate();
    }
  };
}

test('a verified Wi-Fi read before the hedge avoids connecting Bluetooth', async t => {
  const { routes, wifi, bluetooth, tick } = fixture(t);
  const response = Promise.withResolvers();
  wifi.result = response.promise;
  routes.wake();
  await tick();
  assert.equal(wifi.reads.length, 1);
  await tick(100);
  response.resolve(fire);
  await setImmediate();
  await tick(300);
  assert.equal(routes.route, 'wifi');
  assert.equal(routes.snapshot, fire);
  assert.deepEqual(bluetooth.attempts, []);
});

test('Wi-Fi loss reuses the saved pairing and preserves the effect during handoff', async t => {
  const { routes, wifi, bluetooth, events, tick } = fixture(t);
  wifi.result = fire;
  routes.wake();
  await tick();

  const response = Promise.withResolvers();
  bluetooth.result = response.promise;
  wifi.result = null;
  routes.networkChanged();
  await tick();
  await tick();
  assert.equal(routes.snapshot, fire);
  assert.deepEqual(bluetooth.attempts, [false]);
  assert.equal(routes.pairingError, null);

  response.resolve(vu);
  await setImmediate();
  assert.equal(routes.route, 'bluetooth');
  assert.equal(routes.snapshot, vu);
  assert.ok(events.every(event => event.snapshot && !event.pairingError));
});

test('Wi-Fi automatically takes over again and releases the Bluetooth connection', async t => {
  const { routes, wifi, bluetooth, tick } = fixture(t);
  routes.wake();
  await tick();
  await tick(300);
  await tick();
  assert.equal(routes.route, 'bluetooth');
  assert.equal(routes.snapshot, vu);

  wifi.result = fire;
  await tick(4000);
  assert.equal(routes.route, 'wifi');
  assert.equal(routes.snapshot, fire);
  assert.equal(bluetooth.snapshot, null);
  assert.equal(bluetooth.releases, 1);
  assert.deepEqual(bluetooth.attempts, [false]);
});

test('a stopped Wi-Fi read cannot overwrite the newer foreground connection', async t => {
  const { routes, wifi, bluetooth, events, tick } = fixture(t);
  const stale = Promise.withResolvers();
  wifi.result = stale.promise;
  routes.wake();
  await tick();
  routes.pause();
  assert.equal(wifi.reads[0].aborted, true);

  wifi.result = vu;
  routes.wake();
  await tick();
  stale.resolve(fire);
  await setImmediate();
  assert.equal(routes.route, 'wifi');
  assert.equal(routes.snapshot, vu);
  assert.deepEqual(events.map(event => event.snapshot), [vu]);
  assert.deepEqual(bluetooth.attempts, []);
});

test('forgetting clears Wi-Fi state and ignores a late read', async t => {
  const { routes, wifi, bluetooth, tick } = fixture(t);
  const stale = Promise.withResolvers();
  wifi.result = stale.promise;
  routes.wake();
  await tick();
  assert.deepEqual(await routes.forget(), { removed: true });
  assert.equal(wifi.reads[0].aborted, true);

  stale.resolve(fire);
  await setImmediate();
  await tick(4000);
  assert.equal(wifi.clears, 1);
  assert.equal(routes.route, null);
  assert.equal(routes.snapshot, null);
  assert.equal(routes.pairingError?.code, 'TREBLE_PAIRING_REQUIRED');
  assert.deepEqual(bluetooth.attempts, []);
});
