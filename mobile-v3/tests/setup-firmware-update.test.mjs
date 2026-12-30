import assert from 'node:assert/strict';
import test from 'node:test';
import { checkSetupFirmware, installSetupFirmware, setupFirmwareState } from '../src/setup-firmware-update.js';

const id = '130010000002';
const other = '130010000003';
const offer = {
  id, version: '1.9.99', availableVersion: '1.10.0', privateOffer: false,
  updateAvailable: true, canInstall: true, status: 'Update available'
};

test('setup checks only the registered device for public releases and requires an explicit install', async () => {
  const calls = [];
  const manager = {
    rows: [{ ...offer, id: other }, { id, version: offer.version, status: 'Ready to check' }],
    async check(target, options) {
      calls.push(['check', target]);
      assert.equal(options.publicOnly, true);
      assert.equal(options.signal.aborted, false);
      this.rows[1] = offer;
    },
    async install(target, options) {
      calls.push(['install', target]);
      assert.deepEqual(options, { publicOnly: true, expectedVersion: offer.availableVersion });
      this.rows[1] = { id, version: offer.version, updatePending: true, status: 'Updating', progress: 31 };
    }
  };

  const checked = await checkSetupFirmware(manager, id);
  assert.equal(checked.phase, 'available');
  assert.equal(checked.availableVersion, offer.availableVersion);
  assert.deepEqual(calls, [['check', id]]);

  await installSetupFirmware(manager, id, '1.11.0');
  assert.deepEqual(calls, [['check', id]]);
  const started = await installSetupFirmware(manager, id, checked.availableVersion);
  assert.equal(started.phase, 'updating');
  assert.equal(started.progress, 31);
  await installSetupFirmware(manager, id, checked.availableVersion);
  assert.deepEqual(calls, [['check', id], ['install', id]]);
});

test('setup never offers private, unclassified, invalid, or non-increasing firmware', async () => {
  const manager = {
    rows: [], async install() { assert.fail('unsafe install'); }
  };
  for (const changes of [
    { privateOffer: true }, { privateOffer: undefined }, { availableVersion: '1.9.98' },
    { availableVersion: offer.version }, { availableVersion: 'custom' }, { version: null }, { canInstall: false }
  ]) {
    manager.rows = [{ ...offer, ...changes }];
    const state = await installSetupFirmware(manager, id, manager.rows[0].availableVersion);
    assert.equal(state.phase, 'unavailable');
    assert.equal(state.availableVersion, null);
  }
});

test('setup uses the manager row on reopen during download, restart, reconciliation, and completion', async () => {
  const manager = { rows: [], async check() { assert.fail('do not check during an update'); } };
  for (const stage of [
    { updating: true, status: 'Updating', progress: 0 },
    { updating: true, status: 'Updating', progress: 72 },
    { updating: true, status: 'Restarting' },
    { updatePending: true, status: 'Check update result', detail: 'Waiting for the device.' }
  ]) {
    manager.rows = [{ id, version: offer.version, ...stage }];
    const state = await checkSetupFirmware(manager, id);
    assert.equal(state.phase, 'updating');
    assert.equal(state.status, stage.status);
    assert.equal(state.progress, stage.progress ?? null);
  }
  manager.rows = [{ id, version: offer.availableVersion, status: 'Updated' }];
  assert.equal(setupFirmwareState(manager, id).phase, 'updated');
  manager.rows = [{ ...offer, status: 'Update not confirmed', detail: 'Check the current release.' }];
  const failed = setupFirmwareState(manager, id);
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.detail, 'Check the current release.');
  assert.equal(failed.availableVersion, null);
});

test('offline, unsupported, already-current, and missing targets have optional non-install outcomes', async () => {
  const manager = { rows: [{ id, version: offer.version }], async check() {} };
  for (const status of ['Offline', 'Update unavailable', 'Check access', 'Up to date']) {
    manager.rows[0].status = status;
    const state = await checkSetupFirmware(manager, id);
    assert.equal(state.phase, status === 'Up to date' ? 'up-to-date' : 'unavailable');
    assert.equal(state.currentVersion, offer.version);
  }
  assert.equal(setupFirmwareState(manager, other).phase, 'unavailable');
});

test('a failed check and a failed install have different setup outcomes', async () => {
  const manager = {
    rows: [offer],
    async check() { this.rows = [{ id, status: 'Update needs attention' }]; },
    async install() { this.rows = [{ id, status: 'Update needs attention' }]; }
  };
  assert.equal((await checkSetupFirmware(manager, id)).phase, 'check-failed');
  manager.rows = [{ id, status: 'Update check needs attention' }];
  assert.equal(setupFirmwareState(manager, id).phase, 'check-failed');

  manager.rows = [offer];
  assert.equal((await installSetupFirmware(manager, id, offer.availableVersion)).phase, 'failed');
  manager.check = async () => { throw new Error('Connection timed out'); };
  manager.rows = [offer];
  assert.equal((await checkSetupFirmware(manager, id)).phase, 'check-failed');
});

test('a slow automatic check has a deadline and cancels only the check', async () => {
  let observed;
  const manager = { rows: [{ id, version: offer.version, busy: true }], check(target, options) {
    assert.equal(target, id);
    observed = options.signal;
    return new Promise(() => {});
  } };
  const result = await checkSetupFirmware(manager, id, { timeoutMs: 5 });
  assert.equal(observed.aborted, true);
  assert.equal(result.phase, 'check-failed');
});

test('setup keeps watching a slow check past the old 45-second deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const manager = {
    rows: [{ id, version: offer.version, busy: true }],
    async check() {
      await new Promise(resolve => setTimeout(resolve, 46000));
      this.rows = [{ id, version: offer.version, status: 'Up to date' }];
    }
  };
  const checked = checkSetupFirmware(manager, id);
  await Promise.resolve();
  t.mock.timers.tick(46000);
  assert.equal((await checked).phase, 'up-to-date');
});

test('leaving setup stops its release check and does not require it to settle', async () => {
  const caller = new AbortController();
  let observed;
  const manager = { rows: [{ ...offer }], check(target, options) {
    assert.equal(target, id);
    observed = options.signal;
    caller.abort();
    return new Promise(() => {});
  } };
  const result = await checkSetupFirmware(manager, id, { signal: caller.signal });
  assert.equal(observed.aborted, true);
  assert.equal(result.phase, 'unavailable');
});
