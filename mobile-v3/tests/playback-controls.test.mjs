import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { lampPlaybackView, quickEffects } from '../src/playback-controls.js';

const groupId = '001122334455';
const state = group => ({ power: true, brightness: 128, mode: 1, group });

test('standalone and paused lamps expose individual controls without group-only actions', () => {
  const standalone = lampPlaybackView({ route: 'wifi', setupComplete: true, groupId,
    state: state({ role: 0, active: false, paused: false, leader: null, canControl: true }) });
  assert.deepEqual(standalone, { following: false, ownGroup: false, waiting: false, separate: false,
    controls: true, openGroup: false, useSeparately: false, returnToGroup: false });

  const paused = lampPlaybackView({ route: 'bluetooth', setupComplete: true, groupId,
    state: state({ role: 2, active: false, paused: true, leader: groupId, canControl: true }) });
  assert.equal(paused.controls, true);
  assert.equal(paused.returnToGroup, true);
  assert.equal(paused.openGroup, false);
});

test('active and waiting followers keep individual controls fenced behind group actions', () => {
  const active = lampPlaybackView({ route: 'wifi', setupComplete: true, groupId,
    state: state({ role: 2, active: true, paused: false, leader: groupId, canControl: false }) });
  assert.equal(active.controls, false);
  assert.equal(active.openGroup, true);

  const waiting = lampPlaybackView({ route: 'wifi', setupComplete: true, groupId,
    state: state({ role: 2, active: false, paused: false, leader: groupId, canControl: false }) });
  assert.equal(waiting.controls, false);
  assert.equal(waiting.useSeparately, true);
  assert.equal(waiting.returnToGroup, false);
});

test('return reconciliation temporarily fences every individual and group mutation', () => {
  const view = lampPlaybackView({ route: 'wifi', setupComplete: true, groupId, checkingReturn: true,
    state: state({ role: 2, active: false, paused: true, leader: groupId, canControl: true }) });
  assert.equal(view.controls, false);
  assert.equal(view.returnToGroup, false);
});

test('solo quick effects match group preferences and fall back to the lamp catalog', () => {
  const catalog = ['Solid', 'Aurora', 'Fire', 'VU Meter', 'Pacifica', 'Rainbow'].map((name, index) => ({ id: index + 1, name }));
  assert.deepEqual(quickEffects(catalog).map(effect => effect.name), ['VU Meter', 'Fire', 'Pacifica', 'Aurora']);
  assert.deepEqual(quickEffects(catalog.slice(0, 1)).map(effect => effect.name), ['Solid']);
  assert.deepEqual(quickEffects([], 4), []);
});

test('the solo control surface has power, brightness and effects but no group scenes', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const detail = html.slice(html.indexOf('<section id="device-detail"'), html.indexOf('<section id="group"'));
  for (const id of ['detail-power', 'detail-brightness', 'detail-effect-options', 'detail-effect-picker', 'detail-return-to-group']) {
    assert.match(detail, new RegExp(`id="${id}"`));
  }
  assert.doesNotMatch(detail, /group-scene|scene-picker/i);
});
