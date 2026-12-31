import { mountInlineName } from './inline-name.js';

const recheckDelay = 4000;
const maxAutomaticRechecks = 4;

export function mountHomeGroups({ directory, deletion, scope, refresh, openGroup, rename, onResult,
  savedGroups = () => [], openSavedGroup, renameSavedGroup, deleteSavedGroup }) {
  const root = document.getElementById('home-groups');
  const template = document.getElementById('home-group-card-template');
  const feedback = document.getElementById('home-group-feedback');
  const dialog = document.getElementById('delete-group-dialog');
  const title = document.getElementById('delete-group-title');
  const status = document.getElementById('delete-group-status');
  const cancel = document.getElementById('cancel-delete-group');
  const confirm = document.getElementById('confirm-delete-group');
  const retry = document.getElementById('retry-delete-group');
  const findLamps = document.getElementById('find-delete-group-lamps');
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

  function offerDelete(card) {
    if (dialog.open || !card.scope || !active(card.scope)) return;
    card.editor.close();
    feedback.textContent = '';
    const state = { scope: card.scope, card, name: card.data.name, target: null, reviewed: null,
      checking: false, sending: false, rechecks: 0, timer: undefined, recovery: new AbortController() };
    dialogState = state;
    title.textContent = card.data.pending ? 'Finish deleting ' + state.name + '?' : 'Delete ' + state.name + '?';
    cancel.textContent = 'Cancel';
    cancel.disabled = false;
    confirm.hidden = retry.hidden = findLamps.hidden = true;
    dialog.showModal();
    return reviewDeletion(state);
  }

  function showRetry(message) {
    status.textContent = message;
    if (document.activeElement === confirm || document.activeElement === findLamps) title.focus({ preventScroll: true });
    confirm.hidden = findLamps.hidden = true;
    retry.hidden = false;
  }

  async function reviewDeletion(state, automatic = false, notice = '') {
    if (!current(state) || state.checking || state.sending) return;
    clearTimeout(state.timer);
    state.checking = true;
    state.reviewed = null;
    retry.disabled = true;
    findLamps.disabled = true;
    if (!automatic) status.textContent = 'Checking group membership…';
    try {
      const target = state.target ?? await verifiedTarget(state.card);
      if (!current(state)) return;
      if (!target) throw Error('Open the Home that owns this group and try again.');
      state.target = target;
      const reviewed = await deletion.review(target, { isCurrent: () => current(state) });
      if (!current(state)) return;
      state.reviewed = reviewed;
      state.name = reviewed.name || state.name;
      title.textContent = (reviewed.pending ? 'Finish deleting ' : 'Delete ') + state.name + '?';
      confirm.textContent = reviewed.pending ? 'Finish deleting' : 'Delete group';
      const missing = reviewed.missingMembers ?? [];
      const memberNames = reviewed.members.length > 1 ? reviewed.members.map(member => member.name).join(' · ') : '';
      const recoveryHint = missing.length ? 'Find and save ' + missing.map(member => member.name).join(', ') + ' to Devices over Wi-Fi.' : '';
      status.textContent = [notice || (recoveryHint ? '' : memberNames), recoveryHint].filter(Boolean).join(' ');
      if (document.activeElement === retry) title.focus({ preventScroll: true });
      retry.hidden = true;
      const needRecovery = reviewed.pending && missing.length > 0;
      if (!missing.length && document.activeElement === findLamps) title.focus({ preventScroll: true });
      findLamps.hidden = !missing.length;
      confirm.hidden = confirm.disabled = needRecovery;
    } catch (error) {
      if (!current(state)) return;
      const message = error.message || 'Couldn’t verify this group.';
      const willRecheck = error.recheck === true && state.rechecks < maxAutomaticRechecks;
      showRetry(willRecheck ? message + ' We’ll check again here.' : message);
      if (willRecheck) {
        state.rechecks++;
        state.timer = setTimeout(() => void reviewDeletion(state, true), recheckDelay);
      }
    } finally {
      state.checking = false;
      if (current(state)) retry.disabled = findLamps.disabled = false;
    }
  }

  async function recoverReviewedMembers() {
    const state = dialogState;
    if (!state?.reviewed?.missingMembers?.length || state.checking || state.sending || !current(state)) return;
    const reviewed = state.reviewed;
    state.reviewed = null;
    state.sending = true;
    findLamps.disabled = confirm.disabled = cancel.disabled = true;
    status.textContent = 'Looking for the missing lamps on Wi-Fi…';
    let notice;
    try {
      const saved = await deletion.recoverMembers(reviewed, { isCurrent: () => current(state), signal: state.recovery.signal });
      const names = saved.map(member => member.name).join(', ');
      notice = names + (saved.length === 1 ? ' is now in Devices.' : ' are now in Devices.');
    } catch (error) {
      notice = error.message || 'Couldn’t find these lamps on Wi-Fi.';
    } finally {
      state.sending = false;
    }
    if (!current(state)) return;
    cancel.disabled = false;
    return reviewDeletion(state, false, notice);
  }

  async function deleteReviewed() {
    const state = dialogState;
    if (!state?.reviewed || state.checking || state.sending || !current(state)) return;
    const reviewed = state.reviewed;
    state.reviewed = null;
    state.sending = true;
    confirm.disabled = cancel.disabled = findLamps.disabled = true;
    status.textContent = 'Waiting for the lamps to confirm…';
    try {
      const result = await deletion.remove(reviewed, { isCurrent: () => current(state) });
      if (!current(state)) return;
      onResult(reviewed, result);
      if (result.phase === 'dissolved' && result.coordinatorStopped) {
        feedback.textContent = state.name + ' deleted. Its lamps are still in Devices.';
        dialog.close();
        document.getElementById('home-title').focus({ preventScroll: true });
      } else {
        const waiting = (result.pending ?? []).map(({ id }) => {
          const name = reviewed.members.find(member => member.id === id)?.name;
          return name && name !== id ? name : 'lamp ending ' + id.slice(-6).toUpperCase();
        });
        showRetry(waiting.length
          ? 'Deletion is waiting for ' + waiting.join(', ') + ' to confirm. Check their connection, then try again.'
          : 'Couldn’t confirm deletion. Check the group before trying again.');
        cancel.textContent = 'Close';
      }
    } catch (error) {
      if (current(state)) showRetry(error.message || 'Couldn’t delete this group.');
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
      if (card.data.saved) renameSavedGroup(card.data.saved, value);
      else rename(target, value);
      render();
    } }, suffix => fields[suffix.slice(1)]);
    const card = { node, fields, editor, data, scope: value, reviewing: false };
    fields['edit-name'].onclick = () => card.data.saved ? card.editor.start() : beginRename(card);
    fields.delete.onclick = () => {
      const saved = card.data.saved;
      if (!saved) return offerDelete(card);
      if (!active(card.scope) || !globalThis.confirm(`Delete ${saved.name}? This group has no lamps.`)) return;
      try {
        deleteSavedGroup(saved);
        render();
        document.getElementById('home-title').focus({ preventScroll: true });
      } catch (error) { feedback.textContent = error.message; }
    };
    fields.open.onclick = () => card.data.saved ? openSavedGroup(card.data.saved) : openGroup(data.id);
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
    const saved = savedGroups(value);
    const oldGroups = new Set(saved.map(record => record.id));
    const rows = directory.rows.filter(row => row.group?.role === 1 && !oldGroups.has(row.id + '.' + row.group.incarnation));
    for (const [id, item] of pending) if (oldGroups.has(id + '.' + item.incarnation)) pending.delete(id);
    const content = rows.map(row => {
      const saved = pending.get(row.id);
      const applicable = saved && (!row.group.incarnation || saved.incarnation === row.group.incarnation);
      if (applicable) pending.delete(row.id);
      return { key: 'group-' + row.id, id: row.id, row, name: label(row), pending: applicable ? saved : null };
    });
    for (const saved of pending.values()) {
      content.push({ key: 'pending-' + saved.id, id: saved.id, name: saved.name || label(directory.entry(saved.id)), pending: saved });
    }
    for (const record of saved) {
      content.push({ key: 'empty-' + record.id, id: record.id, name: record.name, saved: record, pending: null });
    }
    content.forEach((data, index) => {
      let card = cards.get(data.key);
      if (!card) {
        card = createCard(data, value);
        cards.set(data.key, card);
      }
      card.data = data;
      card.scope = value;
      const updating = data.saved && (data.saved.phase === 'preparing' || data.saved.remaining.length > 0 || data.saved.attempt);
      const canEdit = data.saved ? !updating : writable(data.row, value) && !data.pending;
      const incarnation = data.saved?.incarnation ?? data.row?.group?.incarnation;
      const { editor, fields, node } = card;
      editor.update({ id: data.id, scope: value, incarnation, name: data.name,
        key: identity(value, data.id, incarnation), editable: canEdit && Boolean(incarnation) });
      if (canEdit && !incarnation) fields['edit-name'].hidden = false;
      fields['edit-name'].setAttribute('aria-label', 'Edit ' + data.name + ' name');
      fields.delete.hidden = !canEdit && !data.pending;
      fields.delete.setAttribute('aria-label', (data.pending ? 'Finish deleting ' : 'Delete group ') + data.name);
      const action = data.saved ? (updating ? 'Continue group change' : 'Add lamps') : 'Open group controls';
      fields.open.textContent = action;
      fields.open.setAttribute('aria-label', action + (data.saved ? ' to ' : ' for ') + data.name);
      fields.open.hidden = Boolean(data.pending);
      if (data.pending || fields.feedback.dataset.pending === 'true') {
        fields.feedback.dataset.pending = String(Boolean(data.pending));
        fields.feedback.textContent = data.pending ? 'Deletion pending. Choose the trash icon to finish.' : '';
      }
      if (data.saved) fields.feedback.textContent = updating ? 'Group change pending.' : 'No lamps in this group.';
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
    clearTimeout(dialogState?.timer);
    dialogState?.recovery.abort();
    if (dialog.open) dialog.close();
    dialogState = null;
    feedback.textContent = '';
  }

  dialog.addEventListener('cancel', event => { if (dialogState?.sending) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      const state = dialogState;
      clearTimeout(state?.timer);
      state?.recovery.abort();
      dialogState = null;
      cancel.disabled = false;
      if (state?.card.node.isConnected && active(state.scope)) state.card.fields.delete.focus({ preventScroll: true });
    }
  });
  cancel.onclick = () => { if (!dialogState?.sending) dialog.close(); };
  retry.onclick = () => {
    const state = dialogState;
    if (!state) return;
    state.rechecks = 0;
    return reviewDeletion(state);
  };
  findLamps.onclick = recoverReviewedMembers;
  confirm.onclick = deleteReviewed;
  return { render, close };
}
