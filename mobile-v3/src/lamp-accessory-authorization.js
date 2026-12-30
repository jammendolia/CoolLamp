import { LampPairing } from '../../mobile/src/pairing.js';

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

  return {
    available,
    async choose(signal) {
      if (!await available()) throw Error('This phone uses Bluetooth discovery to find lamps.');
      signal?.throwIfAborted();
      return pairing.select();
    },
    async reconnect(device, signal) {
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
