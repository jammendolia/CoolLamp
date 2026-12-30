const cloverEffects = [
  [57, 'Lucky Bloom', 'clover-lucky-bloom'],
  [58, 'Dewdrop', 'clover-dewdrop'],
  [59, 'Diamond Pulse', 'clover-diamond-pulse'],
  [60, 'Diamond Beat', 'clover-diamond-beat'],
  [61, 'Diamond Pulse (Red & Lime)', 'clover-pulse-red-lime'],
  [62, 'Diamond Beat (Red & Lime)', 'clover-beat-red-lime'],
  [63, 'Pinwheel', 'clover-pinwheel'],
  [64, 'Kaleidoscope', 'clover-kaleidoscope'],
  [65, 'KaleidoBeat', 'clover-kaleidobeat']
];
const effectIds = new Set(cloverEffects.map(([id]) => id));
const normalizeName = name => name.trim().toLowerCase().replace(/\s*(&|\band\b)\s*/g, ' & ');
const effectByName = new Map(cloverEffects.flatMap(([id, name, key]) => [[normalizeName(name), id], [key, id]]));
const spectrum = [
  [0, 242, 44], [0, 148, 255], [35, 22, 255], [152, 5, 255],
  [255, 0, 150], [255, 4, 22], [255, 74, 0], [255, 202, 6]
];
const green = [8, 230, 2];
const gold = [255, 175, 24];
const beatTimes = [220, 995, 1710, 2340, 2870, 3640];
const beatStrengths = [.86, .7, .92, .6, .87, .76];
const beatPeriod = 4400;

const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const validNumber = (value, fallback) => Number.isFinite(value) ? value : fallback;
const wrap = (value, length) => ((value % length) + length) % length;
const smooth = amount => amount * amount * (3 - 2 * amount);
const mix = (first, second, amount) => first.map((channel, index) => channel + (second[index] - channel) * amount);
const scale = (rgb, amount) => rgb.map(channel => channel * amount);
const glow = (distance, radius) => clamp(1 - Math.abs(distance) / radius) ** 2;
const fold = phase => smooth(1 - Math.abs(wrap(phase, 2048) - 1024) / 1024);
const distanceFromDiamond = phase => Math.max(0, Math.abs(wrap(phase, 2048) - 1024) - 80);
const enabled = value => value === true || value === 1;

function cloverEffectId(effect, mode) {
  const names = typeof effect === 'string' ? [effect] : [effect?.key, effect?.name];
  const keys = names.filter(name => typeof name === 'string' && name.trim());
  if (keys.length) return keys.map(name => effectByName.get(normalizeName(name))).find(Boolean);
  const id = typeof effect === 'number' ? effect : effect?.id ?? mode;
  return effectIds.has(id) ? id : undefined;
}

function readColor(rgb, fallback) {
  return rgb.every(Number.isFinite) ? rgb.map(channel => clamp(channel, 0, 255)) : fallback;
}

function appearance(id, color, options) {
  const rainbow = id >= 63;
  const redLime = id === 61 || id === 62;
  const automatic = rainbow && !enabled(Array.isArray(color) ? color[0] : color?.enabled);
  const rawPrimary = Array.isArray(color) ? color.slice(1, 4) : [color?.r, color?.g, color?.b];
  const rawAccent = Array.isArray(options) ? options.slice(3, 6) : [options?.r, options?.g, options?.b];
  const primary = readColor([rawPrimary[0], rawPrimary[1], rawPrimary[2]], redLime ? [255, 0, 0] : rainbow ? spectrum[0] : green);
  const rawDual = Array.isArray(options) ? options[2] : options?.dual;
  const dual = rawDual == null ? !rainbow : enabled(rawDual);
  const accent = dual ? readColor([rawAccent[0], rawAccent[1], rawAccent[2]],
    redLime ? [102, 255, 12] : rainbow ? [255, 0, 150] : id === 58 ? [42, 206, 4] : gold) : primary;
  const speed = clamp(validNumber(Array.isArray(options) ? options[0] : options?.speed, 50), 1, 100);
  const intensity = clamp(validNumber(Array.isArray(options) ? options[1] : options?.intensity, 100) / 100);
  return { automatic, primary, accent, speed, intensity };
}

function bloom(phase, clock, primary, accent) {
  const time = wrap(clock, 8192);
  const leaf = wrap(5120 - phase, 8192);
  const advance = (time - 280) * 2 - leaf;
  const fill = Math.min(clamp(.5 + advance / 510), clamp((7880 - time) / 1530));
  const pearl = mix(primary, [255, 255, 130], 174 / 255);
  const light = mix(mix(scale(primary, 36 / 255), primary, fill), pearl, glow(advance, 300));
  return mix(light, accent, glow((time - 4550) * 5 - leaf, 520));
}

function dewdrop(phase, clock, primary, accent) {
  const lag = wrap(clock - phase + 4096, 8192) - 4096;
  const wake = mix(scale(primary, 49 / 255), accent, glow(lag, lag < 0 ? 190 : 1600));
  return mix(wake, mix(primary, [255, 255, 130], 174 / 255), glow(lag, 190));
}

function diamond(phase, clock, primary, accent) {
  const distance = distanceFromDiamond(phase);
  const age = wrap(clock * 1.25, 4096) - 512 - 2 * distance;
  const level = smooth(clamp(1 - Math.abs(age) / (age < 0 ? 400 : 850 + distance * .75)));
  return mix(mix(scale(primary, 9 / 255), primary, level), accent, level ** 3);
}

function previewRhythm(time, distance, travel, before, after) {
  let crest = 0;
  for (let index = 0; index < beatTimes.length; index++) {
    const age = wrap(time - beatTimes[index], beatPeriod) - distance * travel / 944;
    const width = age < 0 ? before : after + distance / 5;
    crest = Math.max(crest, beatStrengths[index] * smooth(clamp(1 - Math.abs(age) / width)));
  }
  return crest;
}

function diamondBeat(phase, time, { primary, accent, speed }) {
  const distance = distanceFromDiamond(phase);
  const glint = glow(944 - distance, 124) * previewRhythm(time - 110, 0, 0, 30, 95) * .65;
  const bass = previewRhythm(time, distance, 1150 - 8 * speed, 115, 230);
  const crest = Math.max(glint, bass);
  const body = .05 + .06 * fold(time / 3) + .08 * previewRhythm(time, 0, 0, 85, 410);
  return mix(mix(scale(primary, body), primary, crest), accent, crest ** 3);
}

function turnPosition(tick) {
  const x = Math.min(tick, 32768 - tick);
  if (x < 1024) return x * x / 2048;
  if (x > 15360) return 15360 - (16384 - x) ** 2 / 2048;
  return x - 512;
}

function prism(phase, clock, mirrored, palette, hueOffset = 0, mid = 0) {
  const tick = wrap(clock, 32768);
  const travel = mirrored ? turnPosition(tick) : tick;
  const hue = wrap(clock / 16 + hueOffset, 2048);
  const tint = value => {
    if (!palette.automatic) return mix(palette.primary, palette.accent, fold(value));
    const step = wrap(value, 2048) / 256;
    const slot = Math.floor(step);
    return mix(spectrum[slot], spectrum[(slot + 1) % 8], step - slot);
  };
  const symmetry = mirrored ? smooth(clamp((fold(clock / 4) - 44 / 255) * 2)) : 0;
  const offset = wrap(phase, 2048);
  if (offset >= 944 && offset <= 1104) {
    const ring = (3 - Math.floor(phase / 2048)) * 512 + (offset - 944) * 512 / 160;
    const spin = ring - travel;
    const blade = scale(tint(hue + spin), (96 + fold(spin + 1024) * 159) / 255);
    const jewel = scale(tint(hue + ring * 2 + travel), (105 + fold(spin * 2) * 150) / 255);
    return mix(blade, jewel, symmetry);
  }

  const leaf = Math.floor(wrap(phase + 1024, 8192) / 2048);
  const arc = wrap(phase + 944, 2048) * 2048 / 1888;
  const head = wrap(travel * 1.25, 2048);
  const blade = distance => {
    const lag = wrap(distance + 256, 2048) - 256;
    const light = 16 + smooth(clamp(1 - Math.abs(lag) / (lag < 0 ? 215 : 1360))) * 239;
    return scale(tint(hue + leaf * 512 - lag / 3), light / 255);
  };
  const reversal = tick > 24576 ? 32768 - tick : tick < 8192 ? -tick : tick - 16384;
  const reverse = mirrored ? smooth(clamp(.5 + reversal / 1530)) : 0;
  const swish = mix(blade(head - arc), blade(arc - head), reverse);
  if (!symmetry) return swish;
  const radius = distanceFromDiamond(phase);
  const pair = (leaf % 2) * 1024;
  const facets = 512 + fold(clock / 8) * 765 + mid * 2;
  const bands = radius * facets / 256 - travel * 2 + pair;
  const reflection = fold(radius * 3 + travel + pair);
  const crystal = scale(tint(hue + pair + radius * 2 + reflection * 510), (26 + fold(bands) * 175 + reflection * 54) / 255);
  return mix(swish, crystal, symmetry);
}

function kaleidoBeat(phase, time, palette) {
  const clock = (time * .69 + 75 * Math.sin(time / 800)) * (palette.speed + 25) / 75;
  const mid = 25 + 75 * previewRhythm(time, 0, 0, 100, 425);
  const hueOffset = Math.floor(time / 3000) * 384 + 384 * smooth(clamp(wrap(time, 3000) / 350));
  const radius = distanceFromDiamond(phase);
  const crest = previewRhythm(time, radius, 810 - 6 * palette.speed, 95, 145);
  const color = scale(prism(phase, clock, true, palette, hueOffset, mid), (155 + mid * 100 / 255) / 255);
  const jewel = palette.automatic ? spectrum[Math.floor(wrap(clock / 16 + hueOffset + radius + 512, 2048) / 256)] : palette.accent;
  const facet = glow(wrap(radius * 6 + clock * 3, 2048) - 1024, 315);
  const sparkle = facet * previewRhythm(time - 90, 0, 0, 35, 135);
  return mix(mix(color, jewel, crest), palette.automatic ? [255, 241, 195] : palette.accent, sparkle);
}

// Clover art follows the normalized factory phase. Zero closes the bottom
// seam, then the right, top and left tips occur at quarter turns. The app can
// simulate beat timing independently of a physical microphone or LED count.
export function createCloverEffectSampler({ effect, mode, color, options, style } = {}) {
  const id = cloverEffectId(effect, mode);
  if (!id || style && style !== 'clover') return null;
  const palette = appearance(id, color, options);
  const { primary, accent, speed, intensity } = palette;
  const rate = speed <= 50 ? (32 + speed * 224 / 50) / 256 : 1 + (speed - 50) * 3 / 50;
  function render(phase, time) {
    const tick = time * rate;
    switch (id) {
      case 57: return bloom(phase, tick, primary, accent);
      case 58: return dewdrop(phase, tick, primary, accent);
      case 59:
      case 61: return diamond(phase, tick, primary, accent);
      case 60:
      case 62: return diamondBeat(phase, time, palette);
      case 65: return kaleidoBeat(phase, time, palette);
      default: return prism(phase, tick, id === 64, palette);
    }
  }
  return (position, seconds) => {
    const phase = wrap(clamp(validNumber(position, 0)) * 8192, 8192);
    const time = Math.max(0, validNumber(seconds, 0)) * 1000;
    return scale(render(phase, time), intensity).map(Math.round);
  };
}
