const memberStatus = {
  joined: 'Playing in group',
  waiting: 'Waiting to join',
  failed: 'Didn’t join',
  uncertain: 'Couldn’t confirm'
};

function needsCheck(result) {
  return result.leaderStatus === 'uncertain' || result.members.some(member =>
    member.status === 'waiting' || member.status === 'uncertain');
}

export function mountGroupEnrollment({ enrollment, allowed = () => true, destination, refresh, onResult, openGroup, onDialogChange,
  isCurrentEmpty = () => true, beforeCreateEmpty }) {
  const $ = id => document.getElementById(id);
  const dialog = $('group-enrollment-dialog');
  const choices = $('enrollment-candidates');
  const legend = choices.querySelector('legend');
  const form = $('enrollment-form');
  const submit = $('enrollment-submit');
  const status = $('enrollment-status');
  const effectChanges = $('enrollment-effect-changes');
  const pending = new Map();
  let current;
  let busy = false;

  const checked = () => [...choices.querySelectorAll('input:checked')].map(input => input.value);
  const adding = () => Boolean(current.destination || current.empty);
  const minimum = () => adding() ? 1 : 2;
  const action = () => adding() ? 'Add lamps' : 'Create group';
  const available = attempt => allowed() && (!attempt?.empty || isCurrentEmpty(attempt.empty));
  const isCurrent = attempt => dialog.open && current === attempt && available(attempt);
  const setStatus = message => { status.textContent = message; };

  function showEffectChanges(changes = []) {
    for (const change of changes) current.effectChanges.set(change.id, change);
    const notes = [...current.effectChanges.values()].map(({ name, effectName }) =>
      `${name} switched to ${effectName} for group setup.`);
    effectChanges.textContent = notes.join(' ');
    effectChanges.hidden = notes.length === 0;
  }

  function renderActions() {
    if (!current) return;
    const result = current.result;
    form.hidden = Boolean(result);
    choices.disabled = busy;
    $('enrollment-name').disabled = busy;
    submit.disabled = busy || !available(current) || checked().length < minimum();
    $('enrollment-refresh').disabled = busy || !available(current);
    $('enrollment-cancel').disabled = busy;
    $('enrollment-summary').hidden = !result;
    $('enrollment-check').hidden = !result || !needsCheck(result);
    $('enrollment-check').disabled = busy || !available(current);
    $('enrollment-done').disabled = busy;
    $('enrollment-done').textContent = result?.leaderStatus === 'ready' ? 'Open group' : 'Done';
  }

  function renderChoices(selected = []) {
    const reviewed = current.destination;
    const members = new Set(reviewed?.memberIds ?? []);
    const candidates = enrollment.candidates({ leaderId: reviewed?.leaderId }).filter(row => !members.has(row.id))
      .sort((first, second) => Number(second.eligible) - Number(first.eligible) || first.name.localeCompare(second.name));
    const rows = candidates.map(row => {
      const label = document.createElement('label');
      const input = document.createElement('input');
      const details = document.createElement('span');
      const name = document.createElement('span');
      label.className = 'enrollment-candidate';
      input.type = 'checkbox';
      input.value = row.id;
      input.disabled = !row.eligible;
      input.checked = row.eligible && selected.includes(row.id);
      name.textContent = row.name;
      details.append(name);
      const hint = row.reason || (row.needsSharedEffect ? 'Will switch to an effect that works in groups.' : '');
      if (hint) {
        const reason = document.createElement('span');
        reason.className = 'secondary-copy';
        reason.textContent = hint;
        details.append(reason);
      }
      label.append(input, details);
      return label;
    });
    choices.replaceChildren(legend, ...rows);
    choices.hidden = rows.length === 0;
    renderActions();
    if (candidates.filter(row => row.eligible).length < minimum()) {
      setStatus(adding() ? 'Connect a separate lamp to Wi-Fi to add it here.' : 'Connect at least two separate lamps to Wi-Fi to create a group.');
    }
  }

  function renderResult(result) {
    const list = $('enrollment-results');
    const rows = result.members.map(member => {
      const row = document.createElement('li');
      const name = document.createElement('strong');
      const state = document.createElement('p');
      name.textContent = member.name;
      state.className = 'secondary-copy';
      state.textContent = memberStatus[member.status] ?? memberStatus.uncertain;
      row.append(name, state);
      if (member.status !== 'joined' && member.message) {
        const explanation = document.createElement('p');
        explanation.className = 'secondary-copy';
        explanation.textContent = member.message;
        row.append(explanation);
      }
      return row;
    });
    list.replaceChildren(...rows);
    $('enrollment-description').textContent = result.leaderStatus === 'ready' ?
      'The group is ready.' : result.leaderStatus === 'failed' ?
      'Group setup could not finish.' : 'Group setup is awaiting confirmation.';
    const waiting = needsCheck(result);
    setStatus(result.message || (waiting ? 'Check status to see which lamps have joined.' :
      result.members.every(member => member.status === 'joined') ?
        (adding() ? 'Lamps added.' : 'Group created.') : 'Some lamps still need attention.'));
    renderActions();
  }

  function start(reviewed = null, empty = null) {
    if (dialog.open || busy || !available({ empty })) return;
    const key = empty ? `empty:${empty.scope}:${empty.id}` : reviewed ? `group:${reviewed.leaderId}` : 'create';
    const saved = pending.get(key);
    current = {
      destination: reviewed, empty, key, name: saved?.name ?? empty?.name ?? '', result: saved?.result ?? null,
      effectChanges: new Map(saved?.effectChanges)
    };
    $('enrollment-title').textContent = action();
    $('enrollment-description').textContent = adding() ?
      `Choose one or more separate lamps to add to ${(reviewed ?? empty).name}.` : 'Choose at least two lamps already in Devices.';
    $('enrollment-name-field').hidden = adding();
    $('enrollment-name').value = current.name;
    submit.textContent = action();
    setStatus('');
    showEffectChanges();
    if (current.result) renderResult(current.result);
    else renderChoices();
    dialog.showModal();
    $('enrollment-title').focus({ preventScroll: true });
    onDialogChange?.();
  }

  async function perform(work) {
    const attempt = current;
    if (!isCurrent(attempt)) return;
    busy = true;
    renderActions();
    setStatus('Checking the lamps…');
    try {
      const result = await work(() => isCurrent(attempt));
      if (!isCurrent(attempt)) return;
      current.result = result;
      showEffectChanges(result.effectChanges);
      if (needsCheck(result)) pending.set(current.key, { result, name: current.name, effectChanges: current.effectChanges });
      else pending.delete(current.key);
      renderResult(result);
      await onResult?.(result, current.name, current.empty);
    } catch (error) {
      showEffectChanges(error?.effectChanges);
      setStatus(error?.groupPublic === true ? error.message : 'Couldn’t check the selected lamps. Refresh them and try again.');
    } finally {
      busy = false;
      renderActions();
    }
  }

  $('create-group').onclick = () => start();
  $('add-group-lamps').onclick = () => {
    const reviewed = destination();
    if (reviewed) start(reviewed);
  };
  choices.onchange = renderActions;
  $('enrollment-cancel').onclick = () => { if (!busy) dialog.close(); };
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.onclose = () => onDialogChange?.();
  $('enrollment-done').onclick = () => {
    if (busy || !allowed()) return;
    const result = current.result;
    const back = current.destination ? 'group' : 'home';
    dialog.close();
    if (result?.leaderStatus === 'ready') void openGroup(result.leaderId, back);
  };
  $('enrollment-refresh').onclick = async () => {
    const attempt = current;
    if (busy || !attempt || !isCurrent(attempt)) return;
    const selected = checked();
    busy = true;
    renderActions();
    setStatus('Checking connections…');
    try {
      await refresh();
      if (!isCurrent(attempt)) return;
      setStatus('');
      renderChoices(selected);
    } catch {
      setStatus('Couldn’t refresh the lamps. Keep them connected and try again.');
    } finally {
      busy = false;
      renderActions();
    }
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (busy || !current || current.result || !isCurrent(current)) return;
    const ids = checked();
    if (ids.length < minimum()) return;
    const reviewed = current.destination;
    const empty = current.empty;
    current.name = empty?.name ?? (reviewed ? '' : $('enrollment-name').value.trim());
    if (new TextEncoder().encode(current.name).length > 64 || /[\u0000-\u001f\u007f]/.test(current.name)) {
      setStatus('Choose a shorter group name using ordinary text.');
      return;
    }
    return perform(isCurrent => reviewed ? enrollment.add(reviewed.leaderId, ids, {
      expectedIncarnation: reviewed.incarnation, expectedMembers: reviewed.memberIds, isCurrent, onProgress: setStatus
    }) : enrollment.create(ids, {
      allowSingle: Boolean(empty), isCurrent, onProgress: setStatus,
      beforeCreate: empty && beforeCreateEmpty ? attempt => beforeCreateEmpty(empty, { ids, ...attempt }) : undefined
    }));
  };
  $('enrollment-check').onclick = () => {
    if (!busy && current?.result && needsCheck(current.result)) {
      return perform(isCurrent => enrollment.check(current.result, { isCurrent, onProgress: setStatus }));
    }
  };
  return { openEmpty(record) { if (record) start(null, record); } };
}
