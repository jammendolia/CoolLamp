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
