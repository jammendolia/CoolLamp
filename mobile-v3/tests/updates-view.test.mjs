import assert from 'node:assert/strict';
import test from 'node:test';
import { mountUpdates } from '../src/updates-view.js';

function mountFixture(t, manager) {
  const previous = globalThis.document;
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });

  const nodes = new Map();
  const document = {
    activeElement: null,
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, this.createElement());
      return nodes.get(id);
    },
    createElement() {
      const children = [];
      const attributes = new Map();
      children.item = index => children[index] ?? null;
      return {
        children, dataset: {}, textContent: '', hidden: false,
        append: (...elements) => children.push(...elements),
        insertBefore: (element, next) => children.splice(next ? children.indexOf(next) : children.length, 0, element),
        setAttribute: (name, value) => attributes.set(name, value),
        getAttribute: name => attributes.get(name),
        hasAttribute: name => attributes.has(name),
        removeAttribute: name => attributes.delete(name),
        focus() { document.activeElement = this; }
      };
    }
  };
  globalThis.document = document;
  const view = mountUpdates({ manager, onBack() {} });
  view.show();
  return document;
}

test('hides Update while starting, transferring and recovering, then restores Check for an uncertain result', async t => {
  const ready = { id: 'right', name: 'Sonata Right', version: '1.15.29', availableVersion: '1.15.30',
    status: 'Update available', canInstall: true, canCheck: true };
  let listener, finishInstall, requested = 0;
  const manager = {
    rows: [ready],
    refresh() {},
    subscribe(value) { listener = value; },
    install() {
      requested++;
      return new Promise(resolve => { finishInstall = resolve; });
    }
  };
  const document = mountFixture(t, manager);
  const row = document.getElementById('updates-list').children[0];
  const [info, action, progressLine] = row.children;
  const [, , status, detail] = info.children;
  const [progress, percent] = progressLine.children;
  const publish = state => {
    manager.rows = [{ ...ready, canInstall: false, canCheck: false, ...state }];
    listener();
  };

  assert.equal(action.textContent, 'Update');
  assert.equal(action.hidden, false);
  action.focus();
  action.onclick();
  assert.equal(requested, 1);
  assert.equal(action.hidden, true);
  assert.equal(document.activeElement, status);

  publish({ status: 'Updating', busy: true, progress: 63.5, detail: 'From your local network' });
  assert.equal(action.hidden, true);
  assert.equal(status.textContent, 'Updating');
  assert.equal(detail.textContent, 'From your local network');
  assert.equal(progressLine.hidden, false);
  assert.equal(progress.value, 63.5);
  assert.equal(percent.textContent, '63%');

  finishInstall();
  await Promise.resolve();
  publish({ status: 'Verifying restart', busy: true, updatePending: true });
  assert.equal(action.hidden, true);
  assert.equal(status.textContent, 'Verifying restart');
  assert.equal(progressLine.hidden, false);

  publish({ status: 'Check update result', updatePending: true, canCheck: true });
  assert.equal(action.hidden, false);
  assert.equal(action.textContent, 'Check');
  assert.equal(action.getAttribute('aria-disabled'), 'false');
  assert.equal(progressLine.hidden, true);

  publish({ status: 'Checking update result', updatePending: true, busy: true });
  assert.equal(action.hidden, false);
  assert.equal(action.textContent, 'Check');
  assert.equal(action.getAttribute('aria-disabled'), 'true');
});
