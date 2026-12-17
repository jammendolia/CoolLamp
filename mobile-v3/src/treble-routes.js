import { pairedReconnect } from './paired-reconnect.js';

const wifiHeadStart = 300;
const wifiStatusInterval = 1400;
const wifiSearchInterval = 4000;
const handoffGrace = 5500;
const pairingProblems = new Set(['TREBLE_PAIRING_REQUIRED', 'TREBLE_AUTHORIZATION_MISSING',
  'TREBLE_PAIRING_AMBIGUOUS', 'PAIRING_CANCELLED', 'PAIRING_KEYS_CHANGED', 'TREBLE_IDENTITY_MISMATCH']);

export class TrebleRoutes {
  #wifi;
  #ble;
  #onChange;
  #reconnect;
  #active = false;
  #wifiRead;
  #wifiProbeAgain = false;
  #wifiTimer;
  #hedgeTimer;
  #expiryTimer;
  #bleWork;
  #releaseWork;
  #setupWork = false;
  #awaitingWifi = false;
  route = null;
  snapshot = null;
  pairingError = null;
  wifiInfo = null;

  constructor({ wifi, bluetooth, onChange = () => {} }) {
    this.#wifi = wifi;
    this.#ble = bluetooth;
    this.#onChange = onChange;
    this.#reconnect = pairedReconnect({
      eligible: () => this.#active && this.route !== 'wifi' && !this.#ble.snapshot && !this.#setupWork && !this.pairingError,
      attempt: () => this.#connectBluetooth(false)
    });
  }

  wake() {
    if (this.#active) {
      if (!this.route) this.networkChanged();
      return;
    }
    this.#active = true;
    this.networkChanged();
    if (this.#ble.snapshot && this.route !== 'wifi') {
      this.bluetoothChanged(this.#ble.snapshot);
      if (!this.#setupWork) void this.#ble.refresh().catch(() => {});
    }
  }

  pause() {
    this.#active = false;
    this.#wifiRead?.abort();
    this.#wifiRead = null;
    this.#wifiProbeAgain = false;
    clearTimeout(this.#wifiTimer);
    clearTimeout(this.#hedgeTimer);
    this.#reconnect.suspend();
  }

  networkChanged() {
    if (!this.#active || this.#setupWork) return;
    if (this.#wifiRead) this.#wifiProbeAgain = true;
    this.#scheduleWifi(0);
    if (!this.route && !this.#ble.snapshot) {
      clearTimeout(this.#hedgeTimer);
      this.#hedgeTimer = setTimeout(() => this.#reconnect.wake(), wifiHeadStart);
    }
  }

  bluetoothChanged(snapshot) {
    if (!this.#active || this.route === 'wifi') return;
    if (snapshot) this.#publish('bluetooth', snapshot);
    else if (this.route === 'bluetooth') {
      this.#publish(null);
      if (!this.#setupWork) this.#reconnect.wake();
      this.#scheduleWifi(0);
    }
  }

  pair() {
    this.pairingError = null;
    this.#reconnect.suspend();
    return this.#connectBluetooth(true);
  }

  async forget() {
    this.pause();
    const result = await this.#ble.forget();
    if (result.removed) {
      this.#wifi.clear();
      this.wifiInfo = null;
      this.pairingError = Object.assign(Error('Pair Treble Clef to connect.'), { code: 'TREBLE_PAIRING_REQUIRED' });
      this.#publish(null, null);
    }
    return result;
  }

  async #wifiSetupOperation(operation) {
    this.#setupWork = true;
    this.#wifiRead?.abort();
    this.#wifiRead = null;
    this.#reconnect.suspend();
    try {
      return await operation();
    } finally {
      this.#setupWork = false;
      this.networkChanged();
      if (this.#active && !this.route) this.#reconnect.wake();
    }
  }

  scanWifi() { return this.#wifiSetupOperation(() => this.#ble.scanWifi()); }

  configureWifi(ssid, password, open) {
    return this.#wifiSetupOperation(async () => {
      this.wifiInfo = await this.#ble.configureWifi(ssid, password, open);
      this.#wifi.rememberBluetoothWifi(this.wifiInfo);
      this.#onChange();
      return this.wifiInfo;
    });
  }

  #publish(route, snapshot = this.snapshot) {
    if (route) {
      this.pairingError = null;
      clearTimeout(this.#expiryTimer);
    } else if (this.route && snapshot) {
      clearTimeout(this.#expiryTimer);
      this.#expiryTimer = setTimeout(() => {
        if (!this.route) this.#publish(null, null);
      }, handoffGrace);
    }
    if (route === this.route && snapshot === this.snapshot) return;
    this.route = route;
    this.snapshot = snapshot;
    this.#onChange();
  }

  #scheduleWifi(delay) {
    clearTimeout(this.#wifiTimer);
    if (!this.#active || this.#setupWork || this.#wifiRead) return;
    this.#wifiTimer = setTimeout(() => void this.#pollWifi(), delay);
  }

  async #pollWifi() {
    if (!this.#active || this.#setupWork || this.#wifiRead) return;
    const controller = new AbortController();
    this.#wifiRead = controller;
    let snapshot = null;
    try { snapshot = await this.#wifi.read({ signal: controller.signal }); }
    catch { /* A network error can fall back to the existing saved pairing. */ }
    if (this.#wifiRead !== controller) return;
    this.#wifiRead = null;
    const delay = this.#wifiProbeAgain ? 0 : null;
    this.#wifiProbeAgain = false;
    this.#awaitingWifi = false;
    if (snapshot) {
      clearTimeout(this.#hedgeTimer);
      this.#reconnect.suspend();
      this.#publish('wifi', snapshot);
      this.#releaseBluetooth();
    } else if (this.route === 'wifi') {
      if (this.#ble.snapshot) this.#publish('bluetooth', this.#ble.snapshot);
      else {
        this.#publish(null);
        this.#reconnect.wake();
      }
    } else if (this.pairingError) this.#onChange();
    this.#scheduleWifi(delay ?? (this.route === 'wifi' ? wifiStatusInterval : wifiSearchInterval));
  }

  #releaseBluetooth() {
    if (!this.#ble.snapshot || this.#releaseWork || this.#bleWork) return;
    this.#releaseWork = this.#ble.disconnect().catch(() => {}).finally(() => {
      this.#releaseWork = null;
      if (this.#active && !this.route) this.#reconnect.wake();
    });
  }

  #connectBluetooth(explicit) {
    if (this.#bleWork) return this.#bleWork;
    const run = async () => {
      await this.#releaseWork;
      if (!this.#active || this.route === 'wifi' || this.#setupWork) return false;
      try {
        this.bluetoothChanged(await this.#ble.connect({ allowPairing: explicit }));
        if (this.route !== 'wifi') {
          void this.#ble.readWifiSetup().then(info => {
            if (!info || this.#setupWork || !this.#ble.snapshot) return;
            this.wifiInfo = info;
            this.#wifi.rememberBluetoothWifi(info);
            this.#onChange();
            if (info.connected) this.networkChanged();
          }).catch(() => {});
        }
        return false;
      } catch (error) {
        if (this.route === 'wifi' || !this.#active) return false;
        if (explicit || pairingProblems.has(error.code)) {
          this.pairingError = error;
          if (explicit || !this.#awaitingWifi) this.#onChange();
          return false;
        }
        this.#onChange();
        return true;
      }
    };
    this.#awaitingWifi = Boolean(this.#wifiRead);
    this.#bleWork = run().finally(() => {
      this.#bleWork = null;
      if (this.route === 'wifi') this.#releaseBluetooth();
    });
    return this.#bleWork;
  }
}
