import { groupScenes, groupSceneSettings } from '../../mobile/src/group-scenes.js';

const int = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const rgb = value => Array.isArray(value) && value.length === 3 && value.every(channel => int(channel, 0, 255));
const palette = value => Array.isArray(value) && value.length >= 2 && value.length <= 4 && value.every(rgb) ?
  Object.freeze(value.map(color => Object.freeze([...color]))) : undefined;

export function lampPreviewScene(sync) {
  if (![1, 2, 3].includes(sync?.version) || ![1, 2].includes(sync.role) ||
      sync.paused || !int(sync.scene, 1, 255) ||
      (sync.role === 2 && sync.active !== true && !sync.count)) return null;
  const count = int(sync.count, 1, 32) ? sync.count : undefined;
  const position = count && int(sync.position, 0, count - 1) ? sync.position : undefined;
  const name = groupScenes.find(entry => entry.id === sync.scene)?.name;
  let options;
  try { options = groupSceneSettings(sync); } catch { /* The scene can still be named. */ }
  return Object.freeze({ id: sync.scene, name, count, position, options });
}

// The directory has already checked the response identity. Retain just the
// fields the drawing needs, and keep them out of persisted device records.
export function lampPreviewFromState(raw) {
  if (typeof raw?.power !== 'boolean' || !int(raw.brightness, 1, 255) || !int(raw.mode, 1, 255)) return null;
  const name = Array.isArray(raw.effects) ? raw.effects[raw.mode - 1] : undefined;
  const color = raw.colors?.[raw.mode - 1];
  const options = raw.effectOptions?.[raw.mode - 1];
  const currentColor = Array.isArray(color) && color.length === 4 && int(color[0], 0, 1) && rgb(color.slice(1)) ?
    Object.freeze([...color]) : undefined;
  const currentOptions = Array.isArray(options) && options.length === 6 && int(options[0], 1, 100) &&
    int(options[1], 0, 100) && int(options[2], 0, 1) && rgb(options.slice(3)) ? Object.freeze([...options]) : undefined;
  const geometry = int(raw.leds, 1, 1024) ? Object.freeze({
    leds: raw.leds,
    midpoint: int(raw.midpoint, 1, raw.leds - 1) ? raw.midpoint : undefined,
    ...(int(raw.motionPath, 0, 1) && { motionPath: raw.motionPath })
  }) : undefined;
  const state = Object.freeze({ power: raw.power, brightness: raw.brightness, mode: raw.mode,
    currentColor, currentOptions, geometry, vuColors: palette(raw.vuColors), fountainColors: palette(raw.fountainColors) });
  return Object.freeze({
    state, effect: typeof name === 'string' && name.length > 0 && name.length <= 96 ? name : undefined,
    scene: lampPreviewScene(raw.sync)
  });
}
