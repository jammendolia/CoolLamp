import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrangeLamps } from '../src/device-placement.js';

const leader = { id: 'leader', name: 'Fixture lamp B', online: true };
const member = { id: 'member', name: 'Fixture lamp A', online: false };
const spare = { id: 'spare', name: 'Treble Clef' };
const roster = (online, checkedAt = 10000) => ({ id: leader.id, checkedAt, members: [leader, { ...member, online }] });
const ids = rows => rows.map(row => row.id);

test('the same lamp appears once, under the group only while subscribed', () => {
  const saved = [leader, member, spare];
  const active = arrangeLamps(saved, roster(true), new Map(), member);
  assert.deepEqual(ids(active.individual), [spare.id]);
  assert.deepEqual(ids(active.playing), [leader.id, member.id]);
  const inactive = arrangeLamps(saved, roster(false), new Map(), member);
  assert.deepEqual(ids(inactive.individual), [member.id, spare.id]);
  assert.deepEqual(ids(inactive.playing), [leader.id]);
});

test('a known inactive follower can be offered without a saved individual record', () => {
  const group = roster(false);
  assert.deepEqual(ids(arrangeLamps([spare], group, new Map(), member).individual), [spare.id, member.id]);
  assert.deepEqual(ids(arrangeLamps([spare], group, new Map(), null).individual), [spare.id]);
});

test('a verified pause moves a follower promptly and a later subscription can move it back', () => {
  const observations = new Map([[member.id, { at: 9000, state: { role: 2, leader: leader.id, active: false, paused: true } }]]);
  const paused = arrangeLamps([member], roster(true), observations);
  assert.deepEqual(ids(paused.individual), [member.id]);
  assert.deepEqual(ids(paused.playing), [leader.id]);
  const rejoined = arrangeLamps([member], roster(true, 13000), observations);
  assert.deepEqual(ids(rejoined.individual), []);
  assert.deepEqual(ids(rejoined.playing), [leader.id, member.id]);
});
