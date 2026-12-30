import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveHomeApi, stagingHomeApi } from '../src/home-api-endpoint.js';
import { createStagingOwnerScope } from '../src/staging-owner-scope.js';

const stage = { baseUrl: stagingHomeApi, platform: 'ios', isNative: true,
  capability: { enabled: true, ownerProfile: true } };

test('the owner profile requires the exact native staging capability', () => {
  for (const override of [
    { baseUrl: liveHomeApi }, { platform: 'android' }, { isNative: false },
    { capability: { enabled: false } }, { capability: { enabled: true } }
  ]) assert.throws(() => createStagingOwnerScope({ ...stage, ...override }), /unavailable/);
});

test('owner identity, grants, credentials, and saved device state use their own scopes', () => {
  const deviceInventoryKey = 'coollamp.preview.devices.v1';
  const facebookSessionId = 'staging-provider-test.facebook.coollamp-staging-home-session-v1';
  const defaultSessionId = 'coollamp-staging-home-session-v1';
  const records = new Map([[deviceInventoryKey, 'default device inventory']]);
  const storage = {
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
    removeItem: key => records.delete(key)
  };
  const credentials = new Map([[facebookSessionId, 'facebook session'], [defaultSessionId, 'default session']]);
  const calls = [];
  const scoped = method => options => { calls.push([method, options]); };
  const native = {
    credential({ id, value }) {
      if (value !== undefined) credentials.set(id, value);
      return { value: credentials.get(id) };
    },
    homeInstallationIdentity: scoped('identity'),
    proveHomeInstallation: scoped('proof'),
    homeHouseholdEnvelopeIdentity: scoped('recipient'),
    sealHouseholdInvitation: scoped('seal'),
    openHouseholdInvitation: scoped('open')
  };
  const owner = createStagingOwnerScope({ ...stage, native, storage });
  assert.equal(owner.storage.getItem(deviceInventoryKey), null);
  owner.storage.setItem(deviceInventoryKey, 'owner devices');
  assert.equal(owner.storage.getItem(deviceInventoryKey), 'owner devices');
  owner.storage.removeItem(deviceInventoryKey);
  assert.equal(storage.getItem(deviceInventoryKey), 'default device inventory');

  assert.equal(owner.credential({ id: defaultSessionId }).value, undefined);
  owner.credential({ id: defaultSessionId, value: 'owner session' });
  assert.equal(owner.credential({ id: defaultSessionId }).value, 'owner session');
  assert.equal(credentials.get(defaultSessionId), 'default session');
  assert.equal(credentials.get(facebookSessionId), 'facebook session');

  owner.installation.homeInstallationIdentity();
  owner.installation.proveHomeInstallation({ nonce: 'test-nonce', stagingProviderProfile: 'facebook' });
  owner.envelope.homeHouseholdEnvelopeIdentity();
  owner.envelope.sealHouseholdInvitation({ grant: 'test-grant' });
  owner.envelope.openHouseholdInvitation({ envelope: 'test-envelope' });
  assert.deepEqual(calls, [
    ['identity', { stagingProviderProfile: 'owner' }],
    ['proof', { nonce: 'test-nonce', stagingProviderProfile: 'owner' }],
    ['recipient', { stagingProviderProfile: 'owner' }],
    ['seal', { grant: 'test-grant', stagingProviderProfile: 'owner' }],
    ['open', { envelope: 'test-envelope', stagingProviderProfile: 'owner' }]
  ]);
});
