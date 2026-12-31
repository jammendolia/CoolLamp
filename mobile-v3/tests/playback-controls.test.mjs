import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { lampPlaybackView } from '../src/playback-controls.js';

const groupId = '001122334455';
const state = group => ({ power: true, brightness: 128, mode: 1, group });

test('standalone and paused lamps expose individual controls', () => {
  const standalone = lampPlaybackView({ route: 'wifi', setupComplete: true, groupId,
    state: state({ role: 0, active: false, paused: false, leader: null, canControl: true }) });
  assert.deepEqual(standalone, { following: false, ownGroup: false, waiting: false, separate: false,
    controls: true, openGroup: false, useSeparately: false, returnToGroup: false });

  const paused = lampPlaybackView({ route: 'bluetooth', setupComplete: true, groupId,
    state: state({ role: 2, active: false, paused: true, leader: groupId, canControl: true }) });
  assert.equal(paused.controls, true);
  assert.equal(paused.returnToGroup, true);
  assert.equal(paused.openGroup, true);
});

test('active and waiting followers keep individual controls fenced behind group actions', () => {
  const active = lampPlaybackView({ route: 'wifi', setupComplete: true, groupId,
    state: state({ role: 2, active: true, paused: false, leader: groupId, canControl: false }) });
  assert.equal(active.controls, false);
  assert.equal(active.openGroup, true);
  assert.equal(active.useSeparately, true);

  const waiting = lampPlaybackView({ route: 'wifi', setupComplete: true, groupId,
    state: state({ role: 2, active: false, paused: false, leader: groupId, canControl: false }) });
  assert.equal(waiting.controls, false);
  assert.equal(waiting.useSeparately, true);
  assert.equal(waiting.returnToGroup, false);
});

test('a coordinating lamp can go solo and return when its firmware supports it', () => {
  const context = { route: 'wifi', setupComplete: true, groupId };
  const group = { role: 1, active: true, paused: false, leader: groupId, canControl: false };
  const legacy = lampPlaybackView({ ...context, state: state(group) });
  assert.equal(legacy.openGroup, true);
  assert.equal(legacy.controls, false);
  assert.equal(legacy.useSeparately, false);

  const capable = { ...group, coordinatorSoloV1: true };
  const joined = lampPlaybackView({ ...context, state: state(capable) });
  assert.equal(joined.openGroup, true);
  assert.equal(joined.useSeparately, true);
  assert.equal(joined.controls, false);

  const solo = lampPlaybackView({ ...context, state: state({ ...capable, active: false, paused: true, canControl: true }) });
  assert.equal(solo.openGroup, true);
  assert.equal(solo.returnToGroup, true);
  assert.equal(solo.controls, true);
});

test('an unverified or unreachable group cannot accept changes from an individual card', () => {
  const active = state({ role: 2, active: true, paused: false, leader: groupId, canControl: false });
  assert.equal(lampPlaybackView({ state: active, route: null, setupComplete: true, groupId }).useSeparately, false);
  assert.equal(lampPlaybackView({ state: active, route: 'wifi', setupComplete: false, groupId }).useSeparately, false);
  const unidentified = state({ role: 2, active: false, paused: false, leader: null, canControl: false });
  assert.equal(lampPlaybackView({ state: unidentified, route: 'wifi', setupComplete: true, groupId: null }).useSeparately, false);
});

test('return reconciliation temporarily fences every individual and group mutation', () => {
  const view = lampPlaybackView({ route: 'wifi', setupComplete: true, groupId, checkingReturn: true,
    state: state({ role: 2, active: false, paused: true, leader: groupId, canControl: true }) });
  assert.equal(view.controls, false);
  assert.equal(view.returnToGroup, false);
});

test('the solo control surface has one effect wheel alongside power and brightness', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const detail = html.slice(html.indexOf('<section id="device-detail"'), html.indexOf('<section id="group"'));
  for (const id of ['detail-power', 'detail-brightness', 'detail-effect-wheel', 'detail-return-to-group']) {
    assert.match(detail, new RegExp(`id="${id}"`));
  }
  assert.match(detail, /id="detail-effect-wheel"[^>]+role="listbox"/);
  assert.doesNotMatch(detail, /detail-effect-options|detail-effect-picker|detail-all-effects|group-scene|scene-picker/i);
});

test('the group uses one wheel for both labeled playback styles', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const group = html.slice(html.indexOf('<section id="group"'));
  assert.match(group, /id="group-mode-mirror"[^>]*>Mirror<\/button>/);
  assert.match(group, /id="group-mode-across"[^>]*>Across the room<\/button>/);
  assert.equal(group.match(/class="effect-wheel"/g)?.length, 1);
  assert.match(group, /id="group-effect-wheel"/);
  assert.doesNotMatch(group, /<select[^>]+(?:effect|scene)[^>]*>/);
});
