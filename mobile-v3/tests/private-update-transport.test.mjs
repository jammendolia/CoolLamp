import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PrivateUpdateTransport } from '../src/private-update-transport.js';

const deviceId = '130010000002';
const wrongDevice = '110010000002';
const boot = '123456789abcdef0';
const nextBoot = 'abcdef1234567890';
const token = 'e'.repeat(32);
const ticket = 'f'.repeat(32);
const version = '1.15.18';
const nextVersion = '1.15.26';
const row = { id: deviceId, status: 'online' };
const image = new Uint8Array(400);
image[0] = 0xe9;
const header = new DataView(image.buffer);
header.setUint16(12, 5, true);
header.setUint32(32, 0xabcd5432, true);
const sha256 = createHash('sha256').update(image).digest('hex');
const release = {
  deviceId, fromVersion: version, version: nextVersion, size: image.length, sha256, assetUrl: './private-update/CoolLamp.ino.bin',
  manifest: ['COOLLAMP-OTA-1', nextVersion, 'esp32c3', 'dual-ota-2031616', image.length, sha256, ''].join('\n')
};

function harness({ nativeDigest, useGlobalFetch = false, offer = release, firmwareImage = image } = {}) {
  const calls = [];
  const current = { deviceId, token, firmware: { version, wifi: true, phase: 0, receiver: false, publisherEnforced: false } };
  const status = { deviceId, version, boot, healthy: true, receiving: false };
  const options = {
    image: firmwareImage, current, status, prepared: { deviceId, ticket, boot },
    upload: async () => ({ status: 200 })
  };
  const transport = new PrivateUpdateTransport({
    release: offer,
    digest: nativeDigest,
    fetchImpl: useGlobalFetch ? undefined : async (url, init) => {
      calls.push({ path: 'asset', url, init });
      if (nativeDigest) return { ok: true, arrayBuffer: async () => options.image.slice().buffer };
      return new Response(options.image);
    }
  });
  const request = async (path, settings) => {
    calls.push({ path, ...settings });
    if (path === '/api/state/current') return { status: 200, data: options.current };
    if (path === '/api/firmware/upload/status') return { status: 200, data: options.status };
    if (path === '/api/firmware/upload/prepare') return { status: 200, data: options.prepared };
    if (path === '/update') return options.upload();
    throw Error('Unexpected request');
  };
  const install = (settings, target = row) => transport.install(target, {
    request, version, expectedVersion: nextVersion, expectedBoot: boot,
    beforeSend: proof => calls.push({ path: 'journal', proof }), ...settings
  });
  return { calls, options, install };
}

test('uploads the pinned artifact once with a ticket-bound multipart and journals first', async () => {
  const h = harness();
  let finishUpload;
  h.options.upload = () => new Promise(resolve => { finishUpload = resolve; });
  const result = await h.install();
  assert.equal(result.disposition, 'started');
  assert.deepEqual(h.calls.map(call => call.path), [
    'asset', '/api/state/current', '/api/firmware/upload/status', '/api/firmware/upload/prepare', 'journal', '/update'
  ]);
  const [, , , prepare, journal, upload] = h.calls;
  assert.deepEqual(Object.fromEntries(new URLSearchParams(prepare.data)), {
    deviceId, manifest: release.manifest.replaceAll('\n', '|')
  });
  assert.equal(prepare.headers['X-Lamp-Token'], token);
  assert.deepEqual(journal.proof, { id: deviceId, version, expectedVersion: nextVersion, boot });
  assert.equal(upload.headers['X-Lamp-Token'], token);
  assert.equal(upload.dataType, 'file');
  assert.equal(upload.connectTimeout, 90000);
  const contentType = upload.headers['Content-Type'];
  const boundary = 'CoolLamp-' + ticket;
  assert.equal(contentType, 'multipart/form-data; boundary=' + boundary);
  const body = Buffer.from(upload.data, 'base64');
  const prefix = Buffer.from('--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="firmware-' + ticket + '"; filename="CoolLamp.ino.bin"\r\n' +
    'Content-Type: application/octet-stream\r\n\r\n');
  assert.deepEqual(body.subarray(0, prefix.length), prefix);
  assert.deepEqual(body.subarray(prefix.length, prefix.length + image.length), Buffer.from(image));
  assert.equal(body.subarray(prefix.length + image.length).toString(), '\r\n--' + boundary + '--\r\n');
  finishUpload({ status: 200 });
  assert.equal(await result.completion, 'accepted');
});

test('uses the native digest with bundled responses lacking a readable stream', async () => {
  let matched = false;
  const h = harness({ nativeDigest: async bytes => {
    assert.deepEqual(bytes, image);
    matched = true;
    return sha256;
  }});
  assert.equal(await (await h.install()).completion, 'accepted');
  assert.equal(matched, true);
});

test('loads bundled firmware with the browser fetch receiver', async t => {
  t.mock.method(globalThis, 'fetch', async function () {
    assert.equal(this, globalThis);
    return new Response(image);
  });
  const h = harness({ useGlobalFetch: true });
  assert.equal(await (await h.install()).completion, 'accepted');
});

test('rejects foreign device selection, changed boot and invalid prepared target', async () => {
  const selected = harness();
  await assert.rejects(selected.install({}, { ...row, id: wrongDevice }), { code: 'identity' });
  await assert.rejects(selected.install({ expectedVersion: '1.16.0' }), { code: 'identity' });
  assert.equal(selected.calls.length, 0);

  const preflight = harness();
  preflight.options.status.boot = nextBoot;
  await assert.rejects(preflight.install(), { code: 'stale' });
  assert.ok(preflight.calls.every(call => call.method !== 'POST'));

  const prepared = harness();
  prepared.options.prepared.deviceId = wrongDevice;
  await assert.rejects(prepared.install(), { code: 'identity' });
  assert.deepEqual(prepared.calls.filter(call => call.method === 'POST').map(call => call.path), ['/api/firmware/upload/prepare']);
});

test('rejects a changed hash, excess bytes, unsigned artifact under publisher policy and remote asset', async () => {
  const wrongHash = harness();
  wrongHash.options.image = image.slice();
  wrongHash.options.image[99] = 1;
  await assert.rejects(wrongHash.install(), { code: 'artifact' });
  assert.deepEqual(wrongHash.calls.map(call => call.path), ['asset']);

  const wrongSize = harness();
  wrongSize.options.image = new Uint8Array(image.length + 1);
  await assert.rejects(wrongSize.install(), { code: 'artifact' });
  assert.deepEqual(wrongSize.calls.map(call => call.path), ['asset']);

  const enforced = harness();
  enforced.options.current.firmware.publisherEnforced = true;
  await assert.rejects(enforced.install(), { code: 'unsupported' });
  assert.ok(enforced.calls.every(call => call.method !== 'POST'));
  assert.throws(() => new PrivateUpdateTransport({ release: { ...release, assetUrl: 'https://example.com/lamp.bin' } }),
    { code: 'artifact' });
});

test('uses the S3 profile and rejects an image whose chip header belongs to C3', async () => {
  const firmwareImage = image.slice();
  new DataView(firmwareImage.buffer).setUint16(12, 9, true);
  const digest = createHash('sha256').update(firmwareImage).digest('hex');
  const offer = { ...release, sha256: digest,
    manifest: `COOLLAMP-OTA-1\n${nextVersion}\nesp32s3\nheltec-superlamp-dual-ota-2097152\n${image.length}\n${digest}\n` };
  const good = harness({ offer, firmwareImage });
  assert.equal(await (await good.install()).completion, 'accepted');
  const wrongChip = harness({ offer: { ...offer, sha256, manifest: offer.manifest.replace(digest, sha256) } });
  await assert.rejects(wrongChip.install(), { code: 'artifact' });
  assert.deepEqual(wrongChip.calls.map(call => call.path), ['asset']);
});

test('a rejected journal prevents upload and an ambiguous reply never replays it', async () => {
  const blocked = harness();
  await assert.rejects(blocked.install({ beforeSend: () => { throw Error('journal blocked'); } }), /journal blocked/);
  assert.deepEqual(blocked.calls.filter(call => call.method === 'POST').map(call => call.path), ['/api/firmware/upload/prepare']);

  const ambiguous = harness();
  ambiguous.options.upload = async () => ({ status: 400 });
  assert.equal(await (await ambiguous.install()).completion, 'uncertain');
  assert.equal(ambiguous.calls.filter(call => call.path === '/update').length, 1);

  const disconnected = harness();
  disconnected.options.upload = async () => { throw Error('connection lost'); };
  assert.equal(await (await disconnected.install()).completion, 'uncertain');
  assert.equal(disconnected.calls.filter(call => call.path === '/update').length, 1);
});
