import { LampPairing } from '../../mobile/src/pairing.js';

const accessoryId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function lampAccessoryAuthorization({ platform, native, inventory, legacyAccessories = () => [] }) {
  if (platform !== 'ios') return null;

  const pairing = new LampPairing({
    platform,
    native,
    knownDevices: () => [
      ...legacyAccessories(),
      ...inventory.items.filter(device => device.accessoryId).map(device => ({
        deviceId: device.accessoryId, name: device.name, accessoryManaged: device.accessoryManaged
      }))
    ]
  });
  let capability;
  function available() {
    capability ??= Promise.resolve().then(() => native.list()).then(result => {
      if (typeof result?.supported !== 'boolean') throw Error('Couldn’t check iPhone accessory access.');
      return result.supported;
    }).catch(error => {
      capability = null;
      throw error;
    });
    return capability;
  }

  async function listAuthorized() {
    const current = await native.list();
    if (typeof current?.supported !== 'boolean') throw Error('Couldn’t check iPhone accessory access.');
    if (!current.supported) return [];
    if (!Array.isArray(current.devices)) throw Error('Couldn’t check iPhone accessory access.');
    const authorized = new Map();
    for (const device of current.devices) {
      if (typeof device?.deviceId !== 'string' || !accessoryId.test(device.deviceId)) continue;
      const deviceId = device.deviceId.toLowerCase();
      if (!authorized.has(deviceId)) authorized.set(deviceId, { deviceId,
        name: typeof device.name === 'string' ? device.name : 'CoolLamp', accessoryManaged: true, newAuthorization: false });
    }
    return [...authorized.values()];
  }

  return {
    available,
    listAuthorized,
    async choose(signal) {
      if (!await available()) throw Error('This phone uses Bluetooth discovery to find lamps.');
      signal?.throwIfAborted();
      return pairing.select();
    },
    async reconnect(device, signal, { requireAuthorized = false } = {}) {
      if (requireAuthorized) {
        signal?.throwIfAborted();
        const authorized = await listAuthorized();
        signal?.throwIfAborted();
        const current = authorized.find(entry => entry.deviceId === device?.deviceId?.toLowerCase());
        if (!current) throw Error('This lamp is no longer authorized on this iPhone.');
        return current;
      }
      if (!await available()) return device;
      signal?.throwIfAborted();
      if (!pairing.radioStarted && device.accessoryManaged !== true) {
        await pairing.prepare(device);
        signal?.throwIfAborted();
      }
      return pairing.reconnect(device);
    },
    radioReady() {
      pairing.radioStarted = true;
    }
  };
}
