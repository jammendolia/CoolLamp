import assert from 'node:assert/strict';
import test from 'node:test';
import { lampAccessoryAuthorization } from '../src/lamp-accessory-authorization.js';

const device = { deviceId: 'aa9d9200-a859-4672-b3bd-66393c176ef0', name: 'Den lamp' };

test('a saved iPhone bond migrates before radio initialization without opening the new accessory picker', async () => {
  const calls = [];
  let devices = [];
  const native = {
    async list() { return { supported: true, devices }; },
    async migrate({ devices: owned }) { calls.push('migrate'); devices = owned; },
    async select() { assert.fail('a saved lamp must not invoke the picker'); }
  };
  const inventory = { items: [] };
  const authorization = lampAccessoryAuthorization({
    platform: 'ios', native, inventory, legacyAccessories: () => [device]
  });
  assert.equal(await authorization.available(), true);
  const migrated = await authorization.reconnect(device);
  assert.equal(migrated.deviceId, device.deviceId);
  assert.equal(migrated.accessoryManaged, true);
  assert.equal(migrated.newAuthorization, false);
  authorization.radioReady();
  await authorization.reconnect(migrated);
  assert.deepEqual(calls, ['migrate']);
});

test('phones without AccessorySetupKit keep the existing Bluetooth route', async () => {
  const inventory = { items: [] };
  const native = { async list() { return { supported: false, devices: [] }; } };
  const authorization = lampAccessoryAuthorization({ platform: 'ios', native, inventory });
  assert.equal(await authorization.available(), false);
  assert.equal(await authorization.reconnect(device), device);
  assert.equal(lampAccessoryAuthorization({ platform: 'android', native, inventory }), null);
});
