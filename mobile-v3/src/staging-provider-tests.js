import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { mountAccountAccess } from './account-access-view.js';
import { DeviceInventory } from './device-inventory.js';
import { mountDevices } from './devices-view.js';
import { stagingHomeApi } from './home-api-endpoint.js';
import { HomeDirectory } from './home-directory.js';
import { linkedDeviceControl } from './household-device-control.js';
import { OfflineHouseholdView } from './household-offline-home.js';
import { NativeHouseholdEnvelopeCrypto } from './household-envelope.js';
import { HouseholdServiceClient, HouseholdSessionStore, PreviewInstallationIdentity } from './household-service.js';
import { mountPasswordVisibility } from './password-visibility.js';
import { mountPeopleAccess } from './people-access-view.js';
import { SharedLampAccess } from './shared-lamp-access.js';
import { activateStagingOwnerProfile } from './staging-owner-scope.js';
import './styles.css';

const profileKey = 'coollamp.staging.provider-test-profile.v1';
const ownerSelectionKey = 'coollamp.staging.owner-profile.selected.v1';
const profiles = { google: 'Google', apple: 'Apple', facebook: 'Facebook' };
const $ = id => document.getElementById(id);

export async function mountStagingProviderTests(baseUrl) {
  const platform = Capacitor.getPlatform();
  const isNative = Capacitor.isNativePlatform();
  if (baseUrl !== stagingHomeApi || platform !== 'ios' || !isNative) return false;
  const storedOwner = globalThis.localStorage.getItem(ownerSelectionKey) === '1';
  const saved = sessionStorage.getItem(profileKey) ?? (storedOwner ? 'owner' : '');
  const native = registerPlugin('LampNetwork');
  const capability = await native.stagingProviderTestCapability().catch(() => null);
  if (saved === 'owner' && (capability?.enabled !== true || capability.ownerProfile !== true)) {
    const panel = $('staging-provider-test-profiles');
    const message = document.createElement('p');
    message.setAttribute('role', 'status');
    message.textContent = 'The Staging Home owner profile is unavailable. Reopen CoolLamp Staging to try again.';
    panel.replaceChildren(message);
    panel.hidden = false;
    return true;
  }
  if (capability?.enabled !== true) return false;

  const available = value => Object.hasOwn(profiles, value) || (value === 'owner' && capability.ownerProfile === true);
  const profile = available(saved) ? saved : '';
  const selector = $('staging-provider-test-profile');
  if (capability.ownerProfile === true) {
    const owner = document.createElement('option');
    owner.value = 'owner';
    owner.textContent = 'Staging Home owner';
    selector.append(owner);
  }
  selector.value = profile;
  selector.onchange = () => {
    const next = selector.value;
    if (available(next)) sessionStorage.setItem(profileKey, next);
    else sessionStorage.removeItem(profileKey);
    if (next === 'owner') globalThis.localStorage.setItem(ownerSelectionKey, '1');
    else globalThis.localStorage.removeItem(ownerSelectionKey);
    location.reload();
  };
  $('staging-provider-test-profiles').hidden = false;
  if (!profile) return false;
  if (profile === 'owner') {
    activateStagingOwnerProfile({ baseUrl, platform, isNative, capability, native, storage: globalThis.localStorage });
    return false;
  }

  // Capture the profile for this WebView. Reloading builds a new account client
  // while requests already in flight still use their original credentials.
  const scope = { stagingProviderProfile: profile };
  const identity = new PreviewInstallationIdentity({ isNative: true, native: {
    homeInstallationIdentity: () => native.homeInstallationIdentity(scope),
    proveHomeInstallation: ({ nonce }) => native.proveHomeInstallation({ ...scope, nonce })
  } });
  const credential = ({ id, ...options }) => native.credential({
    ...options, id: `staging-provider-test.${profile}.${id}`
  });
  const client = new HouseholdServiceClient({
    baseUrl, identity, storage: null,
    sessions: new HouseholdSessionStore({ credential, isNative: true, baseUrl }),
    offlineView: new OfflineHouseholdView({ credential, identity, origin: baseUrl })
  });
  const maskPasswords = mountPasswordVisibility();
  const result = $('staging-provider-test-result');
  let devices;
  function showProviderPage(page) {
    if (devices) {
      devices.show(page);
      if (page !== 'home' && page !== 'account-access') return;
    }
    const accountHome = page === 'home';
    $('home').hidden = true;
    $('account-access').hidden = accountHome;
    result.hidden = !accountHome;
    $('staging-provider-test-account').textContent = accountHome ? client.session?.account?.displayName || '' : '';
    maskPasswords();
    $(accountHome ? 'staging-provider-test-title' : 'account-access-title').focus({ preventScroll: true });
  }
  const accountAccess = mountAccountAccess({
    client, nativePasskeys: native, nativeProviders: native, signupTestProvider: profile, signupTestLabel: profiles[profile],
    nativeApple: profile === 'apple',
    navigation: { show: showProviderPage }
  });
  if (profile === 'facebook') {
    const inventory = new DeviceInventory({ storage: null });
    const directory = new HomeDirectory({ inventory, storage: null });
    const setup = { disconnect: async () => {} };
    client.sharedLamps = new SharedLampAccess({
      client, native, http: CapacitorHttp,
      // The native credential store allows 128 characters. Preserve the
      // installation-bound vault key and the existing session/cache names.
      credential: options => options.id.startsWith('s.')
        ? native.credential({ ...options, id: `t.fb.${options.id}` }) : credential(options),
      envelopeCrypto: new NativeHouseholdEnvelopeCrypto({ isNative: true, native: {
        homeHouseholdEnvelopeIdentity: () => native.homeHouseholdEnvelopeIdentity(scope),
        openHouseholdInvitation: options => native.openHouseholdInvitation({ ...options, ...scope })
      } })
    });
    devices = mountDevices({
      inventory, directory, household: client, setup, sharedOnly: true, isNative: true,
      control: linkedDeviceControl({ household: client, inventory, setup }),
      onPageChange(page) {
        if (page === 'home') {
          $('home').hidden = true;
          result.hidden = false;
          $('staging-provider-test-title').focus({ preventScroll: true });
        } else result.hidden = true;
        maskPasswords();
      }
    });
    mountPeopleAccess({
      client, directory, nativePasskeys: native, passkeyOnly: true, navigation: {
        ...devices, show: page => page === 'settings' ? showProviderPage('home') : devices.show(page)
      },
      onSignedOut: message => accountAccess.showSignedOut(message)
    });
    client.subscribe(devices.refresh);
    $('create-group').hidden = true;
    $('people-settings').textContent = '‹ Account';
    $('staging-provider-test-home-actions').hidden = false;
    $('staging-provider-test-people').onclick = () => $('open-people-access').click();
    $('staging-provider-test-devices').onclick = () => devices.show('devices');
  }
  const signOut = $('staging-provider-test-sign-out');
  signOut.onclick = async () => {
    signOut.disabled = true;
    try {
      await client.signOut();
      accountAccess.showSignedOut('Signed out of this test account.');
      $('staging-provider-test-feedback').textContent = '';
    } catch (error) {
      $('staging-provider-test-feedback').textContent = error.message || 'Couldn’t sign out of this test account.';
    } finally {
      signOut.disabled = false;
    }
  };
  return true;
}
