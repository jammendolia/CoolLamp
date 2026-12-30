const defaultColors = [[0, 255, 0], [255, 255, 0], [255, 0, 0]];

export function meterPixels({ leds, midpoint, motionPath }, colors = defaultColors) {
  if (!Number.isInteger(leds) || leds < 1 || leds > 1024) return [];
  const palette = colors ?? defaultColors;
  const center = Number.isInteger(midpoint) && midpoint > 0 && midpoint < leds ? midpoint : Math.ceil(leds / 2);
  const split = motionPath === 1 ? leds : center;
  return Array.from({ length: leds }, (_, index) => {
    const left = index < split;
    const size = left ? split : leds - split;
    const height = left ? index : leds - 1 - index;
    const maximum = size - 1;
    const zone = height * 100 < maximum * 65 ? 0 : height * 100 < maximum * 80 ? 1 : 2;
    return { size, height, color: palette[zone] };
  });
}

export function meterCoverage(level, { size, height }) {
  return Math.max(0, Math.min(255, level * size - height * 255)) / 255;
}
