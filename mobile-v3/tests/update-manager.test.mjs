import assert from 'node:assert/strict';
import test from 'node:test';
import { UpdateManager } from '../src/update-manager.js';

const id = '130010000002';
const boot = '1'.repeat(16);
const nextBoot = '2'.repeat(16);
const base = {
  id, version: '1.15.26', latest: '1.15.27', phase: 2, available: true, checkedAt: 200,
  bootHealthy: true, boot, canCheck: true, canInstall: true, progress: null, receiver: false
};
const availableLamp = { id, name: 'Edison', room: 'Den', wifiAddress: 'http://192.168.80.168', status: 'online', firmwareVersion: base.version };

function fixture(overrides = {}) {
  const values = new Map();
  const storage = {
    getItem(key) {return values.get(key);},
    setItem(key, value) {values.set(key, value);}
  };
  const devices = [{ ...availableLamp }];
  const directory = {
    get rows() { return devices; }, entry(target) { return devices.find(device => device.id === target); },
    async refresh() { return devices; }
  };
  let time = 1000;
  const calls = [];
  const transport = {
    async inspect(row) { calls.push(['inspect', row.id]); return base; },
    async check(row) { calls.push(['check', row.id]); return { ...base, available: false, latest: null, phase: 0, checkedAt: 201 }; },
    async install(row, expectedVersion, { beforeSend }) {
      beforeSend({ id: row.id, boot, version: base.version, expectedVersion });
      calls.push(['install', row.id]);
      return { disposition: 'accepted', status: base };
    },
    async poll(row) { calls.push(['poll', row.id]); return base; },
    ...overrides
  };
  const setup = { directory, storage, transport, now: () => time, sleep: async ms => {time += ms;}, watchMs: 6000, pollMs: 1000 };
  return { setup, calls, values, devices, manager: new UpdateManager(setup) };
}

test('setup checks and installs only its selected public release', async () => {
  const observed = [];
  const { manager, devices } = fixture({
    async inspect(row, options) {
      observed.push(['inspect', row.id, options.publicOnly]);
      return base;
    },
    async check(row, options) {
      observed.push(['check', row.id, options.publicOnly, options.signal]);
      return base;
    },
    async install(row, version, options) {
      observed.push(['install', row.id, options.publicOnly, version]);
      return { disposition: 'rejected', status: base };
    }
  });
  devices.push({ ...availableLamp, id: '130010000003' });
  const { signal } = new AbortController();
  await manager.refresh({ deviceId: id });
  await manager.check(id, { publicOnly: true, signal });
  await manager.install(id, { publicOnly: true, expectedVersion: '1.15.28' });
  await manager.install(id, { publicOnly: true, expectedVersion: base.latest });
  assert.deepEqual(observed, [
    ['inspect', id, true], ['check', id, true, signal], ['install', id, true, base.latest]
  ]);
});

test('setup cannot install a private offer or journal a private replacement', async () => {
  let sendAttempts = 0;
  const f = fixture({
    async inspect() { return { ...base, privateOffer: true }; },
    async check() { return base; },
    async install(row, expectedVersion, { beforeSend }) {
      beforeSend({ id: row.id, boot, version: base.version, expectedVersion,
        privateSha256: 'a'.repeat(64), privateSize: 2000000 });
      sendAttempts++;
      return { disposition: 'accepted', status: base };
    }
  });
  await f.manager.refresh();
  assert.equal(f.manager.rows[0].privateOffer, true);
  await f.manager.install(id, { publicOnly: true, expectedVersion: base.latest });
  await f.manager.check(id, { publicOnly: true });
  await f.manager.install(id, { publicOnly: true, expectedVersion: base.latest });
  assert.equal(sendAttempts, 0);
  assert.equal(f.values.size, 0);
  assert.equal(f.manager.rows[0].updatePending, false);
});

test('shows real byte progress and checks the exact healthy new boot before reporting Updated', async () => {
  const observations = [
    { ...base, phase: 3, canInstall: false, receiver: true, progress: 33 },
    { ...base, phase: 4, canInstall: false },
    { ...base, phase: 0, version: base.latest, boot: nextBoot, bootHealthy: false, canInstall: false, available: false },
    { ...base, phase: 0, version: base.latest, boot: nextBoot, installed: true, canInstall: false, available: false }
  ];
  const { manager, calls } = fixture({ async poll() { return observations.shift(); } });
  await manager.refresh();
  const stages = [];
  manager.subscribe(() => stages.push(manager.rows[0]));
  await manager.install(id);
  assert.equal(stages.some(row => row.status === 'Updating' && row.progress === 33), true);
  assert.equal(stages.some(row => row.status === 'Restarting' && row.progress === null), true);
  assert.equal(stages.some(row => row.status === 'Verifying restart'), true);
  assert.equal(manager.rows[0].status, 'Updated');
  assert.equal(manager.rows[0].version, '1.15.27');
  assert.deepEqual(calls.filter(([verb]) => verb === 'install'), [['install', id]]);
});

test('an uncertain install survives reload and reconciles without replaying the command', async () => {
  const f = fixture();
  await f.manager.refresh();
  f.setup.transport.install = async (row, expectedVersion, { beforeSend }) => {
    beforeSend({ id: row.id, boot, version: base.version, expectedVersion });
    f.calls.push(['install', row.id]);
    return { disposition: 'uncertain', status: base };
  };
  await f.manager.install(id);
  assert.equal(f.manager.rows[0].status, 'Check update result');
  assert.equal(f.manager.rows[0].canInstall, false);
  const reopened = new UpdateManager(f.setup);
  await reopened.refresh();
  assert.equal(reopened.rows[0].status, 'Check update result');
  await reopened.install(id);
  f.setup.transport.poll = async () => ({
    ...base, version: base.latest, boot: nextBoot, phase: 0, available: false, canInstall: false, installed: true
  });
  await reopened.check(id);
  assert.equal(reopened.rows[0].status, 'Updated');
  assert.deepEqual(f.calls.filter(([verb]) => ['check', 'install'].includes(verb)), [['install', id]]);
});

test('check reports firmware failure as attention and never sends an install', async () => {
  const f = fixture({
    async check() { return { ...base, error: 3, phase: 5, available: false, canInstall: false }; }
  });
  await f.manager.refresh();
  await f.manager.check(id);
  assert.equal(f.manager.rows[0].status, 'Update needs attention');
  assert.equal(f.manager.rows[0].canInstall, false);
  assert.match(f.manager.rows[0].detail, /update service/);
  assert.equal(f.calls.some(([verb]) => verb === 'install'), false);
});

test('offline device keeps a known version and no update actions', async () => {
  const f = fixture();
  f.devices[0].status = 'offline';
  await f.manager.refresh();
  assert.deepEqual(f.manager.rows.map(({ version, status, canCheck, canInstall }) =>
    ({ version, status, canCheck, canInstall })), [{ version: base.version, status: 'Offline', canCheck: false, canInstall: false }]);
  assert.deepEqual(f.calls, []);
});

test('Check all runs up to three checks, publishes each result, and skips offline lamps', async () => {
  const checks = new Map();
  const f = fixture({ check(row) {
    const job = Promise.withResolvers();
    checks.set(row.id, job);
    return job.promise;
  } });
  const [, offline, second, third, dropped, last] = addLamps(f.devices, 6);
  f.devices[1].status = 'offline';
  const published = [];
  f.manager.subscribe(() => published.push(f.manager.rows.find(row => row.id === second).status));

  const batch = f.manager.checkAll();
  assert.deepEqual([...checks.keys()], [id, second, third]);
  await f.manager.checkAll();
  f.devices[4].status = 'offline';
  checks.get(second).resolve({ ...base, id: second });
  await new Promise(setImmediate);

  assert.deepEqual([...checks.keys()], [id, second, third, last]);
  assert.ok(published.includes('Update available'));
  assert.equal(f.manager.rows.find(row => row.id === last).status, 'Checking for updates');
  for (const skipped of [offline, dropped]) {
    assert.equal(f.manager.rows.find(row => row.id === skipped).status, 'Offline');
  }
  checks.get(third).reject(Error('Timed out'));
  checks.get(last).resolve({ ...base, id: last, phase: 5, available: false, error: 8 });
  checks.get(id).resolve({ ...base, available: false, phase: 0 });
  await batch;
  assert.equal(f.manager.rows.find(row => row.id === third).status, 'Update check needs attention');
  assert.equal(f.manager.rows.find(row => row.id === last).status, 'Update needs attention');
  assert.equal(f.manager.rows.find(row => row.id === id).status, 'Up to date');
  assert.deepEqual(f.calls, []);
});

test('an active background check uses a Check all slot and is never repeated', async () => {
  const checks = [];
  const f = fixture({
    async inspect(row) { return { ...base, id: row.id, available: false, phase: 0 }; },
    check(row) {
      const job = Promise.withResolvers();
      checks.push({ id: row.id, ...job });
      return job.promise;
    }
  });
  const targets = addLamps(f.devices, 4);
  const background = f.manager.checkInBackground();
  await new Promise(setImmediate);
  assert.deepEqual(checks.map(job => job.id), [id]);
  const all = f.manager.checkAll();
  assert.deepEqual(checks.map(job => job.id), targets.slice(0, 3));
  checks[0].resolve(base);
  await new Promise(setImmediate);
  assert.deepEqual(checks.map(job => job.id), targets);
  for (const job of checks.slice(1)) job.resolve({ ...base, id: job.id });
  await Promise.all([background, all]);
  assert.ok(f.manager.rows.every(row => row.status === 'Update available'));
});

test('a status refresh started before Check all cannot replace a completed check result', async () => {
  const inspection = Promise.withResolvers();
  const f = fixture({ inspect() { return inspection.promise; }, async check() { return base; } });
  const refresh = f.manager.refresh();
  await new Promise(setImmediate);
  await f.manager.checkAll();
  inspection.resolve({ ...base, available: false, phase: 0 });
  await refresh;
  assert.equal(f.manager.rows[0].status, 'Update available');
});

test('active checks defer ordinary reachability reads and reconnect before displaying the confirmed result', async () => {
  const check = Promise.withResolvers();
  const f = fixture({ check: () => check.promise });
  const [, other] = addLamps(f.devices, 2);
  const reads = [];
  f.setup.directory.refresh = async ({ deviceId, shouldProbe = () => true } = {}) => {
    for (const device of f.devices) {
      if ((deviceId === undefined || deviceId === device.id) && shouldProbe(device.id)) {
        reads.push(device.id);
        if (deviceId === id) device.status = 'online';
      }
    }
  };
  const running = f.manager.check(id);
  await f.manager.refresh();
  assert.deepEqual(reads, [other]);
  f.devices[0].status = 'offline';
  assert.equal(f.manager.rows[0].status, 'Checking for updates');
  assert.equal(f.manager.rows[0].canCheck, false);
  check.resolve({ ...base, available: false, phase: 0, checkedAt: 450 });
  await running;
  assert.deepEqual(reads, [other, id]);
  assert.equal(f.manager.rows[0].status, 'Up to date');
});

test('a fresh read after reconnection replaces an unconfirmed check result without sending another check', async () => {
  let checks = 0;
  const f = fixture({
    async inspect() { return { ...base, available: false, phase: 0, checkedAt: 450 }; },
    async check() { checks++; throw Error('Check result is unconfirmed'); }
  });
  await f.manager.check(id);
  assert.equal(f.manager.rows[0].status, 'Update check needs attention');
  f.devices[0].status = 'offline';
  assert.equal(f.manager.rows[0].status, 'Offline');
  f.setup.directory.refresh = async () => { f.devices[0].status = 'online'; };
  await f.manager.refresh();
  assert.equal(f.manager.rows[0].status, 'Up to date');
  assert.equal(checks, 1);
});

test('offers found in parallel can still start only one install at a time', async () => {
  const firstInstall = Promise.withResolvers();
  const calls = [];
  const f = fixture({
    async check(row) { return { ...base, id: row.id }; },
    async install(row) {
      calls.push(row.id);
      if (row.id === id) await firstInstall.promise;
      return { disposition: 'rejected', status: { ...base, id: row.id } };
    }
  });
  const [, second] = addLamps(f.devices, 2);
  await f.manager.checkAll();
  const installing = f.manager.install(id);
  await f.manager.install(second);
  assert.deepEqual(calls, [id]);
  assert.equal(f.manager.rows.find(row => row.id === second).canInstall, false);
  firstInstall.resolve();
  await installing;
  await f.manager.install(second);
  assert.deepEqual(calls, [id, second]);
});

function addLamps(devices, count) {
  for (let index = 1; index < count; index++) {
    devices.push({ ...availableLamp, id: `13001000000${index + 2}`, wifiAddress: `http://192.168.80.${168 + index}` });
  }
  return devices.map(device => device.id);
}

test('cannot send Install when saving its durable record fails', async () => {
  const f = fixture();
  f.setup.storage.setItem = () => { throw Error('Storage is full'); };
  await f.manager.refresh();
  await f.manager.install(id);
  assert.equal(f.calls.some(([verb]) => verb === 'install'), false);
  assert.match(f.manager.rows[0].detail, /save the update record/);
});

test('quiet checks discover an update and do not install it or check again right away', async () => {
  const f = fixture();
  f.setup.transport.inspect = async () => ({ ...base, available: false, latest: null, canInstall: false });
  f.setup.transport.check = async row => { f.calls.push(['check', row.id]); return base; };
  await f.manager.checkInBackground();
  assert.equal(f.manager.rows[0].updateAvailable, true);
  assert.equal(f.manager.rows[0].canInstall, true);
  await f.manager.checkInBackground();
  assert.deepEqual(f.calls, [['check', id]]);
  f.devices[0].status = 'offline';
  assert.equal(f.manager.rows[0].updateAvailable, false);
});

test('quiet checks leave an in-progress setup to run its own public check', async () => {
  const f = fixture();
  f.devices[0].setupComplete = false;

  await f.manager.checkInBackground();
  assert.deepEqual(f.calls, []);

  f.devices[0].setupComplete = true;
  await f.manager.check(id, { publicOnly: true });
  assert.deepEqual(f.calls, [['check', id]]);
});

test('a quiet read offers a preview update before checking releases, without sending a check to its lamp', async () => {
  const f = fixture({ async inspect() { return { ...base, privateOffer: true }; } });
  await f.manager.checkInBackground();
  assert.equal(f.manager.rows[0].updateAvailable, true);
  assert.equal(f.manager.rows[0].detail, 'Wi-Fi preview update');
  assert.deepEqual(f.calls, []);
});

test('a quiet check clears a completed private journal before surfacing another offer', async () => {
  const f = fixture();
  const digest = 'a'.repeat(64);
  f.setup.storage.setItem('coollamp.preview.updates.pending.v1', JSON.stringify([{
    id, version: base.version, expectedVersion: base.latest, boot, address: availableLamp.wifiAddress,
    startedAt: 1, privateSha256: digest
  }]));
  f.setup.transport.inspect = async () => ({ ...base, version: base.latest, latest: null, available: false, canInstall: false, automatic: true });
  f.setup.transport.poll = async (row, proof) => {
    assert.equal(proof.privateSha256, digest);
    return { ...base, version: base.latest, phase: 0, boot: nextBoot, installed: true, available: false, automatic: true };
  };
  const reopened = new UpdateManager(f.setup);
  await reopened.checkInBackground();
  assert.equal(reopened.rows[0].status, 'Updated');
  assert.deepEqual(f.calls, []);
});

test('reopening Home reads the live receiver and then confirms completion without another install', async () => {
  const f = fixture();
  f.setup.storage.setItem('coollamp.preview.updates.pending.v1', JSON.stringify([{
    id, version: base.version, expectedVersion: base.latest, boot, address: availableLamp.wifiAddress, startedAt: 1
  }]));
  let reading = { ...base, phase: 3, receiver: true, progress: 64, canInstall: false };
  f.setup.transport.poll = async () => reading;
  const reopened = new UpdateManager(f.setup);
  assert.equal(reopened.rows[0].updatePending, true);
  assert.equal(reopened.rows[0].updating, false);
  await reopened.checkInBackground();
  assert.equal(reopened.rows[0].status, 'Updating');
  assert.equal(reopened.rows[0].progress, 64);
  assert.equal(reopened.rows[0].updating, true);
  reading = { ...base, version: base.latest, boot: nextBoot, phase: 0,
    installed: true, available: false, canInstall: false, automatic: true };
  await reopened.checkInBackground();
  assert.equal(reopened.rows[0].status, 'Updated');
  assert.equal(reopened.rows[0].updatePending, false);
  assert.equal(reopened.rows[0].updating, false);
  assert.deepEqual(f.calls, []);
});

test('Home can show an update started elsewhere without a local journal', async () => {
  const f = fixture({ async inspect() {
    return { ...base, phase: 3, receiver: true, progress: 72, canInstall: false, canCheck: false };
  } });
  await f.manager.checkInBackground();
  assert.equal(f.manager.rows[0].updating, true);
  assert.equal(f.manager.rows[0].updatePending, false);
  assert.equal(f.manager.rows[0].progress, 72);
  assert.deepEqual(f.calls, []);
});

test('a bundled update reports receiver progress before the upload returns', async () => {
  const digest = 'a'.repeat(64);
  let complete;
  const f = fixture({
    async install(row, expectedVersion, { beforeSend }) {
      beforeSend({ id: row.id, boot, version: base.version, expectedVersion, privateSha256: digest });
      return { disposition: 'started', status: base, completion: new Promise(resolve => { complete = resolve; }) };
    },
    async poll(row, proof) {
      assert.equal(proof.privateSha256, digest);
      return { ...base, phase: 3, receiver: true, progress: 46 };
    }
  });
  await f.manager.refresh();
  const observed = [];
  f.manager.subscribe(() => observed.push(f.manager.rows[0]));
  await f.manager.install(id);
  assert.equal(observed.some(row => row.status === 'Updating' && row.progress === 46), true);
  assert.equal(f.manager.rows[0].updateAvailable, false);
  complete('uncertain');
});
