import assert from 'node:assert/strict';
import test from 'node:test';
import { EmptyGroups } from '../src/empty-groups.js';
import { SavedGroupChanges } from '../src/saved-group-changes.js';

const leader = '100000000001';
const first = '100000000002';
const second = '100000000003';
const scope = 'personal';
const incarnation = '1'.repeat(32);
const replacementIncarnation = '2'.repeat(32);
const currentHome = { isCurrent: () => true };

function fixture(followers) {
  const values = new Map();
  const emptyGroups = new EmptyGroups({ getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) });
  const reviewed = { scope, id: leader, incarnation, name: 'Reading', members: [leader, ...followers].map(id => ({ id, name: id })) };
  let stopped = false;
  let replacement = [first];
  const actions = [];
  const hooks = { get stopped() { return stopped; }, set stopped(value) { stopped = value; } };
  const deletion = {
    coordinatorIsIndependent: async () => stopped,
    review: async () => reviewed,
    async remove(target) {
      assert.equal(target.incarnation, incarnation);
      assert.equal(emptyGroups.list(scope)[0].phase, 'preparing');
      actions.push('dissolve');
      stopped = true;
      return { phase: 'dissolved', coordinatorStopped: true };
    }
  };
  const enrollment = {
    async create(ids, { beforeCreate, allowSingle }) {
      assert.equal(allowSingle, true);
      assert.equal(stopped, true);
      await beforeCreate({ leaderId: ids[0], protocol: 3, proof: 'a'.repeat(64) });
      assert.deepEqual(emptyGroups.list(scope)[0].attempt.ids, ids);
      actions.push(['create', ...ids]);
      replacement = [...ids];
      return { leaderStatus: 'ready' };
    },
    async checkCreation(attempt) {
      assert.equal(attempt.proof, 'a'.repeat(64));
      return { status: 'ready', leaderId: attempt.leaderId, incarnation: replacementIncarnation, memberIds: replacement };
    },
    async add(id, ids, { expectedIncarnation, expectedMembers }) {
      assert.equal(id, first);
      assert.equal(expectedIncarnation, replacementIncarnation);
      assert.deepEqual(expectedMembers, [first]);
      actions.push(['add', ...ids]);
      replacement = [...replacement, ...ids];
    }
  };
  const directory = {
    entry: () => ({ accessSource: 'personal', status: 'online', wifiAddress: 'http://192.168.80.10', group: { leader, incarnation } }),
    setGroupName(id, groupIncarnation, name, { requireStorage }) {
      assert.equal(requireStorage, true);
      actions.push(['name', id, groupIncarnation, name]);
      return true;
    }
  };
  const changes = new SavedGroupChanges({ emptyGroups, deletion, enrollment, directory, refresh: async () => {},
    onDissolved() { assert.equal(emptyGroups.list(scope)[0].phase, 'empty'); } });
  return { actions, changes, emptyGroups, hooks, reviewed };
}

test('removing the last lamp leaves a named empty group in the same Home', async () => {
  const f = fixture([]);
  const pending = await f.changes.prepareRemoval(f.reviewed, [], currentHome);
  assert.equal(pending.phase, 'preparing');
  assert.deepEqual(await f.changes.finishRemoval(pending, currentHome), { status: 'empty' });
  assert.deepEqual(f.actions, ['dissolve']);
  assert.equal(f.emptyGroups.entry(scope, pending.id).name, 'Reading');
  assert.deepEqual(f.emptyGroups.list('other-home'), []);
});

test('removing the timing lamp creates the named replacement only from the remaining lamps', async () => {
  const f = fixture([first, second]);
  const pending = await f.changes.prepareRemoval(f.reviewed, [first, second], currentHome);
  assert.deepEqual(await f.changes.finishRemoval(pending, currentHome), { status: 'ready', leaderId: first });
  assert.deepEqual(f.actions, ['dissolve', ['create', first, second], ['name', first, replacementIncarnation, 'Reading']]);
  assert.deepEqual(f.emptyGroups.list(scope), []);
});

test('resuming after a relaunch verifies the new timing lamp before adding only missing members', async () => {
  const f = fixture([first, second]);
  const pending = await f.changes.prepareRemoval(f.reviewed, [first, second], currentHome);
  f.hooks.stopped = true;
  const empty = f.emptyGroups.finish(scope, pending.id, incarnation);
  const waiting = f.changes.saveAttempt(empty, { ids: [first, second], leaderId: first, protocol: 3, proof: 'a'.repeat(64) }, currentHome.isCurrent);
  assert.deepEqual(await f.changes.finishRemoval(waiting, currentHome), { status: 'ready', leaderId: first });
  assert.deepEqual(f.actions, [['add', second], ['name', first, replacementIncarnation, 'Reading']]);
});

test('keeps the empty group after the lamp stopped before its saved transition finished', async () => {
  const f = fixture([]);
  const pending = await f.changes.prepareRemoval(f.reviewed, [], currentHome);
  f.hooks.stopped = true;
  assert.deepEqual(await f.changes.finishRemoval(pending, currentHome), { status: 'empty' });
  assert.deepEqual(f.actions, []);
  assert.equal(f.emptyGroups.entry(scope, pending.id).phase, 'empty');
});

test('abandons an unstarted transition when the verified group changes before removal', async () => {
  const f = fixture([first]);
  const pending = await f.changes.prepareRemoval(f.reviewed, [first], currentHome);
  f.reviewed.members.push({ id: second, name: 'Another lamp' });
  await assert.rejects(f.changes.finishRemoval(pending, currentHome), /before removal started/);
  assert.deepEqual(f.actions, []);
  assert.deepEqual(f.emptyGroups.list(scope), []);
});
