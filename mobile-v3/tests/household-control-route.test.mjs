import assert from 'node:assert/strict';
import test from 'node:test';
import { createHouseholdControlRouter, unavailableBeforeDelivery } from '../src/household-control-route.js';

const homeId = 'primary-home';
const deviceId = 'ab0000000001';
const intent = { homeId, deviceId, operation: 'setPower', value: true };
const grant = { homeId, deviceId, operations: ['read', 'setPower'], routes: ['wifi', 'bluetooth', 'remote'] };

function harness({ authorize = () => grant, failing = {}, selectedHome = () => homeId, now } = {}) {
  const attempts = [];
  const provider = name => context => {
    attempts.push([name, context.homeId, context.deviceId, context.operation, context.value]);
    if (failing[name]) throw failing[name];
    return name;
  };
  const run = createHouseholdControlRouter({
    selectedHome, authorize, now, wifi: provider('wifi'), bluetooth: provider('bluetooth'), remote: provider('remote')
  });
  return { run, attempts };
}

test('uses the exact locally authorized Wi-Fi route without consulting the remote provider', async () => {
  const h = harness();
  assert.equal(await h.run(intent), 'wifi');
  assert.deepEqual(h.attempts, [['wifi', homeId, deviceId, 'setPower', true]]);
});

test('uses authorized Bluetooth automatically when Wi-Fi cannot deliver', async () => {
  const h = harness({ failing: { wifi: unavailableBeforeDelivery() } });
  assert.equal(await h.run(intent), 'bluetooth');
  assert.deepEqual(h.attempts.map(([route]) => route), ['wifi', 'bluetooth']);
});

test('uses remote only after authorized local routes are unavailable before delivery', async () => {
  const h = harness({ failing: { wifi: unavailableBeforeDelivery(), bluetooth: unavailableBeforeDelivery() } });
  assert.equal(await h.run(intent), 'remote');
  assert.deepEqual(h.attempts.map(([route]) => route), ['wifi', 'bluetooth', 'remote']);

  const remoteOnly = harness({ authorize: () => ({ ...grant, routes: ['remote'] }) });
  assert.equal(await remoteOnly.run(intent), 'remote');
  assert.deepEqual(remoteOnly.attempts.map(([route]) => route), ['remote']);
});

test('an ambiguous write, an ordinary timeout, and a target denial never replay on another route', async () => {
  const unsafeErrors = [
    Object.assign(Error('Reply lost'), { uncertain: true }),
    Error('Request timed out'),
    Object.assign(Error('Grant rejected'), { status: 403 })
  ];
  for (const error of unsafeErrors) {
    const h = harness({ failing: { wifi: error } });
    await assert.rejects(h.run(intent), candidate => candidate === error);
    assert.deepEqual(h.attempts.map(([route]) => route), ['wifi']);
  }
});

test('a device entry, wrong Home, wrong identity or ungranted action does not authorize dispatch', async () => {
  const invalidGrants = [
    { homeId, deviceId },
    { ...grant, homeId: 'other-home' },
    { ...grant, deviceId: 'ab0000000002' },
    { ...grant, operations: ['read'] },
    [{ ...grant, routes: ['wifi'] }, { ...grant, routes: ['bluetooth'] }]
  ];
  for (const authorization of invalidGrants) {
    const h = harness({ authorize: () => authorization });
    await assert.rejects(h.run(intent), { code: 'home-access-denied' });
    assert.deepEqual(h.attempts, []);
  }
});

test('a changed Home during authorization prevents dispatch', async () => {
  let home = homeId;
  const h = harness({
    selectedHome: () => home,
    async authorize() {
      home = 'other-home';
      return grant;
    }
  });
  await assert.rejects(h.run(intent), { code: 'home-access-denied' });
  assert.deepEqual(h.attempts, []);
});

test('expiry or cancellation prevents switching routes', async () => {
  let timestamp = 1000;
  const controller = new AbortController();
  const attempts = [];
  const makeRoute = onWifi => createHouseholdControlRouter({
    selectedHome: () => homeId,
    authorize: () => ({ ...grant, expiresAt: 1001 }),
    now: () => timestamp,
    wifi() { onWifi(); throw unavailableBeforeDelivery(); },
    bluetooth() { attempts.push('bluetooth'); }
  });
  await assert.rejects(makeRoute(() => { timestamp = 1001; })(intent), { code: 'home-access-denied' });
  timestamp = 1000;
  await assert.rejects(makeRoute(() => controller.abort())({ ...intent, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(attempts, []);
});
