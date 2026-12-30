import genericLamp from '../../docs/design/assets/coollamp-icon-64.png';
import clover from '../../docs/design/assets/lamp-clover.svg?raw';
import corkscrew from '../../docs/design/assets/lamp-corkscrew.svg?raw';
import edison from '../../docs/design/assets/lamp-edison.svg?raw';
import helix from '../../docs/design/assets/lamp-helix.svg?raw';
import knot from '../../docs/design/assets/lamp-knot.svg?raw';
import largeHelix from '../../docs/design/assets/lamp-large-helix.svg?raw';
import sonata from '../../docs/design/assets/lamp-sonata.svg?raw';
import trebleClef from '../../docs/design/assets/lamp-trouble-clef.svg?raw';
import { createGroupEffectSampler, createLampEffectSampler } from './lamp-preview-effects.js';

const artwork = new Map(Object.entries({
  clover, corkscrew, edison, helix, knot, 'large-helix': largeHelix, sonata, 'treble-clef': trebleClef
}));
const svgNamespace = 'http://www.w3.org/2000/svg';
const inactiveStroke = '#434b50';
const stillTime = 1.2;
const frameInterval = 1000 / 24;
const templates = new Map();
const previews = new WeakMap();
const observed = new Set();
const visible = new Set();
let sequence = 0;
let intersection;
let removal;
let motion;
let frame = null;
let lastFrame = -Infinity;
let initialized = false;

// Clockwise positions are the four programmed lobe tips. Each crossing is
// halfway between its neighboring tips. The original SVG puts two diagonals
// behind the others, so keep them in their original ribbon's drawing order.
const cloverBridgeHalf = 0.125 * (39 * Math.SQRT2) / (39 * Math.SQRT2 + 17 * Math.PI * 1.5);
const cloverLobeHalf = 0.125 - cloverBridgeHalf;
const cloverPaths = [
  [
    ['M87 131 L48 92', .375, cloverBridgeHalf],
    ['M33 107 L72 146', .875, cloverBridgeHalf]
  ],
  [
    ['M33 131 A17 17 0 1 1 33 107', .75, cloverLobeHalf],
    ['M48 92 A17 17 0 1 1 72 92', .50, cloverLobeHalf],
    ['M87 107 A17 17 0 1 1 87 131', .25, cloverLobeHalf],
    ['M72 146 A17 17 0 1 1 48 146', 0, cloverLobeHalf],
    ['M72 92 L33 131', .625, cloverBridgeHalf],
    ['M48 146 L87 107', .125, cloverBridgeHalf]
  ]
];

// These are the lit parts in the illustrations. The Corkscrew arches and
// Edison threads contain gaps where the back of the frame hides the diffuser.
// Keeping a single strip coordinate across those gaps avoids repeating an
// effect on every visible piece.
const stripIntervals = {
  corkscrew: [[0, .28], [.28, .43], [.48, .59], [.65, .76], [.83, 1]],
  edison: [[0, .58], [.58, .76], [.81, 1]],
  helix: [[.6, .33], [.29, 0]],
  'large-helix': [[.51, .86], [.37, 0]],
  knot: [[0, 1]],
  sonata: [[0, 1]],
  'treble-clef': [[0, 1]]
};

function cloneArtwork(style) {
  if (!templates.has(style)) {
    const markup = document.createElement('template');
    markup.innerHTML = artwork.get(style);
    templates.set(style, markup.content.firstElementChild);
  }
  const node = templates.get(style).cloneNode(true);
  const salt = `lamp-preview-${++sequence}-`;
  const ids = new Map();
  for (const definition of node.querySelectorAll('[id]')) {
    const original = definition.id;
    definition.id = salt + original;
    ids.set(original, definition.id);
  }
  for (const shape of node.querySelectorAll('[fill], [stroke]')) {
    for (const attribute of ['fill', 'stroke']) {
      const source = shape.getAttribute(attribute);
      const id = source?.match(/^url\(#([^\)]+)\)$/)?.[1];
      if (ids.has(id)) shape.setAttribute(attribute, `url(#${ids.get(id)})`);
    }
  }
  node.classList.add('lamp-preview-art');
  node.setAttribute('aria-hidden', 'true');
  node.setAttribute('focusable', 'false');
  node.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  return node;
}

export function createLampPreviewArt(style) {
  if (style === 'trouble-clef') style = 'treble-clef';
  if (!artwork.has(style)) {
    const image = document.createElement('img');
    image.src = genericLamp;
    image.alt = '';
    return image;
  }
  const node = cloneArtwork(style);
  const ribbons = Array.from(node.querySelectorAll('path.lamp-artwork-ribbon'), path => ({
    path, original: path.getAttribute('stroke'), overlay: null
  }));
  previews.set(node, { node, style, ribbons, segments: null, appearance: null });
  node.dataset.effectPreview = 'neutral';
  return node;
}

function svg(name) {
  return document.createElementNS(svgNamespace, name);
}

function measuredSegments(path, target, range, width, lane) {
  const length = path.getTotalLength();
  const count = Math.min(52, Math.max(6, Math.round(length / 4)));
  const point = position => {
    const { x, y } = path.getPointAtLength(position * length);
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  };
  const segments = [];
  for (let index = 0; index < count; index++) {
    const start = index / count;
    const middle = (index + .5) / count;
    const end = (index + 1) / count;
    const segment = svg('polyline');
    segment.setAttribute('points', `${point(start)} ${point(middle)} ${point(end)}`);
    segment.setAttribute('stroke-width', width);
    segment.setAttribute('stroke', inactiveStroke);
    target.append(segment);
    segments.push({ node: segment, lane,
      position: (1 + range[0] + (range[1] - range[0]) * middle) % 1, stroke: inactiveStroke });
  }
  return segments;
}

function buildSegments(preview) {
  return preview.ribbons.flatMap((ribbon, lane) => {
    const overlay = svg('g');
    overlay.setAttribute('fill', 'none');
    overlay.setAttribute('stroke-linecap', 'round');
    overlay.setAttribute('stroke-linejoin', 'round');
    overlay.setAttribute('pointer-events', 'none');
    ribbon.path.after(overlay);
    ribbon.overlay = overlay;
    const width = ribbon.path.getAttribute('stroke-width');
    if (preview.style !== 'clover') {
      const range = stripIntervals[preview.style][lane] ?? [0, 1];
      return measuredSegments(ribbon.path, overlay, range, width, lane);
    }
    return cloverPaths[lane].flatMap(([data, middle, half]) => {
      const guide = svg('path');
      guide.setAttribute('d', data);
      guide.setAttribute('visibility', 'hidden');
      overlay.append(guide);
      const segments = measuredSegments(guide, overlay, [middle - half, middle + half], width, lane);
      guide.remove();
      return segments;
    });
  });
}

function paint(preview, now) {
  if (!preview.node.isConnected || !preview.sampler) return;
  preview.segments ??= buildSegments(preview);
  const seconds = motion?.matches || preview.sampler.animated === false ? stillTime : (now - preview.start) / 1000;
  for (const segment of preview.segments) {
    const rgb = preview.sampler(segment.position, seconds, segment.lane);
    const channel = (value, ambient) => Math.round(Math.max(ambient, Math.min(255, value) * preview.gain));
    const stroke = `rgb(${channel(rgb[0], 47)}, ${channel(rgb[1], 53)}, ${channel(rgb[2], 56)})`;
    if (segment.stroke === stroke) continue;
    segment.stroke = stroke;
    segment.node.setAttribute('stroke', stroke);
  }
}

function animate(now) {
  frame = null;
  if (document.hidden || motion?.matches) return;
  if (now - lastFrame >= frameInterval - 1) {
    lastFrame = now;
    for (const preview of visible) if (preview.sampler?.animated !== false) paint(preview, now);
  }
  scheduleFrame();
}

function scheduleFrame() {
  if (frame !== null || document.hidden || motion?.matches) return;
  for (const preview of visible) {
    if (preview.sampler && preview.sampler.animated !== false) {
      frame = requestAnimationFrame(animate);
      break;
    }
  }
}

function renderVisible() {
  if (document.hidden) return;
  const now = performance.now();
  for (const preview of visible) paint(preview, now);
  scheduleFrame();
}

function unwatch(preview) {
  if (observed.delete(preview)) intersection?.unobserve(preview.node);
  visible.delete(preview);
  if (!observed.size) removal?.disconnect();
}

function initializeObservers() {
  if (initialized) return;
  initialized = true;
  motion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
  motion?.addEventListener?.('change', renderVisible);
  document.addEventListener('visibilitychange', renderVisible);
  if (typeof IntersectionObserver === 'function') {
    intersection = new IntersectionObserver(entries => {
      const now = performance.now();
      for (const entry of entries) {
        const preview = previews.get(entry.target);
        if (!observed.has(preview)) continue;
        if (entry.isIntersecting) {
          visible.add(preview);
          if (!document.hidden) paint(preview, now);
        } else visible.delete(preview);
      }
      scheduleFrame();
    });
  }
  removal = new MutationObserver(() => {
    for (const preview of observed) if (!preview.node.isConnected) unwatch(preview);
  });
}

function watch(preview, repaint) {
  if (!preview.node.isConnected) return;
  initializeObservers();
  if (!observed.has(preview)) {
    if (!observed.size) removal.observe(document.body, { childList: true, subtree: true });
    observed.add(preview);
    if (intersection) intersection.observe(preview.node);
    else {
      visible.add(preview);
      repaint = true;
    }
  }
  if (repaint && visible.has(preview) && !document.hidden) paint(preview, performance.now());
  scheduleFrame();
}

export function setLampPreviewArt(node, { state, effect, scene } = {}) {
  const preview = previews.get(node);
  if (!preview) return;
  const { style } = preview;
  const color = state?.currentColor ?? state?.color;
  const options = state?.currentOptions ?? state?.options;
  const geometry = state?.geometry;
  const selection = scene ? [scene.id, scene.name, scene.position, scene.count, scene.options] :
    [state?.mode, effect?.id, effect?.name ?? effect];
  const key = JSON.stringify([state?.power, state?.brightness, color, options, geometry,
    state?.vuColors, state?.fountainColors, selection, Boolean(scene)]);
  const changed = preview.key !== key;
  if (changed) {
    preview.key = key;
    preview.sampler = state?.power === true ? scene ?
      createGroupEffectSampler({ scene, options: scene.options, position: scene.position, count: scene.count, geometry, style }) :
      createLampEffectSampler({ effect, mode: state.mode, color, options, geometry, style,
        vuColors: state.vuColors, fountainColors: state.fountainColors }) : null;
    const appearance = state?.power === false ? 'off' : preview.sampler ? 'live' : 'neutral';
    node.dataset.effectPreview = appearance;
    const clock = JSON.stringify([Boolean(scene), ...selection.slice(0, 3)]);
    if (preview.clock !== clock || preview.appearance !== appearance) preview.start = performance.now();
    preview.clock = clock;
    preview.appearance = appearance;
    preview.gain = Math.sqrt(Math.min(255, Math.max(0, state?.brightness ?? 100)) / 255);
    for (const ribbon of preview.ribbons) {
      ribbon.path.setAttribute('stroke', appearance === 'neutral' ? ribbon.original : inactiveStroke);
      if (appearance === 'live') ribbon.overlay?.removeAttribute('display');
      else ribbon.overlay?.setAttribute('display', 'none');
    }
  }
  if (preview.sampler) watch(preview, changed);
  else unwatch(preview);
}
