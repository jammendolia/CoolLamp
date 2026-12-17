import { selectableCatalog, validateCatalog } from '../../mobile/src/catalog.js';
import { lampDescriptor, LampExperienceSession, revisionSnapshot } from '../../mobile/src/experience-contracts.js';
import { lampAddress, validFirmwareVersion } from '../../mobile/src/lamps.js';
import { SERVICE } from '../../mobile/src/protocol.js';
import { LampTransport } from '../../mobile/src/transport.js';
import { WifiTransport } from '../../mobile/src/wifi.js';
import { confirmNearbyLamp } from './nearby-discovery.js';

const inventoryKey = 'coollamp.preview.devices.v1';
const canonical = /^[0-9a-f]{12}$/;
const incarnationId = /^(?!0+$)[0-9a-f]{32}$/;
const bluetoothId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const advertisedName = /^CoolLamp-[0-9a-f]{6}$/i;
const bluetoothIdentity = '7b610006-6e2b-4f3d-9a71-28e45c001001';
const styleKey = /^[0-9a-z-]{1,32}$/;
const factoryPassword = 'coollamp';
const groupAdmissionMs = 5000;
const groupRequestMs = 6750;
const groupStatusMs = 1600;
const groupReadbackMs = 3500;
const staleGattErrors = new Set([
  'characteristic not found', 'attribute not found', 'service not found',
  'characteristic invalidated', 'characteristic is no longer valid'
]);
const lostLinkErrors = new Set([
  'connection lost', 'connection was lost', 'the connection was lost',
  'lamp disconnected', 'peripheral disconnected', 'device disconnected', 'peripheral is not connected'
]);

function cleanLabel(value, maxBytes, empty = false) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const text = value.trim();
  return (text || empty) && new TextEncoder().encode(text).length <= maxBytes ? text : null;
}

function localAddress(value) {
  try { return value ? lampAddress(value) : null; } catch { return null; }
}

function deviceRecord(value) {
  if (!canonical.test(value?.id || '')) return null;
  const name = cleanLabel(value.name, 48);
  const room = cleanLabel(value.room, 48, true);
  const wifiAddress = localAddress(value.wifiAddress);
  const hasAccessory = bluetoothId.test(value.accessoryId || '');
  const lanOnly = value.accessoryId === null && value.setupComplete === true && wifiAddress;
  if (!name || room === null || (!hasAccessory && !lanOnly)) return null;
  return Object.freeze({
    kind: 'lamp', id: value.id, accessoryId: hasAccessory ? value.accessoryId.toLowerCase() : null, name, room,
    style: styleKey.test(value.style || '') ? value.style : 'generic',
    firmwareVersion: validFirmwareVersion(value.firmwareVersion),
    setupComplete: value.setupComplete === true,
    wifiAddress, factoryWifiAccess: value.factoryWifiAccess === true
  });
}

function confirmsChange(state, patch) {
  return Object.entries(patch).every(([field, value]) => (field === 'power' ? Number(state.power) : state[field]) === value);
}

function readJson(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function needsLampPassword(address) {
  return Object.assign(Error('Enter this lamp’s access password to connect over Wi-Fi.'), {
    needsPassword: true, wifiAddress: address
  });
}

function lightWithGroup(state, sync) {
  const role = state.syncRole ?? null;
  if (sync && sync.role !== role) throw Error('The lamp’s group changed. Check its status again.');
  const verified = sync && [1, 2, 3].includes(sync.version) &&
    typeof sync.active === 'boolean' && typeof sync.paused === 'boolean';
  // During a handoff the receiver can unlock while the old group effect is
  // still being rendered. A nonempty follower visual distinguishes that case.
  const showingGroup = verified && role === 2 && Number.isInteger(sync.count) && sync.count > 0 && sync.count <= 32;
  const active = role === 0 ? false : verified ? sync.active || showingGroup : null;
  const paused = role === 0 ? false : verified ? sync.paused : null;
  const leader = verified && role !== 0 && canonical.test(sync.leader || '') && (role === 1) === (sync.leader === state.target)
    ? sync.leader : null;
  const incarnation = leader && incarnationId.test(sync.incarnation || '') ? sync.incarnation : null;
  const canControl = role === 0 || (role === 2 && active === false && paused === true && leader !== null);
  const group = Object.freeze({ role, active, paused, leader, incarnation, canControl, version: verified ? sync.version : null });
  return Object.freeze({ ...state, group });
}

function sameSavedGroup(before, after) {
  return after.role === before.role && after.leader === before.leader && after.incarnation === before.incarnation &&
    after.version === before.version;
}

function groupOutcome(group, pause) {
  if (pause && group.active === false && group.paused === true) return 'paused';
  if (!pause && group.paused === false) {
    if (group.active === true) return 'following';
    if (group.active === false) return 'rejoining';
  }
  return null;
}

function groupDelivery(acknowledged, failure, startedAt, link) {
  const status = Number.isInteger(failure?.status) && failure.status >= 100 && failure.status <= 599 ? failure.status : null;
  const deadline = failure?.requestDeadline === true || Number(failure?.code) === -1001 ||
    /timed out|timeout/i.test(failure?.message ?? '');
  const kind = acknowledged ? 'ack' : status !== null ? 'http' : deadline ? 'deadline' : 'transport';
  return Object.freeze({ kind, status: acknowledged && link.route === 'wifi' ? 200 : status,
    elapsedMs: Math.round((performance.now() - startedAt) / 10) * 10, fastPreflight: link.fastPreflight === true });
}

export class DeviceInventory {
  #storage;
  #items = new Map();
  #forgotten = new Set();

  constructor({ storage = globalThis.localStorage } = {}) {
    this.#storage = storage;
    try {
      const entries = JSON.parse(storage?.getItem(inventoryKey) ?? '[]');
      if (!Array.isArray(entries)) return;
      const accessories = new Set();
      for (const value of entries.slice(0, 256)) {
        if (canonical.test(value?.forgottenId || '') && Object.keys(value).length === 1) {
          if (this.#forgotten.size < 128) this.#forgotten.add(value.forgottenId);
          continue;
        }
        const device = deviceRecord(value);
        if (!device || this.#items.size >= 128 || this.#items.has(device.id) || accessories.has(device.accessoryId)) continue;
        this.#items.set(device.id, device);
        if (device.accessoryId) accessories.add(device.accessoryId);
      }
      for (const id of this.#items.keys()) this.#forgotten.delete(id);
    } catch { /* A damaged local inventory cannot authorize any device. */ }
  }

  get items() { return [...this.#items.values()]; }
  get(id) { return this.#items.get(id) ?? null; }
  wasForgotten(id) { return this.#forgotten.has(id); }

  #save(next, forgotten) {
    const dismissals = [...forgotten].map(forgottenId => ({ forgottenId }));
    this.#storage?.setItem(inventoryKey, JSON.stringify([...next.values(), ...dismissals]));
    this.#items = next;
    this.#forgotten = forgotten;
  }

  // Only a protected identity read may attach a route. LAN-only records never
  // gain a Bluetooth identifier or clear a prior explicit Forget.
  saveVerified(value, identity) {
    const device = deviceRecord(value);
    if (!device || device.id !== identity) throw Error('The lamp identity could not be verified.');
    if (!device.accessoryId && this.wasForgotten(device.id)) throw Error('This lamp was removed from this app. Add it again using Bluetooth.');
    const next = new Map(this.#items);
    if (device.accessoryId && [...next.values()].some(row => row.accessoryId === device.accessoryId && row.id !== device.id)) {
      throw Error('This Bluetooth accessory belongs to a different saved lamp.');
    }
    if (!next.has(device.id) && next.size >= 128) throw Error('This preview has reached its saved-device limit.');
    next.set(device.id, device);
    const forgotten = new Set(this.#forgotten);
    forgotten.delete(device.id);
    this.#save(next, forgotten);
    return device;
  }

  forget(id) {
    const device = this.get(id);
    if (!device) return null;
    const next = new Map(this.#items);
    next.delete(device.id);
    const forgotten = new Set(this.#forgotten);
    forgotten.add(device.id);
    if (forgotten.size > 128) forgotten.delete(forgotten.values().next().value);
    this.#save(next, forgotten);
    return device;
  }
}

function setupRadio(ble, pendingApproval) {
  async function connect(deviceId, onDisconnect, options) {
    const approval = pendingApproval();
    if (!approval) return ble.connect(deviceId, onDisconnect, options);
    if (deviceId.toLowerCase() !== approval.deviceId) throw Error('The Bluetooth accessory did not match the selected lamp.');
    const { signal, onWaiting } = approval;
    const connection = new AbortController();
    const cancel = () => connection.abort(signal.reason);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    approval.disconnecting = false;
    try {
      await ble.connect(deviceId, () => {
        if (!approval.disconnecting) approval.linkLost = true;
        connection.abort(Error('The lamp disconnected before setup could be confirmed.'));
        onDisconnect();
      }, options);
      connection.signal.throwIfAborted();
      await confirmNearbyLamp(ble, { deviceId, signal: connection.signal, onWaiting });
      approval.onPairing?.();
      approval.granted = true;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  function disconnect(deviceId) {
    const approval = pendingApproval();
    if (approval?.deviceId === deviceId.toLowerCase()) approval.disconnecting = true;
    return ble.disconnect(deviceId);
  }

  async function read(deviceId, service, characteristic, options) {
    const approval = pendingApproval();
    try { return await ble.read(deviceId, service, characteristic, options); }
    catch (error) {
      // The shared transport treats this characteristic as optional on old
      // firmware. Preserve an actual native error without accepting a bad ID.
      if (approval?.granted && service === SERVICE && characteristic === bluetoothIdentity) approval.identityReadError = error;
      throw error;
    }
  }

  return new Proxy(ble, {
    get(driver, name) {
      if (name === 'connect') return connect;
      if (name === 'disconnect') return disconnect;
      if (name === 'read') return read;
      const value = Reflect.get(driver, name, driver);
      return typeof value === 'function' ? value.bind(driver) : value;
    }
  });
}

function canResumeNearby(error, approval, signal) {
  if (!approval?.granted || signal?.aborted) return false;
  // A failed encrypted identity read can be followed by a native disconnect.
  // Explicit rejection still takes precedence over the connection loss.
  if (/permission|denied|authoriz|authenticat|encrypt|not permitted|cancel/i.test(approval.identityReadError?.message ?? '')) return false;
  if (error.initialStateRead && error.code === 'INVALID_STATE_PACKET') return true;
  if (error.cancelled && error.message === 'Connection changed or cancelled.') return approval.linkLost;
  const fault = error.message === 'Could not verify this lamp’s Bluetooth identity.' ? approval.identityReadError : error;
  if (!fault || fault.name === 'AbortError' || fault.name === 'NotAllowedError' || fault.name === 'SecurityError') return false;
  const message = fault.message?.toLowerCase().replace(/\.$/, '');
  if (message === 'read timeout' || message === 'set notifications timeout') return approval.linkLost;
  return staleGattErrors.has(message) || lostLinkErrors.has(message);
}

class SetupTransport extends LampTransport {
  initialState = null;

  async refresh(expectedId, _retryCatalog, guard) {
    this.initialState = await this.readLight(expectedId, guard);
  }

  async readLight(expectedId, guard) {
    if (!canonical.test(expectedId || '') || this.identity !== expectedId) throw Error('The Bluetooth lamp identity did not match.');
    const reply = await this.request('/api/revision', undefined, undefined, undefined, guard);
    guard?.();
    const state = revisionSnapshot(reply, expectedId);
    if (state.syncRole === 0) return lightWithGroup(state);
    let sync;
    try { sync = readJson(await this.request('/api/sync/status', undefined, undefined, undefined, guard)); }
    catch { guard?.(); }
    guard?.();
    return lightWithGroup(state, sync);
  }
}

export class LampDeviceSetup {
  #inventory;
  #bluetooth;
  #http;
  #credential;
  #selected = null;
  #latestState = null;
  #wifi = null;
  #uncertain = new Set();
  #groupAccess = new Map();
  #tail = Promise.resolve();
  #approval = null;

  constructor({ ble, http, inventory, credential }) {
    this.#inventory = inventory;
    this.#http = http;
    this.#credential = credential;
    this.#bluetooth = new SetupTransport(setupRadio(ble, () => this.#approval), {
      controlOnly: true,
      selectDevice: choice => choice,
      backgroundAllowed: () => false,
      timeout: 12000
    });
  }

  #run(action, signal) {
    const result = this.#tail.then(() => {
      signal?.throwIfAborted();
      return action();
    });
    this.#tail = result.catch(() => {});
    return result;
  }

  #result(device, state = this.#latestState, route = 'bluetooth', wifi = this.#wifi) {
    return Object.freeze({ device, state, route, wifi: wifi ? Object.freeze({ connected: wifi.connected, name: wifi.ssid }) : null });
  }

  #saved(id) {
    const device = this.#inventory.get(id);
    if (!device) throw Error('Choose a lamp from Devices first.');
    return device;
  }

  #guard(id, signal) {
    const epoch = this.#bluetooth.epoch;
    return () => {
      signal?.throwIfAborted();
      if (this.#bluetooth.identity !== id || this.#bluetooth.epoch !== epoch) throw Error('The lamp disconnected. Bring your phone closer and reconnect.');
    };
  }

  async #connect(device, expectedId, { signal, newAuthorization = false, nearby } = {}) {
    this.#selected = null;
    this.#latestState = null;
    this.#wifi = null;
    this.#bluetooth.initialState = null;
    this.#bluetooth.expectedDeviceIdentity = expectedId ?? null;
    const approval = nearby ? { ...nearby, deviceId: device.deviceId.toLowerCase(), signal } : null;
    this.#approval = approval;
    try {
      let choice;
      try {
        choice = await this.#bluetooth.connect({ ...device, newAuthorization, accessoryManaged: false, automaticReconnect: !newAuthorization }, true, { signal });
      } catch (error) {
        if (!canResumeNearby(error, approval, signal)) throw error;
        this.#approval = null;
        approval.onReconnecting?.();
        signal?.throwIfAborted();
        // Give Core Bluetooth a chance to clear the old ATT handles. Connect
        // only to the same retained peripheral, without another setup grant.
        await new Promise(resolve => setTimeout(resolve, 250));
        signal?.throwIfAborted();
        const firstIdentity = error.device?.lampId;
        this.#bluetooth.expectedDeviceIdentity = expectedId ?? (canonical.test(firstIdentity || '') ? firstIdentity : null);
        this.#bluetooth.initialState = null;
        choice = await this.#bluetooth.connect({ ...device, newAuthorization: false, accessoryManaged: false, automaticReconnect: true }, false, { signal });
      }
      const id = this.#bluetooth.identity;
      const guard = this.#guard(id, signal);
      guard();
      if (choice.deviceId.toLowerCase() !== device.deviceId.toLowerCase() || this.#bluetooth.initialState?.target !== id) {
        throw Error('The Bluetooth accessory did not match the selected lamp.');
      }
      const existing = this.#inventory.get(id);
      const modelName = cleanLabel(choice.name, 48) ?? 'CoolLamp';
      const verified = this.#inventory.saveVerified({
        ...existing, id, accessoryId: choice.deviceId, name: existing?.name ?? modelName, room: existing?.room ?? '',
        firmwareVersion: this.#bluetooth.control.firmware
      }, id);
      this.#latestState = this.#bluetooth.initialState;
      this.#selected = verified;
      if (this.#bluetooth.supportsWifiSetup) {
        const wifi = await this.#bluetooth.readWifiSetup().catch(() => null);
        guard();
        if (wifi) this.#rememberWifi(wifi, verified);
      }
      return this.#result(this.#selected);
    } catch (error) {
      await this.#bluetooth.disconnect();
      throw error;
    } finally {
      this.#approval = null;
    }
  }

  #rememberWifi(wifi, device) {
    if (wifi.deviceId !== device.id || this.#bluetooth.identity !== device.id) throw Error('The Wi-Fi reply belongs to a different lamp.');
    this.#wifi = wifi;
    const wifiAddress = wifi.connected ? localAddress(wifi.address) : wifi.ssid ? device.wifiAddress : null;
    if (device.wifiAddress !== wifiAddress || device.factoryWifiAccess !== wifi.usingDefaultPassword) {
      this.#selected = this.#inventory.saveVerified({ ...device, wifiAddress, factoryWifiAccess: wifi.usingDefaultPassword }, device.id);
    }
  }

  pair({ candidate, expectedId, signal } = {}) {
    return this.#run(() => {
      if (!bluetoothId.test(candidate?.deviceId || '') || !advertisedName.test(candidate?.name || '') ||
          (expectedId != null && !canonical.test(expectedId))) throw Error('Choose a nearby CoolLamp to set it up.');
      return this.#connect({ deviceId: candidate.deviceId, name: candidate.name }, expectedId, { signal, newAuthorization: true });
    }, signal);
  }

  pairNearby({ candidate, expectedId, signal, onBlink, onPairing, onReconnecting } = {}) {
    return this.#run(() => {
      if (!bluetoothId.test(candidate?.deviceId || '') || candidate?.name !== 'CoolLamp' ||
          (expectedId != null && !canonical.test(expectedId)) ||
          [onBlink, onPairing, onReconnecting].some(callback => callback !== undefined && typeof callback !== 'function')) {
        throw Error('Choose a nearby CoolLamp to set it up.');
      }
      return this.#connect({ deviceId: candidate.deviceId, name: candidate.name }, expectedId,
        { signal, newAuthorization: true, nearby: { onWaiting: onBlink, onPairing, onReconnecting } });
    }, signal);
  }

  async #ensureBluetooth(device, signal) {
    if (!device.accessoryId) throw Error('Bring this lamp online on Wi-Fi and try again.');
    if (this.#selected?.id === device.id && this.#bluetooth.identity === device.id) return this.#selected;
    return (await this.#connect({ deviceId: device.accessoryId, name: device.name }, device.id, { signal })).device;
  }

  reconnect(id, { signal } = {}) {
    return this.#run(async () => {
      const device = await this.#ensureBluetooth(this.#saved(id), signal);
      this.#latestState = await this.#bluetooth.readLight(id, this.#guard(id, signal));
      this.#uncertain.delete(id);
      return this.#result(device);
    }, signal);
  }

  async #wifiPassword(device) {
    const saved = await this.#credential?.({ id: device.id });
    return saved?.value || (device.factoryWifiAccess ? factoryPassword : null);
  }

  async #httpCall(device, path, signal, { timeout = 1200, form, token, beforeWrite, password } = {}) {
    const address = device.wifiAddress;
    if (!this.#http || !address) throw Error('Wi-Fi is unavailable for this lamp.');
    const access = password ?? await this.#wifiPassword(device);
    signal?.throwIfAborted();
    if (!access) throw needsLampPassword(address);
    const headers = { Authorization: `Basic ${btoa(unescape(encodeURIComponent('lamp:' + access)))}` };
    const request = { url: address + path, method: 'GET', responseType: 'text', disableRedirects: true,
      connectTimeout: timeout, readTimeout: timeout, headers };
    if (form !== undefined) {
      if (!this.#validLampToken(token)) throw Error('The lamp’s access session expired. Check its status again.');
      headers['X-Lamp-Token'] = token;
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      request.method = 'POST';
      request.data = new URLSearchParams(form).toString();
    }
    let timer;
    beforeWrite?.();
    const reply = await Promise.race([
      this.#http.request(request),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(
        Error('The lamp did not answer over Wi-Fi.'), { requestDeadline: true })), timeout); })
    ]).finally(() => clearTimeout(timer));
    signal?.throwIfAborted();
    if (reply.status !== 200) {
      if (reply.status === 401) throw Object.assign(needsLampPassword(address), { confirmed: true, status: 401 });
      const message = form && typeof reply.data === 'string' ? reply.data : 'The lamp did not answer over Wi-Fi.';
      throw Object.assign(Error(message), { confirmed: true, status: reply.status });
    }
    return reply.data;
  }

  #validLampToken(token) {
    return typeof token === 'string' && /^[a-z0-9-]{8,128}$/i.test(token);
  }

  #httpRead(device, path, signal, timeout = 1200, password) {
    return this.#httpCall(device, path, signal, { timeout, password });
  }

  #rememberGroupAccess(device, state, token) {
    const { group } = state;
    this.#groupAccess.delete(device.id);
    if (state.target !== device.id || group.role !== 2 || !group.leader || !group.incarnation ||
        ![2, 3].includes(group.version) || !this.#validLampToken(token)) return;
    if (this.#groupAccess.size === 128) this.#groupAccess.delete(this.#groupAccess.keys().next().value);
    // Runtime-only token. A fresh revision and token-protected sync page must
    // still prove the same origin, device, boot and membership before use.
    this.#groupAccess.set(device.id, { target: state.target, origin: device.wifiAddress, bootSession: state.bootSession, group, token });
  }

  async #wifiState(device, signal, password) {
    const state = revisionSnapshot(await this.#httpRead(device, '/api/revision', signal, 1200, password), device.id);
    if (state.syncRole === 0) {
      this.#groupAccess.delete(device.id);
      return lightWithGroup(state);
    }
    let raw;
    try { raw = readJson(await this.#httpRead(device, '/api/state/current', signal, 3000, password)); }
    catch (error) {
      signal?.throwIfAborted();
      if (error.needsPassword) throw error;
      return lightWithGroup(state);
    }
    if (raw?.deviceId !== device.id) throw Error('The lamp’s Wi-Fi identity did not match.');
    const light = lightWithGroup(state, raw.sync);
    this.#rememberGroupAccess(device, light, raw.token);
    return light;
  }

  rememberLan({ id, name, room = '', address } = {}, { signal, password } = {}) {
    return this.#run(async () => {
      const wifiAddress = localAddress(address);
      const roomName = cleanLabel(room, 48, true);
      if (!canonical.test(id || '') || !cleanLabel(name, 48) || roomName === null || !wifiAddress) throw Error('Choose a known lamp on your Wi-Fi network.');
      if (this.#inventory.wasForgotten(id)) throw Error('This lamp was removed from this app. Add it again using Bluetooth.');
      const current = this.#inventory.get(id);
      if (password !== undefined && (!this.#credential || typeof password !== 'string' || password.length === 0 ||
          new TextEncoder().encode(password).length > 63)) throw Error('Enter a valid lamp access password.');
      const candidate = { id, wifiAddress, factoryWifiAccess: password === undefined ? current?.factoryWifiAccess ?? true : password === factoryPassword };
      const access = password ?? await this.#wifiPassword(candidate);
      if (!access) throw needsLampPassword(wifiAddress);
      const descriptor = lampDescriptor(await this.#httpRead(candidate, '/api/descriptor', signal, 3000, access), id);
      const state = await this.#wifiState(candidate, signal, access);
      signal?.throwIfAborted();
      if (password !== undefined) await this.#credential({ id, value: password });
      const device = this.#inventory.saveVerified({ accessoryId: null, setupComplete: true, name, ...current, ...candidate, room: current?.room || roomName,
        style: descriptor.model.artworkFamily, firmwareVersion: descriptor.firmwareVersion }, state.target);
      this.#uncertain.delete(id);
      return this.#result(device, state, 'wifi', null);
    }, signal);
  }

  read(id, { signal } = {}) {
    return this.#run(async () => {
      const device = this.#saved(id);
      let wifiError;
      try {
        const state = await this.#wifiState(device, signal);
        this.#uncertain.delete(id);
        return this.#result(device, state, 'wifi', null);
      } catch (error) {
        signal?.throwIfAborted();
        if (!device.accessoryId) throw error;
        wifiError = error;
      }
      const active = await this.#ensureBluetooth(device, signal).catch(error => { throw wifiError.needsPassword ? wifiError : error; });
      this.#latestState = await this.#bluetooth.readLight(id, this.#guard(id, signal));
      this.#uncertain.delete(id);
      return this.#result(active);
    }, signal);
  }

  scanWifi({ id = this.#selected?.id, signal, onProgress = () => {} } = {}) {
    return this.#run(async () => {
      const device = await this.#ensureBluetooth(this.#saved(id), signal);
      const guard = this.#guard(device.id, signal);
      guard();
      const networks = await this.#bluetooth.scanWifi({ signal, onProgress: status => { guard(); onProgress(status.phase); } });
      guard();
      return networks.map(({ ssid, rssi, open }) => ({ ssid, rssi, open }));
    }, signal);
  }

  configureWifi({ id = this.#selected?.id, ssid, password, open = false, signal, onProgress = () => {} }) {
    return this.#run(async () => {
      const device = await this.#ensureBluetooth(this.#saved(id), signal);
      const guard = this.#guard(device.id, signal);
      guard();
      const wifi = await this.#bluetooth.configureWifi(ssid, password, open, { signal,
        onProgress: status => { guard(); onProgress(status.phase); } });
      guard();
      this.#rememberWifi(wifi, device);
      return this.#result(this.#selected);
    }, signal);
  }

  finish({ id = this.#selected?.id, name, room = '', signal }) {
    return this.#run(async () => {
      const chosenName = cleanLabel(name, 48);
      const chosenRoom = cleanLabel(room, 48, true);
      if (!chosenName || chosenRoom === null) throw Error('Enter a lamp name and use no more than 48 bytes for each name.');
      const device = await this.#ensureBluetooth(this.#saved(id), signal);
      const guard = this.#guard(device.id, signal);
      let style = device.style;
      // Physical model metadata is optional for setup. This endpoint is
      // read-only and confirmed on current preview firmware.
      try {
        const descriptor = lampDescriptor(await this.#bluetooth.request('/api/descriptor', undefined, undefined, undefined, guard), device.id);
        style = descriptor.model.artworkFamily;
      } catch { guard(); }
      if (device.name !== chosenName) {
        await this.#bluetooth.request('/api/name', { name: chosenName, contract: 1 }, undefined, guard);
        guard();
      }
      this.#selected = this.#inventory.saveVerified({ ...device, name: chosenName, room: chosenRoom, style, setupComplete: true }, device.id);
      return this.#result(this.#selected);
    }, signal);
  }

  async #catalog(device, signal) {
    let raw;
    try {
      const before = revisionSnapshot(await this.#httpRead(device, '/api/revision', signal), device.id);
      raw = await this.#httpRead(device, '/api/effects', signal, 3000);
      const after = revisionSnapshot(await this.#httpRead(device, '/api/revision', signal), device.id);
      if (before.bootSession !== after.bootSession) throw Error('The lamp restarted while reading its effects.');
    } catch {
      signal?.throwIfAborted();
      await this.#ensureBluetooth(device, signal);
      raw = await this.#bluetooth.request('/api/effects', undefined, undefined, undefined, this.#guard(device.id, signal));
    }
    signal?.throwIfAborted();
    const entries = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return selectableCatalog(validateCatalog(entries, entries?.length));
  }

  effects(id, { signal } = {}) {
    return this.#run(() => this.#catalog(this.#saved(id), signal), signal);
  }

  async #withControl(device, signal, operation) {
    const guard = () => { signal?.throwIfAborted(); };
    let wifi;
    let wifiError;
    try {
      if (device.wifiAddress && this.#http) {
        wifi = new WifiTransport(this.#http, {}, { backgroundAllowed: () => false });
        let password;
        try {
          password = await this.#wifiPassword(device);
          if (!password) throw needsLampPassword(device.wifiAddress);
          await wifi.connect(device.wifiAddress, password, device.id, { guard, currentStateRead: true, timeoutMs: 4500 });
        }
        catch (error) {
          guard();
          wifiError = error.needsPassword ? needsLampPassword(device.wifiAddress) : error;
          if (!device.accessoryId) throw wifiError;
        }
        if (wifi.identity === device.id) {
          return await operation({ device, route: 'wifi', guard, read: () => this.#wifiState(device, signal, password),
            request: (path, data, beforeWrite) => wifi.request(path, data, undefined, beforeWrite, guard) });
        }
      }
      const active = await this.#ensureBluetooth(device, signal).catch(error => { throw wifiError?.needsPassword ? wifiError : error; });
      const check = this.#guard(active.id, signal);
      return await operation({ device: active, route: 'bluetooth', guard: check, read: () => this.#bluetooth.readLight(active.id, check),
        request: (path, data, beforeWrite) => this.#bluetooth.request(path, data, undefined, beforeWrite, check) });
    } finally { await wifi?.disconnect(); }
  }

  #controlResult(link, state) {
    if (link.route === 'bluetooth') this.#latestState = state;
    return this.#result(link.device, state, link.route, link.route === 'bluetooth' ? this.#wifi : null);
  }

  async #change(device, patch, signal) {
    if (this.#uncertain.has(device.id)) throw Error('Check the lamp’s current state before trying another change.');
    let submitted = false;
    try {
      return await this.#withControl(device, signal, async link => {
        // Both routes use the same compare-and-set receipt endpoint. Legacy
        // direct BLE effect/power operations can silently pause a follower.
        const markSubmitted = () => { link.guard(); submitted = true; };
        const session = new LampExperienceSession({ request: (path, data) =>
          link.request(path, data, path === '/api/state/patch' ? markSubmitted : null)
        }, device.id);
        await session.negotiate();
        const before = await link.read();
        if (!before.group.canControl) throw Error('Open the group to change this lamp, or choose Use separately.');
        const result = await session.patch(session.draft(before, patch));
        link.guard();
        if (result.outcome !== 'executed') {
          if (result.outcome === 'rejected') submitted = false;
          throw Error('The lamp could not confirm the change. Check its state before trying again.');
        }
        const state = await link.read();
        if (!state.group.canControl || !confirmsChange(state, patch)) throw Error('The lamp could not confirm the change.');
        return this.#controlResult(link, state);
      });
    } catch (error) {
      if (submitted && (error.confirmed !== true || error.uncertain === true)) {
        this.#uncertain.add(device.id);
        throw Object.assign(Error('The lamp may have applied the change. Check its current state before trying again.'), { uncertain: true, cause: error });
      }
      throw error;
    }
  }

  async #wifiGroupLink(device, signal, checkOnly) {
    const password = await this.#wifiPassword(device);
    if (!password) throw needsLampPassword(device.wifiAddress);
    const revision = async (timeout = groupStatusMs) => {
      const state = readJson(await this.#httpRead(device, '/api/revision', signal, timeout, password));
      if (typeof state?.target === 'string' && state.target !== device.id) {
        this.#groupAccess.delete(device.id);
        throw Object.assign(Error('The lamp’s Wi-Fi identity changed.'), { groupIdentityChanged: true });
      }
      return revisionSnapshot(state, device.id);
    };
    const page = async (token, timeout = groupStatusMs) => readJson(await this.#httpCall(device, '/api/sync/page', signal,
      { timeout, form: { cursor: 0 }, token, password }));
    const cached = this.#groupAccess.get(device.id);
    let before;
    let token;
    let fastPreflight = false;
    if (cached?.target === device.id && cached.origin === device.wifiAddress) {
      const fresh = await revision();
      if (fresh.bootSession === cached.bootSession && fresh.syncRole === cached.group.role) {
        try {
          before = lightWithGroup(fresh, await page(cached.token));
          token = cached.token;
          fastPreflight = true;
        } catch (error) {
          signal?.throwIfAborted();
          // 403 invalidates just the cached access proof. Starting a new
          // read-only preflight cannot replay a command: none was sent yet.
          if (!error.confirmed || error.status !== 403) throw error;
        }
      }
    }
    if (!before) {
      this.#groupAccess.delete(device.id);
      // One authenticated full settings read is necessary only to obtain a
      // fresh boot-issued token. There is no catalog negotiation here.
      const raw = readJson(await this.#httpRead(device, '/api/state/current', signal, groupAdmissionMs, password));
      if (raw?.deviceId !== device.id || !this.#validLampToken(raw.token)) throw Error('Could not verify this lamp’s Wi-Fi session.');
      before = lightWithGroup(await revision(), raw.sync);
      token = raw.token;
    }
    if (!checkOnly && cached && !sameSavedGroup(cached.group, before.group)) {
      this.#groupAccess.delete(device.id);
      throw Object.assign(Error('The lamp’s saved group changed. Check its status before trying again.'), { groupIdentityChanged: true });
    }
    this.#rememberGroupAccess(device, before, token);
    return { device, route: 'wifi', before, fastPreflight,
      set: (form, beforeWrite) => this.#httpCall(device, '/api/sync', signal, { timeout: groupRequestMs, form, token, beforeWrite, password }),
      read: async deadline => {
        const remaining = () => {
          const budget = Math.floor(deadline - performance.now());
          if (budget < 1) throw Error('The lamp did not confirm its group status in time.');
          return Math.min(budget, groupStatusMs);
        };
        const sync = await page(token, remaining());
        return lightWithGroup(await revision(remaining()), sync);
      } };
  }

  async #groupLink(device, signal, checkOnly = false) {
    let wifiError;
    if (device.wifiAddress && this.#http) {
      try { return await this.#wifiGroupLink(device, signal, checkOnly); }
      catch (error) {
        signal?.throwIfAborted();
        if (!device.accessoryId || error.groupIdentityChanged) throw error;
        wifiError = error;
      }
    }
    const active = await this.#ensureBluetooth(device, signal).catch(error => { throw wifiError?.needsPassword ? wifiError : error; });
    const guard = this.#guard(active.id, signal);
    const read = () => this.#bluetooth.readLight(active.id, guard);
    return { device: active, route: 'bluetooth', before: await read(), read,
      set: (form, beforeWrite) => this.#bluetooth.request('/api/sync', form, undefined, beforeWrite, guard) };
  }

  #groupResult(link, state, action, outcome, delivery) {
    return Object.freeze({ ...this.#controlResult(link, state), groupChange: Object.freeze({ action, outcome, delivery }) });
  }

  async #readGroupChange(link, pause, action, delivery, cause, signal) {
    const deadline = performance.now() + groupReadbackMs;
    let observed = null;
    let identityChanged = false;
    // Only the side-effect-free status request is retried. A failed response
    // does not authorize repeating the group command or moving to Bluetooth.
    for (const delay of link.route === 'wifi' ? [0, 250] : [0]) {
      if (performance.now() + delay >= deadline || signal?.aborted) break;
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (signal?.aborted) break;
      let fresh;
      try { fresh = await link.read(deadline); }
      catch (error) {
        cause ??= error;
        if (error.groupIdentityChanged) { identityChanged = true; break; }
        continue;
      }
      if (link.before.bootSession !== fresh.bootSession || !sameSavedGroup(link.before.group, fresh.group)) {
        identityChanged = true;
        break;
      }
      const { group } = fresh;
      if (typeof group.paused !== 'boolean' || typeof group.active !== 'boolean' || (group.paused && group.active)) continue;
      const outcome = groupOutcome(group, pause);
      if (outcome) return this.#groupResult(link, fresh, action, outcome, delivery);
      observed = fresh;
    }
    if (!signal?.aborted && !identityChanged && observed) return this.#groupResult(link, observed, action, 'unchanged', delivery);
    this.#uncertain.add(link.device.id);
    signal?.throwIfAborted();
    if (!identityChanged && delivery.kind === 'ack') return this.#groupResult(link, link.before, action, 'accepted', delivery);
    throw Object.assign(Error('Check whether the lamp is following its group before trying again.'), {
      uncertain: true, cause, groupChange: Object.freeze({ action, outcome: 'uncertain', delivery }) });
  }

  #setFollowing(id, pause, { signal, expectedLeader } = {}) {
    return this.#run(async () => {
      if (this.#uncertain.has(id)) throw Error('Check the lamp’s current state before trying another change.');
      const link = await this.#groupLink(this.#saved(id), signal);
      const { group } = link.before;
      if (group.role !== 2 || ![2, 3].includes(group.version) || !group.leader || !group.incarnation ||
          group.active !== false || group.paused !== !pause || (expectedLeader != null && group.leader !== expectedLeader)) {
        throw Error('Check this lamp’s group before changing how it joins.');
      }

      const action = pause ? 'pause' : 'resume';
      let startedAt;
      let acknowledged = false;
      let failure;
      try {
        await link.set({ action, expectedIncarnation: group.incarnation }, () => {
          signal?.throwIfAborted();
          startedAt ??= performance.now();
        });
        acknowledged = true;
      } catch (error) {
        if (startedAt === undefined) throw error;
        failure = error;
      }
      const delivery = groupDelivery(acknowledged, failure, startedAt, link);
      if (failure?.confirmed && [400, 401, 403, 404, 409].includes(failure.status)) {
        if (failure.status === 403) this.#groupAccess.delete(id);
        throw Object.assign(failure, { groupChange: Object.freeze({ action, outcome: 'rejected', delivery }) });
      }
      return this.#readGroupChange(link, pause, action, delivery, failure, signal);
    }, signal);
  }

  checkFollowing(id, { signal, expectedLeader } = {}) {
    return this.#run(async () => {
      const link = await this.#groupLink(this.#saved(id), signal, true);
      const { group } = link.before;
      if (group.role !== 2 || !group.leader || !group.incarnation || typeof group.active !== 'boolean' ||
          typeof group.paused !== 'boolean' || (expectedLeader != null && group.leader !== expectedLeader)) {
        throw Error('Could not confirm this lamp’s saved group.');
      }
      this.#uncertain.delete(id);
      return this.#controlResult(link, link.before);
    }, signal);
  }

  pauseFollowing(id, options) {
    return this.#setFollowing(id, true, options);
  }

  resumeFollowing(id, options) {
    return this.#setFollowing(id, false, options);
  }

  setPower(id, on, { signal } = {}) {
    return this.#run(() => {
      if (typeof on !== 'boolean') throw Error('Choose On or Off.');
      return this.#change(this.#saved(id), { power: Number(on) }, signal);
    }, signal);
  }

  setBrightness(id, level, { signal } = {}) {
    return this.#run(() => {
      if (!Number.isInteger(level) || level < 1 || level > 255) throw Error('Choose a brightness from 1 to 255.');
      return this.#change(this.#saved(id), { brightness: level }, signal);
    }, signal);
  }

  selectEffect(id, mode, { signal } = {}) {
    return this.#run(async () => {
      const device = this.#saved(id);
      const catalog = await this.#catalog(device, signal);
      if (!catalog.some(effect => effect.id === mode)) throw Error('That effect is unavailable on this lamp.');
      return this.#change(device, { mode }, signal);
    }, signal);
  }

  async #closeBluetooth() {
    await this.#bluetooth.disconnect();
    this.#selected = null;
    this.#latestState = null;
    this.#wifi = null;
  }

  forget(id, { signal } = {}) {
    return this.#run(async () => {
      const device = this.#saved(id);
      if (this.#selected?.id === id || this.#bluetooth.identity === id) await this.#closeBluetooth();
      signal?.throwIfAborted();
      await this.#credential?.({ id, value: '' });
      this.#inventory.forget(device.id);
      this.#uncertain.delete(id);
      this.#groupAccess.delete(id);
      return device;
    }, signal);
  }

  disconnect() {
    return this.#run(() => this.#closeBluetooth());
  }
}
