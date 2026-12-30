import assert from 'node:assert/strict';
import test from 'node:test';
import { meterCoverage, meterPixels } from '../src/vu-meter.js';

test('the 59-LED meter rises from both ends toward the calibrated boundary', () => {
  const pixels = meterPixels({ leds: 59, midpoint: 20, motionPath: 0 });
  assert.equal(pixels.length, 59);
  assert.deepEqual([pixels[0], pixels[19], pixels[20], pixels[58]].map(({ size, height }) => [size, height]),
    [[20, 0], [20, 19], [39, 38], [39, 0]]);
  assert.ok(pixels.every(pixel => meterCoverage(0, pixel) === 0));
  assert.ok(pixels.every(pixel => meterCoverage(255, pixel) === 1));
  assert.equal(meterCoverage(100, pixels[0]), 1);
  assert.equal(meterCoverage(100, pixels[19]), 0);
  assert.equal(meterCoverage(100, pixels[20]), 0);
  assert.equal(meterCoverage(100, pixels[58]), 1);
  assert.ok(meterCoverage(100, pixels[7]) > 0 && meterCoverage(100, pixels[7]) < 1);
});

test('the saved palette follows firmware thresholds on each side', () => {
  const colors = [[4, 18, 200], [120, 4, 120], [200, 70, 0]];
  const pixels = meterPixels({ leds: 59, midpoint: 20, motionPath: 0 }, colors);
  assert.equal(pixels[12].color, colors[0]);
  assert.equal(pixels[13].color, colors[1]);
  assert.equal(pixels[15].color, colors[1]);
  assert.equal(pixels[16].color, colors[2]);
  assert.equal(pixels[34].color, colors[0]);
  assert.equal(pixels[33].color, colors[1]);
  assert.equal(pixels[28].color, colors[1]);
  assert.equal(pixels[27].color, colors[2]);
});

test('a whole-strip meter does not bend back at the saved center', () => {
  const pixels = meterPixels({ leds: 59, midpoint: 20, motionPath: 1 });
  assert.equal(pixels[0].height, 0);
  assert.equal(pixels[58].height, 58);
  assert.deepEqual(pixels[0].color, [0, 255, 0]);
  assert.deepEqual(pixels[45].color, [255, 255, 0]);
  assert.deepEqual(pixels[58].color, [255, 0, 0]);
});
