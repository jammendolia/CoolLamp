import assert from 'node:assert/strict';
import test from 'node:test';
import { createCloverEffectSampler } from '../src/clover-effect-preview.js';

test('every Clover effect can use the lamp catalog name, key or local ID', () => {
  const variants = [
    ['Lucky Bloom', 'clover-lucky-bloom'], ['Dewdrop', 'clover-dewdrop'],
    ['Diamond Pulse', 'clover-diamond-pulse'], ['Diamond Beat', 'clover-diamond-beat'],
    ['Diamond Pulse (Red & Lime)', 'clover-pulse-red-lime'], ['Diamond Beat (Red & Lime)', 'clover-beat-red-lime'],
    ['Pinwheel', 'clover-pinwheel'], ['Kaleidoscope', 'clover-kaleidoscope'], ['KaleidoBeat', 'clover-kaleidobeat']
  ];
  for (const [index, [name, key]] of variants.entries()) {
    const mode = 57 + index;
    const sampler = createCloverEffectSampler({ effect: { name }, style: 'clover' });
    const byKey = createCloverEffectSampler({ effect: key });
    const byMode = createCloverEffectSampler({ mode });
    const colors = new Set();
    for (const seconds of [0, .22, .41, .87, 1.92, 3.27, 4.8, 17, 36]) {
      for (const position of [.034, .125, .25, .375, .5, .675, .875]) {
        const sample = sampler(position, seconds);
        assert.deepEqual(sample, byKey(position, seconds));
        assert.deepEqual(sample, byMode(position, seconds));
        assert.deepEqual(sampler(0, seconds), sampler(1, seconds));
        assert.ok(sample.length === 3 && sample.every(channel => Number.isInteger(channel) && channel >= 0 && channel <= 255));
        colors.add(JSON.stringify(sample));
      }
    }
    assert.ok(colors.size > 3, name + ' should animate');
  }
  assert.equal(createCloverEffectSampler({ effect: 'Unrecognized effect', mode: 59, style: 'clover' }), null);
  assert.equal(createCloverEffectSampler({ effect: 'Diamond Pulse', style: 'sonata' }), null);
});

test('Diamond Pulse peaks at the crossing first and all four tips later, with different palettes', () => {
  const pulse = createCloverEffectSampler({ mode: 59 });
  const redLime = createCloverEffectSampler({ mode: 61 });
  assert.deepEqual(pulse(.125, .4096), [255, 175, 24]);
  assert.deepEqual(redLime(.125, .4096), [102, 255, 12]);
  for (const tip of [0, .25, .5, .75]) {
    assert.ok(pulse(tip, .4096)[0] < 10);
    assert.deepEqual(pulse(tip, 1.92), [255, 175, 24]);
    assert.deepEqual(redLime(tip, 1.92), [102, 255, 12]);
  }
});

test('Diamond Beat launches a sample bass wave that takes time to reach the tip', () => {
  const beat = createCloverEffectSampler({ mode: 60 });
  assert.ok(beat(.125, .22)[0] > beat(.25, .22)[0]);
  assert.ok(beat(.25, .97)[0] > beat(.25, .22)[0]);
  assert.deepEqual(beat(.25, .97), beat(.75, .97));
});

test('Clover preview honors device colors, intensity, and speed', () => {
  const pinwheel = createCloverEffectSampler({ effect: 'Pinwheel',
    color: [1, 100, 0, 0], options: [50, 100, 1, 20, 0, 0]
  });
  assert.ok(pinwheel(.2, .4)[0] > 0);
  assert.deepEqual(pinwheel(.2, .4).slice(1), [0, 0]);
  const faster = createCloverEffectSampler({ effect: 'Diamond Pulse', options: { speed: 100, intensity: 50 } });
  assert.deepEqual(faster(.125, .1024), [128, 88, 12]);
  assert.deepEqual(createCloverEffectSampler({ mode: 65, options: { intensity: 0 } })(.25, .3), [0, 0, 0]);
});
