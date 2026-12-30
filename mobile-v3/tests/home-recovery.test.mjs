import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HomeRecovery, mergeHomeBackup, retryRecoveredWifiRead } from '../src/home-recovery.js';
import { HomeDirectory } from '../src/home-directory.js';
import { DeviceInventory } from '../src/device-inventory.js';
import { linkedDeviceControl } from '../src/household-device-control.js';

const accountId = '1'.repeat(32);
const homeId = '2'.repeat(32);
const secondHome = '3'.repeat(32);
const leader = '18659901cc9c';
const follower = '24659901cc9d';
const incarnation = '5'.repeat(32);
const lamp = { id: leader, name: 'Spare Helix', room: 'Test room', style: 'helix' };
const other = { id: follower, name: 'Test follower', room: 'Test room', style: 'knot' };
const group = { leaderId: leader, name: 'Test group', incarnation, memberIds: [follower] };
const route = { wifiAddress: 'http://192.168.1.151', factoryWifiAccess: true };
const blank = { lamps: [], groups: [], knownMembership: [] };
const noForgotten = () => false;

test('an empty reinstall keeps all remote lamps, room assignments, and saved groups', () => {
  const saved = { lamps: [lamp, other], groups: [group] };
  assert.deepEqual(mergeHomeBackup(saved, undefined, blank, noForgotten), saved);
  const inventory = new DeviceInventory();
  const directory = new HomeDirectory({ inventory });
  directory.setRecoveryInventory(saved);
  const restored = directory.entry(leader);
  assert.equal(restored.name, lamp.name);
  assert.equal(restored.room, lamp.room);
  assert.equal(restored.recoveredFromBackup, true);
  assert.equal(restored.recoveryPending, true);
  assert.equal(restored.groupName, group.name);
  assert.equal(restored.group.active, null);
  assert.equal(restored.wifiAddress, null);
  assert.equal(directory.entry(follower).group.leader, leader);
  assert.equal(inventory.get(leader), null);
  directory.selectLocalHome(secondHome);
  assert.equal(directory.entry(leader), null);
});

test('only local changes update another installation’s backup, and protected group changes clear stale membership', () => {
  const original = { lamps: [lamp, other], groups: [group] };
  const remote = { lamps: [{ ...lamp, name: 'New name on another phone' }, other], groups: [group] };
  const local = {
    lamps: [{ ...lamp, room: 'Changed room here' }, other],
    groups: [{ ...group, memberIds: [] }],
    knownMembership: [{ id: follower, role: 0, leader: null, incarnation: null }]
  };
  const merged = mergeHomeBackup(remote, original, local, noForgotten);
  assert.deepEqual(merged.lamps[0], { ...remote.lamps[0], room: 'Changed room here' });
  assert.deepEqual(merged.groups[0].memberIds, []);
  assert.deepEqual(mergeHomeBackup(original, original, local, id => id === leader).groups, []);
  assert.deepEqual(mergeHomeBackup({ lamps: [], groups: [] }, original,
    { ...original, knownMembership: [] }, noForgotten).lamps, []);
});

function fixture() {
  const requests = [];
  const vault = new Map();
  const server = new Map();
  let view;
  const credential = async ({ id, value }) => {
    if (value === undefined) return { value: vault.get(id) };
    if (value === '') vault.delete(id);
    else vault.set(id, value);
  };
  const client = {
    live: true, staging: true, token: 'new authenticated session',
    session: { account: { id: accountId }, features: { inventoryRecovery: true } },
    get localScope() { return view?.viewer.installationId + '.' + view?.home.id; },
    get view() { return view; },
    async request(path, { method, body }) {
      requests.push({ path, method, body });
      const saved = server.get(path) ?? { version: 1, revision: 0, snapshot: null };
      if (method === 'GET') return saved;
      assert.equal(body.baseRevision, saved.revision);
      const update = { version: 1, revision: saved.revision + 1, snapshot: body.snapshot };
      server.set(path, update);
      return update;
    }
  };
  const setView = (installationId, role = 'owner', home = homeId) => {
    view = { home: { id: home }, viewer: { role, installationId } };
  };
  return { client, credential, server, setView, requests };
}

async function until(check) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail('Recovery did not settle');
}

test('a new installation of the same Home restores metadata and a locally held route; no route goes to the service', async () => {
  const { client, credential, setView, requests } = fixture();
  const install = '6'.repeat(32);
  setView(install);
  const capture = {
    items: [{ ...lamp, ...route, setupComplete: true, accessoryId: 'device-local-only', password: 'never-sent' }],
    wasForgotten: noForgotten
  };
  const savedDirectory = {
    recoveryInventory: () => ({ lamps: [lamp, other], groups: [group], knownMembership: [] }),
    setRecoveryInventory() {}
  };
  const saving = new HomeRecovery({ client, directory: savedDirectory, credential, inventory: capture });
  saving.check();
  await until(() => requests.some(request => request.method === 'POST'));
  const sent = requests.find(request => request.method === 'POST').body;
  assert.deepEqual(sent, { baseRevision: 0, snapshot: { lamps: [lamp, other], groups: [group] } });
  assert.doesNotMatch(JSON.stringify(sent), /192\.168|accessory|password/);

  client.token = 'a newly approved phone session';
  setView('7'.repeat(32));
  const inventory = new DeviceInventory();
  const directory = new HomeDirectory({ inventory });
  const proofs = [];
  const setup = {
    async restoreVerifiedRoute(metadata, hint, { signal }) {
      signal.throwIfAborted();
      assert.equal(inventory.get(metadata.id), null);
      proofs.push([metadata, hint]);
      inventory.saveVerified({ ...metadata, ...hint, accessoryId: null, setupComplete: true }, metadata.id);
    }
  };
  const restored = new HomeRecovery({ client, directory, credential, inventory, setup });
  restored.check();
  await until(() => inventory.get(leader));
  assert.deepEqual(proofs, [[lamp, route]]);
  assert.equal(directory.entry(leader).groupName, group.name);
  assert.equal(directory.entry(leader).room, lamp.room);
  assert.equal(directory.entry(follower).recoveryPending, true);
  assert.equal(inventory.get(leader).accessoryId, null);

  setView('7'.repeat(32), 'member');
  restored.check();
  assert.equal(await restored.restoreLamp(leader), false);
  assert.equal(directory.entry(follower), null);
  setView('7'.repeat(32), 'owner', secondHome);
  directory.selectLocalHome(secondHome);
  restored.check();
  assert.equal(await restored.restoreLamp(leader), false);
  await until(() => requests.some(request => request.path.includes(secondHome)));
  assert.equal(requests.filter(request => request.method === 'POST').length, 1);
});

test('opening a saved owner card restores its Wi-Fi access even before it is linked for sharing', async () => {
  const { client, setView } = fixture();
  setView('8'.repeat(32));
  client.hasDevice = () => false;
  const inventory = new DeviceInventory();
  let attempts = 0;
  const setup = { read(id) {
    assert.equal(inventory.get(id).wifiAddress, route.wifiAddress);
    return { route: 'wifi' };
  } };
  const control = linkedDeviceControl({ household: client, inventory, setup,
    async restoreOwnerLamp(id) {
      attempts++;
      inventory.saveVerified({ ...lamp, ...route, accessoryId: null, setupComplete: true }, id);
      return true;
    }
  });
  assert.deepEqual(await control.read(leader), { route: 'wifi' });
  assert.deepEqual(await control.read(leader), { route: 'wifi' });
  assert.equal(attempts, 1);
});

test('a recovered Wi-Fi route retries temporary read failures and preserves authentication errors', () => {
  assert.equal(retryRecoveredWifiRead({ requestDeadline: true }), true);
  assert.equal(retryRecoveredWifiRead({ wifiReadUnavailable: true }), true);
  assert.equal(retryRecoveredWifiRead({ confirmed: true, status: 503 }), true);
  assert.equal(retryRecoveredWifiRead({ needsPassword: true, requestDeadline: true }), false);
  assert.equal(retryRecoveredWifiRead({ confirmed: true, status: 401 }), false);
  assert.equal(retryRecoveredWifiRead(Error('Lamp identity did not match.')), false);
});
