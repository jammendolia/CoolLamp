import artwork from '../../docs/design/assets/lamp-trouble-clef.svg?raw';
import '../../docs/design/assets/lamp-effect-art.css';
import { meterCoverage, meterPixels } from './vu-meter.js';

const effectAnimations = new Map([
  ['fire', 'fire'],
  ['pacifica', 'pacifica'],
  ['aurora', 'aurora']
]);
const categoryAnimations = new Map([
  ['fire', 'fire'],
  ['calm', 'pacifica'],
  ['color', 'aurora']
]);
const solidColors = new Map([
  ['white', '#fff4e2'], ['red', '#ff3025'], ['green', '#38d56b'],
  ['blue', '#4586ff'], ['purple', '#b25dff'], ['pink', '#ff64af'],
  ['yellow', '#ffd84b'], ['cyan', '#24d3e3']
]);
const svgNamespace = 'http://www.w3.org/2000/svg';
const meters = new WeakMap();
const previewLevels = { quiet: 42, normal: 126, loud: 191, peak: 237 };
// Artwork follows the continuous light from the base, around both loops and into the curl.
const clefLightPath = 'M52 176 C56 147 59 106 62 73 C65 58 77 44 76 27 C76 15 67 8 56 8 C43 8 32 17 32 31 C32 49 50 63 67 81 C91 105 110 130 103 149 C97 170 75 175 54 170 C33 165 18 151 19 134 C20 118 34 109 50 111 C66 113 75 122 74 133 C74 142 66 149 56 152';

export function mountClefArt(container) {
  container.innerHTML = artwork.replaceAll('clef-', `${container.id}-`);
  const ribbon = container.querySelector('.lamp-artwork-ribbon');
  ribbon.setAttribute('pathLength', '100');
  ribbon.classList.add('effect-ribbon');
  const meter = document.createElementNS(svgNamespace, 'g');
  meter.classList.add('clef-meter');
  const trace = document.createElementNS(svgNamespace, 'path');
  trace.setAttribute('d', clefLightPath);
  trace.setAttribute('fill', 'none');
  trace.setAttribute('stroke', 'none');
  meter.append(trace);
  container.querySelector('svg').insertBefore(meter, container.querySelector('.lamp-artwork-base'));
  meter.setAttribute('visibility', 'hidden');
  meters.set(container, { group: meter, trace, key: '' });
}

export function showClefLight(container, state) {
  const active = state?.power === true;
  const name = active ? state.effect.name.toLowerCase() : '';
  const meter = name === 'vu meter' && Boolean(state.geometry);
  const solid = name === 'custom solid';
  const color = solid && state.color ? `rgb(${state.color.r} ${state.color.g} ${state.color.b})` : solidColors.get(name);
  const animation = active && !solid && !color && (effectAnimations.get(name) || categoryAnimations.get(state.effect.category));
  container.dataset.effectPreview = meter ? 'meter-preview' : animation || (color ? 'solid' : active ? 'steady' : 'off');
  container.dataset.motion = animation ? 'playing' : 'paused';
  if (color) container.style.setProperty('--clef-solid', color);
  else container.style.removeProperty('--clef-solid');
  const brightness = active ? Math.max(0.38, Math.min(1, state.brightness / 255)) : 0.68;
  container.style.setProperty('--clef-brightness', String(brightness));
  showMeterPreview(container, meter ? state : null);
}

function showMeterPreview(container, state) {
  const meter = meters.get(container);
  if (!state) {
    meter.group.setAttribute('visibility', 'hidden');
    return;
  }
  const key = JSON.stringify([state.geometry, state.vuColors]);
  if (meter.key !== key) {
    // Measure the SVG once its page is visible.
    if (!container.getClientRects().length) return;
    const pixels = meterPixels(state.geometry, state.vuColors);
    const length = meter.trace.getTotalLength();
    const radius = Math.min(2.65, length / Math.max(1, pixels.length) * 0.44);
    const dots = pixels.map((pixel, index) => {
      const point = meter.trace.getPointAtLength(length * (index + 0.5) / pixels.length);
      const dot = document.createElementNS(svgNamespace, 'circle');
      dot.setAttribute('cx', point.x.toFixed(2));
      dot.setAttribute('cy', point.y.toFixed(2));
      dot.setAttribute('r', radius.toFixed(2));
      dot.setAttribute('fill', `rgb(${pixel.color.join(' ')})`);
      for (const [name, level] of Object.entries(previewLevels)) {
        dot.style.setProperty(`--meter-${name}`, String(meterCoverage(level, pixel)));
      }
      return dot;
    });
    meter.group.replaceChildren(meter.trace, ...dots);
    meter.key = key;
  }
  meter.group.removeAttribute('visibility');
}
