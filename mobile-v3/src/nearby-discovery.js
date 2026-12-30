import { SERVICE } from '../../mobile/src/protocol.js';

export const lampSetupAnnouncement = '7b61000d-6e2b-4f3d-9a71-28e45c001001';
const lampSetupConfirmation = '7b61000e-6e2b-4f3d-9a71-28e45c001001';

const initialization = new WeakMap();
const sharedDrivers = new WeakMap();
const originalDrivers = new WeakMap();
const identifier = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{2}(?::[0-9a-f]{2}){5})$/i;
const pairingName = /^CoolLamp(?:-[0-9a-f]{6})?$/i;
const sightingIntervalMs = 1500;
const confirmationWindowMs = 30_000;
const confirmationPollMs = 375;
const confirmationReadTimeoutMs = 2000;

function waitForNextRead(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

// The caller owns this connection and disconnects it on failure or cancellation.
// Keep the connection after success so the next protected read can secure it.
export async function confirmNearbyLamp(radio, { deviceId, signal, onWaiting }) {
  let armed = false;
  const expired = () => Object.assign(Error('The lamp’s setup window ended. Tap Set up to try again.'), { code: 'SETUP_EXPIRED' });
  const readConfirmation = async timeout => {
    signal?.throwIfAborted();
    let response;
    try {
      response = await radio.read(deviceId, SERVICE, lampSetupConfirmation, { timeout });
    } catch (cause) {
      signal?.throwIfAborted();
      const message = armed ? 'The connection to the lamp was lost. Try setup again.' : 'This lamp’s nearby setup is unavailable. You can add it manually.';
      throw Object.assign(Error(message, { cause }), { code: armed ? 'SETUP_CONNECTION_LOST' : 'SETUP_UNAVAILABLE' });
    }
    signal?.throwIfAborted();
    if (!(response instanceof DataView) || response.byteLength !== 1 || response.getUint8(0) > 2) {
      throw Object.assign(Error('The lamp sent an unexpected setup response. Try adding it manually.'), { code: 'SETUP_UNAVAILABLE' });
    }
    return response.getUint8(0);
  };

  if (await readConfirmation(confirmationReadTimeoutMs) !== 0) throw expired();
  armed = true;
  const deadline = performance.now() + confirmationWindowMs;
  onWaiting?.();
  while (performance.now() < deadline) {
    await waitForNextRead(Math.min(confirmationPollMs, deadline - performance.now()), signal);
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    const state = await readConfirmation(Math.ceil(Math.min(confirmationReadTimeoutMs, remaining)));
    if (state === 1) return;
    if (state === 2) break;
  }
  throw expired();
}

// Capacitor recreates its iOS central manager on every initialize call.
// Discovery and protected device sessions share the same native manager.
export function initializeBluetooth(ble, options = { androidNeverForLocation: true }) {
  const driver = originalDrivers.get(ble) ?? ble;
  let ready = initialization.get(driver);
  if (!ready) {
    ready = Promise.resolve().then(() => driver.initialize(options));
    initialization.set(driver, ready);
    ready.catch(() => {
      if (initialization.get(driver) === ready) initialization.delete(driver);
    });
  }
  return ready;
}

export function shareLampRadio(ble) {
  if (originalDrivers.has(ble)) return ble;
  let shared = sharedDrivers.get(ble);
  if (!shared) {
    const initialize = options => initializeBluetooth(ble, options);
    shared = new Proxy(ble, {
      get(driver, name) {
        if (name === 'initialize') return initialize;
        const value = Reflect.get(driver, name, driver);
        return typeof value === 'function' ? value.bind(driver) : value;
      }
    });
    originalDrivers.set(shared, ble);
    sharedDrivers.set(ble, shared);
  }
  return shared;
}

function nearbyLamp(result, service, pairing) {
  if (!Array.isArray(result?.uuids) || !result.uuids.some(uuid => typeof uuid === 'string' && uuid.toLowerCase() === service)) return null;
  const deviceId = result.device?.deviceId;
  if (typeof deviceId !== 'string' || !identifier.test(deviceId)) return null;
  const name = pairing ? result.localName || result.device.name : 'CoolLamp';
  if (typeof name !== 'string' || pairing && !pairingName.test(name)) return null;
  const rssi = Number.isInteger(result.rssi) && result.rssi >= -127 && result.rssi <= 20 ? result.rssi : null;
  return { deviceId, name, rssi };
}

export class LampNearbyDiscovery {
  #ble;
  #generation = 0;
  #tail = Promise.resolve();
  #scanning = false;

  constructor(ble) { this.#ble = ble; }

  startAnnounce(listener) { return this.#changeScan(lampSetupAnnouncement, listener, false); }
  startPairing(listener) { return this.#changeScan(SERVICE, listener, true); }
  stop() { return this.#changeScan(null); }

  #changeScan(service, listener, pairing) {
    const generation = ++this.#generation;
    const operation = this.#tail.then(async () => {
      if (this.#generation !== generation) return;
      if (this.#scanning) {
        await this.#ble.stopLEScan();
        this.#scanning = false;
      }
      if (!service) return;
      await initializeBluetooth(this.#ble);
      if (this.#generation !== generation) return;
      if (this.#ble.isEnabled && !await this.#ble.isEnabled()) {
        throw Object.assign(Error('Turn on Bluetooth to find nearby lamps.'), { code: 'BLUETOOTH_OFF' });
      }
      if (this.#generation !== generation) return;
      const seen = new Map();
      try {
        await this.#ble.requestLEScan({ services: [service], allowDuplicates: true }, result => {
          if (this.#generation !== generation) return;
          const lamp = nearbyLamp(result, service, pairing);
          if (!lamp) return;
          const id = lamp.deviceId.toLowerCase();
          const now = Date.now();
          const last = seen.get(id);
          // Repeat sightings keep powered lamps in view while the radio is
          // nearby. Coalesce the large stream of duplicate advertising events.
          if (last?.name === lamp.name && now - last.at < sightingIntervalMs) return;
          seen.set(id, { name: lamp.name, at: now });
          listener(lamp);
        });
        this.#scanning = true;
      } catch (error) {
        // The BLE plugin subscribes to events before starting the native scan.
        await this.#ble.stopLEScan().catch(() => {});
        throw error;
      }
    });
    this.#tail = operation.catch(() => {});
    return operation;
  }
}
