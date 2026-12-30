import assert from 'node:assert/strict';
import test from 'node:test';
import { UpdateManager } from '../src/update-manager.js';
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
    job: () => ({ status: 404 }),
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
      if (path === '/api/firmware/job') return args.job(options);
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

test('checking a migrated lamp uses verified factory access without opening its keychain entry', async () => {
  const h = harness();
  let credentialReads = 0;
  h.args.getCredential = () => { credentialReads += 1; return { value: 'saved-password' }; };
  const status = await h.transport.inspect({ ...row, provisional: true });
  assert.equal(status.version, initialVersion);
  assert.equal(credentialReads, 0);
  assert.ok(h.requests.length);
  assert.ok(h.requests.every(request => request.headers.Authorization === 'Basic ' + btoa('lamp:fixture')));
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

test('a lost check reply recovers a verified new address using only status reads', async () => {
  const h = harness({ checkTimeout: 32000, pollInterval: 4000 });
  let sent = false, lookups = 0;
  const moved = { ...row, wifiAddress: 'http://192.168.80.170' };
  h.args.post = () => { sent = true; throw Error('Reply lost'); };
  h.args.compact = ({ url }) => {
    if (!sent) return h.fw;
    if (!url.startsWith(moved.wifiAddress)) return { status: 503 };
    return { ...h.fw, available: false, latest: initialVersion, phase: 0, checkedAt: 300 };
  };
  const result = await h.transport.check(row, { async recover() { lookups++; return moved; } });
  assert.equal(result.checkedAt, 300);
  assert.equal(lookups, 1);
  assert.equal(h.posts().length, 1);
  assert.ok(h.posts()[0].url.startsWith(row.wifiAddress));
  assert.ok(h.requests.some(request => request.method === 'GET' && request.url.startsWith(moved.wifiAddress)));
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

test('public-only updates use the public offer even when a packaged preview has the same version', async () => {
  const sha256 = 'a'.repeat(64);
  const size = 1991488;
  const privateRelease = {
    deviceId: id, fromVersion: initialVersion, version: nextVersion, sha256, size,
    manifest: `COOLLAMP-OTA-1\n${nextVersion}\nesp32c3\ndual-ota-2031616\n${size}\n${sha256}\n`,
    assetUrl: './private-update/CoolLamp.ino.bin'
  };
  const h = harness({ privateRelease });
  h.fw.publisherEnforced = false;
  assert.equal((await h.transport.inspect(row)).privateOffer, true);
  h.args.waitHook = () => { h.fw.checkedAt += 1; };
  const publicOptions = { publicOnly: true };
  assert.equal((await h.transport.inspect(row, publicOptions)).privateOffer, undefined);
  const checked = await h.transport.check(row, publicOptions);
  assert.equal(checked.latest, nextVersion);
  assert.equal(checked.privateOffer, undefined);
  assert.equal(checked.canInstall, true);
  const journals = [];
  const install = () => h.transport.install(row, nextVersion, { ...publicOptions,
    beforeSend: proof => journals.push(proof) });
  const result = await install();
  assert.equal(result.disposition, 'accepted');
  assert.deepEqual(journals, [{ id, version: initialVersion, boot, expectedVersion: nextVersion }]);
  for (const latest of ['0.0.0', '1.15.8']) {
    h.fw.latest = latest;
    assert.equal((await h.transport.inspect(row, publicOptions)).available, false);
    await assert.rejects(install(), { code: 'stale' });
  }
  assert.equal(journals.length, 1);
  assert.deepEqual(h.posts().map(request => request.path), ['/api/firmware/check', '/api/firmware/install']);
});

test('public-only updates cannot use a device preview or a Wi-Fi-upload-only device', async () => {
  const h = harness();
  h.fw.selfUpdate = 'wifi-upload';
  const options = { publicOnly: true, beforeSend() { assert.fail('Unexpected journal write'); } };
  for (const preview of [undefined, { version: nextVersion, size: 1760000, sha256: 'a'.repeat(64) }]) {
    h.fw.previewPull = preview;
    const inspected = await h.transport.inspect(row, options);
    assert.equal(inspected.available, false);
    assert.equal(inspected.canInstall, false);
    assert.equal(inspected.previewPull, null);
    await assert.rejects(h.transport.check(row, options), { code: 'unsupported' });
    await assert.rejects(h.transport.install(row, nextVersion, options), { code: 'stale' });
  }
  assert.deepEqual(h.posts(), []);
});

test('a device preview appearing after a public check or during install never becomes a public offer', async () => {
  const h = harness();
  const preview = { version: nextVersion, size: 1760000, sha256: 'a'.repeat(64) };
  const options = { publicOnly: true, beforeSend() { assert.fail('Unexpected journal write'); } };
  h.args.waitHook = () => { h.fw.previewPull = preview; };
  const checked = await h.transport.check(row, options);
  assert.equal(checked.available, false);
  assert.equal(checked.canInstall, false);
  assert.equal(checked.previewPull, null);
  h.args.status = () => {
    h.fw.previewPull = preview;
    return h.bootStatus;
  };
  for (const legacyCompact of [false, true]) {
    delete h.fw.previewPull;
    h.args.compact = () => {
      const status = structuredClone(h.fw);
      if (legacyCompact) delete status.deviceId;
      return status;
    };
    await assert.rejects(h.transport.install(row, nextVersion, options), { code: 'stale' });
  }
  assert.deepEqual(h.posts().map(request => request.path), ['/api/firmware/check']);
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

const localOffer = { version: nextVersion, size: 1760000, sha256: 'a'.repeat(64) };

function localFirstHarness() {
  const h = harness();
  Object.assign(h.fw, { latest: '9.0.0', localFirstUpdate: { version: 1, offer: localOffer } });
  h.args.compact = ({ url }) => {
    const data = structuredClone(h.fw);
    if (new URL(url).searchParams.get('updateJobContract') !== '2') delete data.localFirstUpdate;
    return data;
  };
  return h;
}

function jobReceipt(job, overrides) {
  return { deviceId: id, updateJobContractVersion: 2, updateJob: {
    version: 2, storageReady: true, jobId: job.jobId, targetId: id, ownerId: id, route: 3, target: job.version,
    size: job.size, sha256: job.sha256, state: 1, error: 0, revision: 1, confirmedBytes: 0,
    totalBytes: job.size, terminal: false, ...overrides
  } };
}

test('an advertised local-first device never falls back to a legacy install request', async () => {
  const h = localFirstHarness();
  const status = await h.transport.inspect(row);
  assert.equal(status.latest, nextVersion);
  assert.equal(status.canInstall, true);
  assert.deepEqual(status.localFirstOffer, localOffer);
  const install = () => h.transport.install(row, nextVersion, { expectedArtifact: localOffer, beforeSend() {} });
  h.fw.localFirstUpdate = { version: 1, offer: { ...localOffer, sha256: 'f'.repeat(64) } };
  await assert.rejects(install, { code: 'stale' });
  h.fw.localFirstUpdate = { version: 1, offer: null };
  assert.equal((await h.transport.inspect(row)).available, false);
  await assert.rejects(install, { code: 'stale' });
  h.fw.localFirstUpdate = { version: 2, offer: localOffer };
  assert.equal((await h.transport.inspect(row)).canInstall, false);
  await assert.rejects(install, { code: 'stale' });
  delete h.fw.localFirstUpdate;
  await assert.rejects(install, { code: 'stale' });
  assert.equal(h.posts().length, 0);
});

test('local-first install journals the exact job before dispatch and never sends when the write fails', async () => {
  const h = localFirstHarness();
  await assert.rejects(h.transport.install(row, nextVersion, { expectedArtifact: localOffer }), { code: 'storage' });
  await assert.rejects(h.transport.install(row, nextVersion, { expectedArtifact: localOffer,
    beforeSend() { throw Error('Journal unavailable'); }
  }), /Journal unavailable/);
  assert.equal(h.posts().length, 0);
  let journal;
  h.args.post = (path, { data, headers, disableRedirects }) => {
    assert.equal(path, '/api/firmware/job');
    assert.equal(headers['X-Lamp-Token'], token);
    assert.equal(disableRedirects, true);
    const job = journal.localFirstJob;
    assert.match(job.jobId, /^[0-9a-f]{32}$/);
    assert.equal(journal.boot, boot);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(data)), {
      jobId: job.jobId, targetId: id, ownerId: id, route: '3', version: nextVersion,
      size: String(localOffer.size), sha256: localOffer.sha256
    });
    return { status: 202, data: jobReceipt(job) };
  };
  const started = await h.transport.install(row, nextVersion, { expectedArtifact: localOffer,
    beforeSend: value => { journal = value; }
  });
  assert.equal(started.disposition, 'accepted');
  assert.equal(started.status.localFirstJob.state, 1);
  assert.equal(h.posts().length, 1);
});

test('reopening after an uncertain acknowledgement follows the device from local transfer to cloud and verified reboot', async () => {
  const h = localFirstHarness();
  let saved;
  const storage = { getItem: () => saved, setItem: (_key, value) => { saved = value; } };
  const directory = { rows: [{ ...row, name: 'Test lamp' }], entry: () => directory.rows[0], refresh: async () => {} };
  const openApp = () => new UpdateManager({ directory, storage, transport: h.transport, watchMs: 0 });
  let app = openApp();
  await app.refresh();
  assert.equal(app.rows[0].canInstall, true);
  h.args.post = () => { throw Error('Response was lost'); };
  await app.install(id);
  const [pending] = JSON.parse(saved);
  const job = pending.localFirstJob;
  assert.deepEqual(job, { jobId: job.jobId, ...localOffer });
  assert.equal(h.posts().length, 1);

  app = openApp();
  Object.assign(h.fw, { phase: 3, receiver: true, route: 3, progress: 25,
    writtenOffset: 440000, totalBytes: localOffer.size });
  h.args.job = ({ url, headers }) => {
    assert.deepEqual(Object.fromEntries(new URL(url).searchParams), { jobId: job.jobId, updateJobContract: '2' });
    assert.match(headers.Authorization, /^Basic /);
    const transfer = h.fw.route === 3
      ? { state: 2, revision: 2 }
      : { state: 3, revision: 3, confirmedBytes: 65536 };
    return { status: 200, data: jobReceipt(job, transfer) };
  };
  await app.refresh();
  assert.equal(app.rows[0].status, 'Updating');
  assert.equal(app.rows[0].progress, 25);
  assert.equal(app.rows[0].detail, 'From your local network');
  Object.assign(h.fw, { route: 1, progress: 5, writtenOffset: 88000 });
  await app.refresh();
  assert.equal(app.rows[0].progress, 5);
  assert.equal(app.rows[0].detail, 'From the cloud');
  assert.equal(app.rows[0].canInstall, false);

  Object.assign(h.fw, { phase: 5, error: 6, receiver: false, route: 0, progress: 0, writtenOffset: 0, totalBytes: 0 });
  h.args.job = () => ({ status: 404 });
  await app.refresh();
  assert.equal(app.rows[0].status, 'Check update result');
  assert.equal(app.rows[0].updatePending, true);

  Object.assign(h.fw, { version: nextVersion, phase: 0, error: 0, localFirstUpdate: { version: 1, offer: null } });
  Object.assign(h.bootStatus, { version: nextVersion, boot: reboot, installedKnown: true, size: localOffer.size, sha256: 'f'.repeat(64) });
  await app.refresh();
  assert.equal(app.rows[0].updatePending, true);
  assert.notEqual(app.rows[0].status, 'Updated');
  h.bootStatus.sha256 = localOffer.sha256;
  await app.refresh();
  assert.equal(app.rows[0].status, 'Updated');
  assert.deepEqual(JSON.parse(saved), []);
  assert.equal(h.posts().length, 1);
});

test('local-first status rejects receipts for other jobs, owners, routes and artifacts', async () => {
  const h = localFirstHarness();
  const job = { jobId: 'c'.repeat(32), ...localOffer };
  const pending = { boot, expectedVersion: nextVersion, localFirstJob: job };
  Object.assign(h.fw, { phase: 3, receiver: true, route: 3, progress: 25,
    writtenOffset: 440000, totalBytes: localOffer.size });
  for (const change of [{ jobId: 'a'.repeat(32) }, { ownerId: other }, { targetId: other }, { route: 1 },
    { sha256: 'f'.repeat(64) }, { size: job.size - 16 }, { terminal: true }]) {
    h.args.job = () => ({ status: 200, data: jobReceipt(job, { state: 3, ...change }) });
    const status = await h.transport.poll(row, pending);
    assert.equal(status.localFirstJob, null);
    assert.equal(status.progress, null);
    assert.equal(status.route, null);
    assert.equal(status.installed, false);
  }
  assert.equal(h.posts().length, 0);
});

test('a commit with an unknown result stays pending and only an exact failed job clears the record', async () => {
  const h = localFirstHarness();
  const job = { jobId: 'c'.repeat(32), ...localOffer };
  let saved = JSON.stringify([{ id, boot, version: initialVersion, expectedVersion: nextVersion,
    startedAt: 1000, address: row.wifiAddress, localFirstJob: job }]);
  const storage = { getItem: () => saved, setItem: (_key, value) => { saved = value; } };
  const directory = { rows: [row], entry: () => row, refresh: async () => {} };
  const app = new UpdateManager({ directory, storage, transport: h.transport });
  h.args.job = () => ({ status: 200, data: jobReceipt(job, {
    state: 7, terminal: true, confirmedBytes: job.size
  }) });
  await app.refresh();
  assert.equal(app.rows[0].status, 'Verifying restart');
  assert.equal(app.rows[0].updatePending, true);
  assert.equal(app.rows[0].canInstall, false);
  h.args.job = () => ({ status: 200, data: jobReceipt(job, { state: 6, terminal: true, error: 6 }) });
  await app.refresh();
  assert.equal(app.rows[0].status, 'Update needs attention');
  assert.equal(app.rows[0].updatePending, false);
  assert.deepEqual(JSON.parse(saved), []);
  assert.equal(h.posts().length, 0);
});
