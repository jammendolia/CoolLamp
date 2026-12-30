import assert from 'node:assert/strict';
import test from 'node:test';
import { OfflineHouseholdView } from '../src/household-offline-home.js';
import { HouseholdServiceClient } from '../src/household-service.js';
import { linkedDeviceControl } from '../src/household-device-control.js';

const home = { id: '1'.repeat(32), name: 'Primary home' };
const phone = '2'.repeat(32);
const lamp = 'aabbccddeeff';
const origin = 'https://coollamp.invalid';

function harness(role = 'owner') {
  const view = {
    home, viewer: { installationId: phone, role, canManagePeople: true },
    devices: [{ id: lamp, name: 'Edison', room: 'Den', kind: 'lamp', online: true, state: { power: true }, password: 'private' }],
    groups: [{ id: '3'.repeat(32), leaderDeviceId: lamp, name: 'Reading', room: 'Den', members: [lamp] }],
    people: [{ email: 'household@example.invalid' }], invitations: [{ token: 'private' }]
  };
  const identity = { ensure: async () => ({ id: phone }) };
  let cache = '', token = 'existing-session';
  const credential = async ({ value }) => { if (value !== undefined) cache = value; return { value: cache }; };
  const offlineView = new OfflineHouseholdView({ credential, identity, origin });
  const sessions = { read: async () => token, write: async value => { token = value; } };
  let online = true;
  const calls = [];
  const client = () => new HouseholdServiceClient({
    baseUrl: origin, identity, sessions, offlineView, fetch: async url => {
      calls.push(url);
      if (!online) throw Error('service disconnected');
      return { ok: true, json: async () => url.endsWith('/session') ? { homes: [home] } : view };
    }
  });
  return { client, offlineView, credential, cache: () => cache, calls, disconnect: () => { online = false; } };
}

test('an authorized owner sees their saved Home at cold launch before the service responds', async () => {
  const h = harness();
  await h.client().restore();
  assert.doesNotMatch(h.cache(), /private|existing-session|household@example|power/);
  h.disconnect();
  const reopened = h.client();
  const views = [];
  reopened.subscribe(state => { if (state.view) views.push(state); });
  await assert.rejects(reopened.restore(), { code: 'service-unavailable' });
  assert.equal(views[0].cachedView, true);
  assert.deepEqual(views[0].view.devices.map(device => [device.name, device.room, device.online]), [['Edison', 'Den', false]]);
  assert.deepEqual(views[0].view.groups[0].members, [lamp]);
  const attempts = h.calls.length;
  const local = [];
  const controller = linkedDeviceControl({ household: reopened,
    inventory: { get: id => ({ id, setupComplete: true, wifiAddress: 'http://edison.local', accessoryId: 'saved-bond' }) },
    setup: { async setPower(id, value) { local.push([id, value]); return { route: 'bluetooth' }; } }
  });
  assert.deepEqual(await controller.setPower(lamp, false), { route: 'bluetooth' });
  assert.deepEqual(local, [[lamp, false]]);
  assert.equal(h.calls.length, attempts);
});

test('a member cached roster never reuses an owner credential and only the same installation can load the view', async () => {
  const h = harness('member');
  await h.client().restore();
  h.disconnect();
  const reopened = h.client();
  await assert.rejects(reopened.restore(), { code: 'service-unavailable' });
  const controller = linkedDeviceControl({ household: reopened,
    inventory: { get: () => ({ setupComplete: true, wifiAddress: 'http://edison.local' }) },
    setup: { async setPower() { assert.fail('Must never borrow a local owner credential'); } }
  });
  await assert.rejects(controller.setPower(lamp, true), { code: 'service-unavailable' });
  await assert.rejects(controller.setPower('eeeeeeeeeeee', true), { code: 'home-access-denied' });
  const other = new OfflineHouseholdView({ credential: h.credential, identity: { ensure: async () => ({ id: '4'.repeat(32) }) }, origin });
  assert.equal(await other.read(), null);
  await reopened.signOut();
  assert.equal(await h.offlineView.read(), null);
});

test('the signed-out personal route stops an in-flight read when a Home session begins', async () => {
  const listeners = new Set();
  const client = { live: true, view: null, token: '', subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  } };
  const started = Promise.withResolvers();
  const controller = linkedDeviceControl({
    household: client,
    personalHome: () => !client.token,
    setup: { async read(id, { signal }) {
      assert.equal(id, lamp);
      started.resolve();
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    } }
  });
  const read = controller.read(lamp);
  await started.promise;
  client.token = 'restored';
  for (const listener of listeners) listener();
  await assert.rejects(read, { name: 'AbortError' });
  await assert.rejects(controller.read(lamp), { code: 'home-access-denied' });
  assert.equal(listeners.size, 0);
});
