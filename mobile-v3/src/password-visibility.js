const maskField = new WeakMap();

export function maskPasswordField(input) {
  maskField.get(input)?.();
}

export function clearPasswordField(input) {
  input.value = '';
  maskPasswordField(input);
}

export function mountPasswordVisibility() {
  const fields = document.querySelectorAll('input[type="password"][id]');
  for (const input of fields) {
    const field = document.createElement('div');
    field.className = 'password-field';

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'password-toggle';
    toggle.setAttribute('aria-controls', input.id);
    toggle.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/>
      <circle cx="12" cy="12" r="3"/>
      <path data-password-slash d="m3 3 18 18" hidden/>
    </svg>`;
    const slash = toggle.querySelector('[data-password-slash]');

    function setVisible(visible) {
      const type = visible ? 'text' : 'password';
      if (input.type !== type) {
        const focused = document.activeElement === input;
        const { selectionStart, selectionEnd, selectionDirection } = input;
        input.type = type;
        if (focused && selectionStart !== null && selectionEnd !== null) {
          input.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? 'none');
        }
      }
      toggle.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
      slash.toggleAttribute('hidden', !visible);
    }

    const mask = () => setVisible(false);
    maskField.set(input, mask);
    mask();
    input.before(field);
    field.append(input, toggle);
    toggle.addEventListener('pointerdown', event => {
      if (document.activeElement === input) event.preventDefault();
    });
    toggle.addEventListener('click', () => setVisible(input.type === 'password'));
    input.form?.addEventListener('submit', mask);
    input.form?.addEventListener('reset', mask);
    const disclosure = input.closest('details');
    disclosure?.addEventListener('toggle', () => {
      if (!disclosure.open) mask();
    });
  }

  const maskAll = () => {
    for (const input of fields) maskPasswordField(input);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') maskAll();
  });
  window.addEventListener('pagehide', maskAll);
  return maskAll;
}
