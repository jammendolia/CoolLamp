import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { groupScenes } from '../../mobile/src/group-scenes.js';
import { createGroupEffectSampler, createLampEffectSampler } from '../src/lamp-preview-effects.js';

test('every firmware registry effect has a bounded preview sampler', () => {
  const source = readFileSync(new URL('../../LampEffectRegistry.h', import.meta.url), 'utf8');
  const entries = [...source.matchAll(/\bX\((\d+),\s*"([^"]+)",\s*"([^"]+)"/g)];
  assert.ok(entries.length >= 55);
  for (const [, value, name, key] of entries) {
    const id = Number(value);
    const style = id >= 57 ? 'clover' : 'helix';
    const byName = createLampEffectSampler({ effect: { id, name }, style });
    const byKey = createLampEffectSampler({ effect: { id, key }, style });
    assert.equal(typeof byName, 'function', name);
    assert.equal(typeof byKey, 'function', key);
    const frames = [0, 0.12, 0.4, 0.8, 1.8, 4.5, 12, 32].map(seconds =>
      Array.from({ length: 21 }, (_, index) => byName(index / 20, seconds)));
    for (const pixels of frames) for (const color of pixels) {
      assert.ok(color.length === 3 && color.every(value => Number.isInteger(value) && value >= 0 && value <= 255), name);
    }
    if (id >= 21 && id <= 29) {
      assert.equal(byName.animated, false, name);
      assert.deepEqual(frames[0], frames.at(-1), name);
    } else {
      assert.notEqual(new Set(frames.map(frame => JSON.stringify(frame))).size, 1, name);
    }
  }
});

test('whole-strip VU travels from one end while the original rises toward the center', () => {
  const geometry = { leds: 60, midpoint: 21, motionPath: 0 };
  const split = createLampEffectSampler({ effect: 'VU Meter', style: 'treble-clef', geometry });
  const whole = createLampEffectSampler({ effect: 'VU Meter (Whole Strip)', style: 'treble-clef', geometry });
  assert.deepEqual(split(0.99, 0), [0, 255, 0]);
  assert.deepEqual(split(0.35, 0), [0, 0, 0]);
  assert.deepEqual(whole(0.99, 0), [0, 0, 0]);
  assert.deepEqual(whole(0, 0), [0, 255, 0]);
  assert.deepEqual(whole(0.72, 1.8), [255, 255, 0]);
  assert.deepEqual(whole(0.82, 1.8), [255, 0, 0]);
  const custom = createLampEffectSampler({ effect: 'VU Meter', vuColors: [[20, 190, 170], [40, 45, 170], [90, 0, 170]] });
  assert.deepEqual(custom(0, 0), [20, 190, 170]);
});

test('verified color overrides are used and unknown explicit effects stay unanimated', () => {
  const solid = createLampEffectSampler({ effect: 'Custom solid', color: [1, 16, 80, 202] });
  assert.deepEqual(solid(0.55, 20), [16, 80, 202]);
  assert.equal(createLampEffectSampler({ effect: 'Future fire', mode: 4 }), null);
  assert.equal(createLampEffectSampler({ effect: 'Future Clover', mode: 59, style: 'clover' }), null);
  assert.equal(typeof createLampEffectSampler({ effect: 'Diamond Beat', mode: 60, style: 'clover' }), 'function');
  assert.equal(createLampEffectSampler({ effect: 'Diamond Beat', mode: 60, style: 'helix' }), null);
});

test('group scenes use their own palette and lamp order independently from solo effects', () => {
  const options = { primary: [36, 0, 146], secondary: [255, 80, 0], intensity: 90 };
  for (const scene of groupScenes.slice(1)) {
    const sample = createGroupEffectSampler({ scene, options, position: 1, count: 2 });
    assert.equal(typeof sample, 'function', scene.name);
    assert.ok(sample(0.5, 20).every(value => Number.isInteger(value) && value >= 0 && value <= 255), scene.name);
  }
  const first = createGroupEffectSampler({ scene: { id: 1, name: 'Portal' }, options, position: 0, count: 2 });
  const second = createGroupEffectSampler({ scene: { id: 1, name: 'Portal' }, options, position: 1, count: 2 });
  assert.deepEqual(first(0, 0), [32, 0, 131]);
  assert.deepEqual(second(0.18, 0), [0, 0, 0]);
  assert.equal(createGroupEffectSampler({ scene: { id: 1, name: 'Unrecognized scene' } }), null);
});
