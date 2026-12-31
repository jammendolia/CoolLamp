import { mountInlineName } from './inline-name.js';

export function mountHomeGroups({ directory, deletion, scope, refresh, openGroup, rename, onResult }) {
  const root = document.getElementById('home-groups');
  const template = document.getElementById('home-group-card-template');
  const feedback = document.getElementById('home-group-feedback');
  const dialog = document.getElementById('delete-group-dialog');
  const title = document.getElementById('delete-group-title');
  const status = document.getElementById('delete-group-status');
  const cancel = document.getElementById('cancel-delete-group');
  const confirm = document.getElementById('confirm-delete-group');
  const cards = new Map();
  let lastScope;
  let dialogState;

  const active = value => !document.getElementById('home').hidden && scope() === value;
  const identity = (value, id, incarnation) => [value, id, incarnation].join('.');
  const label = row => row?.groupName || row?.name || 'Group';
  const writable = (row, value) => Boolean(value && row?.accessSource === 'personal' && row.group?.role === 1);
  const current = state => dialogState === state && dialog.open && active(state.scope);

  async function verifiedTarget(card) {
    const { data } = card;
    const approvedScope = scope();
    if (!approvedScope || !active(approvedScope) || card.scope !== approvedScope) return null;
    if (data.pending) return { id: data.id, scope: approvedScope, incarnation: data.pending.incarnation };
    const displayed = data.row?.group?.incarnation;
    let row = directory.entry(data.id);
    if (!writable(row, approvedScope)) return null;
    if (displayed && row.group.incarnation !== displayed) {
      throw Error('This group has changed. Open it again to review its members.');
    }
    if (!row.group.incarnation) {
      await refresh(data.id);
      if (!active(approvedScope)) return null;
      row = directory.entry(data.id);
    }
    if (!writable(row, approvedScope) || !row.group.incarnation) {
      throw Error('Reconnect to this group to verify its membership.');
    }
    return { id: row.id, scope: approvedScope, incarnation: row.group.incarnation };
  }

  async function beginRename(card) {
    if (card.reviewing || card.data.pending) return;
    if (card.data.row?.group?.incarnation) return card.editor.start();
    card.reviewing = true;
    card.fields['edit-name'].disabled = true;
    card.fields.feedback.textContent = 'Checking the group…';
    try {
      const target = await verifiedTarget(card);
      if (target && active(target.scope)) {
        render();
        cards.get('group-' + target.id)?.editor.start();
      }
    } catch (error) {
      if (active(card.scope)) card.fields.feedback.textContent = error.message;
    } finally {
      card.reviewing = false;
      card.fields['edit-name'].disabled = false;
      if (card.fields.feedback.textContent === 'Checking the group…') card.fields.feedback.textContent = '';
    }
  }

  async function offerDelete(card) {
    if (dialog.open || !card.scope || !active(card.scope)) return;
    card.editor.close();
    feedback.textContent = '';
    const state = { scope: card.scope, card, name: card.data.name, reviewed: null, sending: false };
    dialogState = state;
    title.textContent = card.data.pending ? 'Finish deleting ' + state.name + '?' : 'Delete ' + state.name + '?';
    status.textContent = 'Checking group membership…';
    cancel.textContent = 'Cancel';
    cancel.disabled = false;
    confirm.textContent = card.data.pending ? 'Finish deleting' : 'Delete group';
    confirm.disabled = true;
    dialog.showModal();
    try {
      const target = await verifiedTarget(card);
      if (!current(state)) return;
      if (!target) throw Error('Open the Home that owns this group and try again.');
      const reviewed = await deletion.review(target, { isCurrent: () => current(state) });
      if (!current(state)) return;
      state.reviewed = reviewed;
      state.name = reviewed.name || state.name;
      title.textContent = (reviewed.pending ? 'Finish deleting ' : 'Delete ') + state.name + '?';
      confirm.textContent = reviewed.pending ? 'Finish deleting' : 'Delete group';
      status.textContent = reviewed.members.length > 1 ?
        reviewed.members.map(member => member.name).join(' · ') : '';
      confirm.disabled = false;
    } catch (error) {
      if (current(state)) status.textContent = error.message || 'Couldn’t verify this group.';
    }
  }

  async function deleteReviewed() {
    const state = dialogState;
    if (!state?.reviewed || state.sending || !current(state)) return;
    state.sending = true;
    confirm.disabled = cancel.disabled = true;
    status.textContent = 'Waiting for the lamps to confirm…';
    try {
      const result = await deletion.remove(state.reviewed, { isCurrent: () => current(state) });
      if (!current(state)) return;
      onResult(state.reviewed, result);
      if (result.phase === 'dissolved' && result.coordinatorStopped) {
        feedback.textContent = state.name + ' deleted. Its lamps are still in Devices.';
        dialog.close();
        document.getElementById('home-title').focus({ preventScroll: true });
      } else {
        status.textContent = result.phase === 'dissolution-pending'
          ? 'Deletion is pending. Reconnect the lamps and choose Finish deleting on the group card.'
          : 'Couldn’t confirm deletion. Check the group before trying again.';
        cancel.textContent = 'Close';
      }
    } catch (error) {
      if (current(state)) status.textContent = error.message || 'Couldn’t delete this group.';
    } finally {
      state.sending = false;
      if (current(state)) cancel.disabled = false;
      render();
    }
  }

  function createCard(data, value) {
    const node = template.content.firstElementChild.cloneNode(true);
    const fields = Object.fromEntries([...node.querySelectorAll('[data-field]')].map(el => [el.dataset.field, el]));
    const prefix = 'home-' + data.key;
    fields['name-form'].id = prefix + '-name';
    fields['name-input'].id = prefix + '-input';
    fields['name-error'].id = prefix + '-error';
    fields['name-label'].htmlFor = fields['name-input'].id;
    fields['name-input'].setAttribute('aria-describedby', fields['name-error'].id);
    fields['edit-name'].setAttribute('aria-controls', fields['name-form'].id);
    const editor = mountInlineName(prefix, { label: 'group', limit: 64, save(target, value, signal) {
      signal.throwIfAborted();
      if (!active(target.scope)) throw Error('Open the Home that owns this group and try again.');
      rename(target, value);
      render();
    } }, suffix => fields[suffix.slice(1)]);
    const card = { node, fields, editor, data, scope: value, reviewing: false };
    fields['edit-name'].onclick = () => beginRename(card);
    fields.delete.onclick = () => offerDelete(card);
    fields.effect.onclick = () => openGroup(data.id, { focusEffects: true });
    fields.open.onclick = () => openGroup(data.id);
    return card;
  }

  function render() {
    const value = scope();
    if (lastScope !== value) {
      close();
      root.replaceChildren();
      cards.clear();
      lastScope = value;
    }
    const pending = new Map(deletion.pending(value).map(item => [item.id, item]));
    const rows = directory.rows.filter(row => row.group?.role === 1);
    const content = rows.map(row => {
      const saved = pending.get(row.id);
      const applicable = saved && (!row.group.incarnation || saved.incarnation === row.group.incarnation);
      if (applicable) pending.delete(row.id);
      return { key: 'group-' + row.id, id: row.id, row, name: label(row), pending: applicable ? saved : null };
    });
    for (const saved of pending.values()) {
      content.push({ key: 'pending-' + saved.id, id: saved.id, name: saved.name || label(directory.entry(saved.id)), pending: saved });
    }
    content.forEach((data, index) => {
      let card = cards.get(data.key);
      if (!card) {
        card = createCard(data, value);
        cards.set(data.key, card);
      }
      card.data = data;
      card.scope = value;
      const canEdit = writable(data.row, value) && !data.pending;
      const incarnation = data.row?.group?.incarnation;
      const { editor, fields, node } = card;
      editor.update({ id: data.id, scope: value, incarnation, name: data.name,
        key: identity(value, data.id, incarnation), editable: canEdit && Boolean(incarnation) });
      if (canEdit && !incarnation) fields['edit-name'].hidden = false;
      fields['edit-name'].setAttribute('aria-label', 'Edit ' + data.name + ' name');
      fields.delete.hidden = !canEdit && !data.pending;
      fields.delete.setAttribute('aria-label', (data.pending ? 'Finish deleting ' : 'Delete group ') + data.name);
      fields.effect.setAttribute('aria-label', 'Change effect for ' + data.name);
      fields.open.setAttribute('aria-label', 'Open group controls for ' + data.name);
      fields.actions.hidden = Boolean(data.pending);
      if (data.pending || fields.feedback.dataset.pending === 'true') {
        fields.feedback.dataset.pending = String(Boolean(data.pending));
        fields.feedback.textContent = data.pending ? 'Deletion pending. Choose the trash icon to finish.' : '';
      }
      if (root.children[index] !== node) root.insertBefore(node, root.children[index] ?? null);
    });
    const keys = new Set(content.map(data => data.key));
    for (const [key, card] of cards) {
      if (keys.has(key)) continue;
      card.editor.close();
      card.node.remove();
      cards.delete(key);
    }
    root.hidden = !content.length;
  }

  function close() {
    for (const { editor } of cards.values()) editor.close();
    if (dialog.open) dialog.close();
    dialogState = null;
    feedback.textContent = '';
  }

  dialog.addEventListener('cancel', event => { if (dialogState?.sending) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      const state = dialogState;
      dialogState = null;
      cancel.disabled = false;
      if (state?.card.node.isConnected && active(state.scope)) state.card.fields.delete.focus({ preventScroll: true });
    }
  });
  cancel.onclick = () => { if (!dialogState?.sending) dialog.close(); };
  confirm.onclick = deleteReviewed;
  return { render, close };
}
