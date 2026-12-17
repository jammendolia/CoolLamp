import { firmwareBase64 } from '../../mobile/src/bluetooth-firmware.js';
import { assertPrivateImageHeader, privateUpdatePackage } from './private-update-package.js';

const bootId = /^(?!0+$)[0-9a-f]{16}$/;
const tokenId = /^[0-9a-f]{32}$/;
const failure = (code, message) => Object.assign(new Error(message), { code });

function packagedAssetUrl(path) {
  if (!path) throw failure('unsupported', 'The test firmware is missing from this build.');
  const preview = new URL(globalThis.location?.href ?? import.meta.url);
  const url = new URL(path, preview);
  if (url.protocol !== preview.protocol || url.host !== preview.host ||
      url.username || url.password || url.hash || url.search) {
    throw failure('unsupported', 'The test firmware must be packaged with this preview.');
  }
  return url.href;
}

function record(reply, id) {
  if ([401, 403].includes(reply?.status)) throw failure('needs-access', 'Check this device’s access in Devices.');
  if (reply?.status !== 200) throw failure('offline', 'The device did not confirm its update status.');
  let value;
  try { value = typeof reply.data === 'string' ? JSON.parse(reply.data) : reply.data; }
  catch { throw failure('unsupported', 'This device’s update status could not be read.'); }
  if (value?.deviceId !== id) throw failure('identity', 'This address belongs to a different device.');
  return value;
}

async function firmwareBytes(response, size) {
  if (!response?.ok) throw failure('artifact', 'The packaged update couldn’t be read.');
  // Older embedded WebKit responses may only expose arrayBuffer for a bundled
  // file. The URL was constrained to this preview and the bytes are still pinned.
  if (!response.body) {
    const image = new Uint8Array(await response.arrayBuffer());
    if (image.length !== size) throw failure('artifact', 'The packaged update size does not match.');
    return image;
  }
  const reader = response.body.getReader();
  const image = new Uint8Array(size);
  let written = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > image.length - written) throw failure('artifact', 'The packaged update size does not match.');
      image.set(value, written);
      written += value.length;
    }
    complete = true;
  } finally {
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (written !== size) throw failure('artifact', 'The packaged update size does not match.');
  return image;
}

function encodeUpload(image, ticket) {
  const boundary = 'CoolLamp-' + ticket;
  const encoder = new TextEncoder();
  const prefix = encoder.encode(
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="firmware-' + ticket + '"; filename="CoolLamp.ino.bin"\r\n' +
    'Content-Type: application/octet-stream\r\n\r\n'
  );
  const suffix = encoder.encode('\r\n--' + boundary + '--\r\n');
  const bytes = new Uint8Array(prefix.length + image.length + suffix.length);
  bytes.set(prefix);
  bytes.set(image, prefix.length);
  bytes.set(suffix, prefix.length + image.length);
  // Capacitor decodes this into exactly one binary multipart body. Its native
  // formData mode adds a part header that older lamp HTTP parsers reject.
  return { data: firmwareBase64(bytes), dataType: 'file', type: 'multipart/form-data; boundary=' + boundary };
}

export class PrivateUpdateTransport {
  constructor({ release, fetchImpl = globalThis.fetch.bind(globalThis), digest } = {}) {
    const verified = privateUpdatePackage(release);
    this.release = Object.freeze({ ...verified, assetUrl: packagedAssetUrl(verified.assetUrl) });
    this.fetchImpl = fetchImpl;
    this.digest = digest;
  }

  #checkTarget(row, expectedVersion, expectedBoot) {
    if (row?.id !== this.release.deviceId || expectedVersion !== this.release.version || !bootId.test(expectedBoot ?? '')) {
      throw failure('identity', 'This test update belongs to a different device or connection.');
    }
  }

  async #loadImage(signal) {
    const { size, sha256, assetUrl, chipId } = this.release;
    const controller = new AbortController();
    const cancel = () => controller.abort(signal.reason);
    const timer = setTimeout(() => controller.abort(), 15000);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      signal?.throwIfAborted();
      const response = await this.fetchImpl(assetUrl, { redirect: 'error', signal: controller.signal });
      const image = await firmwareBytes(response, size);
      assertPrivateImageHeader(image, chipId);
      const actual = await this.digest?.(image) ?? Array.from(
        new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', image)),
        value => value.toString(16).padStart(2, '0')
      ).join('');
      if (actual !== sha256) throw failure('artifact', 'The packaged update did not pass verification.');
      return image;
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code === 'artifact') throw error;
      throw failure('artifact', 'The packaged update couldn’t be read or verified.');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  async install(row, { request, beforeSend, version, expectedVersion, expectedBoot, signal } = {}) {
    this.#checkTarget(row, expectedVersion, expectedBoot);
    if (version !== this.release.fromVersion || row.status !== 'online' || typeof beforeSend !== 'function') {
      throw failure('stale', 'Check this device’s current version and Wi-Fi connection before updating.');
    }
    const image = await this.#loadImage(signal);
    const get = { method: 'GET', signal };
    let stateReply = await request('/api/state/current', get);
    if (stateReply?.status === 404) stateReply = await request('/api/state', get);
    const state = record(stateReply, row.id);
    if (!tokenId.test(state.token ?? '') || state.firmware?.wifi !== true ||
        (Object.hasOwn(state.firmware, 'publisherEnforced') && state.firmware.publisherEnforced !== false)) {
      throw failure('unsupported', 'This device cannot install this test update.');
    }
    const status = record(await request('/api/firmware/upload/status', get), row.id);
    if (state.firmware.version !== version || ![0, 2, 5].includes(state.firmware.phase) || state.firmware.receiver === true ||
        status.version !== version || status.boot !== expectedBoot || status.healthy !== true || status.receiving !== false) {
      throw failure('stale', 'The device’s update status changed. Check it again before updating.');
    }
    const headers = { 'X-Lamp-Token': state.token };
    signal?.throwIfAborted();
    const preparedReply = await request('/api/firmware/upload/prepare', {
      method: 'POST', signal, headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      data: new URLSearchParams({ deviceId: row.id, manifest: this.release.manifest.replaceAll('\n', '|') }).toString()
    });
    if (preparedReply?.status === 409) throw failure('busy', 'This device has another update pending.');
    if (preparedReply?.status === 400) throw failure('rejected', 'This device declined the test update.');
    const prepared = record(preparedReply, row.id);
    if (prepared.boot !== expectedBoot || !tokenId.test(prepared.ticket ?? '')) {
      throw failure('stale', 'The device changed connections. Check it again before updating.');
    }
    const upload = encodeUpload(image, prepared.ticket);
    const proof = Object.freeze({ id: row.id, version, expectedVersion, boot: expectedBoot });
    signal?.throwIfAborted();
    beforeSend(proof);
    const completion = Promise.resolve().then(() => request('/update', {
      method: 'POST', signal, headers: { ...headers, 'Content-Type': upload.type },
      data: upload.data, dataType: upload.dataType, connectTimeout: 90000, readTimeout: 90000
    })).then(reply => {
      if (reply?.status === 200) return 'accepted';
      if ([401, 403, 404, 405].includes(reply?.status)) return 'rejected';
      // A 400 can be returned after the firmware attempted boot selection.
      return 'uncertain';
    }, () => 'uncertain');
    return { ...proof, disposition: 'started', completion };
  }

}
