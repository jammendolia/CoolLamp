export function editableName(value, limit) {
  const name = typeof value === "string" ? value.trim() : "";
  return name && !/[\u0000-\u001f\u007f]|\p{Surrogate}/u.test(name) &&
    new TextEncoder().encode(name).length <= limit ? name : null;
}

export function mountInlineName(prefix, { label, limit, save }, element = suffix => document.getElementById(prefix + suffix)) {
  const title = element('-title');
  const edit = element('-edit-name');
  const form = element('-name-form');
  const input = element('-name-input');
  const message = element('-name-error');
  const cancel = element('-name-cancel');
  const saveButton = form.querySelector('[type="submit"]');
  let target;
  let active;

  function render() {
    title.classList.toggle('visually-hidden', Boolean(active));
    edit.hidden = Boolean(active) || !target?.editable;
    form.hidden = !active;
    input.readOnly = Boolean(active?.saving);
    saveButton.disabled = cancel.disabled = Boolean(active?.saving);
    saveButton.textContent = active?.saving ? 'Saving…' : 'Save';
  }

  function finish(focus = false) {
    if (!active) return;
    active.controller.abort();
    active = null;
    input.value = '';
    message.textContent = '';
    input.removeAttribute('aria-invalid');
    render();
    if (focus && !edit.hidden) edit.focus();
  }

  function update(next) {
    target = next;
    if (active && (!next?.editable || next.key !== active.target.key)) finish();
    if (next && title.textContent !== next.name) title.textContent = next.name;
    render();
  }

  function start() {
    if (!target?.editable || active) return;
    active = { target, controller: new AbortController(), saving: false };
    input.value = target.name;
    render();
    input.focus();
    input.select();
  }
  edit.onclick = start;
  cancel.onclick = () => finish(true);
  form.onkeydown = event => {
    if (event.key === 'Escape' && active && !active.saving) {
      event.preventDefault();
      finish(true);
    }
  };
  input.oninput = () => {
    message.textContent = '';
    input.removeAttribute('aria-invalid');
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const draft = active;
    if (!draft || draft.saving) return;
    const name = editableName(input.value, limit);
    if (!name) {
      message.textContent = input.value.trim()
        ? 'Use a shorter name without control characters.'
        : 'Enter a ' + label + ' name.';
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    if (name === draft.target.name) {
      finish(true);
      return;
    }
    draft.saving = true;
    message.textContent = '';
    render();
    try {
      await save(draft.target, name, draft.controller.signal);
      if (active === draft) finish(true);
    } catch (error) {
      if (active !== draft) return;
      draft.saving = false;
      message.textContent = error?.message || ('Couldn’t save the ' + label + ' name.');
      render();
      input.focus();
    }
  };

  return { update, start, close: finish };
}
