import { legacyCatalog } from '../../mobile/src/catalog.js';
import { LampPairing } from '../../mobile/src/pairing.js';
import { effects } from '../../mobile/src/protocol.js';
import { LampTransport } from '../../mobile/src/transport.js';
import { revisionSnapshot } from '../../mobile/src/experience-contracts.js';

export const trebleId = '030010000002';
const trebleStyle = 'treble-clef';
const bluetoothName = 'coollamp-100003';
const stateIntervalMs = 1500;
const stateStaleMs = 7000;
const accessoryStorageKey = 'coollamp.preview.treble-clef.accessory.v1';
const accessoryUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const trebleProfile = Object.freeze({
  firmware: '1.15.14',
  // This prototype's geometry was checked on the physical lamp during commissioning.
  geometry: Object.freeze({ leds: 59, midpoint: 20, motionPath: null }),
  // Wire IDs and names from LampEffectRegistry.h in the installed firmware.
  catalog: Object.freeze(legacyCatalog([...effects, 'Sound glow', 'Sound meter', 'Spectrum Rise',
    'Bass Launch', 'Spectral Embers', 'Beat Bloom', 'Three-band Fountain', 'VU Meter', 'Rainbow Embers'])
    .map(({ id, name, category }) => Object.freeze({ id, name, category: id >= 39 ? 'audio' : category })))
});

const integerIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const uuid = value => typeof value === 'string' && accessoryUuid.test(value) ? value.toLowerCase() : null;

export function trebleSnapshot({ mode, power, brightness, currentColor, currentOptions }, firmware) {
  const profile = firmware === trebleProfile.firmware ? trebleProfile : null;
  const effect = profile?.catalog[mode - 1] ?? Object.freeze({ id: mode, name: `Effect ${mode}`, category: 'other' });
  const color = currentColor?.[0] ? Object.freeze({ r: currentColor[1], g: currentColor[2], b: currentColor[3] }) : null;
  const speed = currentOptions?.[0];
  return Object.freeze({
    id: trebleId, name: 'Treble Clef', artworkFamily: trebleStyle,
    geometry: profile?.geometry ?? null, vuColors: null,
    effect, power, brightness, color,
    effectSpeed: integerIn(speed, 1, 100) ? speed : null
  });
}

function pairingProblem(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

class TrebleRevisionTransport extends LampTransport {
  initialRevision = null;

  async refresh(expectedId, _retryCatalog, guard) {
    // The shared connect path has already verified the protected lamp identity
    // and firmware. Its legacy STATE notifications are needed only for ACKs.
    if (expectedId !== trebleId || this.identity !== trebleId || !this.control?.firmware) {
      throw Error('Could not verify the Treble Clef Bluetooth identity and firmware.');
    }
    this.initialRevision = await this.readRevision(guard);
    guard?.();
  }

  async readRevision(guard) {
    const reply = await this.request('/api/revision', undefined, undefined, undefined, guard);
    guard?.();
    return revisionSnapshot(reply, trebleId);
  }
}

export class TrebleConnection {
  #pairing;
  #transport;
  #storage;
  #savedAccessory;
  #forgotten = false;
  #accessory = null;
  #snapshot = null;
  #firmware = null;
  #wifiSetup = false;
  #bootSession = null;
  #revisionRequest = null;
  #revisionDue = 0;
  #revisionExpiry;
  #updateTimer;
  #updateDue;
  #updating = false;
  #working = false;
  #onChange;
  #visibilityEpoch = 0;
  #visibilityChanged = () => {
    ++this.#visibilityEpoch;
    if (this.#stateAllowed()) {
      this.#revisionDue = performance.now();
      this.#armStateExpiry();
    }
    this.#scheduleUpdate();
  };

  constructor({ ble, accessory, platform = 'ios', onChange = () => {}, storage } = {}) {
    this.#onChange = onChange;
    try {
      this.#storage = storage ?? globalThis.localStorage;
      const record = JSON.parse(this.#storage?.getItem(accessoryStorageKey) ?? 'null');
      if (record?.kind === trebleStyle) this.#savedAccessory = uuid(record.deviceId);
      else if (record?.kind === 'forgotten') this.#forgotten = true;
    } catch { /* Keep reconnect usable when preview storage is unavailable. */ }
    this.#pairing = new LampPairing({ platform, native: accessory });
    this.#transport = new TrebleRevisionTransport(ble, {
      controlOnly: true,
      expectedDeviceIdentity: trebleId,
      selectDevice: saved => saved ? this.#pairing.reconnect(saved) : this.#pairing.select(),
      onRadioReady: () => { this.#pairing.radioStarted = true; },
      onDisconnect: () => {
        this.#firmware = null;
        this.#bootSession = null;
        this.#revisionRequest = null;
        globalThis.document?.removeEventListener('visibilitychange', this.#visibilityChanged);
        this.#publish(null);
      },
      backgroundAllowed: () => globalThis.document?.visibilityState !== 'hidden'
    });
  }

  get snapshot() { return this.#snapshot; }
  get canForget() { return this.#accessory?.accessoryManaged === true; }
  get canSetUpWifi() { return this.#transport.identity === trebleId && this.#transport.supportsWifiSetup; }

  #stateAllowed() {
    return Boolean(this.#firmware && this.#transport.identity === trebleId && globalThis.document?.visibilityState !== 'hidden');
  }

  #scheduleUpdate() {
    if (!this.#stateAllowed() || this.#wifiSetup) {
      clearTimeout(this.#updateTimer);
      clearTimeout(this.#revisionExpiry);
      this.#updateTimer = undefined;
      return;
    }
    if (this.#updating) return;
    const due = this.#revisionDue;
    if (this.#updateTimer && this.#updateDue === due) return;
    this.#updateDue = due;
    clearTimeout(this.#updateTimer);
    this.#updateTimer = setTimeout(async () => {
      this.#updateTimer = undefined;
      if (!this.#stateAllowed()) return;
      this.#updating = true;
      try {
        await this.#readRevision();
      } catch { /* Read failures clear the stale state and the app handles reconnect. */ }
      finally {
        this.#updating = false;
        this.#scheduleUpdate();
      }
    }, Math.max(0, due - performance.now()));
  }

  #armStateExpiry() {
    clearTimeout(this.#revisionExpiry);
    if (this.#wifiSetup) return;
    const session = this.#bootSession;
    this.#revisionExpiry = setTimeout(() => {
      if (session === this.#bootSession && this.#stateAllowed()) void this.#transport.disconnect().catch(() => this.#publish(null));
    }, stateStaleMs);
  }

  #readRevision() {
    if (this.#revisionRequest) return this.#revisionRequest;
    const session = this.#bootSession;
    const visibilityEpoch = this.#visibilityEpoch;
    const current = () => session === this.#bootSession && visibilityEpoch === this.#visibilityEpoch && this.#stateAllowed();
    const guard = () => { if (!current()) throw Error('The lamp view changed.'); };
    const request = this.#transport.enqueue(async () => {
      guard();
      const value = await this.#transport.readRevision(guard);
      guard();
      if (this.#bootSession && value.bootSession !== this.#bootSession) throw Error('Treble Clef restarted.');
      this.#bootSession = value.bootSession;
      this.#revisionDue = performance.now() + stateIntervalMs;
      this.#armStateExpiry();
      this.#publish(trebleSnapshot(value, this.#firmware));
      return this.#snapshot;
    }).catch(async error => {
      if (current()) {
        // A confirmed temporary resource refusal leaves the last read usable
        // until its watchdog expires. Never turn one busy reply into a re-pair.
        if (error.confirmed && (error.status === 503 || error.status === 429)) this.#revisionDue = performance.now() + 900;
        else await this.#transport.disconnect();
      }
      throw error;
    }).finally(() => {
      if (this.#revisionRequest === request) this.#revisionRequest = null;
    });
    this.#revisionRequest = request;
    return request;
  }

  async #run(operation) {
    if (this.#working) throw Error('Treble Clef is connecting or checking its state.');
    this.#working = true;
    try { return await operation(); }
    finally { this.#working = false; }
  }

  #publish(snapshot) {
    const changed = JSON.stringify(snapshot) !== JSON.stringify(this.#snapshot);
    if (changed) this.#snapshot = snapshot;
    this.#scheduleUpdate();
    if (changed) this.#onChange(snapshot);
  }

  #recordAccessory(deviceId) {
    this.#savedAccessory = deviceId;
    this.#forgotten = deviceId === null;
    try {
      const record = this.#forgotten ? { kind: 'forgotten' } : { kind: trebleStyle, deviceId };
      this.#storage?.setItem(accessoryStorageKey, JSON.stringify(record));
    } catch { /* The identity remains usable within this preview session. */ }
  }

  async #connectAccessory(allowPairing) {
    const inventory = await this.#pairing.prepare();
    const authorized = inventory.supported ? inventory.devices.filter(device => uuid(device?.deviceId)) : [];
    const named = authorized.filter(device => device.name?.toLowerCase() === bluetoothName);
    const saved = uuid(this.#accessory?.deviceId) ?? this.#savedAccessory;
    // AccessorySetupKit can store the generic picker label instead of the
    // advertised name. A single app-authorized entry is a Bluetooth candidate;
    // LampTransport checks the exact protected lamp ID before reading its revision.
    const upgradeCandidate = named.length === 1 ? named[0] : authorized.length === 1 ? authorized[0] : null;
    const candidate = saved ? authorized.find(device => uuid(device.deviceId) === saved) : this.#forgotten ? null : upgradeCandidate;
    if (!candidate && allowPairing !== true) {
      if (saved) throw pairingProblem('TREBLE_AUTHORIZATION_MISSING', 'The iPhone no longer authorizes the saved Treble Clef connection.');
      if (!this.#forgotten && authorized.length > 1) throw pairingProblem('TREBLE_PAIRING_AMBIGUOUS', 'Choose Treble Clef from the available accessories.');
      throw pairingProblem('TREBLE_PAIRING_REQUIRED', 'Pair Treble Clef to connect.');
    }
    try { return await this.#transport.connect(candidate ?? null); }
    catch (error) {
      if (/Bluetooth identity did not match/i.test(error.message || '')) {
        throw pairingProblem('TREBLE_IDENTITY_MISMATCH', 'The authorized accessory has a different lamp identity. Check the lamp paired with this preview and try again.', error);
      }
      if (error.code === 'PAIRING_KEYS_CHANGED' || /peer removed pairing information|pairing keys changed/i.test(error.message || '')) {
        throw pairingProblem('PAIRING_KEYS_CHANGED', 'The lamp and iPhone no longer share a valid Bluetooth pairing.', error);
      }
      if (candidate && /needs to be authorized again/i.test(error.message || '')) {
        throw pairingProblem('TREBLE_AUTHORIZATION_MISSING', 'The iPhone no longer authorizes the saved Treble Clef connection.', error);
      }
      throw error;
    }
  }

  async connect({ allowPairing = true } = {}) {
    return this.#run(async () => {
      this.#transport.initialRevision = null;
      const device = await this.#connectAccessory(allowPairing);
      const state = this.#transport.initialRevision;
      if (this.#transport.identity !== trebleId || state?.target !== trebleId) {
        await this.#transport.disconnect();
        throw pairingProblem('TREBLE_IDENTITY_MISMATCH', 'Could not verify the Treble Clef Bluetooth identity.');
      }
      this.#accessory = { deviceId: device.deviceId, name: device.name, accessoryManaged: device.accessoryManaged };
      if (device.accessoryManaged && uuid(device.deviceId)) this.#recordAccessory(uuid(device.deviceId));
      // Firmware 1.15.14 drops BLE on an audio GET. Use the compact revision
      // alone for app state and animate the VU preview locally.
      this.#firmware = this.#transport.control.firmware;
      this.#bootSession = state.bootSession;
      this.#revisionDue = performance.now() + stateIntervalMs;
      globalThis.document?.addEventListener('visibilitychange', this.#visibilityChanged);
      this.#armStateExpiry();
      this.#publish(trebleSnapshot(state, this.#firmware));
      return this.#snapshot;
    });
  }

  async refresh() {
    return this.#run(() => this.#readRevision());
  }

  async readWifiSetup() {
    if (!this.canSetUpWifi || this.#wifiSetup) return null;
    return this.#transport.enqueue(async () => this.#wifiProof(await this.#transport.readWifiSetup()));
  }

  #wifiProof(info) {
    return { ...info, bootSession: info.firmware === this.#firmware ? this.#bootSession : null };
  }

  #wifiOperation(operation) {
    return this.#run(async () => {
      if (!this.canSetUpWifi) throw Error('Treble Clef needs a nearby connection to join Wi-Fi.');
      this.#wifiSetup = true;
      this.#scheduleUpdate();
      try {
        return await this.#transport.enqueue(operation);
      } finally {
        this.#wifiSetup = false;
        this.#revisionDue = performance.now();
        this.#armStateExpiry();
        this.#scheduleUpdate();
      }
    });
  }

  scanWifi() { return this.#wifiOperation(() => this.#transport.scanWifi()); }

  configureWifi(ssid, password, open) {
    return this.#wifiOperation(async () => this.#wifiProof(await this.#transport.configureWifi(ssid, password, open)));
  }

  async disconnect() {
    return this.#run(() => this.#transport.disconnect());
  }

  async forget() {
    return this.#run(async () => {
      await this.#transport.disconnect();
      const target = this.#accessory;
      if (!target?.accessoryManaged || !uuid(target.deviceId)) return { removed: false, manual: false };
      const result = await this.#pairing.remove(target);
      if (result.removed) {
        this.#accessory = null;
        this.#recordAccessory(null);
      }
      return result;
    });
  }
}
