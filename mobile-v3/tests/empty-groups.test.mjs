import assert from 'node:assert/strict';
import test from 'node:test';
import { EmptyGroups } from '../src/empty-groups.js';

const scope = 'personal';
const otherHome = 'live.installation.other';
const coordinator = '24eae26e9e9c';
const follower = '5894af4aec24';
const secondFollower = '24eae26e9e9d';
const incarnation = '1'.repeat(32);
const target = { id: coordinator, incarnation, name: '  Upstairs den  ', remaining: [follower, secondFollower] };
const attempt = { ids: [follower, secondFollower], leaderId: follower, protocol: 3, proof: '3'.repeat(64) };

function fixture() {
  const records = new Map();
  const storage = {
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value)
  };
  return { records, storage, groups: new EmptyGroups(storage) };
}

test('persists a preparing record and its exact remaining roster before marking it empty', () => {
  const { groups, storage } = fixture();
  const preparing = groups.prepare(scope, target);
  assert.deepEqual(preparing, { scope, id: `${coordinator}.${incarnation}`, coordinatorId: coordinator, incarnation,
    name: 'Upstairs den', phase: 'preparing', remaining: [follower, secondFollower], attempt: null });
  assert.ok(Object.isFrozen(preparing) && Object.isFrozen(preparing.remaining));

  const reopened = new EmptyGroups(storage);
  assert.deepEqual(reopened.list(scope), [preparing]);
  assert.deepEqual(reopened.entry(scope, preparing.id), preparing);
  assert.deepEqual(reopened.prepare(scope, { ...target, name: 'Other title' }), preparing);
  assert.throws(() => reopened.prepare(scope, { ...target, remaining: [secondFollower, follower] }), /membership changed/);
  assert.throws(() => reopened.finish(scope, preparing.id, '2'.repeat(32)), /group changed/);
  const empty = reopened.finish(scope, preparing.id, incarnation);
  assert.equal(empty.phase, 'empty');
  assert.deepEqual(reopened.finish(scope, empty.id, incarnation), empty);
  assert.deepEqual(groups.list(scope), [empty]);
});

test('keeps groups scoped and allows the same coordinator to leave another empty group', () => {
  const { groups } = fixture();
  const first = groups.prepare(scope, target);
  groups.finish(scope, first.id, incarnation);
  const next = groups.prepare(scope, { ...target, incarnation: '2'.repeat(32), name: 'Movie night' });
  const other = groups.prepare(otherHome, target);
  assert.equal(other.id, first.id);
  assert.equal(groups.entry('live.unrelated.home', first.id), null);
  assert.deepEqual(groups.list(null), []);
  assert.notEqual(first.id, next.id);
  assert.equal(groups.rename(scope, first.id, 'Reading').name, 'Reading');
  assert.equal(groups.entry(otherHome, other.id).name, other.name);
  assert.equal(groups.remove(scope, first.id), true);
  assert.equal(groups.remove(scope, first.id), false);
  assert.deepEqual(groups.list(scope), [next]);
  assert.deepEqual(groups.list(otherHome), [other]);
});

test('remembers one creation attempt while the empty group is retained', () => {
  const { groups, records, storage } = fixture();
  const preparing = groups.prepare(scope, target);
  assert.throws(() => groups.saveAttempt(scope, preparing.id, attempt), /Finish saving/);
  groups.finish(scope, preparing.id, incarnation);
  const attempted = groups.saveAttempt(scope, preparing.id, { ...attempt, privateInvite: 'never persisted' });
  const reopened = new EmptyGroups(storage);
  assert.deepEqual(reopened.entry(scope, preparing.id).attempt, attempt);
  assert.ok(Object.isFrozen(attempted.attempt) && Object.isFrozen(attempted.attempt.ids));
  assert.ok([...records.values()].every(value => !value.includes('never persisted')));
  assert.deepEqual(reopened.saveAttempt(scope, preparing.id, attempt), attempted);
  assert.throws(() => reopened.saveAttempt(scope, preparing.id, { ...attempt, proof: '4'.repeat(64) }), /current group setup/);
  assert.deepEqual(reopened.entry(scope, preparing.id).attempt, attempt);
  assert.equal(reopened.clearAttempt(scope, preparing.id).attempt, null);
  assert.equal(groups.entry(scope, preparing.id).name, 'Upstairs den');
  assert.deepEqual(reopened.saveAttempt(scope, preparing.id, { ...attempt, proof: '4'.repeat(64) }).attempt,
    { ...attempt, proof: '4'.repeat(64) });
});

test('rejects invalid names, IDs, remaining lamps and proof metadata', () => {
  const { groups } = fixture();
  for (const invalid of [
    { ...target, id: 'too short' },
    { ...target, incarnation: '0'.repeat(32) },
    { ...target, name: ' ' },
    { ...target, name: '💡'.repeat(17) },
    { ...target, name: 'Invalid\u0000name' },
    { ...target, remaining: [follower, follower] },
    { ...target, remaining: [coordinator] },
    { ...target, remaining: [undefined] }
  ]) assert.throws(() => groups.prepare(scope, invalid));
  assert.throws(() => groups.prepare('../../other', target), /owns this group/);
  assert.deepEqual(groups.list(scope), []);
  const preparing = groups.prepare(scope, { ...target, remaining: undefined });
  assert.deepEqual(preparing.remaining, []);
  groups.finish(scope, preparing.id, incarnation);
  for (const invalid of [
    { ...attempt, ids: [] },
    { ...attempt, ids: [follower, follower] },
    { ...attempt, leaderId: coordinator },
    { ...attempt, protocol: 1 },
    { ...attempt, proof: 'wrong' }
  ]) assert.throws(() => groups.saveAttempt(scope, preparing.id, invalid));
  assert.equal(groups.entry(scope, preparing.id).attempt, null);
});

test('fails closed when empty groups cannot be persisted or cannot be verified', () => {
  const failed = new EmptyGroups({ getItem: () => null, setItem() { throw Error('write failed'); } });
  const dropped = new EmptyGroups({ getItem: () => null, setItem() {} });
  for (const groups of [failed, dropped]) {
    assert.throws(() => groups.prepare(scope, target), /Couldn’t save/);
    assert.deepEqual(groups.list(scope), []);
  }

  const { groups, records } = fixture();
  const first = groups.prepare(scope, target);
  const [key] = records.keys();
  const invalid = JSON.stringify({ version: 1, groups: [first, { ...first }] });
  records.set(key, invalid);
  assert.deepEqual(groups.list(scope), []);
  assert.throws(() => groups.prepare(scope, target), /Couldn’t read/);
  assert.throws(() => groups.remove(scope, first.id), /Couldn’t read/);
  assert.equal(records.get(key), invalid);
});
