import assert from 'node:assert/strict';
import test from 'node:test';
import { GroupDeletion } from '../src/group-deletion.js';

const coordinator = '110010000002';
const follower = '120010000002';
const incarnation = '1'.repeat(32);
const scope = 'live.phone.home';
const target = { id: coordinator, scope, incarnation };

function fixture() {
  const entries = new Map();
  const addresses = new Map();
  const saved = new Map();
  const writes = [];
  const active = new Set([coordinator, follower]);
  const storage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
  const hooks = { beforeWrite() {}, afterWrite() {} };
  for (const [index, id] of [coordinator, follower].entries()) {
    const name = index ? 'Window lamp' : 'Desk lamp';
    const host = `192.168.80.${index + 20}`;
    const row = { id, name, groupName: index ? '' : 'Study', setupComplete: true,
      accessSource: 'personal', kind: 'lamp', factoryWifiAccess: true, wifiAddress: `http://${host}` };
    const token = `fixture-session-${index}`;
    const sync = { role: index ? 2 : 1, leader: coordinator, version: 3, maxMembers: 32,
      dissolutionV1: true, incarnation, session: `${index + 3}`.repeat(16),
      order: index ? [] : [coordinator, follower].map(id => ({ id, online: true })) };
    const raw = { stateView: 1, deviceId: id, hostname: `test-${index}.local`, name, token,
      mode: 1, brightness: 30, power: true, effects: ['Fire'], colors: [[0, 0, 0, 0]],
      effectOptions: [[50, 0, 0, 0, 0, 0]], firmware: { phase: 0 }, sync };
    entries.set(id, { row, raw });
    addresses.set(host, id);
  }
  const http = { async request(options) {
    const { pathname, hostname } = new URL(options.url);
    const id = addresses.get(hostname);
    const raw = entries.get(id)?.raw;
    assert(raw, 'request must address a reviewed fixture lamp');
    if (!active.has(id)) throw Error('offline');
    if (options.method === 'GET') {
      assert.equal(pathname, '/api/state/current');
      return { status: 200, data: structuredClone(raw) };
    }
    assert.equal(options.headers['X-Lamp-Token'], raw.token);
    const fields = Object.fromEntries(new URLSearchParams(options.data));
    hooks.beforeWrite(id, pathname, fields);
    assert.match([...saved.values()][0], /"dissolve":true/);
    writes.push({ id, pathname, fields });
    if (pathname === '/api/group/remove') {
      assert.equal(id, coordinator);
      assert.equal(fields.session, raw.sync.session);
      assert.equal(fields.order, raw.sync.order.map(row => row.id).join(','));
      assert.equal(entries.get(fields.target).raw.sync.role, 0);
      raw.sync.order = raw.sync.order.filter(row => row.id !== fields.target);
    } else {
      assert.equal(pathname, '/api/sync');
      assert.equal(fields.role, '0');
      assert.equal(fields.expectedIncarnation, incarnation);
      if (id === coordinator) assert.deepEqual(raw.sync.order, [{ id, online: true }]);
      Object.assign(raw.sync, { role: 0, leader: '', incarnation: '', order: [] });
    }
    hooks.afterWrite(id, pathname);
    return { status: 200, data: 'saved' };
  } };
  const build = options => new GroupDeletion(http, { directory: { entry: id => entries.get(id)?.row }, storage, ...options });
  return { build, entries, writes, active, hooks, saved };
}

const owner = { isCurrent: () => true };

test('deletes the reviewed group with fenced follower departure, roster prune, and coordinator stop', async () => {
  const f = fixture();
  const deletion = f.build();
  const reviewed = await deletion.review(target, owner);
  assert.equal(reviewed.name, 'Study');
  assert.deepEqual(reviewed.members.map(member => member.id), [coordinator, follower]);
  assert.equal((await deletion.remove(reviewed, owner)).phase, 'dissolved');
  assert.deepEqual(f.writes.map(({ id, pathname }) => [id, pathname]), [
    [follower, '/api/sync'], [coordinator, '/api/group/remove'], [coordinator, '/api/sync']
  ]);
  assert.deepEqual(deletion.pending(scope), []);
  assert.deepEqual([...f.entries.values()].map(({ raw }) => [raw.mode, raw.power, raw.brightness]), [[1, true, 30], [1, true, 30]]);
});

test('keeps an offline follower visibly pending across relaunch and the active Home is scoped', async () => {
  const f = fixture();
  const initial = f.build();
  f.active.delete(follower);
  const pending = await initial.remove(await initial.review(target, owner), owner);
  assert.equal(pending.phase, 'dissolution-pending');
  assert.deepEqual(f.writes, []);
  const relaunched = f.build();
  assert.deepEqual(relaunched.pending(scope), [{ id: coordinator, incarnation, pendingCount: 1 }]);
  assert.deepEqual(relaunched.pending('live.phone.other-home'), []);
  f.active.add(follower);
  const reviewed = await relaunched.review(target, owner);
  assert.equal(reviewed.pending, true);
  assert.equal((await relaunched.remove(reviewed, owner)).phase, 'dissolved');
  assert.deepEqual(relaunched.pending(scope), []);
});

test('rechecks a saved deletion after the timing lamp becomes ready, without sending a deletion on review', async () => {
  const f = fixture();
  const initial = f.build();
  f.active.delete(follower);
  assert.equal((await initial.remove(await initial.review(target, owner), owner)).phase, 'dissolution-pending');
  f.active.add(follower);
  const deletion = f.build();
  const raw = f.entries.get(coordinator).raw;
  for (const [phase, message] of [[1, /Desk lamp is checking for updates/], [3, /Desk lamp is updating/],
    [4, /Desk lamp is restarting/]]) {
    raw.firmware.phase = phase;
    await assert.rejects(deletion.review(target, owner), { message, recheck: true });
    assert.deepEqual(f.writes, []);
  }
  raw.firmware.phase = 0;
  raw.calibration = { active: true };
  await assert.rejects(deletion.review(target, owner), /Finish setup on Desk lamp/);
  raw.calibration.active = false;
  raw.sync.membershipLocked = true;
  await assert.rejects(deletion.review(target, owner), /Desk lamp reports that group changes are locked/);
  assert.deepEqual(deletion.pending(scope), [{ id: coordinator, incarnation, pendingCount: 1 }]);
  assert.deepEqual(f.writes, []);
  raw.sync.membershipLocked = false;
  raw.firmware.phase = 2;
  const reviewed = await deletion.review(target, owner);
  assert.equal(reviewed.pending, true);
  assert.deepEqual(f.writes, []);
  assert.equal((await deletion.remove(reviewed, owner)).phase, 'dissolved');
  assert.deepEqual(deletion.pending(scope), []);
});

test('finishes a saved deletion if the former timing lamp is already independent and now checking for updates', async () => {
  const f = fixture();
  const initial = f.build();
  f.active.delete(follower);
  assert.equal((await initial.remove(await initial.review(target, owner), owner)).phase, 'dissolution-pending');
  f.active.add(follower);
  const leader = f.entries.get(coordinator).raw;
  Object.assign(leader.sync, { role: 0, leader: '', incarnation: '', order: [] });
  leader.firmware.phase = 1;
  const deletion = f.build();
  const reviewed = await deletion.review(target, owner);
  assert.deepEqual(f.writes, []);
  assert.equal((await deletion.remove(reviewed, owner)).phase, 'dissolved');
  assert.deepEqual(f.writes.map(write => write.id), [follower]);
  assert.deepEqual(deletion.pending(scope), []);
});

test('never writes to a Home after leaving it or to a group replaced after confirmation', async () => {
  for (const change of ['scope', 'incarnation', 'roster']) {
    const f = fixture();
    const deletion = f.build();
    let current = true;
    const scopeGuard = { isCurrent: () => current };
    const review = await deletion.review(target, scopeGuard);
    if (change === 'scope') current = false;
    if (change === 'incarnation') f.entries.get(coordinator).raw.sync.incarnation = '2'.repeat(32);
    if (change === 'roster') f.entries.get(coordinator).raw.sync.order.push({ id: '130010000002', online: false });
    await assert.rejects(deletion.remove(review, scopeGuard), /Home or group selection changed|reviewed group changed|group membership changed/i);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(deletion.pending(scope), []);
  }
});

test('fails closed with unsupported firmware or without local owner access', async () => {
  const f = fixture();
  const deletion = f.build();
  const { sync } = f.entries.get(coordinator).raw;
  sync.dissolutionV1 = false;
  await assert.rejects(deletion.review(target, owner), /compatible lamp firmware/);
  sync.dissolutionV1 = true;
  sync.version = 2;
  await assert.rejects(deletion.review(target, owner), /compatible lamp firmware/);
  f.entries.get(coordinator).row.accessSource = 'household';
  await assert.rejects(deletion.review(target, owner), /Connect to this lamp over Wi-Fi/);
  assert.deepEqual(f.writes, []);
});

test('a Home switch during a departure fences later writes and retains the original Home’s intent', async () => {
  const f = fixture();
  const deletion = f.build();
  let current = true;
  const guard = { isCurrent: () => current };
  const review = await deletion.review(target, guard);
  f.hooks.afterWrite = () => { current = false; };
  await assert.rejects(deletion.remove(review, guard));
  assert.deepEqual(f.writes.map(({ id }) => id), [follower]);
  assert.deepEqual(deletion.pending(scope), [{ id: coordinator, incarnation, pendingCount: 1 }]);
  assert.deepEqual(deletion.pending('live.phone.other-home'), []);
});

test('admits only freshly verified migrated factory routes without reading saved access values', async () => {
  const f = fixture();
  let credentialReads = 0;
  const deletion = f.build({ credential: async () => { credentialReads++; return { value: 'fixture-saved-value' }; } });
  for (const { row } of f.entries.values()) Object.assign(row, { provisional: true, status: 'online' });
  const row = f.entries.get(coordinator).row;
  row.status = 'offline';
  await assert.rejects(deletion.review(target, owner), /Connect to this lamp over Wi-Fi/);
  row.status = 'online';
  row.factoryWifiAccess = false;
  await assert.rejects(deletion.review(target, owner), /Connect to this lamp over Wi-Fi/);
  row.factoryWifiAccess = true;
  assert.equal((await deletion.remove(await deletion.review(target, owner), owner)).phase, 'dissolved');
  assert.equal(credentialReads, 0);
});

test('reads back a lost follower departure without sending it twice', async () => {
  const f = fixture();
  const deletion = f.build();
  f.hooks.afterWrite = id => { if (id === follower) throw Error('transport disconnected after sending'); };
  assert.equal((await deletion.remove(await deletion.review(target, owner), owner)).phase, 'dissolved');
  assert.equal(f.writes.filter(write => write.id === follower).length, 1);
});
