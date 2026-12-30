import { createHouseholdControlRouter } from './household-control-route.js';

const operations = ['read', 'effects', 'setPower', 'setBrightness', 'selectEffect'];

export function linkedDeviceControl({ household, inventory, setup, personalHome = () => false, restoreOwnerLamp }) {
  if (!household) return setup;
  const call = (controller, { deviceId, operation, value, signal }) =>
    operation === 'read' || operation === 'effects' ?
      controller[operation](deviceId, { signal, ...(operation === 'effects' && controller === setup && { prepareControl: true }) }) :
      controller[operation](deviceId, value, { signal });
  const run = createHouseholdControlRouter({
    selectedHome: () => household.view?.home.id,
    authorize({ homeId, deviceId }) {
      if (!household.hasDevice(deviceId)) return null;
      const saved = inventory.get(deviceId);
      // Only the owner can use this existing, independently paired local
      // registration. A shared Home card does not authorize a local route.
      const ownerLocal = household.view.viewer.role === 'owner' &&
        saved?.setupComplete && (saved.wifiAddress || saved.accessoryId);
      if (household.live && !ownerLocal) {
        if (household.view.viewer.role !== 'member' || !household.sharedLamps) {
          throw Error(restoreOwnerLamp && household.session?.features?.inventoryRecovery && household.view.viewer.role === 'owner'
            ? 'This phone couldn’t restore the lamp’s connection. Check your home Wi-Fi and try again.'
            : 'Connect this lamp on this phone in People & access.');
        }
        return { homeId, deviceId, operations, routes: ['wifi'] };
      }
      return { homeId, deviceId, operations, routes: ownerLocal ? ['wifi'] : ['remote'] };
    },
    // The owner transport already verifies identity and switches between
    // the lamp's LAN route and this phone's saved Bluetooth bond.
    wifi: context => household.live && household.view.viewer.role === 'member'
      ? household.sharedLamps.run(context) : call(setup, context),
    remote: context => call(household, context)
  });
  const operation = async (name, id, value, options = {}) => {
    const view = household.view;
    if (name === 'read' && restoreOwnerLamp && household.session?.features?.inventoryRecovery &&
        view?.viewer.role === 'owner' && !household.cachedView &&
        !inventory.get(id)?.setupComplete) {
      const restored = await restoreOwnerLamp(id, options.signal);
      const latest = household.view;
      if (latest?.home.id !== view.home.id || latest?.viewer.installationId !== view.viewer.installationId ||
          latest.viewer.role !== 'owner') throw Error('The selected Home changed.');
      if (!restored && !inventory.get(id)?.setupComplete) {
        throw Error('This phone couldn’t restore the lamp’s connection. Check home Wi-Fi and allow Local Network access for CoolLamp, then try again.');
      }
    }
    if (!view && personalHome()) {
      const fence = new AbortController();
      const unsubscribe = household.subscribe(() => { if (!personalHome()) fence.abort(); });
      const signal = options.signal ? AbortSignal.any([options.signal, fence.signal]) : fence.signal;
      return call(setup, { deviceId: id, operation: name, value, signal }).finally(unsubscribe);
    }
    if (!view && household.live) {
      return Promise.reject(Object.assign(Error('Select a Home first.'), { code: 'home-access-denied' }));
    }
    if (!view || view.viewer.role === 'owner' && !household.hasDevice(id)) {
      return call(setup, { deviceId: id, operation: name, value, signal: options.signal });
    }
    const fence = new AbortController();
    const unsubscribe = household.subscribe(() => {
      if (household.view?.home.id !== view.home.id || household.view?.viewer.installationId !== view.viewer.installationId ||
          household.view?.viewer.role !== view.viewer.role || !household.hasDevice(id)) fence.abort();
    });
    const signal = options.signal ? AbortSignal.any([options.signal, fence.signal]) : fence.signal;
    return run({ homeId: view.home.id, deviceId: id, operation: name, value, signal }).finally(unsubscribe);
  };
  return {
    read: (id, options) => operation('read', id, undefined, options),
    effects: (id, options) => operation('effects', id, undefined, options),
    setPower: (id, value, options) => operation('setPower', id, value, options),
    setBrightness: (id, value, options) => operation('setBrightness', id, value, options),
    selectEffect: (id, value, options) => operation('selectEffect', id, value, options)
  };
}
