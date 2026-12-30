import { stagingHomeApi } from './home-api-endpoint.js';

const nativeScope = { stagingProviderProfile: 'owner' };
const storagePrefix = 'coollamp.staging.owner-profile.v1.';
const credentialPrefix = 't.ow.';
let activeScope = null;

export function createStagingOwnerScope({ baseUrl, platform, isNative, capability, native, storage }) {
  if (baseUrl !== stagingHomeApi || platform !== 'ios' || isNative !== true ||
      capability?.enabled !== true || capability.ownerProfile !== true) {
    throw Error('The Staging Home owner profile is unavailable on this build.');
  }

  return {
    storage: {
      getItem: key => storage.getItem(storagePrefix + key),
      setItem: (key, value) => storage.setItem(storagePrefix + key, value),
      removeItem: key => storage.removeItem(storagePrefix + key)
    },
    credential: ({ id, ...options }) => native.credential({ ...options, id: credentialPrefix + id }),
    installation: {
      homeInstallationIdentity: () => native.homeInstallationIdentity({ ...nativeScope }),
      proveHomeInstallation: options => native.proveHomeInstallation({ ...options, ...nativeScope })
    },
    envelope: {
      homeHouseholdEnvelopeIdentity: () => native.homeHouseholdEnvelopeIdentity({ ...nativeScope }),
      sealHouseholdInvitation: options => native.sealHouseholdInvitation({ ...options, ...nativeScope }),
      openHouseholdInvitation: options => native.openHouseholdInvitation({ ...options, ...nativeScope })
    }
  };
}

export function activateStagingOwnerProfile(options) {
  activeScope = createStagingOwnerScope(options);
}

export function stagingOwnerProfileScope() {
  return activeScope;
}
