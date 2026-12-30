import { clearPasswordField } from './password-visibility.js';

const $ = id => document.getElementById(id);

export function mountConfirmHomeAccess({ client, nativePasskeys, passkeyOnly = false }) {
  const dialog = $('confirm-home-access');
  const form = $('confirm-home-access-form');
  const password = $('confirm-home-access-password');
  const submit = $('confirm-home-access-submit');
  const passkey = $('confirm-home-access-passkey');
  const cancel = $('confirm-home-access-cancel');
  const feedback = $('confirm-home-access-feedback');
  form.hidden = passkeyOnly;
  passkey.hidden = !nativePasskeys;
  let current = null;
  let working = false;

  function finish(confirmed) {
    const request = current;
    current = null;
    clearPasswordField(password);
    if (dialog.open) dialog.close();
    request?.(confirmed);
  }

  async function confirm(options) {
    if (!current || working) return;
    working = true;
    for (const control of [submit, passkey, cancel]) control.disabled = true;
    feedback.textContent = 'Checking your sign-in…';
    try {
      await client.confirmHomeChange(options);
      finish(true);
    } catch (error) {
      feedback.textContent = error.code === 'passkey_cancelled'
        ? 'Passkey confirmation canceled.' : error.message || 'Couldn’t confirm your sign-in.';
    } finally {
      working = false;
      for (const control of [submit, passkey, cancel]) control.disabled = false;
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    const entered = password.value;
    clearPasswordField(password);
    if (entered) void confirm({ password: entered });
  };
  passkey.onclick = () => void confirm({ native: nativePasskeys });
  cancel.onclick = () => finish(false);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (!working) finish(false);
  });

  return purpose => new Promise(resolve => {
    current = resolve;
    feedback.textContent = '';
    $('confirm-home-access-purpose').textContent = purpose;
    dialog.showModal();
    (passkeyOnly ? passkey : password).focus();
  });
}
