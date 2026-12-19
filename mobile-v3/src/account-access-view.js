const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value || ''; };

export function mountAccountAccess({ client, navigation, providerAuthorization } = {}) {
  let enrollment = false, busy = false, registrationChallenge = '', resetChallenge = '';
  if (client.staging) text('account-access-title', 'CoolLamp staging · Test accounts only');
  $('account-provider-actions').hidden = client.live && typeof providerAuthorization !== 'function';

  function clearSecrets() {
    for (const id of ['account-sign-in-password', 'account-register-password', 'account-verification-code',
      'account-reset-code', 'account-reset-password']) $(id).value = '';
  }

  function showPanel(id) {
    for (const panel of ['account-sign-in', 'account-register', 'account-verify', 'account-reset-request', 'account-reset-complete']) {
      $(panel).hidden = panel !== id;
    }
    text('account-feedback', '');
  }

  function setBusy(value, message = '') {
    busy = value;
    for (const control of $('account-access').querySelectorAll('button,input')) control.disabled = value ||
      (control.dataset.provider && typeof providerAuthorization !== 'function');
    text('account-feedback', message);
  }

  function renderHomes() {
    $('check-home-change').hidden = !client.pendingChange;
    if (!client.state.signedIn) {
      text('home-change-feedback', ''); text('settings-change-feedback', '');
    }
    const homes = client.session?.homes || [], selector = $('home-selector'), selected = client.homeId;
    selector.replaceChildren(...homes.map(home => new Option(home.name, home.id)));
    selector.value = selected || homes[0]?.id || '';
    selector.hidden = homes.length < 2;
    $('home-account-empty').hidden = !client.state.signedIn || homes.length > 0;
    text('settings-account', client.session?.account ? `${client.session.account.displayName} · ${client.session.account.email}` : '');
  }

  async function action(message, operation, success) {
    if (busy) return;
    setBusy(true, message);
    try {
      await operation(); renderHomes(); text('account-feedback', success ?? '');
      if (!client.pendingChange && success === 'Home created.') {
        text('home-change-feedback', success); text('settings-change-feedback', '');
      }
    }
    catch (error) {
      const message = error.message || 'That didn’t work.';
      text('account-feedback', message);
      if (client.state.signedIn) {
        text('home-change-feedback', message);
        text('settings-change-feedback', message + (client.pendingChange ? ' Go to Home to check it.' : ''));
      }
    }
    finally { setBusy(false, $('account-feedback').textContent); }
  }

  async function authenticated(operation) {
    const result = await operation();
    clearSecrets();
    if (result?.approvalRequired) {
      enrollment = true; registrationChallenge = result.challengeId;
      showPanel('account-verify'); text('verification-title', 'Approve this phone');
      text('account-development-code', 'Enter the email code to give this phone access to your Homes.');
      return;
    }
    enrollment = false; renderHomes(); navigation.show('home');
  }

  $('account-sign-in-form').onsubmit = event => {
    event.preventDefault();
    return action('Signing in…', () => authenticated(() => client.passwordLogin({
      email: $('account-sign-in-email').value, password: $('account-sign-in-password').value
    })), '');
  };
  $('account-open-register').onclick = () => showPanel('account-register');
  $('account-open-sign-in').onclick = () => showPanel('account-sign-in');
  $('account-register-form').onsubmit = event => {
    event.preventDefault();
    return action('Sending verification…', async () => {
      const result = await client.beginRegistration({ email: $('account-register-email').value,
        password: $('account-register-password').value, displayName: $('account-register-name').value });
      clearSecrets(); enrollment = false; text('verification-title', 'Verify your email'); registrationChallenge = result.challengeId; showPanel('account-verify');
      text('account-development-code', result.developmentCode ? `Development verification code: ${result.developmentCode}` : 'Check your email for the verification code.');
    });
  };
  $('account-verify-form').onsubmit = event => {
    event.preventDefault();
    return action('Verifying account…', () => authenticated(() => client.verifyRegistration(registrationChallenge, $('account-verification-code').value, enrollment)), 'Account verified.');
  };
  $('account-verification-back').onclick = () => { clearSecrets(); showPanel(enrollment ? 'account-sign-in' : 'account-register'); };
  $('account-forgot-password').onclick = () => showPanel('account-reset-request');
  $('account-reset-cancel').onclick = () => showPanel('account-sign-in');
  $('account-reset-request-form').onsubmit = event => {
    event.preventDefault();
    return action('Sending reset instructions…', async () => {
      const result = await client.beginPasswordReset($('account-reset-email').value);
      clearSecrets(); resetChallenge = result.challengeId; showPanel('account-reset-complete');
      text('account-development-reset', result.developmentCode ? `Development reset code: ${result.developmentCode}` : 'Check your email for reset instructions.');
    });
  };
  $('account-reset-complete-form').onsubmit = event => {
    event.preventDefault();
    return action('Resetting password…', async () => {
      await client.completePasswordReset(resetChallenge, $('account-reset-code').value, $('account-reset-password').value);
      clearSecrets();
      $('account-sign-in-email').value = $('account-reset-email').value;
      showPanel('account-sign-in');
    }, 'Password reset. Sign in with the new password.');
  };
  for (const button of $('account-provider-actions').querySelectorAll('[data-provider]')) {
    button.onclick = () => action(`Opening ${button.textContent}…`, async () => {
      if (typeof providerAuthorization !== 'function') throw Error('Trusted providers are not connected in this development preview.');
      const authorization = await providerAuthorization(button.dataset.provider);
      await authenticated(() => client.providerLogin(button.dataset.provider, authorization));
    });
  }
  $('check-home-change').onclick = () => action('Checking…', async () => {
    const status = await client.resolveChange();
    text('home-change-feedback', status === 'applied' ? 'Change confirmed. Home information refreshed.'
      : status === 'not-applied' ? 'The change was not applied. You can try again.' : 'Your access has changed. Homes refreshed.');
    text('settings-change-feedback', '');
  });
  $('create-home-form').onsubmit = event => {
    event.preventDefault();
    return action('Creating Home…', () => client.createHome($('create-home-name').value), 'Home created.');
  };
  $('create-additional-home-form').onsubmit = event => {
    event.preventDefault();
    return action('Creating Home…', async () => {
      await client.createHome($('create-additional-home-name').value);
      $('create-additional-home-name').value = '';
      navigation.show('home');
    }, 'Home created.');
  };
  $('home-selector').onchange = event => action('Switching Home…', () => client.selectHome(event.target.value));

  let wasSignedIn = false;
  client.subscribe(() => {
    renderHomes();
    if (wasSignedIn && !client.state.signedIn) {
      clearSecrets(); showPanel('account-sign-in'); navigation.show('account-access');
      text('account-feedback', 'Sign in again to continue.');
    }
    wasSignedIn = client.state.signedIn;
  });
  showPanel('account-sign-in'); renderHomes(); setBusy(false);
  void client.restore().then(() => {
    renderHomes(); navigation.show(client.state.signedIn ? 'home' : 'account-access');
  }).catch(error => { navigation.show('account-access'); text('account-feedback', error.message); });
  return { showSignedOut(message) {
    clearSecrets(); renderHomes(); showPanel('account-sign-in'); navigation.show('account-access');
    text('account-feedback', message);
  } };
}
