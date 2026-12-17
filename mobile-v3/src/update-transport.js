import { lampAddress, validFirmwareVersion } from '../../mobile/src/lamps.js';
import { observedReceiverUpdate } from '../../mobile/src/update-source.js';
import { PrivateUpdateTransport } from './private-update-transport.js';

const identity = /^[0-9a-f]{12}$/;
const bootId = /^(?!0+$)[0-9a-f]{16}$/;
const tokenId = /^[0-9a-f]{32}$/;
const sha256 = /^[0-9a-f]{64}$/;
const busyPhases = new Set([1, 3, 4]);
const rejectedWrites = new Set([400, 401, 403, 404, 405, 409, 422]);
const failure = (code, message) => Object.assign(Error(message), { code });
const integer = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;
const busy = status => busyPhases.has(status.phase) || status.receiver;

function laterVersion(next, current) {
  if (!next || !current) return false;
  const a = next.split('.').map(Number), b = current.split('.').map(Number);
  const first = a.findIndex((value, index) => value !== b[index]);
  return first >= 0 && a[first] > b[first];
}

function verifiedValue(response, id) {
  const value = json(response);
  if (value?.deviceId !== id) throw failure('identity', 'This address belongs to a different device. Check Devices and try again.');
  return value;
}

function json(response) {
  try { return typeof response?.data === 'string' ? JSON.parse(response.data) : response?.data; }
  catch { throw failure('unsupported', 'This device’s update status could not be read.'); }
}

function localTarget(row) {
  if (typeof row?.id !== 'string' || !identity.test(row.id)) {
    throw failure('identity', 'Choose a verified device to update.');
  }
  if (!row.wifiAddress) throw failure('offline', 'Find this device on home Wi-Fi to check for updates.');
  try {
    const address = lampAddress(row.wifiAddress);
    const host = new URL(address).hostname;
    if (host.endsWith('.local')) {
      if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.local$/.test(host)) throw Error();
    } else {
      const supplied = row.wifiAddress.replace(/^http:\/\//, '').replace(/\/$/, '').replace(/:80$/, '');
      if (supplied !== host || ['0', '255'].includes(host.split('.').at(-1))) throw Error();
    }
    return { id: row.id, address };
  } catch { throw failure('offline', 'This device needs a valid home Wi-Fi address.'); }
}

function lampUpdateOffer(lamp, value) {
  const offer = value?.previewPull;
  if (value?.deviceId !== lamp.id || value.wifi !== true || value.selfUpdate !== 'wifi-upload' ||
      !validFirmwareVersion(offer?.version) || !laterVersion(offer.version, value.version) ||
      !integer(offer.size, 2097152) || offer.size < 288 || typeof offer.sha256 !== 'string' || !sha256.test(offer.sha256)) return null;
  return Object.freeze({ deviceId: lamp.id, fromVersion: value.version, version: offer.version,
    size: offer.size, sha256: offer.sha256 });
}

function verifiedLegacyTransfer(value, lamp, pendingRelease, previewPull) {
  const release = value.route === 1 ? previewPull : pendingRelease;
  if (release?.deviceId !== lamp.id || value.deviceId !== lamp.id || value.version !== release.fromVersion ||
      value.selfUpdate !== 'wifi-upload' || value.updateContractVersion !== 0 || value.phase !== 3 ||
      ![1, 4].includes(value.route) || value.receiver !== true || value.totalBytes !== release.size ||
      !integer(value.writtenOffset, value.totalBytes) || value.progress !== Math.floor(value.writtenOffset * 100 / value.totalBytes)) {
    return null;
  }
  return { progress: value.progress, source: value.route === 1 ? 'internet' : 'manual-upload' };
}

function normalized(row, value, supportedRoute, now, pendingRelease) {
  const version = validFirmwareVersion(value?.version);
  if (!version) throw failure('unsupported', 'This device’s firmware version could not be read.');
  const supported = integer(value.phase, 5) && integer(value.error, 8) &&
    integer(value.progress, 100) && typeof value.wifi === 'boolean' &&
    typeof value.available === 'boolean' && (value.latest === '0.0.0' || validFirmwareVersion(value.latest) !== null);
  const latest = validFirmwareVersion(value.latest);
  const previewPull = lampUpdateOffer(row, value);
  const observed = observedReceiverUpdate({ deviceId: row.id, firmware: value }, row.id, {
    verified: true, fresh: true, observedAt: now, now
  }) ?? verifiedLegacyTransfer(value, row, pendingRelease, previewPull);
  const phase = supported ? value.phase : null;
  const canCheck = supportedRoute && supported && value.wifi === true && value.selfUpdate !== 'wifi-upload';
  return Object.freeze({
    id: row.id, version, latest, supported: Boolean(supported && supportedRoute),
    available: Boolean(supported && value.available && laterVersion(latest, version)),
    phase, progress: observed?.progress ?? null, route: observed?.source ?? null,
    receiver: value.receiver === true, checkedAt: integer(value.checkedAt, 0xffffffff) && value.checkedAt !== 0 ? value.checkedAt : null,
    automatic: value.automatic === true,
    wifi: value.wifi === true, bootHealthy: value.bootHealthy === true, boot: null,
    publisherEnforced: value.publisherEnforced === false ? false : null,
    error: supported ? value.error : null, previewPull,
    canCheck: canCheck && !busyPhases.has(phase) && value.receiver !== true,
    canInstall: false, installed: false
  });
}

function mutationResult(reply) {
  if (reply?.status === 202 || reply?.status === 200) return 'accepted';
  return rejectedWrites.has(reply?.status) ? 'rejected' : 'uncertain';
}

// Device discovery supplies a local address. Only protected readback can
// establish the identity, firmware or boot session used by an update.
export class UpdateTransport {
  constructor({ http, credential, factoryPassword, privateRelease, privateDigest, now = Date.now,
    wait = ms => new Promise(resolve => setTimeout(resolve, ms)), requestTimeout = 8000,
    checkTimeout = 85000, pollInterval = 2700 } = {}) {
    Object.assign(this, { http, credential, factoryPassword, now, wait, requestTimeout, checkTimeout, pollInterval });
    if (privateRelease) this.privateUpdate = new PrivateUpdateTransport({ release: privateRelease, digest: privateDigest });
    this.privateRelease = privateRelease;
  }

  async #bounded(operation, signal, timeout = this.requestTimeout) {
    signal?.throwIfAborted();
    let timer, cancel;
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          signal?.throwIfAborted();
          return operation();
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(failure('offline', 'This device did not respond on Wi-Fi.')), timeout);
          cancel = () => reject(signal.reason);
          signal?.addEventListener('abort', cancel, { once: true });
        })
      ]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  async #request(lamp, path, signal, { method = 'GET', headers, data, dataType,
    readTimeout = this.requestTimeout, connectTimeout = Math.min(5000, readTimeout) } = {}) {
    const url = lamp.address + path;
    const write = method === 'POST';
    let reply;
    try {
      reply = await this.#bounded(() => this.http.request({
        url, method, disableRedirects: true,
        connectTimeout, readTimeout, responseType: 'text',
        headers: { Authorization: 'Basic ' + btoa(unescape(encodeURIComponent('lamp:' + lamp.password))),
          'Cache-Control': 'no-cache', ...headers },
        ...(data !== undefined ? { data } : {}), ...(dataType ? { dataType } : {})
      }), signal, readTimeout);
      signal?.throwIfAborted();
    } catch {
      if (write) return null; // The request may have reached the lamp. Never send it again.
      signal?.throwIfAborted();
      throw failure('offline', 'This device did not respond on Wi-Fi.');
    }
    if (reply?.url && reply.url !== url) {
      if (write) return null;
      throw failure('identity', 'This device changed addresses. Check Devices and try again.');
    }
    return reply;
  }

  #command(lamp, path, signal, token) {
    return this.#request(lamp, path, signal, { method: 'POST', data: '',
      headers: { 'X-Lamp-Token': token, 'Content-Type': 'application/x-www-form-urlencoded' } });
  }

  #privateRequest(lamp, signal) {
    return (path, options) => this.#request(lamp, path, options?.signal ?? signal, options);
  }

  #assertAccess(reply) {
    if ([401, 403].includes(reply?.status)) throw failure('needs-access', 'Check this device’s access in Devices.');
  }

  async #open(row, path, signal) {
    const target = localTarget(row);
    const saved = await this.#bounded(() => this.credential?.({ id: row.id }), signal).catch(() => {
      signal?.throwIfAborted();
      return null;
    });
    const factory = row.factoryWifiAccess ? this.factoryPassword : null;
    const password = saved?.value || factory;
    if (typeof password !== 'string' || !password || password.length > 128) {
      throw failure('needs-access', 'Check this device’s access in Devices.');
    }
    const lamp = { ...target, password };
    let reply = await this.#request(lamp, path, signal);
    if (reply?.status === 401 && factory && password !== factory) {
      lamp.password = factory;
      reply = await this.#request(lamp, path, signal);
    }
    this.#assertAccess(reply);
    return { lamp, reply };
  }

  async #state(lamp, signal, reply) {
    reply ??= await this.#request(lamp, '/api/state/current', signal);
    if (reply?.status === 404) reply = await this.#request(lamp, '/api/state', signal);
    this.#assertAccess(reply);
    if (reply?.status !== 200) throw failure('offline', 'This device could not confirm its current firmware.');
    return verifiedValue(reply, lamp.id);
  }

  async #readStatus(lamp, signal, reply, state, pendingRelease) {
    reply ??= await this.#request(lamp, '/api/firmware', signal);
    this.#assertAccess(reply);
    if (reply?.status !== 200 && reply?.status !== 404) throw failure('offline', 'This device could not report its update status.');
    const value = reply.status === 200 ? json(reply) : null;
    if (value && Object.hasOwn(value, 'deviceId') && value.deviceId !== lamp.id) {
      throw failure('identity', 'This address belongs to a different device. Check Devices and try again.');
    }
    // Older firmware's compact response has no identity proof. Use the
    // protected target's full state in that case, not an unverified percentage.
    if (value?.deviceId !== lamp.id) state ??= await this.#state(lamp, signal);
    return normalized(lamp, value?.deviceId === lamp.id ? value : state.firmware, reply.status === 200, this.now(), pendingRelease);
  }

  async #boot(lamp, version, signal) {
    const reply = await this.#request(lamp, '/api/firmware/upload/status', signal);
    this.#assertAccess(reply);
    if (reply?.status !== 200) return null;
    const value = verifiedValue(reply, lamp.id);
    if (value.version !== version || !bootId.test(value.boot ?? '') ||
        typeof value.healthy !== 'boolean' || typeof value.receiving !== 'boolean') return null;
    return { boot: value.boot, bootHealthy: value.healthy, receiving: value.receiving,
      measured: value.installedKnown === true, size: value.size, sha256: value.sha256 };
  }

  async #withBoot(status, lamp, signal, { expectedVersion, oldBoot, privateSha256, privateSize } = {}) {
    const candidate = status.available && status.canCheck && status.error === 0;
    const checkingResult = typeof expectedVersion === 'string' && status.version === expectedVersion;
    const verifyingBoot = bootId.test(oldBoot ?? '') && !busy(status);
    if (!candidate && !verifyingBoot) return status;
    let evidence;
    try { evidence = await this.#boot(lamp, status.version, signal); }
    catch (error) {
      signal?.throwIfAborted();
      if (error.code === 'identity') throw error;
      return status;
    }
    if (!evidence) return status;
    const healthyIdle = evidence.bootHealthy && !evidence.receiving && !busy(status);
    const imageMatches = !privateSha256 || evidence.measured && evidence.sha256 === privateSha256 &&
      integer(evidence.size, 2097152) && evidence.size >= 288 && (privateSize === undefined || evidence.size === privateSize);
    return Object.freeze({
      ...status, boot: evidence.boot, bootHealthy: evidence.bootHealthy,
      canInstall: candidate && healthyIdle,
      installed: checkingResult && bootId.test(oldBoot ?? '') && evidence.boot !== oldBoot && healthyIdle && imageMatches
    });
  }

  #isPrivateCandidate(status) {
    return this.privateRelease?.deviceId === status.id && this.privateRelease.fromVersion === status.version &&
      status.wifi && status.supported && status.publisherEnforced === false;
  }

  async #withOffer(status, lamp, signal) {
    const preview = status.previewPull ?? (this.#isPrivateCandidate(status) ? this.privateRelease : null);
    if (!preview) return this.#withBoot(status, lamp, signal);
    if (busy(status)) return status;
    const evidence = await this.#boot(lamp, status.version, signal);
    return Object.freeze({ ...status, latest: preview.version, available: true,
      privateOffer: true, phase: 0, error: 0, boot: evidence?.boot ?? null,
      canInstall: evidence?.bootHealthy === true && !evidence.receiving });
  }

  async inspect(row, { signal } = {}) {
    const { lamp, reply } = await this.#open(row, '/api/firmware', signal);
    return this.#withOffer(await this.#readStatus(lamp, signal, reply), lamp, signal);
  }

  async poll(row, { signal, boot, expectedVersion, privateSha256, privateSize } = {}) {
    const { lamp, reply } = await this.#open(row, '/api/firmware', signal);
    const matches = privateSha256 && this.privateRelease?.deviceId === row.id &&
      this.privateRelease.version === expectedVersion && this.privateRelease.sha256 === privateSha256;
    const latest = await this.#readStatus(lamp, signal, reply, undefined, matches ? this.privateRelease : null);
    return this.#withBoot(latest, lamp, signal, { expectedVersion, oldBoot: boot, privateSha256,
      privateSize: privateSize ?? (matches ? this.privateRelease.size : undefined) });
  }

  async #prepare(row, signal) {
    if (row?.status !== 'online') throw failure('offline', 'Connect this device to home Wi-Fi before starting an update.');
    const { lamp, reply } = await this.#open(row, '/api/state/current', signal);
    const state = await this.#state(lamp, signal, reply);
    if (!tokenId.test(state.token ?? '')) throw failure('unsupported', 'This device could not authorize an update.');
    const status = await this.#readStatus(lamp, signal, undefined, state);
    if (!status.supported || !status.wifi) throw failure('unsupported', 'Wi-Fi updating is unavailable for this device.');
    if (state.firmware?.version !== status.version) throw failure('stale', 'This device’s firmware changed. Check its status again.');
    return { lamp, state, status };
  }

  async check(row, { signal } = {}) {
    const { lamp, state, status: before } = await this.#prepare(row, signal);
    if (busy(before)) return before;
    if (before.previewPull || this.#isPrivateCandidate(before)) return this.#withOffer(before, lamp, signal);
    if (!before.canCheck) throw failure('unsupported', 'This device needs a compatible Wi-Fi upload.');
    signal?.throwIfAborted();
    const result = mutationResult(await this.#command(lamp, '/api/firmware/check', signal, state.token));
    if (result === 'rejected') throw failure('rejected', 'The device declined the update check. Check its status and try again.');
    const deadline = this.now() + this.checkTimeout;
    let observedChecking = false;
    do {
      await this.#bounded(() => this.wait(this.pollInterval), signal, this.pollInterval + 500);
      let status;
      try { status = await this.#readStatus(lamp, signal); }
      catch (error) {
        signal?.throwIfAborted();
        if (error.code !== 'offline') throw error;
        continue;
      }
      if (status.version !== before.version) return this.#withBoot(status, lamp, signal);
      observedChecking ||= status.phase === 1;
      if ([3, 4].includes(status.phase) || status.receiver) return status;
      const freshCheck = status.checkedAt !== null && status.checkedAt !== before.checkedAt;
      const changed = status.latest !== before.latest || status.available !== before.available;
      if (!busy(status) && (freshCheck || changed || observedChecking || status.error !== before.error)) {
        return this.#withBoot(status, lamp, signal);
      }
    } while (this.now() < deadline);
    throw failure('uncertain', 'The update check hasn’t been confirmed. Refresh its status before checking again.');
  }

  async install(row, expectedVersion, { signal, beforeSend } = {}) {
    if (!validFirmwareVersion(expectedVersion)) throw failure('stale', 'Check which firmware is available before installing.');
    const { lamp, state, status } = await this.#prepare(row, signal);
    const result = { id: row.id, version: status.version, boot: null, expectedVersion };
    if (busy(status)) return { ...result, disposition: 'busy', status };
    if (status.version === expectedVersion) return { ...result, disposition: 'up-to-date', status };
    if (status.previewPull) return this.#startLampDownload(lamp, state.token, status, result, beforeSend, signal);
    if (this.privateRelease?.deviceId === row.id && this.privateRelease.version === expectedVersion) {
      if (!this.#isPrivateCandidate(status)) throw failure('stale', 'The device is no longer ready for this preview update.');
      const verified = await this.#withOffer(status, lamp, signal);
      if (!verified.canInstall) throw failure('unsupported', 'The device’s current boot could not be verified for this update.');
      const started = await this.privateUpdate.install(row, {
        request: this.#privateRequest(lamp, signal), expectedVersion, version: status.version,
        expectedBoot: verified.boot, signal,
        beforeSend: proof => beforeSend?.({ ...proof, privateSha256: this.privateRelease.sha256,
          privateSize: this.privateRelease.size })
      });
      return { ...started, status: verified };
    }
    if (!status.available || status.latest !== expectedVersion) {
      throw failure('stale', 'The available release changed. Check for updates again.');
    }
    const verified = await this.#withBoot(status, lamp, signal);
    if (!verified.canInstall || !verified.boot) throw failure('unsupported', 'The device’s current boot could not be verified for this update.');
    // The legacy install endpoint uses the lamp's offered release. Reconfirm
    // it after the boot read, just before committing the one-request journal.
    const offered = await this.#readStatus(lamp, signal, undefined, state);
    if (busy(offered)) return { ...result, disposition: 'busy', status: offered };
    if (offered.version === expectedVersion) return { ...result, disposition: 'up-to-date', status: offered };
    if (offered.version !== status.version || !offered.available || offered.latest !== expectedVersion || offered.error !== 0) {
      throw failure('stale', 'The available release changed. Check for updates again.');
    }
    result.boot = verified.boot;
    signal?.throwIfAborted();
    beforeSend?.(Object.freeze({ ...result }));
    const reply = await this.#command(lamp, '/api/firmware/install', signal, state.token);
    return { ...result, disposition: mutationResult(reply), status: verified };
  }

  async #startLampDownload(lamp, token, status, result, beforeSend, signal) {
    const target = status.previewPull;
    if (target.version !== result.expectedVersion) throw failure('stale', 'This device’s update offer changed. Check again.');
    const verified = await this.#withOffer(status, lamp, signal);
    if (!verified.canInstall || !verified.boot) throw failure('unsupported', 'The device’s current boot could not be verified for this update.');
    if (typeof beforeSend !== 'function') throw failure('storage', 'The phone could not save the update record.');
    const proof = Object.freeze({ ...result, boot: verified.boot, privateSha256: target.sha256, privateSize: target.size });
    signal?.throwIfAborted();
    beforeSend(proof);
    const reply = await this.#request(lamp, '/api/firmware/preview/start', signal, {
      method: 'POST', headers: { 'X-Lamp-Token': token, 'Content-Type': 'application/x-www-form-urlencoded' },
      data: new URLSearchParams({ deviceId: target.deviceId, version: target.version, size: target.size,
        sha256: target.sha256, boot: proof.boot }).toString()
    });
    // The lamp can acknowledge before downloading. Treat missing or invalid
    // success replies as uncertain and check the lamp instead of replaying.
    let disposition = mutationResult(reply);
    if (disposition === 'accepted') {
      try {
        const admitted = verifiedValue(reply, lamp.id);
        if (admitted.boot !== proof.boot || admitted.version !== target.version) disposition = 'uncertain';
      } catch { disposition = 'uncertain'; }
    }
    return { ...proof, disposition, status: verified };
  }
}
