import test from 'node:test';
import assert from 'node:assert/strict';
import { mountEffectWheel } from '../src/effect-wheel.js';

const entries = [
  { id: 46, name: 'VU Meter' },
  { id: 57, name: 'Lucky Bloom' },
  { id: 21, name: 'White', available: false },
  { id: 1, name: 'Pacifica' },
  { id: 4, name: 'Fire' }
];

function wheelFixture() {
  const listeners = new Map();
  const attributes = new Map();
  const height = 40;
  const element = {
    clientHeight: height * 3, clientTop: 0, scrollTop: 0, isConnected: true, children: [],
    getBoundingClientRect() { return { top: 10 }; },
    setAttribute(key, value) { attributes.set(key, value); },
    removeAttribute(key) { attributes.delete(key); },
    getAttribute(key) { return attributes.get(key); },
    addEventListener(name, listener) { listeners.set(name, listener); },
    replaceChildren(...children) {
      this.children = children;
      for (const child of children) child.parentElement = this;
    },
    ownerDocument: {
      createElement() {
        const properties = new Map();
        return {
          dataset: {},
          getBoundingClientRect() {
            const index = element.children.indexOf(this);
            return { top: 10 + (index + 1) * height - element.scrollTop, height };
          },
          closest() { return this; },
          setAttribute(key, value) { properties.set(key, value); },
          getAttribute(key) { return properties.get(key); }
        };
      }
    }
  };
  function event(name, fields = {}) {
    listeners.get(name)?.({ avoidDefault: false, preventDefault() { this.avoidDefault = true; }, ...fields });
  }
  function scroll(position) {
    element.scrollTop = position;
    event('scroll');
  }
  return { element, event, scroll };
}

test('renders catalog order and centers confirmed readbacks without commands', () => {
  const { element, scroll } = wheelFixture();
  const calls = [];
  const wheel = mountEffectWheel(element, id => calls.push(id));
  element.clientHeight = 0;
  wheel.render(entries, 1, false);
  assert.equal(element.scrollTop, 0);
  assert.deepEqual(element.children.map(node => node.textContent), ['VU Meter', 'Lucky Bloom', 'Pacifica', 'Fire']);
  assert.deepEqual(element.children.map(node => node.getAttribute('aria-selected')), ['false', 'false', 'true', 'false']);

  element.clientHeight = 120;
  wheel.render(entries, 1, false);
  assert.equal(element.scrollTop, 80);
  scroll(80);
  wheel.render(entries, 57, false);
  assert.equal(element.scrollTop, 40);
  assert.equal(element.getAttribute('aria-activedescendant'), element.children[1].id);
  assert.deepEqual(calls, []);
});

test('centers a requested effect without treating it as confirmed while a group checks the result', async () => {
  const { element, event } = wheelFixture();
  const calls = [];
  const wheel = mountEffectWheel(element, id => {
    calls.push(id);
    wheel.render(entries, null, true, id);
  });
  wheel.render(entries, null);
  const fire = element.children.at(-1);
  event('click', { target: fire });
  await Promise.resolve();

  assert.equal(fire.dataset.centered, 'true');
  assert.equal(fire.getAttribute('aria-selected'), 'false');
  assert.equal(element.getAttribute('aria-disabled'), 'true');
  assert.deepEqual(calls, [4]);

  wheel.render(entries, 4);
  assert.equal(fire.getAttribute('aria-selected'), 'true');
  assert.equal(element.getAttribute('aria-disabled'), 'false');
  assert.deepEqual(calls, [4]);
});

test('waits for release and momentum, keeps the gesture through passive renders, and commits once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { element, event, scroll } = wheelFixture();
  const calls = [];
  const wheel = mountEffectWheel(element, id => {
    calls.push(id);
    wheel.render(entries, id, false);
  });
  wheel.render(entries, 46, false);
  event('touchstart', { touches: [{}] });
  scroll(40);
  t.mock.timers.tick(250);
  assert.deepEqual(calls, []);
  assert.equal(element.children[1].dataset.centered, 'true');
  wheel.render(entries, 46, false);
  assert.equal(element.scrollTop, 40);
  assert.equal(element.children[0].getAttribute('aria-selected'), 'true');
  event('touchend', { touches: [] });
  t.mock.timers.tick(100);
  scroll(120);
  // A click synthesized after the drag must never select its original child.
  event('click', { target: element.children[1] });
  t.mock.timers.tick(549);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  scroll(120);
  t.mock.timers.tick(250);
  assert.deepEqual(calls, [4]);
  assert.equal(element.children[3].getAttribute('aria-selected'), 'true');
});

test('combines two swipes and a stationary regrip into one selection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { element, event, scroll } = wheelFixture();
  const calls = [];
  const wheel = mountEffectWheel(element, id => {
    calls.push(id);
    wheel.render(entries, id);
  });
  wheel.render(entries, 46);
  event('touchstart', { touches: [{}] });
  scroll(40);
  event('touchend', { touches: [] });
  t.mock.timers.tick(350);
  assert.deepEqual(calls, []);

  event('touchstart', { touches: [{}] });
  t.mock.timers.tick(600);
  assert.deepEqual(calls, []);
  scroll(80);
  event('touchend', { touches: [] });
  t.mock.timers.tick(350);
  event('touchstart', { touches: [{}] });
  t.mock.timers.tick(600);
  assert.deepEqual(calls, []);
  event('touchend', { touches: [] });
  event('click', { target: element.children[3] });
  t.mock.timers.tick(549);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  t.mock.timers.tick(1000);
  assert.deepEqual(calls, [1]);
  assert.equal(element.scrollTop, 80);
});

test('keeps the shorter settle delay for mouse wheel scrolling', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { element, event, scroll } = wheelFixture();
  const calls = [];
  const wheel = mountEffectWheel(element, id => calls.push(id));
  wheel.render(entries, 46);
  event('wheel', { deltaY: 40 });
  scroll(40);
  t.mock.timers.tick(179);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, [57]);
});

test('invalidates a pending gesture if the readback changes or the page closes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { element, event, scroll } = wheelFixture();
  const calls = [];
  const wheel = mountEffectWheel(element, id => calls.push(id));
  wheel.render(entries, 46, false);
  event('wheel', { deltaY: 40 });
  scroll(40);
  wheel.render(entries, 1, false);
  assert.equal(element.scrollTop, 80);
  t.mock.timers.tick(250);
  assert.deepEqual(calls, []);

  event('wheel', { deltaY: 40 });
  scroll(120);
  wheel.cancel();
  assert.equal(element.scrollTop, 80);
  t.mock.timers.tick(250);
  assert.deepEqual(calls, []);
});

test('uses tap and clamped keyboard selection, with one command in flight and confirmed restore', async () => {
  const { element, event } = wheelFixture();
  const calls = [];
  let reject;
  let resolve;
  const wheel = mountEffectWheel(element, id => {
    calls.push(id);
    return new Promise((done, fail) => { resolve = done; reject = fail; });
  });
  wheel.render(entries, 46, false);
  event('keydown', { key: 'ArrowUp' });
  assert.deepEqual(calls, []);
  event('touchstart', { touches: [{}] });
  event('touchend', { touches: [] });
  event('click', { target: element.children[2] });
  assert.equal(element.scrollTop, 80);
  assert.equal(element.getAttribute('aria-busy'), 'true');
  event('keydown', { key: 'End' });
  assert.deepEqual(calls, [1]);
  reject(Error('Lamp unreachable'));
  await Promise.resolve();
  assert.equal(element.scrollTop, 0);
  assert.equal(element.getAttribute('aria-busy'), 'false');
  wheel.setDisabled(true);
  event('click', { target: element.children[1] });
  assert.deepEqual(calls, [1]);
  wheel.setDisabled(false);
  event('keydown', { key: 'End' });
  assert.deepEqual(calls, [1, 4]);
  wheel.render(entries, 4, false);
  resolve();
  await Promise.resolve();
  assert.equal(element.scrollTop, 120);
  assert.equal(element.children[3].getAttribute('aria-selected'), 'true');
  event('keydown', { key: 'ArrowDown' });
  assert.deepEqual(calls, [1, 4]);
});
