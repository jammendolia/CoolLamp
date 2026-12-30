import { lampDescriptor, revisionSnapshot } from '../../mobile/src/experience-contracts.js';
import { lampAddress } from '../../mobile/src/lamps.js';
import { trebleId, trebleSnapshot } from './treble-connection.js';

const storageKey = `coollamp.preview.lan.${trebleId}.v1`;
const factoryPassword = 'coollamp';
const factoryHostname = 'http://coollamp-100003.local';
const httpTimeoutMs = 1000;
const descriptorTimeoutMs = 2400;
const discoveryIntervalMs = 10000;

function localAddress(value) {
  try { return typeof value === 'string' ? lampAddress(value) : null; }
  catch { return null; }
}

function localHostname(value) {
  const address = localAddress(value);
  return address && new URL(address).hostname.endsWith('.local') ? address : null;
}

function firmwareProof({ firmware, bootSession } = {}) {
  return typeof firmware === 'string' && /^\d+\.\d+\.\d+$/.test(firmware) &&
    typeof bootSession === 'string' && /^[0-9a-f]{16}$/.test(bootSession) ? { firmware, bootSession } : null;
}

function bounded(operation, timeout, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(reject, Error('The lamp did not answer over Wi-Fi.')), timeout);
    const cancelled = () => finish(reject, signal.reason);
    function finish(callback, value) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancelled);
      callback(value);
    }
    signal?.addEventListener('abort', cancelled, { once: true });
    Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return operation();
    }).then(value => finish(resolve, value), error => finish(reject, error));
  });
}

export class TrebleWifi {
  #http;
  #native;
  #storage;
  #hints = {};
  #bluetoothAddress;
  #discoveredAddress;
  #connection;
  #discovering = false;
  #lastDiscovery = -Infinity;
  #generation = 0;

  constructor({ http, native, storage } = {}) {
    this.#http = http;
    this.#native = native;
    try {
      this.#storage = storage ?? globalThis.localStorage;
      const hints = JSON.parse(this.#storage?.getItem(storageKey) ?? 'null');
      if (typeof hints?.factory === 'boolean') {
        this.#hints = { factory: hints.factory, hostname: localHostname(hints.hostname),
          address: localAddress(hints.address), proof: firmwareProof(hints.proof ?? undefined) };
      }
    } catch { /* Storage is optional for the live connection. */ }
  }

  rememberBluetoothWifi(info) {
    // The caller obtains this from the existing paired link, after verifying
    // the same canonical identity. Discovery alone never grants access.
    if (info?.deviceId !== trebleId || typeof info.usingDefaultPassword !== 'boolean') return;
    // An unconfigured lamp has no LAN to discover. Wait until it has joined,
    // so the phone asks for Local Network access in the setup flow.
    if (!info.connected && info.ssid === '') { this.clear(); return; }
    this.#bluetoothAddress = info.connected === true ? localAddress(info.address) : null;
    const hints = { factory: info.usingDefaultPassword, hostname: localHostname(info.hostname),
      address: this.#bluetoothAddress ?? this.#hints.address, proof: firmwareProof(info) ?? this.#hints.proof ?? null };
    if (JSON.stringify(hints) === JSON.stringify(this.#hints)) return;
    this.#generation++;
    this.#hints = hints;
    this.#connection = null;
    this.#saveHints();
  }

  #saveHints() {
    try { this.#storage?.setItem(storageKey, JSON.stringify(this.#hints)); }
    catch { /* Storage is optional for the live connection. */ }
  }

  clear() {
    this.#generation++;
    this.#hints = {};
    this.#connection = null;
    this.#bluetoothAddress = null;
    this.#discoveredAddress = null;
    this.#lastDiscovery = -Infinity;
    try { this.#storage?.removeItem(storageKey); }
    catch { /* Clear the live route even if storage is unavailable. */ }
  }

  #discover() {
    const now = performance.now();
    if (this.#discovering || now - this.#lastDiscovery < discoveryIntervalMs || !this.#native?.discover) return;
    const generation = this.#generation;
    this.#discovering = true;
    this.#lastDiscovery = now;
    Promise.resolve().then(() => this.#native.discover()).then(result => {
      if (generation !== this.#generation || !Array.isArray(result?.lamps)) return;
      const match = result.lamps.find(lamp => lamp?.id === trebleId && localAddress(lamp.address));
      this.#discoveredAddress = localAddress(match?.address);
    }).catch(() => {}).finally(() => { this.#discovering = false; });
  }

  async #password(signal) {
    if (this.#hints.factory === true) return factoryPassword;
    if (this.#hints.factory !== false) return null;
    try {
      const credential = await bounded(() => this.#native?.credential({ id: trebleId }), httpTimeoutMs, signal);
      return typeof credential?.value === 'string' && credential.value ? credential.value : null;
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }

  async #request(base, path, authorization, signal, timeout = httpTimeoutMs) {
    const response = await bounded(() => this.#http.request({
      url: base + path, method: 'GET', headers: { Authorization: authorization },
      responseType: 'text', disableRedirects: true,
      connectTimeout: timeout, readTimeout: timeout
    }), timeout, signal);
    if (response?.status !== 200) throw Error('Wi-Fi status is unavailable.');
    return response.data;
  }

  async read({ signal } = {}) {
    const generation = this.#generation;
    const current = () => {
      signal?.throwIfAborted();
      return generation === this.#generation;
    };
    const password = await this.#password(signal);
    if (!current() || !password) return null;
    const authorization = 'Basic ' + btoa(String.fromCharCode(...new TextEncoder().encode('lamp:' + password)));
    // Once the current route fails, return promptly so Bluetooth can take
    // over. Alternate discovery candidates belong to the next Wi-Fi probe.
    const addresses = this.#connection ? [this.#connection.address] : new Set([
      this.#bluetoothAddress, this.#discoveredAddress, this.#hints.address, this.#hints.hostname,
      this.#hints.factory === true ? factoryHostname : null
    ].filter(Boolean));
    for (const address of addresses) {
      if (!current()) return null;
      try {
        const state = revisionSnapshot(await this.#request(address, '/api/revision', authorization, signal), trebleId);
        if (!current()) return null;
        const proof = [this.#connection, this.#hints.proof].find(value => value?.bootSession === state.bootSession);
        const firmware = proof?.firmware ?? (await this.#readFirmware(address, authorization, signal, state.bootSession));
        if (!current()) return null;
        this.#connection = { address, bootSession: state.bootSession, firmware };
        if (this.#hints.proof?.bootSession !== state.bootSession || this.#hints.address !== address) {
          this.#hints = { ...this.#hints, address, proof: { bootSession: state.bootSession, firmware } };
          this.#saveHints();
        }
        return trebleSnapshot(state, firmware);
      } catch {
        if (!current()) return null;
        if (this.#connection?.address === address) this.#connection = null;
      }
    }
    this.#discover();
    return null;
  }

  async #readFirmware(address, authorization, signal, bootSession) {
    const descriptor = lampDescriptor(await this.#request(address, '/api/descriptor', authorization, signal, descriptorTimeoutMs), trebleId);
    if (descriptor.state.bootSession !== bootSession) throw Error('Treble Clef restarted.');
    return descriptor.firmwareVersion;
  }
}
