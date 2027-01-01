import { CATALOG, effectAvailable, selectableCatalog, validateCatalog } from '../../mobile/src/catalog.js';
import { isConfirmedPreexecutionRefusal, lampDescriptor, LampExperienceSession, revisionSnapshot } from '../../mobile/src/experience-contracts.js';
import { lampAddress, validFirmwareVersion } from '../../mobile/src/lamps.js';
import { SERVICE, STATE } from '../../mobile/src/protocol.js';
import { LampTransport } from '../../mobile/src/transport.js';
import { decodeWifiSetup, WIFI_SETUP, wifiCredentials, wifiSetupMessage } from '../../mobile/src/wifi-setup.js';
import { WifiTransport } from '../../mobile/src/wifi.js';
import { confirmNearbyLamp } from './nearby-discovery.js';
import { supportsSeparatePlayback } from './playback-controls.js';
import { lampPreviewFromState, lampPreviewScene } from './lamp-preview-state.js';

const inventoryKey = 'coollamp.preview.devices.v1';
const canonical = /^[0-9a-f]{12}$/;
const incarnationId = /^(?!0+$)[0-9a-f]{32}$/;
const bluetoothId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const advertisedName = /^CoolLamp(?:-[0-9a-f]{6})?$/i;
const bluetoothIdentity = '7b610006-6e2b-4f3d-9a71-28e45c001001';
const styleKey = /^[0-9a-z-]{1,32}$/;
const factoryPassword = 'coollamp';
const catalogReadMs = 8000;
const controlRevisionMs = 4500;
const controlConnectMs = 13000;
const pairingReadMs = 25000;
const groupAdmissionMs = 5000;
const groupRequestMs = 6750;
const groupStatusMs = 1600;
const groupReadbackMs = 3500;
const wifiJoinReadbackMs = 40000;
const wifiScanning = 1;
const wifiScanned = 2;
const wifiJoining = 3;
const wifiFailed = 5;
const staleGattErrors = new Set([
  'characteristic not found', 'attribute not found', 'service not found',
  'characteristic invalidated', 'characteristic is no longer valid'
]);
const lostLinkErrors = new Set([
  'connection lost', 'connection was lost', 'the connection was lost', 'not connected to device',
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

function wifiNetworkName(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') &&
    new TextEncoder().encode(value).length <= 32;
}

function deviceRecord(value) {
  if (!canonical.test(value?.id || '')) return null;
  const name = cleanLabel(value.name, 48);
  const room = cleanLabel(value.room, 48, true);
  const wifiAddress = localAddress(value.wifiAddress);
  const hasAccessory = bluetoothId.test(value.accessoryId || '');
  const lanOnly = value.accessoryId === null && value.setupComplete === true && wifiAddress;
  if (!name || room === null || (!hasAccessory && !lanOnly)) return null;
  const change = value.wifiChange;
  const wifiChange = hasAccessory && wifiNetworkName(change?.previousNetwork) && wifiNetworkName(change?.targetNetwork) &&
    change.previousNetwork !== change.targetNetwork && Number.isSafeInteger(change.attemptedAt) && change.attemptedAt >= 0
    ? Object.freeze({ previousNetwork: change.previousNetwork, targetNetwork: change.targetNetwork, attemptedAt: change.attemptedAt }) : null;
  return Object.freeze({
    kind: 'lamp', id: value.id, accessoryId: hasAccessory ? value.accessoryId.toLowerCase() : null, name, room,
    style: styleKey.test(value.style || '') ? value.style : 'generic',
    firmwareVersion: validFirmwareVersion(value.firmwareVersion),
    setupComplete: value.setupComplete === true,
    wifiAddress, factoryWifiAccess: value.factoryWifiAccess === true,
    ...(value.wifiConfigured === true ? { wifiConfigured: true } : {}),
    ...(value.verifyWifiRoute === true ? { verifyWifiRoute: true } : {}),
    ...(wifiChange ? { wifiChange } : {}),
    ...(hasAccessory && value.accessoryManaged === true ? { accessoryManaged: true } : {})
  });
}

function confirmsChange(state, patch) {
  return Object.entries(patch).every(([field, value]) => (field === 'power' ? Number(state.power) : state[field]) === value);
}

function readJson(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function abortableRead(request, signal) {
  if (!signal) return request;
  let cancel;
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
  return Promise.race([request, aborted]).finally(() => signal.removeEventListener('abort', cancel));
}

export function readEffectCatalog(value) {
  const entries = readJson(value);
  return selectableCatalog(validateCatalog(entries, entries?.length));
}

function needsLampPassword(address) {
  return Object.assign(Error('Enter this lamp’s access password to connect over Wi-Fi.'), {
    needsPassword: true, wifiAddress: address
  });
}

export function lightWithGroup(state, sync, raw) {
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
  const coordinatorSoloV1 = Boolean(role === 1 && verified && sync.coordinatorSoloV1 === true);
  const canPlaySeparately = role === 2 || coordinatorSoloV1 && incarnation !== null;
  const group = Object.freeze({
    role, active, paused, leader, incarnation, version: verified ? sync.version : null,
    ...(coordinatorSoloV1 && { coordinatorSoloV1 }),
    canControl: role === 0 || canPlaySeparately && active === false && paused === true && leader !== null
  });
  const previewState = raw?.mode === state.mode ? lampPreviewFromState(raw)?.state : undefined;
  return Object.freeze({ ...previewState, ...state, group, scenePreview: verified ? lampPreviewScene(sync) : null });
}

function sameSavedGroup(before, after) {
  return after.role === before.role && after.leader === before.leader && after.incarnation === before.incarnation &&
    after.version === before.version && after.coordinatorSoloV1 === before.coordinatorSoloV1;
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
  #listeners = new Set();

  constructor({ storage = globalThis.localStorage } = {}) {
    this.selectStorage(storage);
  }

  selectStorage(storage) {
    this.#storage = storage;
    this.#items.clear();
    this.#forgotten.clear();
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

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #save(next, forgotten) {
    if (this.#storage === null) throw Error('Select an owner Home before adding a lamp.');
    const dismissals = [...forgotten].map(forgottenId => ({ forgottenId }));
    this.#storage?.setItem(inventoryKey, JSON.stringify([...next.values(), ...dismissals]));
    this.#items = next;
    this.#forgotten = forgotten;
    for (const listener of this.#listeners) {
      try { listener(); } catch { /* A listener cannot change the outcome of a completed save. */ }
    }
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

function setupRadio(ble, pendingSetup) {
  async function connect(deviceId, onDisconnect, options) {
    const attempt = pendingSetup();
    if (!attempt) return ble.connect(deviceId, onDisconnect, options);
    if (deviceId.toLowerCase() !== attempt.deviceId) throw Error('The Bluetooth accessory did not match the selected lamp.');
    const { signal } = attempt;
    const connection = new AbortController();
    attempt.connection = connection;
    const cancel = () => connection.abort(signal.reason);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    attempt.disconnecting = false;
    attempt.linkLost = false;
    attempt.connectError = null;
    attempt.stateReadStarted = false;
    attempt.stateReadError = null;
    attempt.identityReadError = null;
    try {
      try {
        await ble.connect(deviceId, () => {
          if (attempt.connection !== connection) return;
          if (!attempt.disconnecting) attempt.linkLost = true;
          connection.abort(Error('The lamp disconnected before setup could be confirmed.'));
          onDisconnect();
        }, { ...options, skipDescriptorDiscovery: true });
      } catch (error) {
        attempt.connectError = error;
        throw error;
      }
      connection.signal.throwIfAborted();
      if (attempt.nearby && !attempt.approved) {
        await confirmNearbyLamp(ble, { deviceId, signal: connection.signal, onWaiting: attempt.nearby.onWaiting });
        attempt.approved = true;
        attempt.nearby.onPairing?.();
      }
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  function disconnect(deviceId) {
    const attempt = pendingSetup();
    if (attempt?.deviceId === deviceId.toLowerCase()) attempt.disconnecting = true;
    return ble.disconnect(deviceId);
  }

  async function read(deviceId, service, characteristic, options) {
    const attempt = pendingSetup();
    if (!attempt || attempt.deviceId !== deviceId.toLowerCase() || service !== SERVICE) {
      return ble.read(deviceId, service, characteristic, options);
    }
    const firstState = characteristic === STATE && !attempt.stateReadStarted;
    if (firstState) attempt.stateReadStarted = true;
    try {
      // This protected read can include the time the user needs to respond
      // to the iPhone's pairing prompt. Keep later reads on their usual deadline.
      return await ble.read(deviceId, service, characteristic, firstState ? { ...options, timeout: pairingReadMs } : options);
    }
    catch (error) {
      // Setup requires protected identity even though the shared transport
      // treats this characteristic as optional for older firmware.
      if (characteristic === bluetoothIdentity) attempt.identityReadError = error;
      if (firstState) attempt.stateReadError = error;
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

function setupConnectionError(error, attempt) {
  if (attempt?.identityReadError &&
      /^(Could not verify this lamp’s Bluetooth identity|Bluetooth identity did not match this coordinator)/i.test(error.message)) {
    return attempt.identityReadError;
  }
  return error;
}

function pairingFailed(error) {
  return error && (['AbortError', 'NotAllowedError', 'SecurityError'].includes(error.name) ||
    error.code === 'PAIRING_KEYS_CHANGED' ||
    /peer removed pairing information|pairing (?:information|keys) .*?(?:removed|lost|changed)|permission|denied|authoriz|authenticat|encrypt|not permitted|\bcancel(?:led|ed) by/i.test(error.message ?? ''));
}

function canRetrySetupConnection(error, attempt, signal) {
  if (!attempt || signal?.aborted || pairingFailed(error) || pairingFailed(attempt.identityReadError) ||
      /cancel/i.test(attempt.identityReadError?.message ?? '')) return false;
  const fault = setupConnectionError(error, attempt);
  const message = fault.message?.toLowerCase().replace(/\.$/, '');
  // A native connect timeout happens before protected reads or a knob grant.
  // Retry the original selection and keep any unfulfilled approval required.
  if (error === attempt.connectError && message === 'connection timeout') return true;
  if (attempt.nearby && !attempt.approved) return false;
  // The picker or the lamp's manual pairing window already selected this
  // peripheral. A timed-out first encrypted read can be repeated on a fresh
  // connection, but still has to pass the same security and identity checks.
  if (!attempt.nearby && fault === attempt.stateReadError &&
      (message === 'read timeout' || lostLinkErrors.has(message) || staleGattErrors.has(message))) return true;
  if (error.cancelled && error.message === 'Connection changed or cancelled.') return attempt.linkLost;
  if (error.initialStateRead && error.code === 'INVALID_STATE_PACKET') return attempt.approved || attempt.accessoryManaged;
  // Identity is read only after valid encrypted state. A failed identity
  // read therefore also proves that the link progressed beyond initial pairing.
  const protectedStateRead = canonical.test(error.device?.lampId ?? '') || Boolean(attempt.identityReadError);
  if (!attempt.approved && !protectedStateRead) return false;
  if (message === 'read timeout' || message === 'set notifications timeout') return attempt.linkLost || protectedStateRead;
  return staleGattErrors.has(message) || lostLinkErrors.has(message);
}

class SetupTransport extends LampTransport {
  initialState = null;
  #entryCatalog;

  async refresh(expectedId, _retryCatalog, guard, { retryBusyControlRead = false } = {}) {
    for (const retryDelay of [200, 500, null]) {
      try {
        this.initialState = await this.readLight(expectedId, guard);
        return;
      } catch (error) {
        guard();
        if (!retryBusyControlRead || retryDelay === null || error?.status !== 503 || error.confirmed !== true) throw error;
        // A verified peripheral can briefly refuse a status read while busy.
        // Retry that read on the same link, before any settings can be sent.
        await new Promise(resolve => setTimeout(resolve, retryDelay));
        guard();
      }
    }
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

  async #effectEntryCount(guard) {
    guard();
    if (this.#entryCatalog?.epoch !== this.epoch) {
      // The default state packet can report only legacy slots.
      const { effectCount } = await this.command('enableEffects', 3, null, null, guard);
      guard();
      this.#entryCatalog = { epoch: this.epoch, effectCount };
    }
    return this.#entryCatalog.effectCount;
  }

  async checkEffect(mode, guard) {
    if (!(this.state?.capabilities & 32)) return effectAvailable(await this.readEffects(guard), mode);
    const count = await this.#effectEntryCount(guard);
    if (mode < 1 || mode > count) return false;
    const selected = await this.command('catalogEntry', mode, CATALOG, null, guard);
    guard();
    if (selected?.id !== mode || Object.hasOwn(selected, 'available') && typeof selected.available !== 'boolean') {
      throw Error('Invalid lamp effect availability.');
    }
    return selected.available !== false;
  }

  async readEffects(guard) {
    let failure;
    for (let attempt = 0; attempt < 2; attempt++) {
      guard();
      try {
        const raw = await this.request('/api/effects', undefined, undefined, undefined, guard);
        guard();
        return readEffectCatalog(raw);
      } catch (error) {
        guard();
        failure = error;
        if (error.status === 401 || error.status === 403) throw error;
        if (error.status !== 503 || attempt) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    if (!(this.state?.capabilities & 32)) throw failure;
    // Firmware can return one protected catalog entry without allocating the whole list.
    const effectCount = await this.#effectEntryCount(guard);
    const entry = id => this.command('catalogEntry', id, CATALOG, null, guard);
    const entries = [];
    for (let id = 1; id <= effectCount; id++) entries.push(await entry(id));
    guard();
    return selectableCatalog(validateCatalog(entries, effectCount));
  }

  scanWifiSafely({ guard, signal, onProgress }) {
    return this.wifiJob(async epoch => {
      const read = async (operation, value) => {
        guard();
        const wifi = await this.wifiRequest(operation, value);
        guard();
        return wifi;
      };
      // Firmware bounds its own scan. Don't send a cancel that could stop
      // another controller's Wi-Fi operation after a busy response.
      let status = await read('wifiControl', 1);
      onProgress(status.phase);
      const scanId = status.scanId;
      const started = Date.now();
      while (status.phase === wifiScanning && Date.now() - started < 30000) {
        await this.waitWifi(epoch, signal);
        status = await read('wifiControl', 0);
        if (scanId !== status.scanId) throw Error('The Wi-Fi scan changed. Find networks again.');
        onProgress(status.phase);
      }
      if (status.phase !== wifiScanned) throw Error(wifiSetupMessage({ phase: wifiFailed, error: 1 }));
      const networks = [];
      for (let index = 0; index < status.count; index++) {
        const network = await read('wifiNetwork', index);
        if (network.scanId !== scanId || network.index !== index) throw Error('The Wi-Fi scan changed. Find networks again.');
        networks.push(network);
      }
      return networks;
    });
  }

  async #pollWifiJoin(wifi, epoch, { guard, signal, onProgress = () => {} }) {
    guard();
    onProgress(wifi.phase);
    const started = Date.now();
    while (wifi.phase === wifiJoining && Date.now() - started < wifiJoinReadbackMs) {
      await this.waitWifi(epoch, signal);
      guard();
      wifi = await this.readWifiSetup();
      guard();
      onProgress(wifi.phase);
    }
    return wifi;
  }

  resumeWifiJoin(options) {
    return this.wifiJob(async epoch => {
      options.guard();
      return this.#pollWifiJoin(await this.readWifiSetup(), epoch, options);
    });
  }

  changeWifi(credentials, { guard, signal, onAttempt, onProgress }) {
    return this.wifiJob(async epoch => {
      guard();
      await this.command('wifiBegin', credentials);
      for (let offset = 0; offset < credentials.bytes.length; offset += 16) {
        guard();
        const bytes = credentials.bytes.slice(offset, offset + 16);
        try { await this.command('wifiChunk', { offset, bytes }); }
        finally { bytes.fill(0); }
      }
      guard();
      const wifi = decodeWifiSetup(await this.command('wifiCommit', 0, WIFI_SETUP, onAttempt, guard), this.identity);
      return this.#pollWifiJoin(wifi, epoch, { guard, signal, onProgress });
    });
  }
}

export class LampDeviceSetup {
  #inventory;
  #bluetooth;
  #http;
  #wifiAvailable;
  #wifiReadSignal;
  #credential;
  #authorization;
  #selected = null;
  #latestState = null;
  #wifi = null;
  #uncertain = new Set();
  #groupAccess = new Map();
  #effectAccess = null;
  #tail = Promise.resolve();
  #setupAttempt = null;

  constructor({ ble, http, inventory, credential, authorization, wifiAvailable = () => null, wifiReadSignal = () => undefined }) {
    this.#inventory = inventory;
    this.#http = http;
    this.#wifiAvailable = wifiAvailable;
    this.#wifiReadSignal = wifiReadSignal;
    this.#credential = credential;
    this.#authorization = authorization;
    this.#bluetooth = new SetupTransport(setupRadio(ble, () => this.#setupAttempt), {
      controlOnly: true,
      selectDevice: choice => choice,
      onRadioReady: () => authorization?.radioReady(),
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
    const joining = wifi?.phase === wifiJoining;
    return Object.freeze({ device, state, route, wifi: wifi ? Object.freeze({
      connected: wifi.connected && !joining, name: wifi.ssid, ...(joining ? { joining: true } : {})
    }) : null });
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

  #guardRestore(id, accessoryId, signal) {
    signal?.throwIfAborted();
    if (this.#inventory.wasForgotten(id)) throw Error('This lamp was removed from this app.');
    if (this.#inventory.get(id) || accessoryId && this.#inventory.items.some(row => row.accessoryId === accessoryId)) {
      throw Error('This lamp is already saved in Devices.');
    }
  }

  async #connect(device, expectedId, { signal, newAuthorization = false, nearby, legacy, verifyOnly = false,
    readWifiSetup = true, onReconnecting, restoreAuthorized = false } = {}) {
    if (newAuthorization && !device.accessoryManaged && await this.#authorization?.available()) {
      throw Error('Use the iPhone’s Find lamp picker to authorize this lamp.');
    }
    const selected = newAuthorization || !this.#authorization ? device :
      await this.#authorization.reconnect(device, signal, { requireAuthorized: restoreAuthorized });
    if (!bluetoothId.test(selected?.deviceId || '') || selected.deviceId.toLowerCase() !== device.deviceId.toLowerCase()) {
      throw Error('The authorized Bluetooth accessory did not match the saved lamp.');
    }
    if (restoreAuthorized && (selected.accessoryManaged !== true || selected.newAuthorization !== false)) {
      throw Error('This lamp is no longer authorized on this iPhone.');
    }
    signal?.throwIfAborted();
    this.#selected = null;
    this.#latestState = null;
    this.#wifi = null;
    this.#bluetooth.initialState = null;
    this.#bluetooth.expectedDeviceIdentity = expectedId ?? null;
    const attempt = newAuthorization ? { deviceId: selected.deviceId.toLowerCase(), signal, nearby,
      accessoryManaged: selected.accessoryManaged === true, approved: false } : null;
    this.#setupAttempt = attempt;
    try {
      let choice;
      const retryBusyControlRead = !newAuthorization && !verifyOnly && this.#inventory.get(expectedId)?.setupComplete === true;
      try {
        choice = await this.#bluetooth.connect({ ...selected, newAuthorization, automaticReconnect: !newAuthorization }, !attempt,
          { signal, skipDescriptorDiscovery: !readWifiSetup, retryBusyControlRead });
      } catch (error) {
        if (!canRetrySetupConnection(error, attempt, signal)) throw error;
        onReconnecting?.();
        signal?.throwIfAborted();
        // Give Core Bluetooth time to finish teardown. Reconnect to the
        // selected peripheral and retain the existing approval state.
        await new Promise(resolve => setTimeout(resolve, 250));
        signal?.throwIfAborted();
        const firstIdentity = error.device?.lampId;
        this.#bluetooth.expectedDeviceIdentity = expectedId ?? (canonical.test(firstIdentity || '') ? firstIdentity : null);
        this.#bluetooth.initialState = null;
        choice = await this.#bluetooth.connect({ ...selected, newAuthorization: false,
          automaticReconnect: !attempt.nearby || attempt.approved }, false, { signal });
      }
      const id = this.#bluetooth.identity;
      const guard = this.#guard(id, signal);
      guard();
      if (choice.deviceId.toLowerCase() !== device.deviceId.toLowerCase() || this.#bluetooth.initialState?.target !== id) {
        throw Error('The Bluetooth accessory did not match the selected lamp.');
      }
      if (verifyOnly) {
        await this.#closeBluetooth();
        return id;
      }
      if (restoreAuthorized) return await this.#saveRestoredBluetooth(id, choice, guard, signal);
      const existing = this.#inventory.get(id) ?? legacy;
      const modelName = cleanLabel(choice.name, 48) ?? 'CoolLamp';
      const verified = this.#inventory.saveVerified({
        ...existing, id, accessoryId: choice.deviceId, name: existing?.name ?? modelName, room: existing?.room ?? '',
        firmwareVersion: this.#bluetooth.control.firmware,
        accessoryManaged: choice.accessoryManaged === true
      }, id);
      this.#latestState = this.#bluetooth.initialState;
      this.#selected = verified;
      if (readWifiSetup && this.#bluetooth.supportsWifiSetup) {
        const wifi = await this.#bluetooth.readWifiSetup().catch(() => null);
        guard();
        if (wifi) this.#rememberWifi(wifi, verified);
      }
      return this.#result(this.#selected);
    } catch (error) {
      await this.#bluetooth.disconnect();
      if (attempt || restoreAuthorized) signal?.throwIfAborted();
      throw setupConnectionError(error, attempt);
    } finally {
      this.#setupAttempt = null;
    }
  }

  async #saveRestoredBluetooth(id, choice, guard, signal) {
    const accessoryId = choice.deviceId.toLowerCase();
    this.#guardRestore(id, accessoryId, signal);
    const raw = await this.#bluetooth.request('/api/state/current', undefined, undefined, undefined, guard).then(readJson).catch(() => null);
    guard();
    if (raw?.deviceId && raw.deviceId !== id) throw Error('The Bluetooth lamp identity did not match.');
    const wifi = this.#bluetooth.supportsWifiSetup ? await this.#bluetooth.readWifiSetup().catch(() => null) : null;
    guard();
    if (wifi && wifi.deviceId !== id) throw Error('The Wi-Fi reply belongs to a different lamp.');
    this.#guardRestore(id, accessoryId, signal);
    const name = (raw?.deviceId === id ? cleanLabel(raw.name, 48) : null) || cleanLabel(choice.name, 48) || 'CoolLamp';
    const device = this.#inventory.saveVerified({ id, accessoryId, accessoryManaged: true, name, room: '', setupComplete: true,
      style: raw?.deviceId === id ? raw.lampStyle?.model?.artworkFamily || raw.lampStyle?.family : undefined,
      wifiAddress: wifi?.connected && wifi.phase !== wifiJoining ? localAddress(wifi.address) : null,
      factoryWifiAccess: wifi?.usingDefaultPassword === true, firmwareVersion: this.#bluetooth.control.firmware }, id);
    guard();
    this.#selected = device;
    this.#latestState = this.#bluetooth.initialState;
    this.#wifi = wifi;
    this.#uncertain.delete(id);
    return this.#result(device);
  }

  #rememberWifi(wifi, device) {
    if (wifi.deviceId !== device.id || this.#bluetooth.identity !== device.id) throw Error('The Wi-Fi reply belongs to a different lamp.');
    this.#wifi = wifi;
    if (device.wifiChange || device.wifiConfigured || wifi.phase === wifiJoining) return;
    const wifiAddress = wifi.connected ? localAddress(wifi.address) : wifi.ssid ? device.wifiAddress : null;
    if (device.wifiAddress !== wifiAddress || device.factoryWifiAccess !== wifi.usingDefaultPassword) {
      this.#selected = this.#inventory.saveVerified({ ...device, wifiAddress, factoryWifiAccess: wifi.usingDefaultPassword }, device.id);
    }
  }

  pair({ candidate, expectedId, signal, onReconnecting } = {}) {
    return this.#run(() => {
      if (!bluetoothId.test(candidate?.deviceId || '') || !advertisedName.test(candidate?.name || '') ||
          (expectedId != null && !canonical.test(expectedId))) throw Error('Choose a nearby CoolLamp to set it up.');
      return this.#connect({ deviceId: candidate.deviceId, name: candidate.name }, expectedId, { signal, newAuthorization: true, onReconnecting });
    }, signal);
  }

  pairAuthorized({ expectedId, signal, onReconnecting } = {}) {
    return this.#run(async () => {
      if (expectedId != null && !canonical.test(expectedId)) throw Error('Choose a saved lamp to pair again.');
      const candidate = await this.#authorization?.choose(signal);
      signal?.throwIfAborted();
      if (!bluetoothId.test(candidate?.deviceId || '') || candidate.accessoryManaged !== true ||
          candidate.newAuthorization !== true) throw Error('The iPhone did not confirm the selected lamp.');
      return this.#connect(candidate, expectedId, { signal, newAuthorization: true, onReconnecting });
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
        { signal, newAuthorization: true, onReconnecting, nearby: { onWaiting: onBlink, onPairing } });
    }, signal);
  }

  #hasBluetoothConnection(id) {
    return this.#selected?.id === id && this.#bluetooth.identity === id;
  }

  async #ensureBluetooth(device, signal, { readWifiSetup = true } = {}) {
    if (!device.accessoryId) throw Error('Bring this lamp online on Wi-Fi and try again.');
    if (this.#hasBluetoothConnection(device.id)) return this.#selected;
    return (await this.#connect({
      deviceId: device.accessoryId, name: device.name, accessoryManaged: device.accessoryManaged
    }, device.id, { signal, readWifiSetup })).device;
  }

  reconnect(id, { signal } = {}) {
    return this.#run(async () => {
      const device = await this.#ensureBluetooth(this.#saved(id), signal);
      this.#latestState = await this.#bluetooth.readLight(id, this.#guard(id, signal));
      this.#uncertain.delete(id);
      return this.#result(device);
    }, signal);
  }

  restoreBluetooth(device, { signal } = {}) {
    return this.#run(() => {
      if (!this.#authorization || typeof device?.deviceId !== 'string' || !bluetoothId.test(device.deviceId)) {
        throw Error('Choose a lamp already authorized on this iPhone.');
      }
      const accessoryId = device.deviceId.toLowerCase();
      this.#guardRestore(null, accessoryId, signal);
      return this.#connect({ deviceId: accessoryId }, null, { signal, restoreAuthorized: true });
    }, signal);
  }

  async #wifiPassword(device) {
    const saved = await this.#credential?.({ id: device.id });
    return saved?.value || (device.factoryWifiAccess ? factoryPassword : null);
  }

  #wifiReadGuard(signal) {
    const path = this.#wifiReadSignal();
    return path && signal && path !== signal ? AbortSignal.any([path, signal]) : path ?? signal;
  }

  async #httpCall(device, path, signal, { timeout = 1200, form, token, beforeWrite, password } = {}) {
    const address = device.wifiAddress;
    if (!this.#http || !address || this.#wifiAvailable() === false) throw Error('Wi-Fi is unavailable for this lamp.');
    const active = form === undefined ? this.#wifiReadGuard(signal) : signal;
    const access = password ?? await this.#wifiPassword(device);
    active?.throwIfAborted();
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
    const pending = Promise.race([
      this.#http.request(request),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(
        Error('The lamp did not answer over Wi-Fi.'), { requestDeadline: true })), timeout); })
    ]);
    // A native GET can finish after its caller moves to another route.
    const reply = await abortableRead(pending, form === undefined ? active : undefined).catch(error => {
      signal?.throwIfAborted();
      if (form !== undefined || error?.requestDeadline) throw error;
      throw Object.assign(Error('The lamp did not answer over Wi-Fi.', { cause: error }), { wifiReadUnavailable: true });
    }).finally(() => clearTimeout(timer));
    active?.throwIfAborted();
    if (reply.url && reply.url !== request.url) throw Error('The lamp’s Wi-Fi address changed. Check its connection again.');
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
    if (state.target !== device.id || !supportsSeparatePlayback(group) || !group.leader || !group.incarnation ||
        ![2, 3].includes(group.version) || !this.#validLampToken(token)) return;
    if (this.#groupAccess.size === 128) this.#groupAccess.delete(this.#groupAccess.keys().next().value);
    // Runtime-only token. A fresh revision and token-protected sync page must
    // still prove the same origin, device, boot and membership before use.
    this.#groupAccess.set(device.id, { target: state.target, origin: device.wifiAddress, bootSession: state.bootSession, group, token });
  }

  async #wifiState(device, signal, password, onLampName) {
    const state = revisionSnapshot(await this.#httpRead(device, '/api/revision', signal, controlRevisionMs, password), device.id);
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
    const light = lightWithGroup(state, raw.sync, raw);
    onLampName?.(raw.name);
    this.#rememberGroupAccess(device, light, raw.token);
    return light;
  }

  rememberLan({ id, name, room = '', address } = {}, { signal, password, provisional = false, expectedGroup } = {}) {
    const group = expectedGroup === undefined ? null : { leader: expectedGroup?.leader, incarnation: expectedGroup?.incarnation };
    return this.#run(async () => {
      const wifiAddress = localAddress(address);
      const roomName = cleanLabel(room, 48, true);
      if (!canonical.test(id || '') || !cleanLabel(name, 48) || roomName === null || !wifiAddress) throw Error('Choose a known lamp on your Wi-Fi network.');
      if (this.#inventory.wasForgotten(id)) throw Error('This lamp was removed from this app. Add it again using Bluetooth.');
      const current = this.#inventory.get(id);
      if (group) {
        if (current) throw Error('This lamp is already saved in Devices.');
        if (provisional !== true || password !== undefined || typeof group.leader !== 'string' || !canonical.test(group.leader) ||
            group.leader === id || typeof group.incarnation !== 'string' || !incarnationId.test(group.incarnation)) {
          throw Error('Couldn’t verify the lamp in this group.');
        }
      }
      if (current?.wifiChange) throw Error('Check the last Wi-Fi change before connecting over Wi-Fi.');
      if (password !== undefined && (!this.#credential || typeof password !== 'string' || password.length === 0 ||
          new TextEncoder().encode(password).length > 63)) throw Error('Enter a valid lamp access password.');
      const candidate = {
        id, wifiAddress,
        factoryWifiAccess: password === undefined ? provisional || (current?.factoryWifiAccess ?? true) : password === factoryPassword
      };
      // A remembered address can now belong to someone else's device.
      const access = password ?? (provisional ? factoryPassword : await this.#wifiPassword(candidate));
      if (!access) throw needsLampPassword(wifiAddress);
      const descriptor = lampDescriptor(await this.#httpRead(candidate, '/api/descriptor', signal, 3000, access), id);
      let savedName = name;
      const state = await this.#wifiState(candidate, signal, access, group ? observedName => {
        savedName = cleanLabel(observedName, 48) || name;
      } : undefined);
      signal?.throwIfAborted();
      if (password !== undefined) await this.#credential({ id, value: password });
      signal?.throwIfAborted();
      if (group) {
        const membership = state.group;
        if (membership.role !== 2 || membership.version !== 3 || membership.leader !== group.leader || membership.incarnation !== group.incarnation) {
          throw Error('Couldn’t verify the lamp in this group.');
        }
        if (this.#inventory.get(id) || this.#inventory.wasForgotten(id)) throw Error('This lamp’s saved setup changed.');
      }
      const device = this.#inventory.saveVerified({ accessoryId: null, setupComplete: true, name: savedName, ...current, ...candidate, room: current?.room || roomName,
        style: descriptor.model.artworkFamily, firmwareVersion: descriptor.firmwareVersion, verifyWifiRoute: false }, state.target);
      this.#uncertain.delete(id);
      return this.#result(device, state, 'wifi', null);
    }, signal);
  }

  restoreVerifiedRoute(metadata, route, { signal, discovered = false } = {}) {
    return this.#run(async () => {
      const { id, name, room = '', style } = metadata ?? {};
      if (!canonical.test(id || '') || this.#inventory.wasForgotten(id)) throw Error('This lamp is not saved for recovery.');
      const current = this.#inventory.get(id);
      if (current?.setupComplete) return current;
      if (current) throw Error('Finish setting up this lamp first.');

      // A reconnect record is only a hint. Recovery cannot enroll an
      // accessory or use Bonjour to send a saved custom password elsewhere.
      const candidate = deviceRecord({ id, name, room, style, accessoryId: null, setupComplete: true,
        wifiAddress: route?.wifiAddress, factoryWifiAccess: route?.factoryWifiAccess === true });
      if (!candidate) throw Error('No saved Wi-Fi connection is available for this lamp.');
      const password = await this.#wifiPassword(candidate);
      signal?.throwIfAborted();
      if (!password || discovered && (!candidate.factoryWifiAccess || password !== factoryPassword)) {
        throw needsLampPassword(candidate.wifiAddress);
      }
      const descriptor = lampDescriptor(await this.#httpRead(candidate, '/api/descriptor', signal, 3000, password), id);
      const state = revisionSnapshot(await this.#httpRead(candidate, '/api/revision', signal, controlRevisionMs, password), id);
      signal?.throwIfAborted();
      if (this.#inventory.get(id) || this.#inventory.wasForgotten(id)) throw Error('This lamp’s saved setup changed.');
      return this.#inventory.saveVerified({ ...candidate, style: descriptor.model.artworkFamily,
        firmwareVersion: descriptor.firmwareVersion }, state.target);
    }, signal);
  }

  restoreWifi({ id, name, address } = {}, { signal } = {}) {
    return this.#run(async () => {
      const wifiAddress = localAddress(address);
      if (typeof id !== 'string' || !canonical.test(id) || !wifiAddress) throw Error('Choose a lamp found on this Wi-Fi network.');
      this.#guardRestore(id, null, signal);
      const candidate = { id, wifiAddress, factoryWifiAccess: true };
      // Discovery supplies an address hint. Saved passwords belong only to their previously verified routes.
      const descriptor = lampDescriptor(await this.#httpRead(candidate, '/api/descriptor', signal, 3000, factoryPassword), id);
      const raw = readJson(await this.#httpRead(candidate, '/api/state/current', signal, 3000, factoryPassword));
      if (raw?.deviceId !== id) throw Error('The lamp’s Wi-Fi identity did not match.');
      if ([1, 2].includes(raw.sync?.role) || [1, 2].includes(descriptor.state.syncRole)) {
        throw Object.assign(Error('This lamp belongs to a group. Open its group to recover it.'), { code: 'lamp-in-group' });
      }
      if (raw.sync?.role !== 0 || descriptor.state.syncRole !== 0) throw Error('Couldn’t verify the lamp’s current group status.');
      const state = lightWithGroup(descriptor.state, raw.sync, raw);
      this.#guardRestore(id, null, signal);
      const device = this.#inventory.saveVerified({ ...candidate, name: cleanLabel(raw.name, 48) || cleanLabel(name, 48) || 'CoolLamp',
        accessoryId: null, room: '', setupComplete: true, style: descriptor.model.artworkFamily,
        firmwareVersion: descriptor.firmwareVersion }, state.target);
      signal?.throwIfAborted();
      this.#uncertain.delete(id);
      return this.#result(device, state, 'wifi', null);
    }, signal);
  }

  verifyExisting(value, { signal } = {}) {
    return this.#run(async () => {
      const device = deviceRecord(value);
      if (!device?.setupComplete || this.#inventory.wasForgotten(device.id)) throw Error('Reconnect this lamp first.');
      if (device.accessoryId) {
        // A Wi-Fi response cannot verify the saved Bluetooth accessory.
        return this.#connect({deviceId: device.accessoryId, name: device.name, accessoryManaged: device.accessoryManaged},
          device.id, {signal, verifyOnly: true});
      }
      return (await this.#wifiState(device, signal)).target;
    }, signal);
  }

  canAdministerHousehold(id) {
    const device = this.#inventory.get(id);
    return Boolean(device?.accessoryId && device.setupComplete);
  }

  householdAdmin(id, fields, { signal } = {}) {
    return this.#run(async () => {
      const device = this.#saved(id);
      if (!device.accessoryId || !device.setupComplete) throw Error('Connect this lamp with Bluetooth on the owner phone first.');
      await this.#ensureBluetooth(device, signal);
      const guard = this.#guard(id, signal);
      guard();
      const value = readJson(await this.#bluetooth.request('/api/household', fields, undefined, guard, guard));
      guard();
      if (value?.deviceId !== id || value.version !== 1) throw Error('The lamp did not verify its identity.');
      return value;
    }, signal);
  }

  rememberBluetooth(value, { signal } = {}) {
    return this.#run(async () => {
      const legacy = deviceRecord({ ...value, setupComplete: true });
      if (!legacy?.accessoryId || this.#inventory.wasForgotten(legacy.id)) {
        throw Error('Choose a saved Bluetooth lamp to reconnect.');
      }
      const saved = this.#inventory.get(legacy.id);
      if (saved?.accessoryId && saved.accessoryId !== legacy.accessoryId) {
        throw Error('The saved Bluetooth lamp’s identity changed.');
      }
      const known = await this.#connect({
        deviceId: legacy.accessoryId, name: legacy.name, accessoryManaged: legacy.accessoryManaged
      }, legacy.id, { signal, legacy });
      this.#latestState = await this.#bluetooth.readLight(legacy.id, this.#guard(legacy.id, signal));
      this.#uncertain.delete(legacy.id);
      return this.#result(known.device);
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
      const readWifiSetup = this.#wifiAvailable() !== false || !device.setupComplete || !device.wifiAddress ||
        Boolean(device.verifyWifiRoute || device.wifiChange);
      const alreadyConnected = this.#hasBluetoothConnection(id);
      const active = await this.#ensureBluetooth(device, signal, { readWifiSetup })
        .catch(error => { throw wifiError.needsPassword ? wifiError : error; });
      const guard = this.#guard(id, signal);
      guard();
      // A new link already read the authenticated lamp revision during connection.
      if (alreadyConnected || readWifiSetup) this.#latestState = await this.#bluetooth.readLight(id, guard);
      this.#uncertain.delete(id);
      if (this.#wifiAvailable() !== false && active.verifyWifiRoute && !active.wifiChange && this.#bluetooth.supportsWifiSetup) {
        const wifi = await this.#bluetooth.readWifiSetup().catch(() => null);
        guard();
        const verified = await this.#confirmWifiRoute(active, wifi, signal);
        if (verified) {
          const { candidate, state } = verified;
          this.#selected = this.#inventory.saveVerified({ ...candidate, verifyWifiRoute: false }, id);
          return this.#result(this.#selected, state, 'wifi', wifi);
        }
      }
      return this.#result(active);
    }, signal);
  }

  canChangeWifi(id) {
    const device = this.#inventory.get(id);
    return Boolean(device?.setupComplete && device.accessoryId);
  }

  getPendingWifiChange(id) { return Boolean(this.#inventory.get(id)?.wifiChange); }

  async #wifiChangeLink(id, signal) {
    if (!this.canChangeWifi(id)) throw Error('Choose a lamp already paired with this phone.');
    const device = await this.#ensureBluetooth(this.#saved(id), signal);
    const guard = this.#guard(id, signal);
    guard();
    if (!this.#bluetooth.supportsWifiSetup) throw Error('This lamp’s firmware does not support changing Wi-Fi in the app.');
    const read = async () => {
      guard();
      const wifi = await this.#bluetooth.readWifiSetup();
      guard();
      if (wifi.deviceId !== id) throw Error('The Wi-Fi reply belongs to a different lamp.');
      return wifi;
    };
    return { device, guard, read };
  }

  async #confirmWifiRoute(device, wifi, signal) {
    if (wifi?.deviceId !== device.id || !wifi.connected || wifi.phase === wifiJoining || !localAddress(wifi.address)) return null;
    // A DHCP address from another network may point to an unrelated host.
    // Use the hostname from the protected Bluetooth reply and confirm its
    // authenticated identity before trusting it as a route on the phone.
    const candidate = { ...device, wifiAddress: localAddress(wifi.hostname), factoryWifiAccess: wifi.usingDefaultPassword };
    try {
      const state = await this.#wifiState(candidate, signal);
      return { candidate, state };
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }

  async #finishWifiChange(device, wifi, signal, commitObserved = false) {
    const { wifiChange } = device;
    const joining = wifi?.phase === wifiJoining;
    const wifiAddress = wifi?.connected && !joining ? localAddress(wifi.address) : null;
    const onOldNetwork = wifi?.ssid === wifiChange.previousNetwork;
    const onNewNetwork = wifi?.ssid === wifiChange.targetNetwork;
    // A lost reply can precede the radio task applying the queued command.
    // During its full join interval, a pre-existing SSID alone cannot prove
    // rejection. A failure observed after the commit is conclusive.
    const joinWindowElapsed = Date.now() - wifiChange.attemptedAt >= wifiJoinReadbackMs;
    const restored = onOldNetwork && (commitObserved && wifi.phase === wifiFailed || joinWindowElapsed);
    const outcome = joining ? 'pending' : wifiAddress && onNewNetwork ? 'changed'
      : restored ? 'restored' : onOldNetwork ? 'pending' : 'unknown';
    if (this.#selected?.id === device.id) this.#wifi = wifi;
    let route = 'bluetooth';
    let state = this.#selected?.id === device.id ? this.#latestState : null;
    if (outcome === 'changed' || outcome === 'restored') {
      const verified = await this.#confirmWifiRoute(device, wifi, signal);
      if (verified) {
        state = verified.state;
        route = 'wifi';
      }
      device = this.#inventory.saveVerified({ ...device, wifiChange: null, wifiConfigured: true,
        wifiAddress: verified?.candidate.wifiAddress ?? null, verifyWifiRoute: !verified,
        factoryWifiAccess: wifi.usingDefaultPassword }, device.id);
      this.#selected = device;
    }
    return Object.freeze({ ...this.#result(device, state, route, wifi), outcome, previousNetwork: wifiChange.previousNetwork });
  }

  scanWifi({ id = this.#selected?.id, change = false, signal, onProgress = () => {} } = {}) {
    return this.#run(async () => {
      const link = change ? await this.#wifiChangeLink(id, signal) : null;
      const device = link?.device ?? await this.#ensureBluetooth(this.#saved(id), signal);
      const guard = link?.guard ?? this.#guard(device.id, signal);
      if (device.wifiChange) throw Error('Check the last Wi-Fi change before finding networks again.');
      if (change) {
        const wifi = await link.read();
        if (wifi.phase === wifiScanning || wifi.phase === wifiJoining) throw Error('The lamp is busy with Wi-Fi. Try again when it finishes.');
        if (!wifi.ssid) throw Error('This lamp no longer has a saved Wi-Fi network. Use Connect to Wi-Fi.');
      }
      guard();
      const networks = await this.#bluetooth.scanWifiSafely({ guard, signal, onProgress });
      guard();
      return networks.map(({ ssid, rssi, open }) => ({ ssid, rssi, open }));
    }, signal);
  }

  configureWifi({ id = this.#selected?.id, ssid, password, open = false, signal, onProgress = () => {} }) {
    return this.#run(async () => {
      const device = await this.#ensureBluetooth(this.#saved(id), signal);
      if (device.wifiChange) throw Error('Check the last Wi-Fi change before trying again.');
      const guard = this.#guard(device.id, signal);
      guard();
      const wifi = await this.#bluetooth.configureWifi(ssid, password, open, { signal,
        onProgress: status => { guard(); onProgress(status.phase); } });
      guard();
      this.#rememberWifi(wifi, device);
      return this.#result(this.#selected);
    }, signal);
  }

  resumeWifiJoin(id, { signal } = {}) {
    return this.#run(async () => {
      const device = await this.#ensureBluetooth(this.#saved(id), signal);
      if (device.wifiChange) throw Error('Check the last Wi-Fi change before trying again.');
      const guard = this.#guard(id, signal);
      const wifi = await this.#bluetooth.resumeWifiJoin({ signal, guard });
      guard();
      this.#rememberWifi(wifi, device);
      const result = this.#result(this.#selected);
      return wifi.phase === wifiFailed ? Object.freeze({ ...result, wifiJoinError: wifiSetupMessage(wifi) }) : result;
    }, signal);
  }

  changeWifi({ id, ssid, password, open = false, signal, onProgress = () => {} } = {}) {
    return this.#run(async () => {
      const { device, guard, read } = await this.#wifiChangeLink(id, signal);
      if (device.wifiChange) throw Error('Check the last Wi-Fi change before trying again.');
      const previous = await read();
      if (!previous.ssid) throw Error('This lamp no longer has a saved Wi-Fi network. Use Connect to Wi-Fi.');
      if (previous.phase === wifiScanning || previous.phase === wifiJoining) throw Error('The lamp is busy with Wi-Fi. Try again when it finishes.');
      if (previous.ssid === ssid) throw Error('Choose a different Wi-Fi network.');
      const credentials = wifiCredentials(ssid, password, open);
      let attempted;
      let wifi;
      let commitObserved = false;
      try {
        wifi = await this.#bluetooth.changeWifi(credentials, { guard, signal, onProgress, onAttempt: () => {
          this.#selected = attempted = this.#inventory.saveVerified({ ...device, wifiAddress: null, wifiConfigured: true,
            verifyWifiRoute: true, wifiChange: { previousNetwork: previous.ssid, targetNetwork: ssid, attemptedAt: Date.now() } }, id);
          this.#groupAccess.delete(id);
          if (this.#effectAccess?.id === id) this.#effectAccess = null;
        } });
        commitObserved = true;
      } catch (error) {
        signal?.throwIfAborted();
        if (!attempted) throw error;
        // The commit response may be lost while the lamp tries the new
        // network. Reconcile via a read without re-sending the credentials.
        wifi = await read().catch(() => null);
        signal?.throwIfAborted();
      } finally { credentials.bytes.fill(0); }
      if (wifi?.deviceId !== id) wifi = null;
      return this.#finishWifiChange(attempted, wifi, signal, commitObserved);
    }, signal);
  }

  checkWifiChange({ id, signal } = {}) {
    return this.#run(async () => {
      const device = this.#saved(id);
      if (!device.wifiChange) throw Error('This lamp has no pending Wi-Fi change.');
      let wifi;
      try { wifi = await (await this.#wifiChangeLink(id, signal)).read(); }
      catch { signal?.throwIfAborted(); }
      return this.#finishWifiChange(this.#saved(id), wifi, signal);
    }, signal);
  }

  #bluetoothControlLink(guard) {
    return {
      statePath: this.#bluetooth.control?.capabilities.includes('current-state-v1') ? '/api/state/current' : '/api/state',
      guard,
      request: (path, data, beforeWrite) => this.#bluetooth.request(path, data, undefined, beforeWrite, guard)
    };
  }

  async #saveLampName(id, name, { statePath, guard, request }, unconfirmedMessage) {
    const read = async () => {
      const response = await request(statePath);
      guard();
      let state;
      try { state = readJson(response); }
      catch (error) {
        throw Error('Couldn’t verify the lamp’s current name. Try again.', { cause: error });
      }
      const displayName = cleanLabel(state?.name, 48);
      if (state?.deviceId !== id || !displayName) throw Error('Couldn’t verify the lamp’s current name. Try again.');
      return displayName;
    };

    const previousName = await read();
    if (previousName === name) return;
    // Submit only the display name. Network naming and application are separate settings.
    for (const retryDelay of [350, 900, 1800, null]) {
      try { await request('/api/name', { name }, guard); }
      catch (error) {
        guard();
        if (retryDelay !== null && isConfirmedPreexecutionRefusal(error)) {
          // The resource guard answered before executing. Recheck identity and
          // the name before a bounded retry on the same connection.
          await new Promise(resolve => setTimeout(resolve, retryDelay));
          guard();
          const observedName = await read();
          if (observedName === name) return;
          if (observedName !== previousName) throw Error('The lamp’s name changed. Review it and try again.');
          continue;
        }
        if (error.confirmed && !error.uncertain && error.status !== 507) throw error;
        // A lost reply can follow a successful write. Reconcile by reading.
      }
      try {
        if (await read() === name) return;
      } catch (error) {
        guard();
        throw Object.assign(Error(unconfirmedMessage, { cause: error }), { uncertain: true });
      }
      throw Object.assign(Error(unconfirmedMessage), { uncertain: true });
    }
  }

  rename({ id, name, signal }) {
    return this.#run(async () => {
      const chosenName = cleanLabel(name, 48);
      if (!chosenName || /\p{Surrogate}/u.test(chosenName)) {
        throw Error('Enter a lamp name of 1 to 48 UTF-8 bytes.');
      }
      const device = this.#saved(id);
      if (!device.setupComplete) throw Error('Finish setting up the lamp before renaming it.');
      return this.#withControl(device, signal, async link => {
        const guard = () => {
          link.guard();
          if (this.#inventory.get(id) !== link.device) throw Error('The saved lamp changed. Open it and try again.');
        };
        guard();
        await this.#saveLampName(id, chosenName, { ...link, guard },
          'Couldn’t confirm the lamp’s name. Try saving again to check it.');
        guard();
        const renamed = this.#inventory.saveVerified({ ...link.device, name: chosenName }, id);
        if (this.#selected?.id === id) this.#selected = renamed;
        return renamed;
      });
    }, signal);
  }

  finish({ id = this.#selected?.id, name, room = '', signal }) {
    return this.#run(async () => {
      const chosenName = cleanLabel(name, 48);
      const chosenRoom = cleanLabel(room, 48, true);
      if (!chosenName || chosenRoom === null) throw Error('Enter a lamp name and use no more than 48 bytes for each name.');
      const device = await this.#ensureBluetooth(this.#saved(id), signal);
      const guard = this.#guard(device.id, signal);
      if (device.name !== chosenName) {
        await this.#saveLampName(device.id, chosenName, this.#bluetoothControlLink(guard),
          'Couldn’t confirm the lamp’s name. Try Continue again to check it.');
      }
      let style = device.style;
      // Fetch the optional model after saving so its larger response does
      // not compete for the lamp's memory during the name write.
      try {
        const descriptor = lampDescriptor(await this.#bluetooth.request('/api/descriptor', undefined, undefined, undefined, guard), device.id);
        style = descriptor.model.artworkFamily;
      } catch { guard(); }
      guard();
      this.#selected = this.#inventory.saveVerified({ ...device, name: chosenName, room: chosenRoom, style, setupComplete: true }, device.id);
      return this.#result(this.#selected);
    }, signal);
  }

  async #wifiCatalog(device, signal) {
    // Verify that the list came from the same lamp and boot session.
    const before = revisionSnapshot(await this.#httpRead(device, '/api/revision', signal, controlRevisionMs), device.id);
    const catalog = readEffectCatalog(await this.#httpRead(device, '/api/effects', signal, catalogReadMs));
    const after = revisionSnapshot(await this.#httpRead(device, '/api/revision', signal, controlRevisionMs), device.id);
    if (before.bootSession !== after.bootSession) throw Error('The lamp restarted while reading its effects.');
    return catalog;
  }

  async #catalog(device, signal, wifiRead) {
    let wifiError;
    for (const delay of [0, 250]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      signal?.throwIfAborted();
      try {
        return await this.#wifiCatalog(device, signal);
      } catch (error) {
        signal?.throwIfAborted();
        wifiRead?.throwIfAborted();
        wifiError = error;
        if (error.status !== 503 && !error.wifiReadUnavailable && !error.requestDeadline) break;
      }
    }
    if (!device.accessoryId) throw wifiError;
    await this.#ensureBluetooth(device, signal);
    return this.#bluetooth.readEffects(this.#guard(device.id, signal));
  }

  async #prepareEffectCatalog(device, signal) {
    this.#effectAccess = null;
    if (!device.wifiAddress || !this.#http) return null;
    const password = await this.#wifiPassword(device);
    if (!password) return null;
    const descriptor = await this.#httpRead(device, '/api/descriptor', signal, controlRevisionMs, password);
    const verified = lampDescriptor(descriptor, device.id);
    if (verified.state.syncRole !== 0 || !verified.capabilities.control.includes('command-receipts-v1')) return null;
    const wifi = new WifiTransport({ request: options => abortableRead(this.#http.request(options), signal) },
      {}, { backgroundAllowed: () => false });
    try {
      const guard = () => signal?.throwIfAborted();
      const { token } = await wifi.connect(device.wifiAddress, password, device.id, { guard, currentStateRead: true, timeoutMs: controlConnectMs });
      const current = revisionSnapshot(await this.#httpRead(device, '/api/revision', signal, controlRevisionMs, password), device.id);
      if (current.bootSession !== verified.state.bootSession) throw Error('The lamp restarted while reading its effects.');
      const catalog = Object.freeze(selectableCatalog(wifi.catalog).map(effect => Object.freeze(effect)));
      if (current.syncRole === 0 && this.#validLampToken(token)) {
        // The proof lasts only in memory. Each command still verifies target, boot and group role.
        this.#effectAccess = { id: device.id, origin: device.wifiAddress, bootSession: current.bootSession, token, descriptor, catalog };
      }
      return catalog;
    } finally { await wifi.disconnect(); }
  }

  effects(id, { signal, prepareControl = false } = {}) {
    return this.#run(async () => {
      const device = this.#saved(id);
      const useWifi = this.#wifiAvailable() !== false;
      const wifiRead = useWifi ? this.#wifiReadGuard(signal) : undefined;
      if (prepareControl && useWifi) {
        try {
          const catalog = await this.#prepareEffectCatalog(device, wifiRead);
          if (catalog) return catalog;
        } catch { wifiRead?.throwIfAborted(); }
      }
      return this.#catalog(device, signal, wifiRead);
    }, signal);
  }

  async #withPreparedEffect(device, signal, operation) {
    const access = this.#effectAccess;
    if (access?.id !== device.id || access.origin !== device.wifiAddress) return;
    let admissionFailure;
    const guard = () => signal?.throwIfAborted();
    const read = async () => {
      try {
        const current = revisionSnapshot(await this.#httpRead(device, '/api/revision', signal, controlRevisionMs), device.id);
        if (current.bootSession !== access.bootSession || current.syncRole !== 0) {
          throw Error('The lamp connection or group changed.');
        }
        return lightWithGroup(current);
      } catch (error) {
        admissionFailure = error;
        throw error;
      }
    };
    let started = false;
    try {
      return await operation({ device, route: 'wifi', guard, read, catalog: access.catalog,
        request: (path, data, beforeWrite) => path === '/api/descriptor' ? access.descriptor :
          this.#httpCall(device, path, signal, { timeout: controlConnectMs, form: data, token: access.token, beforeWrite: () => {
            beforeWrite?.();
            started = true;
          } })
      });
    } catch (error) {
      if (error.preexecution !== true) this.#effectAccess = null;
      guard();
      if (started || error !== admissionFailure) throw error;
      // A failed read before submission can negotiate a fresh connection.
    }
  }

  async #withControl(device, signal, operation) {
    const guard = () => { signal?.throwIfAborted(); };
    let wifi;
    let wifiError;
    try {
      if (device.wifiAddress && this.#http && this.#wifiAvailable() !== false) {
        wifi = new WifiTransport(this.#http, {}, { backgroundAllowed: () => false });
        let password;
        try {
          password = await this.#wifiPassword(device);
          if (!password) throw needsLampPassword(device.wifiAddress);
          await wifi.connect(device.wifiAddress, password, device.id, { guard, currentStateRead: true, timeoutMs: controlConnectMs });
        }
        catch (error) {
          guard();
          wifiError = error.needsPassword ? needsLampPassword(device.wifiAddress) : error;
          if (!device.accessoryId) throw wifiError;
        }
        if (wifi.identity === device.id) {
          let writeStarted = false;
          let failedRead;
          const readOverWifi = async request => {
            try { return await request(); }
            catch (error) {
              if (error?.wifiReadUnavailable || error?.requestDeadline || error?.uncertain) failedRead = error;
              throw error;
            }
          };
          try {
            return await operation({ device, route: 'wifi', guard, catalog: wifi.catalog,
              statePath: wifi.currentStateRead || wifi.raw?.stateView === 1 ? '/api/state/current' : '/api/state',
              read: () => readOverWifi(() => this.#wifiState(device, signal, password)),
              request: (path, data, beforeWrite) => data === undefined ?
                readOverWifi(() => wifi.request(path, undefined, undefined, null, guard)) :
                wifi.request(path, data, undefined, () => { beforeWrite?.(); writeStarted = true; }, guard)
            });
          } catch (error) {
            guard();
            if (writeStarted || error !== failedRead || !device.accessoryId) throw error;
            wifiError = error;
          }
        }
      }
      const active = await this.#ensureBluetooth(device, signal).catch(error => {
        if (wifiError?.needsPassword || wifiError?.confirmed === true && wifiError.status === 503) throw wifiError;
        throw error;
      });
      const check = this.#guard(active.id, signal);
      return await operation({ device: active, route: 'bluetooth', ...this.#bluetoothControlLink(check),
        read: () => this.#bluetooth.readLight(active.id, check),
        checkEffect: mode => this.#bluetooth.checkEffect(mode, check) });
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
      const apply = async link => {
        if (patch.mode !== undefined) {
          const available = link.checkEffect ? await link.checkEffect(patch.mode) : effectAvailable(link.catalog, patch.mode);
          if (!available) throw Error('That effect is unavailable on this lamp.');
        }
        // Both routes use the same compare-and-set receipt endpoint. Legacy
        // direct BLE effect/power operations can silently pause a follower.
        const markSubmitted = () => { link.guard(); submitted = true; };
        let individual = false;
        const session = new LampExperienceSession({ request: async (path, data) => {
          if (path === '/api/revision') {
            const before = await link.read();
            if (!before.group.canControl) throw Error('Open the group to change this lamp, or choose Use separately.');
            individual = before.group.coordinatorSoloV1 === true;
            return before;
          }
          if (path === '/api/state/patch') {
            return link.request(path, individual ? { ...data, individual: 1 } : data, markSubmitted);
          }
          return link.request(path, data);
        } }, device.id);
        await session.negotiate();
        let result;
        try {
          result = await session.change(patch);
        } catch (error) {
          if (error.confirmed === true && error.uncertain !== true) submitted = false;
          throw error;
        }
        link.guard();
        if (result.outcome !== 'executed') {
          if (result.outcome === 'rejected') submitted = false;
          throw Error('The lamp could not confirm the change. Check its state before trying again.');
        }
        const state = await link.read();
        if (!state.group.canControl || !confirmsChange(state, patch)) throw Error('The lamp could not confirm the change.');
        return this.#controlResult(link, state);
      };
      if (patch.mode !== undefined && this.#wifiAvailable() !== false) {
        const prepared = await this.#withPreparedEffect(device, signal, apply);
        if (prepared) return prepared;
      }
      return await this.#withControl(device, signal, apply);
    } catch (error) {
      if (submitted) {
        this.#uncertain.add(device.id);
        throw Object.assign(Error('The lamp may have applied the change. Check its current state before trying again.'), { uncertain: true, cause: error });
      }
      if (error.confirmed === true && error.status === 503 && error.uncertain !== true) {
        // With no unresolved write, a confirmed busy response only calls for a fresh attempt.
        throw Object.assign(error, { preexecution: true });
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
    if (device.wifiAddress && this.#http && (this.#wifiAvailable() !== false || !device.accessoryId)) {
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

  #setFollowing(id, pause, { signal, expectedLeader, expectedIncarnation } = {}) {
    return this.#run(async () => {
      if (this.#uncertain.has(id)) throw Error('Check the lamp’s current state before trying another change.');
      const link = await this.#groupLink(this.#saved(id), signal);
      const { group } = link.before;
      if (!supportsSeparatePlayback(group) || ![2, 3].includes(group.version) || !group.leader || !group.incarnation ||
          typeof group.active !== 'boolean' || (!pause && group.active) || group.paused !== !pause ||
          (expectedLeader != null && group.leader !== expectedLeader) ||
          (expectedIncarnation != null && group.incarnation !== expectedIncarnation)) {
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

  checkFollowing(id, { signal, expectedLeader, expectedIncarnation } = {}) {
    return this.#run(async () => {
      const link = await this.#groupLink(this.#saved(id), signal, true);
      const { group } = link.before;
      if (!supportsSeparatePlayback(group) || !group.leader || !group.incarnation || typeof group.active !== 'boolean' ||
          typeof group.paused !== 'boolean' || (expectedLeader != null && group.leader !== expectedLeader) ||
          (expectedIncarnation != null && group.incarnation !== expectedIncarnation)) {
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
    return this.#run(() => {
      if (!Number.isInteger(mode) || mode < 1 || mode > 255) throw Error('That effect is unavailable on this lamp.');
      return this.#change(this.#saved(id), { mode }, signal);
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
      if (this.#effectAccess?.id === id) this.#effectAccess = null;
      this.#uncertain.delete(id);
      this.#groupAccess.delete(id);
      return device;
    }, signal);
  }

  disconnect() {
    return this.#run(() => {
      this.#effectAccess = null;
      return this.#closeBluetooth();
    });
  }
}
