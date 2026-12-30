const actions = ['read', 'effects', 'setPower', 'setBrightness', 'selectEffect'];
const canonical = /^[0-9a-f]{12}$/;

class RouteUnavailableBeforeDelivery extends Error {
  constructor(message) {
    super(message);
    this.code = 'local-route-unavailable';
  }
}

// Providers create this error only when they know the target could not have
// received the request. A timeout after dispatch leaves delivery uncertain.
export function unavailableBeforeDelivery(message = 'This connection is unavailable.') {
  return new RouteUnavailableBeforeDelivery(message);
}

function denied() {
  return Object.assign(Error('This phone does not have access to this device in the selected Home.'), { code: 'home-access-denied' });
}

export function createHouseholdControlRouter({ selectedHome, authorize, wifi, bluetooth, remote, now = Date.now }) {
  const providers = [['wifi', wifi], ['bluetooth', bluetooth], ['remote', remote]];

  return async function run({ homeId, deviceId, operation, value, signal } = {}) {
    const checkSelection = () => {
      signal?.throwIfAborted();
      if (!homeId || typeof homeId !== 'string' || selectedHome() !== homeId) throw denied();
    };
    checkSelection();
    if (typeof deviceId !== 'string' || !canonical.test(deviceId) || !actions.includes(operation)) throw denied();

    const context = Object.freeze({ homeId, deviceId, operation, value, signal });
    const grant = await authorize(context);
    checkSelection();
    if (grant?.homeId !== homeId || grant.deviceId !== deviceId ||
        !Array.isArray(grant.operations) || !grant.operations.includes(operation) ||
        !Array.isArray(grant.routes) || grant.routes.some(route => !providers.some(([name]) => name === route))) {
      throw denied();
    }
    const scope = Object.freeze({
      homeId, deviceId, operations: Object.freeze([...grant.operations]),
      routes: Object.freeze([...grant.routes]), expiresAt: grant.expiresAt
    });
    const checkGrant = () => {
      checkSelection();
      if (scope.expiresAt != null && (!Number.isFinite(scope.expiresAt) || now() >= scope.expiresAt)) throw denied();
    };
    checkGrant();

    let unavailable;
    for (const [name, provider] of providers) {
      if (typeof provider !== 'function' || !scope.routes.includes(name)) continue;
      checkGrant();
      try {
        const result = await provider({ ...context, scope });
        checkSelection();
        return result;
      } catch (error) {
        if (!(error instanceof RouteUnavailableBeforeDelivery) || error.uncertain) throw error;
        unavailable = error;
      }
    }
    throw unavailable ?? unavailableBeforeDelivery();
  };
}
