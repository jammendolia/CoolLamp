import { groupScenes } from '../../mobile/src/group-scenes.js';
import { createCloverEffectSampler } from './clover-effect-preview.js';

const black = [0, 0, 0];
const white = [255, 255, 255];
const pink = [255, 60, 110];
const blue = [35, 160, 255];
const bass = [255, 65, 0];
const mids = [0, 230, 130];
const treble = [75, 30, 255];
const meter = [[0, 255, 0], [255, 255, 0], [255, 0, 0]];
const rainbow = [[255, 0, 0], [255, 255, 0], [0, 255, 0], [0, 255, 255], [0, 0, 255], [255, 0, 255], [255, 0, 0]];
const heat = [black, [170, 0, 0], [255, 105, 0], [255, 226, 75], white];
const solids = [white, [255, 0, 0], [0, 255, 0], [0, 0, 255], [144, 0, 255], [255, 35, 85], [255, 255, 0], [0, 255, 255], pink];

// Registry order matches LampEffectRegistry.h. Names let older or extended
// catalogs identify an animation without guessing from the effect's category.
const keys = [
  '', 'pacifica', 'aurora', 'rain', 'fire', 'split-fire-rising', 'split-fire-falling',
  'split-fire-rising-reversed-colors', 'blue-gas-fire', 'witch-fire', 'purple-fire', 'embers', 'lava', 'plasma',
  'rainbow', 'rainbow-glitter', 'confetti', 'comet-collision', 'sinelon', 'bpm', 'juggle',
  'white', 'red', 'green', 'blue', 'purple', 'pink', 'yellow', 'cyan', 'custom-solid',
  'droplets-rising', 'lightning-storm', 'color-tide', 'fireflies', 'heartbeat', 'shooting-stars',
  'breathing-glow', 'lava-blobs', 'droplets-falling', 'sound-glow', 'sound-meter', 'spectrum-rise',
  'bass-launch', 'spectral-embers', 'beat-bloom', 'three-band-fountain', 'vu-meter', 'rainbow-embers',
  'edison-filament', 'edison-eureka', 'edison-orbit', 'edison-induction', 'edison-sound-filament',
  'sonata-aria', 'sonata-duet', 'sonata-cadenza', 'vu-meter-whole-strip'
];
const aliases = new Map([
  ['split-fire', 5], ['split-fire-outward', 6], ['split-fire-reversed-colors', 7],
  ['rainbow-with-glitter', 15], ['rainbow-with-sparkles', 15], ['bouncing-droplets-rising', 30],
  ['bouncing-droplets-outward', 38], ['bouncing-droplets-falling', 38], ['filament', 48], ['eureka', 49],
  ['orbit', 50], ['induction', 51], ['sound-filament', 52], ['aria', 53], ['duet', 54], ['cadenza', 55]
]);
const knownEffects = new Map(keys.slice(1).map((key, index) => [key, index + 1]));
const clamp = value => Math.min(1, Math.max(0, value));
const wrap = value => value - Math.floor(value);
const wave = phase => 0.5 + 0.5 * Math.sin(phase * Math.PI * 2);
const triangle = phase => 1 - Math.abs(2 * wrap(phase) - 1);
const glow = (at, center, radius) => clamp(1 - Math.abs(at - center) / radius);
const ring = (at, center, radius) => clamp(1 - Math.abs(wrap(at - center + 0.5) - 0.5) / radius);
const blend = (first, second, strength) => first.map((value, index) => value + (second[index] - value) * strength);
const shade = (rgb, strength) => rgb.map(value => value * strength);
const cover = (height, level) => clamp((level - height) * 38 + 0.5);

function add(...colors) {
  return colors.reduce((sum, rgb) => [sum[0] + rgb[0], sum[1] + rgb[1], sum[2] + rgb[2]], black);
}

function palette(colors, position) {
  const scaled = clamp(position) * (colors.length - 1);
  const slot = Math.min(colors.length - 2, Math.floor(scaled));
  return blend(colors[slot], colors[slot + 1], scaled - slot);
}

function hash(value) {
  const mixed = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  return ((mixed ^ (mixed >>> 16)) >>> 0) / 0xffffffff;
}

function noise(position, time) {
  const x = Math.floor(position), y = Math.floor(time);
  const fade = fraction => fraction * fraction * (3 - 2 * fraction);
  const a = hash(x * 719 + y * 1783), b = hash((x + 1) * 719 + y * 1783);
  const c = hash(x * 719 + (y + 1) * 1783), d = hash((x + 1) * 719 + (y + 1) * 1783);
  const near = a + (b - a) * fade(position - x);
  const far = c + (d - c) * fade(position - x);
  return near + (far - near) * fade(time - y);
}

function key(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') : '';
}

function effectId(effect, mode) {
  const entry = typeof effect === 'string' ? { name: effect } : effect;
  const names = [key(entry?.key), key(entry?.name)].filter(Boolean);
  for (const name of names) {
    const id = knownEffects.get(name) ?? aliases.get(name);
    if (id) return id;
  }
  return names.length ? null : entry?.id ?? entry?.localId ?? mode;
}

function rgb(value) {
  const channels = Array.isArray(value) ? value : [value?.r, value?.g, value?.b];
  return channels.length === 3 && channels.every(channel => Number.isInteger(channel) && channel >= 0 && channel <= 255) ? channels : null;
}

function rgbZones(value, fallback) {
  return Array.isArray(value) && value.length === 3 && value.every(rgb) ? value.map(rgb) : fallback;
}

function temperature(position, time) {
  // Two scales give a rising body of flame and faster wisps at its edge.
  return clamp((1 - position) * 0.86 + noise(position * 8 - time * 3.8, time * 4) * 0.49 - 0.24);
}

function sparkles(at, time, density, tint) {
  const age = wrap(time), pulse = Math.sin(age * Math.PI) ** 2;
  let light = black;
  for (let index = 0; index < density; index++) {
    const seed = Math.floor(time + index * 0.37) * 23 + index * 17;
    const center = hash(seed);
    light = add(light, shade(tint(seed), glow(at, center, 0.033) * pulse));
  }
  return light;
}

function audioLevel(time) {
  // A repeatable meter demonstration rises through green, yellow and red.
  const phrase = 0.18 + 0.81 * wave(time / 3.6 - 0.25) ** 0.75;
  return clamp(phrase * (0.81 + 0.2 * wave(time * 2.7 + 0.1)));
}

function movingHeight(position, geometry, wholeStrip) {
  if (wholeStrip) return position;
  const { leds, midpoint } = geometry ?? {};
  const split = Number.isInteger(leds) && Number.isInteger(midpoint) && midpoint > 0 && midpoint < leds
    ? midpoint / leds : 0.5;
  return position < split ? position / split : (1 - position) / (1 - split);
}

function appearanceOf(color, options) {
  const primary = Array.isArray(color) ? color[0] ? rgb(color.slice(1)) : null : color?.enabled ? rgb(color) : null;
  const tuning = Array.isArray(options) ?
    { speed: options[0], intensity: options[1], dual: options[2], r: options[3], g: options[4], b: options[5] } : options;
  return {
    primary,
    secondary: tuning?.dual ? rgb(tuning) : null,
    speed: Number.isFinite(tuning?.speed) ? Math.max(1, Math.min(100, tuning.speed)) : 50,
    intensity: Number.isFinite(tuning?.intensity) ? clamp(tuning.intensity / 100) : null
  };
}

export function createLampEffectSampler({ effect, mode, color, options, style, geometry, vuColors, fountainColors } = {}) {
  const id = effectId(effect, mode);
  if (!Number.isInteger(id) || id < 1 || id >= keys.length) {
    return createCloverEffectSampler({ effect, mode, color, options, style, geometry });
  }
  const { primary, secondary, speed, intensity } = appearanceOf(color, options);
  const wholeStrip = id === 56 || geometry?.motionPath === 1 || style === 'sonata';
  const vuPalette = rgbZones(vuColors, meter);
  const spectrum = [primary ?? bass, primary ? blend(primary, secondary ?? primary, 0.5) : mids, secondary ?? primary ?? treble];
  const fountain = rgbZones(fountainColors, spectrum);
  // The lamp scales its animation clock from one eighth to four times normal.
  // Sound-driven effects follow the audio clock even when animation speed changes.
  const rate = (id >= 39 && id <= 47 || id === 52 || id === 56) ? 1 :
    speed <= 50 ? (32 + speed * 224 / 50) / 256 : 1 + (speed - 50) * 3 / 50;
  const sample = (position, seconds) => {
    const x = clamp(position), time = seconds * rate;
    const h = movingHeight(x, geometry, wholeStrip);
    const pixels = soloPixel(id, x, h, time, primary, secondary, vuPalette, spectrum, fountain);
    return shade(pixels, intensity ?? (id === 31 ? 0.35 : 1)).map(channel => Math.round(clamp(channel / 255) * 255));
  };
  sample.animated = id < 21 || id > 29;
  return sample;
}

function soloPixel(id, x, h, t, primary, secondary, vuPalette, spectrum, fountain) {
  const tint = (amount, first, second = first) => blend(primary ?? first, secondary ?? (primary ? primary : second), clamp(amount));
  if (id >= 21 && id <= 29) {
    return tint(x, solids[id - 21]);
  }
  if (id >= 4 && id <= 10) {
    const level = temperature(id === 4 ? x : id === 6 ? 1 - h : h, t);
    if (primary) return shade(tint(h, primary), level);
    if (id === 7) return palette(heat, 1 - level * 0.67);
    if (id === 8) return shade(blend([0, 45, 255], [190, 220, 255], level ** 3), level);
    if (id === 9) return shade(blend([0, 182, 38], [180, 255, 104], level ** 3), level);
    if (id === 10) return shade(blend([130, 0, 255], [230, 176, 255], level ** 3), level);
    return palette(heat, level);
  }
  if (id >= 39 && id <= 47 || id === 56) {
    const level = audioLevel(t);
    const pulses = [wave(t * 1.6), wave(t * 2.3 + 0.3), wave(t * 3.4 + 0.15)];
    const spectral = blend(blend(spectrum[0], spectrum[1], pulses[0]), spectrum[2], pulses[2] * 0.8);
    if (id === 39) return shade(tint(h, pink, blue), 1 - (1 - level) ** 2);
    if (id === 40) return shade(tint(h, pink, blue), cover(h, level));
    if (id === 41) return add(shade(spectral, cover(h, level)), shade(primary ?? white, glow(h, Math.min(1, level + 0.09), 0.029) * level));
    if (id === 42 || id === 44) {
      const travel = wrap(t / (id === 42 ? 1.16 : 0.79));
      return shade(spectral, glow(h, id === 42 ? travel : 1 - travel, 0.17) * (1 - 0.68 * travel));
    }
    if (id === 45) return add(...fountain.map((color, index) => shade(color, cover(h, level * pulses[index]) * 0.70)));
    if (id === 46 || id === 56) return shade(vuPalette[h < 0.65 ? 0 : h < 0.8 ? 1 : 2], cover(h, level));
    const flame = shade(blend(spectrum[0], spectrum[1], h / 3), cover(h, level * pulses[0]) * (0.62 + 0.38 * noise(h * 70, t * 22)));
    return add(flame, sparkles(x, t * 1.8, 2, seed => shade(id === 47 ? palette(rainbow, hash(seed + 9)) : spectrum[2], level)));
  }
  if (id >= 48 && id <= 52) return edisonPixel(id, x, t, primary, secondary);
  if (id >= 53 && id <= 55) return sonataPixel(id, x, t, primary ?? [185, 110, 255], secondary ?? [60, 185, 255]);
  switch (id) {
    case 1: {
      const waveA = wave(x * 2.3 - t * 0.22), waveB = wave(x * 3.9 + t * 0.27);
      const depth = palette([[3, 14, 44], [0, 61, 123], [8, 164, 121]], (waveA + waveB) / 2);
      return primary ? shade(tint(x, primary), 0.18 + 0.72 * waveA * waveB) :
        add(depth, shade([165, 217, 238], clamp((waveA * waveB - 0.79) * 2)));
    }
    case 2: {
      const ribbon = noise(x * 4.1, t * 0.58), fold = wave(x * 1.5 + t * 0.23);
      const aurora = primary ? tint(fold, primary) :
        palette([[5, 191, 75], [0, 204, 170], [46, 72, 255], [151, 44, 215]], noise(x * 2.9, t * 0.32));
      return shade(aurora, 0.12 + 0.8 * ribbon * fold);
    }
    case 3: {
      const head = wrap(1 - h - t * (x < 0.5 ? 0.41 : 0.48));
      const tail = Math.max(0, 1 - wrap(head * 3) / 0.28);
      return shade(tint(h, [128, 160, 255]), tail);
    }
    case 11: {
      const ember = clamp((noise(x * 29, t * 1.45) - 0.48) * 1.55);
      return shade(tint(ember, [245, 28, 7], [255, 155, 26]), 0.05 + 0.85 * ember ** 2);
    }
    case 12: {
      const blob = clamp((noise(x * 3.9 - t * 0.68, t * 0.7) - 0.32) * 1.48);
      return shade(tint(blob, [242, 17, 5], [255, 142, 13]), blob);
    }
    case 13: {
      const plasma = (wave(x * 3.2 + t * 0.56) + wave(x * 1.6 - t * 0.41)) / 2;
      return shade(tint(plasma, [15, 71, 255], [223, 31, 190]), 0.25 + 0.75 * plasma);
    }
    case 14:
    case 15: {
      const band = primary ? tint(x, primary) : palette(rainbow, wrap(x + t * 0.17));
      return id === 14 ? band : add(band, sparkles(x, t * 2.5, 2, () => white));
    }
    case 16: return add(shade(tint(x, [81, 19, 92]), 0.09), sparkles(x, t * 2.3, 5, seed =>
      primary ? tint(hash(seed + 1), primary) : palette(rainbow, hash(seed + 1))));
    case 17: {
      const head = triangle(t / 6) / 2;
      return add(shade(primary ?? [34, 90, 255], glow(x, head, 0.145) ** 2),
        shade(secondary ?? [255, 133, 0], glow(x, 1 - head, 0.145) ** 2),
        shade(white, clamp((head - 0.44) * 15) * glow(x, 0.5, 0.15)));
    }
    case 18: return shade(primary ? tint(x, primary) : palette(rainbow, wrap(t / 6)),
      glow(x, wave(t * 0.23), 0.14) ** 2);
    case 19: {
      const phases = [[140, 0, 230], [238, 16, 134], [255, 69, 12], [36, 51, 215], [140, 0, 230]];
      return shade(primary ? tint(x, primary) : palette(phases, wrap(x * 1.85 + t * 0.13)), 0.26 + 0.74 * wave(t * (62 / 60) + x * 1.8));
    }
    case 20: return add(...Array.from({ length: 8 }, (_, dot) => shade(primary ?
      tint(dot / 7, primary) : palette(rainbow, dot / 8), glow(x, wave(t * (0.18 + dot * 0.033) + dot / 7), 0.06) ** 2)));
    case 30:
    case 38: return add(...Array.from({ length: 5 }, (_, drop) => {
      const phase = wrap(t / 6.2 + drop * 0.178);
      const travel = phase < 0.45 ? (phase / 0.45) ** 2 : 1 - Math.abs(Math.sin(phase * 22)) * (1 - phase) * 0.65;
      return shade(tint(drop % 2, pink, blue), glow(h, id === 30 ? travel : 1 - travel, 0.11));
    }));
    case 31: {
      const age = wrap(t / 8.6), flash = glow(age, 0.075, 0.068) ** 2;
      return add(shade(tint(1, [190, 215, 255], blue), 0.03),
        shade(tint(0, [190, 215, 255], blue), flash * noise(x * 13, t * 4)));
    }
    case 32: return tint(wave(x * 0.66 - t * 0.13), pink, blue);
    case 33: return add(...Array.from({ length: 8 }, (_, dot) => {
      const center = hash(dot + 11) * 0.9 + wave(t * 0.15 + dot * 0.13) * 0.1;
      return shade(tint(dot % 2, [255, 200, 60], blue), glow(x, center, 0.043) * wave(t * 0.23 + dot * 0.21) ** 2);
    }));
    case 34: return add(...[0, 0.14].map((start, index) => {
      const age = wrap(t / 4.2) - start;
      return age >= 0 && age < 0.41 ? shade(tint(index, pink, blue), glow(h, 1 - age / 0.41, 0.13) * (1 - age / 0.41)) : black;
    }));
    case 35: return add(shade(tint(1, pink, blue), 0.025), ...[0, 0.32, 0.64].map((start, index) => {
      const cycle = t / 5.6 + start, age = wrap(cycle);
      const point = (Math.floor(cycle) + index) % 2 ? x : 1 - x;
      return age < 0.32 ? shade(tint(index % 2, pink, blue), glow(point, age * 4.1 - 0.12, 0.12) ** 2) : black;
    }));
    case 36: {
      const breath = wave(t / 7.2);
      return shade(tint(breath, pink, blue), 0.045 + 0.955 * breath);
    }
    case 37: return add(...Array.from({ length: 5 }, (_, blob) => shade(tint(blob / 4, pink, blue),
      glow(x, wave(t / (7 + blob) + blob / 5), 0.14 + wave(t * 0.09 + blob * 0.18) * 0.15) * 0.43)));
    default: return black;
  }
}

function edisonPixel(id, x, t, a, b) {
  const input = a ?? [255, 80, 0], accent = b ?? (a ? input : blue);
  const warmed = id === 48 || id === 49 || id === 52;
  const first = warmed ? blend(accent, input, 220 / 255) : input;
  const second = warmed ? blend(accent, input, 90 / 255) : accent;
  // Edison firmware places its stem at 0–36, bulb loop at 37–123,
  // and lower coils from 127 through the tail.
  const stem = x < 37 / 222, loop = !stem && x < 124 / 222, coil = x >= 127 / 222;
  const loopPath = clamp((x * 222 - 37) / 87);
  const bulbHeight = triangle(loopPath);
  const breath = triangle(t / 8.2);
  if (id === 48) return shade(loop ? first : second, loop ? 0.82 + 0.14 * breath : coil ? 0.17 + 0.07 * breath : 0.10);
  if (id === 49) {
    const phase = wrap(t / 16.4) * 4;
    const level = phase < 1 ? coil ? cover(clamp((1 - x) / 0.43), phase) * 0.58 : 0.04 :
      phase < 1.5 ? stem ? cover(x / (37 / 222), (phase - 1) * 2) * 0.76 : coil ? 0.38 : 0.06 :
      phase < 2 ? loop ? cover(bulbHeight, (phase - 1.5) * 2) * 0.90 : 0.22 : (loop ? 0.89 : 0.19) * clamp((4 - phase) * 2);
    return shade(loop ? first : second, level);
  }
  if (id === 50) return loop ? add(shade(first, ring(loopPath, t / 8.2, 0.11)),
    shade(second, 0.04 + ring(loopPath, 1 - t / 8.2, 0.11))) : shade(second, 0.05);
  if (id === 51) {
    const phase = wrap(t / 8.2);
    const level = phase < 0.375 ? coil ? glow(clamp((1 - x) / 0.43), phase / 0.375, 0.17) : 0.04 :
      phase < 0.875 ? loop ? glow(bulbHeight, (phase - 0.375) * 2, 0.19) : 0.08 : loop ? 0.36 * (1 - phase) * 8 : 0.09;
    return shade(loop ? first : second, level);
  }
  return shade(loop ? first : second, loop ? 0.06 + audioLevel(t * 1.7) * 0.8 : coil ? 0.04 + audioLevel(t) * 0.78 : 0.08);
}

function sonataPixel(id, x, t, first, second) {
  const background = shade(second, 4 / 255);
  if (id === 53) {
    const phase = wrap(t / 16.384), head = triangle(phase);
    const wake = clamp(head + (phase < 0.5 ? -0.0915 : 0.0915));
    return add(background, shade(second, glow(x, wake, 0.32) * 0.27), shade(first, glow(x, head, 0.168) * 0.84));
  }
  if (id === 54) {
    const head = triangle(t / 8.192);
    return add(background, shade(first, glow(x, head, 0.153) * 0.88), shade(second, glow(x, 1 - head, 0.153) * 0.84));
  }
  return add(background, ...[0, 0.25, 0.5].map((offset, index) => {
    const phase = wrap(t / 8.192 + offset);
    return shade(index === 1 ? second : first, glow(x, phase, 0.10) * triangle(phase));
  }));
}

export function createGroupEffectSampler({ scene, options, position = 0, count = 1, geometry, style } = {}) {
  const name = key(typeof scene === 'string' ? scene : scene?.name);
  const equivalent = groupScenes.find(value => key(value.name) === name);
  const id = equivalent?.id ?? (name ? null : (typeof scene === 'number' ? scene : scene?.id));
  if (!Number.isInteger(id) || id < 1 || id > 32) return null;
  const primary = rgb(options?.primary) ?? [70, 220, 255];
  const secondary = rgb(options?.secondary) ?? [255, 65, 170];
  const speed = Number.isFinite(options?.speed) ? Math.min(100, Math.max(1, options.speed)) : 50;
  const intensity = Number.isFinite(options?.intensity) ? clamp(options.intensity / 100) : 0.85;
  const total = Number.isInteger(count) && count > 0 && count <= 32 ? count : 1;
  const slot = Number.isInteger(position) && position >= 0 && position < total ? position : 0;
  return (position, seconds) => {
    const h = movingHeight(clamp(position), geometry, geometry?.motionPath === 1 || style === 'sonata');
    const time = seconds / (2.2 - speed * 0.016);
    const pixels = groupPixel(id, h, time, slot, total, primary, secondary);
    return shade(pixels, intensity).map(channel => Math.round(clamp(channel / 255) * 255));
  };
}

function groupPixel(id, h, t, slot, count, primary, secondary) {
  const at = (slot + (slot % 2 ? 1 - h : h)) / count;
  const phase = t / count, head = wrap(phase);
  const paired = amount => blend(primary, secondary, clamp(amount));
  const level = audioLevel(t);
  const beat = Math.floor(t * 1.2), age = wrap(t * 1.2);
  const ambient = shade(paired(wave(h * 1.7 - t * 0.21 + slot / count)), 0.19);
  switch (id) {
    case 1: return shade(paired(wrap(Math.floor(phase) * 0.184)), clamp(1 - wrap(head - at) * count / 0.34));
    case 2: return shade(paired(Math.floor(phase) % 2), glow(at, triangle(phase / 2), 0.28 / count));
    case 3: return shade(paired(slot % 2 ? 0.88 : 0.10), cover(h, level * wave(t * (slot % 2 ? 1.8 : 0.78))) * (0.78 + 0.22 * wave(t + h)));
    case 4: return beat % count === slot || beat % 4 === 3 ? shade(paired(wrap(beat * 0.224)), glow(h, age, 0.40) * (1 - age)) : black;
    case 5: return add(shade(primary, ring(at, head, 0.76 / count)), shade(secondary, ring(at, head + 0.5, 0.76 / count)));
    case 6: return shade(paired(0.71), glow(wrap(t / 3.2 + (slot / count) * 0.26), 0.18, 0.09) * (0.55 + 0.45 * noise(h * 16, t * 3)));
    case 7: return add(shade(paired(h), cover(h, level * 0.78) * noise(h * 29, t * 6)), shade(paired(wrap(beat * 0.286)), ring(at, head, 0.21 / count)));
    case 8: return paired(triangle((t - slot - h) / 2));
    case 9: {
      const period = 2 + (count - 1) / 3, turn = Math.floor(t / period);
      const where = turn % 2 ? count - 1 - slot : slot;
      const stage = wrap(t / period) * period;
      if (stage < 1) return where === 0 ? shade(paired(turn % 2), glow(h, 1 - stage ** 2, 0.18)) : black;
      if (stage < period - 1) return shade(paired(turn % 2), glow(where, (stage - 1) * 3, 1) * glow(h, 0, 0.21));
      return where === count - 1 ? shade(paired(turn % 2), glow(h, 1 - (period - stage) ** 2, 0.18)) : black;
    }
    case 10: {
      const turn = Math.floor(t / 3), note = Math.floor(t) % 3;
      return turn % count === slot ? shade(paired(hash(turn + note * 37)), glow(h, wrap(t) * 1.55, 0.27)) : black;
    }
    case 11: return add(...[0, 1, 2, 3].map(star => {
      const seed = hash(slot * 41 + star * 173);
      const light = Math.floor(t * 3) % (count * 4) === slot * 4 + star ? 1 : 0.18 + wave(t * 1.1 + seed) * 0.24;
      return shade(paired(seed), glow(h, 0.05 + seed * 0.9, 0.054) * light);
    }));
    case 12: {
      const surface = triangle(t / 4 + slot / count);
      return add(shade(paired(h), cover(h, surface) * 0.63), shade(secondary, glow(h, surface, 0.067)));
    }
    case 13: {
      const stage = wrap(t / (count + 2)) * (count + 2);
      const flash = stage >= count || Math.floor(stage) === slot ? glow(wrap(stage), 0.33, 0.33) : 0.06;
      return add(...[0, 1, 2].map(fly => shade(paired(hash(slot * 103 + fly * 57)),
        glow(h, 0.14 + hash(slot * 83 + fly * 73) * 0.68 + triangle(t * 0.31 + fly) * 0.13, 0.069) * flash)));
    }
    case 14: {
      const source = Math.floor(t / 3) % count, stage = wrap(t / 3) * 3;
      if (stage < 1 && slot === source) return shade(primary, glow(h, stage ** 2, 0.17));
      if (stage >= 1.25 && slot === (source + 1) % count) {
        const drop = (stage - 1.25) / 1.75;
        return shade(paired(wrap(h + source * 0.263)), glow(h, 1 - drop, 0.27) * (1 - drop) * noise(h * 32, t * 12));
      }
      return black;
    }
    case 15: {
      const stage = wrap(t / (2 * count + 2)) * (2 * count + 2);
      if (stage < 1 || stage >= 1 + 2 * count) return slot === 0 ? shade(white, glow(h, triangle(stage / 2), 0.23)) : black;
      return shade(palette(rainbow, at * 0.83), glow(at, triangle((stage - 1) / (count * 2)), 0.53 / count));
    }
    case 16: {
      const role = count === 2 ? slot : slot % 3;
      if (role === 0) return shade(primary, cover(h, level) * level);
      const ribbon = role === 1 ? shade(paired(0.55), glow(h, wrap(t), 0.28) * level) : black;
      return add(ribbon, role === 2 || count === 2 ? sparkles(h, t * 3, 2, () => shade(secondary, level)) : black);
    }
    case 17: {
      const target = Math.floor(beat / 8) % 2 ? count - 1 - beat % count : beat % count;
      return slot === target || (beat % 5 === 3 && slot === count - 1 - target) ?
        shade(slot === target ? primary : secondary, glow(h, age, 0.36) * (1 - age)) : black;
    }
    case 18: {
      const pulse = wrap(t / 3 - slot / count * triangle(t / 48) * 0.33);
      return shade(paired(slot / Math.max(1, count - 1)), (0.59 + 0.41 * h) *
        Math.max(glow(pulse, 0.11, 0.083), glow(pulse, 0.33, 0.11) * 0.75));
    }
    case 19: return add(ambient, shade(primary, cover(h, level * 0.88) * level), shade(secondary, ring(h, t * 0.33 + slot / count, 0.20) * level));
    case 20: return add(ambient, ...[0, 1, 2].map(index => shade(paired(index / 2),
      ring(h, (index % 2 ? -1 : 1) * t * (0.27 + index * 0.09) + index / 3, 0.34) * level * 0.68)));
    case 21: return add(ambient, shade(paired(wrap(beat * 0.144)), ring(h, age + slot / count / 3, 0.32) * (1 - age) * level));
    case 22: return add(ambient, shade(primary, (0.2 + 0.55 * wave(t * 0.24 + slot / count)) * level), shade(secondary, wave(h * 4 + t * 1.5) ** 6 * level * 0.47));
    case 23: return add(ambient, shade(paired(wave(t * 0.33 + h * 0.36 + slot / count + beat / 6)), 0.35 + level * 0.49));
    case 24: return add(ambient, shade(primary, ring(h, t * 0.37, 0.31) * level), shade(secondary, ring(h, 0.5 - t * 0.37, 0.31) * level));
    case 25: return add(ambient, shade(paired(wrap(beat * 0.145 + slot / count)), glow(Math.abs(h - hash(beat + slot * 27)), age * 0.65, 0.18) * (1 - age) * level));
    case 26: return add(ambient, shade(primary, cover(h, level) * (1 - age) * 0.40),
      shade(secondary, ring(h, t * 0.43 + slot / count, 0.25) * level), sparkles(h, t * 2.5, 2, () => shade(secondary, level * 0.48)));
    case 27: return add(ambient, shade(paired(wave(h * 2.7 + t * 0.26 - slot / count)), 0.32 + wave(h * 3.5 - t * 0.34) * 0.52));
    case 28: return add(ambient, shade(primary, ring(h, t * 0.35 + slot / count, 0.21)), shade(secondary, ring(h, 0.61 - t * 0.29 + slot / count, 0.25)));
    case 29: return add(ambient, shade(paired(wave(h * (2.1 + level * 2) - t * 0.35)), 0.23 + wave(h * 2.3 - t * 0.68) * level * 0.66));
    case 30: return add(ambient, shade(paired(wave(h * 2.9 + (beat % 2 ? age : -age) * 0.37 + slot / count)), 0.3 + wave(h * 3.1 + t * 0.39) * 0.49));
    case 31: return add(ambient, shade(paired(wrap(beat * 0.21)), ring(h * 2.7, age * 2.7 + slot / count, 0.24) * (1 - age * 0.67) * level));
    case 32: return add(ambient, ...[0, 1, 2].map(index => shade(paired(index / 2),
      wave(h * (0.83 + index * 0.37) + t * (0.14 + index * 0.07) + slot / count) ** 3 * (0.24 + level * 0.32))));
    default: return black;
  }
}
