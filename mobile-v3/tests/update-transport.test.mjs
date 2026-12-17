import assert from 'node:assert/strict';
import test from 'node:test';
import { UpdateTransport } from '../src/update-transport.js';

const id = '130010000002', other = '110010000002';
const boot = '123456789abcdef0', reboot = 'abcdef1234567890', token = 'f'.repeat(32);
const initialVersion = '1.15.18', nextVersion = '1.15.26';
const row = { id, status: 'online', wifiAddress: 'http://192.168.80.168', factoryWifiAccess: true };

function harness(overrides = {}) {
  const fw = { deviceId: id, version: initialVersion, latest: nextVersion, available: true, wifi: true,
    phase: 2, progress: 0, error: 0, checkedAt: 250, bootHealthy: true, updateContractVersion: 2,
    receiver: false, writtenOffset: 0, totalBytes: 0, route: 0 };
  const bootStatus = { deviceId: id, version: initialVersion, boot, healthy: true, receiving: false };
  const requests = [];
  let now = 1000;
  const args = {
    compact: () => structuredClone(fw),
    state: () => ({ deviceId: id, token, firmware: structuredClone(fw) }),
    status: () => structuredClone(bootStatus),
    post: () => ({ status: 202 }),
    getCredential: () => null,
    waitHook() {}
  };
  const transport = new UpdateTransport({
    http: { async request(options) {
      const path = new URL(options.url).pathname;
      requests.push({ ...options, path });
      if (options.method === 'POST') return args.post(path, options);
      if (path === '/api/firmware') {
        const data = args.compact(options);
        return data?.status ? data : { status: 200, data };
      }
      if (path === '/api/state/current') return { status: 200, data: args.state() };
      if (path === '/api/firmware/upload/status') {
        const data = args.status();
        return data?.status ? data : { status: 200, data };
      }
      throw Error('Unexpected route');
    } },
    credential: () => args.getCredential(),
    factoryPassword: 'fixture',
    now: () => now,
    pollInterval: 100,
    checkTimeout: 1000,
    requestTimeout: 100,
    wait: async milliseconds => { now += milliseconds; args.waitHook(); },
    ...overrides
  });
  return { transport, fw, bootStatus, requests, args, posts: () => requests.filter(request => request.method === 'POST') };
}

test('only a newer release and healthy target boot enable installing', async () => {
  const h = harness();
  let status = await h.transport.inspect(row);
  assert.equal(status.version, initialVersion);
  assert.equal(status.latest, nextVersion);
  assert.equal(status.boot, boot);
  assert.equal(status.canInstall, true);
  assert.equal(status.canCheck, true);
  assert.equal(h.posts().length, 0);
  h.bootStatus.healthy = false;
  status = await h.transport.inspect(row);
  assert.equal(status.canInstall, false);
  h.fw.latest = '1.15.8';
  status = await h.transport.inspect(row);
  assert.equal(status.available, false);
  assert.equal(status.canInstall, false);
});

test('legacy compact status without an identity cannot forge an available release or progress', async () => {
  const h = harness();
  h.args.compact = () => {
    const compact = { ...h.fw, latest: '9.9.9', phase: 3, receiver: true,
      route: 1, progress: 50, writtenOffset: 50, totalBytes: 100 };
    delete compact.deviceId;
    return compact;
  };
  h.fw.updateContractVersion = 0;
  const status = await h.transport.inspect(row);
  assert.equal(status.latest, nextVersion);
  assert.equal(status.progress, null);
  assert.equal(status.canInstall, true);
  assert.ok(h.requests.some(request => request.path === '/api/state/current'));
  h.fw.phase = 3;
  h.fw.receiver = true;
  assert.equal((await h.transport.poll(row)).progress, null);
});

test('verified compact byte counts produce progress while an uncorrelated percentage does not', async () => {
  const h = harness();
  Object.assign(h.fw, { phase: 3, receiver: true, route: 3, progress: 25, writtenOffset: 250000, totalBytes: 1000000 });
  let status = await h.transport.poll(row);
  assert.equal(status.progress, 25);
  assert.equal(status.route, 'donation');
  assert.equal(status.canInstall, false);
  h.fw.progress = 99;
  status = await h.transport.poll(row);
  assert.equal(status.progress, null);
  assert.equal(status.route, null);
  assert.equal(h.posts().length, 0);
});

test('wrong physical identity and a tokenless reply fail before any check or install', async () => {
  const h = harness();
  h.fw.deviceId = other;
  await assert.rejects(h.transport.inspect(row), { code: 'identity' });
  await assert.rejects(h.transport.install(row, nextVersion), { code: 'identity' });
  h.fw.deviceId = id;
  h.args.state = () => ({ deviceId: id, firmware: h.fw });
  await assert.rejects(h.transport.check(row), { code: 'unsupported' });
  await assert.rejects(h.transport.install({ ...row, status: 'offline' }, nextVersion), { code: 'offline' });
  assert.equal(h.posts().length, 0);
});

test('a stale saved password allows a known factory GET retry and uses the resulting token once', async () => {
  const h = harness();
  h.args.getCredential = () => ({ value: 'old-fixture' });
  const attemptedCredentials = [];
  h.args.compact = ({ headers }) => {
    attemptedCredentials.push(headers.Authorization);
    return headers.Authorization.endsWith(btoa('lamp:old-fixture')) ?
      { status: 401 } : structuredClone(h.fw);
  };
  await h.transport.inspect(row);
  assert.equal(attemptedCredentials.length, 2);
  const denied = { ...row, factoryWifiAccess: false };
  await assert.rejects(h.transport.inspect(denied), { code: 'needs-access' });
  assert.equal(attemptedCredentials.length, 3);
  assert.equal(h.posts().length, 0);
});

test('one check waits for new target evidence and never starts an available release', async () => {
  const h = harness();
  h.args.waitHook = () => { h.fw.checkedAt += 1; };
  const result = await h.transport.check(row);
  assert.equal(result.available, true);
  assert.equal(result.checkedAt, 251);
  assert.equal(result.canInstall, true);
  assert.deepEqual(h.posts().map(request => request.path), ['/api/firmware/check']);
  assert.equal(h.posts()[0].headers['X-Lamp-Token'], token);
});

test('an acknowledged check without fresh evidence remains unconfirmed', async () => {
  const h = harness();
  await assert.rejects(h.transport.check(row), { code: 'uncertain' });
  assert.deepEqual(h.posts().map(request => request.path), ['/api/firmware/check']);
});

test('the exact boot and version must be journaled before the one install POST', async () => {
  const h = harness();
  await assert.rejects(h.transport.install(row, nextVersion, {
    beforeSend: () => { throw Error('Journal unavailable'); }
  }), /Journal unavailable/);
  assert.equal(h.posts().length, 0);
  let recorded;
  h.args.post = () => {
    assert.equal(recorded.expectedVersion, nextVersion);
    return { status: 503 };
  };
  const result = await h.transport.install(row, nextVersion, { beforeSend: value => { recorded = value; } });
  assert.deepEqual(recorded, { id, version: initialVersion, boot, expectedVersion: nextVersion });
  assert.equal(result.disposition, 'uncertain');
  assert.equal(h.posts().length, 1);
  assert.equal(h.posts()[0].path, '/api/firmware/install');
  assert.equal(h.posts()[0].headers['X-Lamp-Token'], token);
  await h.transport.poll(row, recorded);
  assert.equal(h.posts().length, 1);
});

test('a different offer or an unhealthy boot stops install before dispatch', async () => {
  const h = harness();
  await assert.rejects(h.transport.install(row, '1.15.27'), { code: 'stale' });
  h.args.status = () => {
    h.fw.latest = '1.15.27';
    return h.bootStatus;
  };
  await assert.rejects(h.transport.install(row, nextVersion), { code: 'stale' });
  h.fw.latest = nextVersion;
  h.args.status = () => ({ ...h.bootStatus, healthy: false });
  await assert.rejects(h.transport.install(row, nextVersion), { code: 'unsupported' });
  assert.equal(h.posts().length, 0);
});

test('a previous firmware failure needs a fresh check before installing', async () => {
  const h = harness();
  Object.assign(h.fw, { phase: 5, error: 4 });
  const status = await h.transport.inspect(row);
  assert.equal(status.available, true);
  assert.equal(status.canCheck, true);
  assert.equal(status.canInstall, false);
  await assert.rejects(h.transport.install(row, nextVersion), { code: 'unsupported' });
  assert.equal(h.posts().length, 0);
});

test('post-reboot confirmation is exact, healthy, and read-only', async () => {
  const h = harness();
  const baseline = { boot, expectedVersion: nextVersion };
  Object.assign(h.fw, { available: false, phase: 0 });
  h.bootStatus.boot = reboot;
  const wrongVersion = await h.transport.poll(row, baseline);
  assert.equal(wrongVersion.boot, reboot);
  assert.equal(wrongVersion.installed, false);
  Object.assign(h.fw, { version: nextVersion, available: false, phase: 0 });
  h.bootStatus.boot = boot;
  h.bootStatus.version = nextVersion;
  assert.equal((await h.transport.poll(row, baseline)).installed, false);
  h.bootStatus.boot = reboot;
  h.bootStatus.healthy = false;
  assert.equal((await h.transport.poll(row, baseline)).installed, false);
  h.bootStatus.healthy = true;
  h.bootStatus.receiving = true;
  assert.equal((await h.transport.poll(row, baseline)).installed, false);
  h.bootStatus.receiving = false;
  assert.equal((await h.transport.poll(row, baseline)).installed, true);
  h.bootStatus.deviceId = other;
  await assert.rejects(h.transport.poll(row, baseline), { code: 'identity' });
  assert.equal(h.posts().length, 0);
});

test('the packaged offer is restricted to its verified identity, starting version, and upload policy', async () => {
  const sha256 = 'a'.repeat(64);
  const size = 1991488;
  const privateRelease = {
    deviceId: id, fromVersion: initialVersion, version: nextVersion, sha256, size,
    manifest: `COOLLAMP-OTA-1\n${nextVersion}\nesp32c3\ndual-ota-2031616\n${size}\n${sha256}\n`,
    assetUrl: './private-update/CoolLamp.ino.bin'
  };
  const h = harness({ privateRelease });
  Object.assign(h.fw, { latest: '0.0.0', available: false, phase: 0, publisherEnforced: false });
  const available = await h.transport.inspect(row);
  assert.equal(available.privateOffer, true);
  assert.equal(available.latest, nextVersion);
  assert.equal(available.canInstall, true);
  assert.equal((await h.transport.check(row)).privateOffer, true);
  h.fw.publisherEnforced = true;
  assert.equal((await h.transport.inspect(row)).available, false);
  h.fw.publisherEnforced = false;
  h.fw.deviceId = other;
  assert.equal((await h.transport.inspect({ ...row, id: other })).available, false);
  assert.equal(h.posts().length, 0);
});

test('legacy SuperLamp progress must match the pinned local transfer', async () => {
  const size = 1900000;
  const sha256 = 'b'.repeat(64);
  const privateRelease = { deviceId: id, fromVersion: initialVersion, version: nextVersion, sha256, size,
    manifest: `COOLLAMP-OTA-1\n${nextVersion}\nesp32s3\nheltec-superlamp-dual-ota-2097152\n${size}\n${sha256}\n`,
    assetUrl: './private-update/CoolLamp.ino.bin' };
  const h = harness({ privateRelease });
  Object.assign(h.fw, { latest: '0.0.0', available: false, phase: 0, updateContractVersion: 0,
    selfUpdate: 'wifi-upload', publisherEnforced: false });
  const offer = await h.transport.inspect(row);
  assert.equal(offer.canCheck, false);
  assert.equal(offer.canInstall, true);
  const pending = { expectedVersion: nextVersion, boot, privateSha256: sha256 };
  Object.assign(h.fw, { phase: 3, route: 4, receiver: true, progress: 25, writtenOffset: 475000, totalBytes: size });
  assert.equal((await h.transport.poll(row, pending)).progress, 25);
  assert.equal((await h.transport.poll(row, { ...pending, privateSha256: 'c'.repeat(64) })).progress, null);
  h.fw.progress = 90;
  assert.equal((await h.transport.poll(row, pending)).progress, null);
  assert.equal(h.posts().length, 0);
});

test('a prior private update can be reconciled after the app replaces its offer', async () => {
  const sha256 = 'c'.repeat(64);
  const size = 1980000;
  const h = harness({ privateRelease: {
    deviceId: other, fromVersion: initialVersion, version: nextVersion, sha256, size,
    manifest: `COOLLAMP-OTA-1\n${nextVersion}\nesp32s3\nheltec-superlamp-dual-ota-2097152\n${size}\n${sha256}\n`,
    assetUrl: './private-update/CoolLamp.ino.bin'
  } });
  Object.assign(h.fw, { version: nextVersion, available: false, phase: 0 });
  const installed = { deviceId: id, version: nextVersion, boot: reboot, healthy: true,
    receiving: false, installedKnown: true, size, sha256 };
  const journal = { boot, expectedVersion: nextVersion, privateSha256: sha256 };
  h.args.status = () => installed;
  assert.equal((await h.transport.poll(row, journal)).installed, true);
  assert.equal((await h.transport.poll(row, { ...journal, privateSize: size })).installed, true);
  assert.equal((await h.transport.poll(row, { ...journal, privateSize: size + 1 })).installed, false);
  for (const change of [{ version: initialVersion }, { boot }, { healthy: false }, { receiving: true },
    { installedKnown: false }, { sha256: 'f'.repeat(64) }, { size: 0 }]) {
    h.args.status = () => ({ ...installed, ...change });
    assert.equal((await h.transport.poll(row, journal)).installed, false);
  }
  h.args.status = () => ({ ...installed, deviceId: other });
  await assert.rejects(h.transport.poll(row, journal), { code: 'identity' });
  assert.equal(h.posts().length, 0);
});

test('a lamp-owned preview starts with one authenticated form and exposes live progress after reopen', async () => {
  const h = harness();
  const size = 1760000;
  const sha256 = 'a'.repeat(64);
  Object.assign(h.fw, { latest: '0.0.0', available: false, phase: 0, selfUpdate: 'wifi-upload', updateContractVersion: 0,
    previewPull: { version: nextVersion, size, sha256 } });
  const offer = await h.transport.inspect(row);
  assert.equal(offer.latest, nextVersion);
  assert.equal(offer.canInstall, true);
  assert.equal(h.posts().length, 0);
  let recorded;
  h.args.post = (path, options) => {
    assert.equal(path, '/api/firmware/preview/start');
    assert.equal(options.headers['X-Lamp-Token'], token);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(options.data)), {
      deviceId: id, version: nextVersion, sha256, boot, size: String(size)
    });
    assert.equal(recorded.privateSha256, sha256);
    assert.equal(recorded.privateSize, size);
    return { status: 202, data: { deviceId: id, boot, version: nextVersion } };
  };
  const started = await h.transport.install(row, nextVersion, { beforeSend: proof => { recorded = proof; } });
  assert.equal(started.disposition, 'accepted');
  Object.assign(h.fw, { phase: 3, route: 1, receiver: true, progress: 61, writtenOffset: 1073600, totalBytes: size });
  assert.equal((await h.transport.inspect(row)).progress, 61);
  assert.equal((await h.transport.poll(row, recorded)).progress, 61);
  Object.assign(h.fw, { phase: 0, version: nextVersion, receiver: false, previewPull: undefined });
  Object.assign(h.bootStatus, { version: nextVersion, boot: reboot, installedKnown: true, size, sha256 });
  assert.equal((await h.transport.poll(row, recorded)).installed, true);
  assert.equal(h.posts().length, 1);
});

test('a lamp-owned preview never starts when the boot is unhealthy, the plan is stale or the journal fails', async () => {
  const h = harness();
  Object.assign(h.fw, { selfUpdate: 'wifi-upload', previewPull: { version: nextVersion, size: 1760000, sha256: 'b'.repeat(64) } });
  h.bootStatus.healthy = false;
  await assert.rejects(h.transport.install(row, nextVersion, { beforeSend() {} }), { code: 'unsupported' });
  h.bootStatus.healthy = true;
  await assert.rejects(h.transport.install(row, '1.15.27', { beforeSend() {} }), { code: 'stale' });
  await assert.rejects(h.transport.install(row, nextVersion), { code: 'storage' });
  await assert.rejects(h.transport.install(row, nextVersion, {
    beforeSend() { throw Error('Journal unavailable'); }
  }), /Journal unavailable/);
  assert.equal(h.posts().length, 0);
});
