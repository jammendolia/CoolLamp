import assert from 'node:assert/strict';
import test from 'node:test';
import { editableName, mountInlineName } from '../src/inline-name.js';

function fixture(t, save) {
  const fields = new Map();
  let focus;
  const field = id => {
    if (!fields.has(id)) fields.set(id, {
      value: '', textContent: '', hidden: false, disabled: false, attributes: new Map(),
      classList: { toggle() {} }, querySelector: () => field('submit'),
      setAttribute(name, value) { this.attributes.set(name, value); },
      removeAttribute(name) { this.attributes.delete(name); },
      focus() { focus = id; },
      select() {}
    });
    return fields.get(id);
  };
  const original = globalThis.document;
  globalThis.document = { getElementById: field };
  t.after(() => { globalThis.document = original; });
  const editor = mountInlineName('lamp', { label: 'lamp', limit: 48, save });
  const set = (name = 'Edison', key = 'Home1.Edison') => editor.update({ name, key, editable: true });
  const submit = () => field('lamp-name-form').onsubmit({ preventDefault() {} });
  return { editor, field, set, submit, focused: () => focus };
}

test('a lamp name is measured in UTF-8 bytes and accepts trimmed international text', () => {
  assert.equal(editableName(' Café ☼ ', 48), 'Café ☼');
  assert.equal(editableName('é'.repeat(24), 48), 'é'.repeat(24));
  assert.equal(editableName('é'.repeat(25), 48), null);
  assert.equal(editableName('line\nbreak', 48), null);
  assert.equal(editableName('  ', 48), null);
});

test('an inline rename keeps its draft through refresh and failure, accepts one submit, and restores focus', async t => {
  const pending = Promise.withResolvers();
  let submissions = 0;
  const { field, set, submit, focused } = fixture(t, () => ++submissions === 1 ? pending.promise : Promise.resolve());
  set();
  field('lamp-edit-name').onclick();
  assert.equal(focused(), 'lamp-name-input');
  field('lamp-name-input').value = 'Den Edison';
  set(); // A background refresh must not replace the in-progress edit.
  assert.equal(field('lamp-name-input').value, 'Den Edison');
  const first = submit();
  await submit();
  assert.equal(submissions, 1);
  assert.equal(field('lamp-name-cancel').disabled, true);
  pending.reject(Error('The lamp is offline.'));
  await first;
  assert.equal(field('lamp-name-error').textContent, 'The lamp is offline.');
  assert.equal(field('lamp-name-input').value, 'Den Edison');
  assert.equal(focused(), 'lamp-name-input');
  await submit();
  assert.equal(submissions, 2);
  assert.equal(field('lamp-name-form').hidden, true);
  assert.equal(focused(), 'lamp-edit-name');
});

test('changing the selected Home aborts a pending name save and clears the old draft', async t => {
  const pending = Promise.withResolvers();
  let signal;
  const { field, set, submit } = fixture(t, (_target, _value, active) => { signal = active; return pending.promise; });
  set();
  field('lamp-edit-name').onclick();
  field('lamp-name-input').value = 'Another lamp';
  const saving = submit();
  set('Clover', 'Home2.Clover');
  assert.equal(signal.aborted, true);
  pending.reject(Error('Old request failed.'));
  await saving;
  assert.equal(field('lamp-title').textContent, 'Clover');
  assert.equal(field('lamp-name-form').hidden, true);
  assert.equal(field('lamp-name-input').value, '');
  assert.equal(field('lamp-name-error').textContent, '');
});
