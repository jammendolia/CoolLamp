import { clearPasswordField, maskPasswordField } from './password-visibility.js';
import { householdSignOutFeedback } from './household-sign-out.js';

const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value || ''; };
export function mountAccountAccess({ client, navigation, providerAuthorization, nativePasskeys, nativeProviders,
  personalHome = () => false, localLightsAvailable = personalHome, onRestored, signupTestProvider, signupTestLabel, nativeApple = false } = {}) {
  let busy = false, resetChallenge = '', restoreFailed = false;
  let shownHomeToken = '', homeSignOutToken = '';
  const homeAccountEntry = $('home-account-entry');
  const homeAccountDialog = $('home-account-dialog');
  let activePanel, verification, providerRegistrationId = '';
  let passkeysEnabled = false;
  let enabledProviders = [];
  let providerAvailability = signupTestProvider ? `Checking ${signupTestLabel} availability…` : '';
  const providerSignIn = $('account-provider-actions');
  const providerLinks = $('settings-provider-links');
  const stagingSignupProfile = Boolean(client.staging && signupTestProvider);
  const stagingSignIn = stagingSignupProfile ? $('staging-provider-test-passkey-sign-in') : null;
  const stagingAddPasskey = stagingSignupProfile ? $('staging-provider-test-add-passkey') : null;
  const emailVerificationEntries = [
    { prefix: 'settings', page: 'settings', feedback: 'settings-change-feedback' },
    { prefix: 'people', page: 'people-access', feedback: 'people-feedback' }
  ];
  if (client.staging && $('staging-provider-test-verify-email')) {
    emailVerificationEntries.push({ prefix: 'staging-provider-test', page: 'home', feedback: 'staging-provider-test-feedback' });
  }
  const needsEmailVerification = () => client.staging && client.session?.account?.emailVerified === false;
  const canUseProvider = name => (!signupTestProvider || name === signupTestProvider) &&
    (typeof providerAuthorization === 'function' || enabledProviders.includes(name));
  if (client.staging) text('account-access-title', 'CoolLamp staging · Test accounts only');
  $('account-provider-preview-notice').hidden = client.live || typeof providerAuthorization === 'function';
  if (signupTestProvider) {
    text('account-access-title', `${signupTestLabel} signup test`);
    text('account-access-intro', 'Use a provider account with an email that isn’t already registered in staging.');
    providerSignIn.querySelector('h2').textContent = 'Continue to staging';
  }

  function showProviderOptions() {
    const onEntry = activePanel === 'account-sign-in' || activePanel === 'account-register';
    if (stagingSignIn) stagingSignIn.hidden = !passkeysEnabled || !onEntry || client.state.signedIn;
    if (signupTestProvider) {
      providerSignIn.hidden = !onEntry;
      const notice = $('account-provider-preview-notice');
      notice.hidden = !onEntry || canUseProvider(signupTestProvider);
      notice.textContent = providerAvailability;
    } else {
      providerSignIn.hidden = !onEntry || (client.live && !enabledProviders.length && typeof providerAuthorization !== 'function');
    }
  }

  function clearProviderRegistration() {
    providerRegistrationId = '';
    $('account-provider-name').value = '';
    const email = $('account-provider-email');
    email.value = '';
    email.readOnly = false;
  }

  function clearSecrets() {
    for (const id of ['account-sign-in-password', 'account-register-password', 'account-verification-code',
      'account-reset-code', 'account-reset-password']) clearPasswordField($(id));
  }

  function showPanel(id) {
    activePanel = id;
    if (id === 'account-sign-in') {
      clearProviderRegistration();
      verification = null;
    }
    for (const panel of ['account-sign-in', 'account-register', 'account-provider-register', 'account-verify', 'account-reset-request', 'account-reset-complete']) {
      $(panel).hidden = panel !== id || Boolean(signupTestProvider && id === 'account-sign-in');
      if (panel !== id) {
        for (const password of $(panel).querySelectorAll('.password-field > input')) maskPasswordField(password);
      }
    }
    showProviderOptions();
    text('account-feedback', '');
  }

  function setBusy(value, message = '') {
    busy = value;
    $('home-selector').disabled = value;
    $('home').inert = value;
    for (const control of $('account-access').querySelectorAll('button,input')) control.disabled = value ||
      (control.dataset.provider && !canUseProvider(control.dataset.provider));
    $('settings-add-passkey').disabled = value;
    if (stagingAddPasskey) stagingAddPasskey.disabled = value;
    if (stagingSignupProfile) $('staging-provider-test-sign-out').disabled = value;
    for (const control of providerLinks.querySelectorAll('button')) control.disabled = value;
    for (const { prefix } of emailVerificationEntries) $(`${prefix}-verify-email`).disabled = value;
    text('account-feedback', message);
    renderHomeAccount();
  }

  function closeHomeAccount() {
    if (homeAccountDialog?.open) homeAccountDialog.close();
    shownHomeToken = '';
  }

  function renderHomeAccount() {
    if (!homeAccountEntry || !homeAccountDialog) return;
    const { signedIn, cachedView } = client.state;
    const account = client.session?.account;
    homeAccountEntry.hidden = !signedIn && !personalHome();
    homeAccountEntry.disabled = busy || Boolean(homeSignOutToken);
    text('home-account-entry-label', signedIn ? (cachedView ? 'Saved sign-in' : 'Signed in') : 'Sign in');
    if (signedIn) homeAccountEntry.setAttribute('aria-haspopup', 'dialog');
    else homeAccountEntry.removeAttribute('aria-haspopup');
    if (homeAccountDialog.open && ((signedIn && shownHomeToken !== client.token) || (!signedIn && !homeSignOutToken))) {
      closeHomeAccount();
    }
    text('home-account-dialog-name', signedIn ? account?.displayName || 'Saved sign-in' : '');
    text('home-account-dialog-email', signedIn ? account?.email : '');
    $('home-account-dialog-sign-out').disabled = busy || !signedIn || Boolean(homeSignOutToken);
    $('home-account-dialog-close').disabled = Boolean(homeSignOutToken);
  }

  function renderHomes() {
    $('settings-sign-in').hidden = !personalHome();
    const backToLights = $('account-back-to-lights');
    const signOutForLights = needsLocalSignOut();
    backToLights.hidden = !personalHome() && !signOutForLights;
    text('account-back-to-lights', signOutForLights ? 'Sign out to use local lights' : '‹ Your lights');
    $('check-home-change').hidden = !client.pendingChange;
    if (!client.state.signedIn) {
      text('home-change-feedback', ''); text('settings-change-feedback', '');
    }
    const homes = client.session?.homes || [], selector = $('home-selector'), selected = client.homeId;
    selector.replaceChildren(...homes.map(home => new Option(home.name, home.id)));
    selector.value = selected || homes[0]?.id || '';
    selector.hidden = homes.length < 2;
    $('home-account-empty').hidden = !client.session || client.state.cachedView || homes.length > 0;
    $('settings-homes').hidden = !client.session || client.state.cachedView;
    $('account-passkey-sign-in').hidden = !passkeysEnabled;
    $('settings-sign-in-methods').hidden = (!passkeysEnabled && !enabledProviders.length) || !client.session || client.state.cachedView;
    $('settings-add-passkey').hidden = !passkeysEnabled;
    if (stagingAddPasskey) stagingAddPasskey.hidden = !passkeysEnabled || !client.session || client.state.cachedView;
    for (const { prefix } of emailVerificationEntries) $(`${prefix}-email-verification`).hidden = !needsEmailVerification();
    showProviderOptions();
    for (const control of providerSignIn.querySelectorAll('[data-provider]')) {
      control.hidden = client.live && !canUseProvider(control.dataset.provider);
    }
    providerLinks.hidden = !enabledProviders.length;
    for (const control of providerLinks.querySelectorAll('[data-provider]')) {
      control.hidden = !enabledProviders.includes(control.dataset.provider);
    }
    renderHomeAccount();
    text('settings-account', client.session?.account ? `${client.session.account.displayName} · ${client.session.account.email}` : '');
  }

  function openSignIn() {
    if (busy || homeSignOutToken) return;
    text('home-change-feedback', '');
    showPanel('account-sign-in');
    navigation.show('account-access');
  }

  const needsLocalSignOut = () => restoreFailed && Boolean(client.token) && !client.state.signedIn && localLightsAvailable();

  async function signOutToLights(token, feedback) {
    homeSignOutToken = token;
    renderHomeAccount();
    $('account-back-to-lights').disabled = true;
    text(feedback, 'Signing out…');
    const message = await householdSignOutFeedback(client);
    homeSignOutToken = '';
    $('account-back-to-lights').disabled = busy;
    renderHomeAccount();
    if (client.token && client.token !== token) return;
    if (client.token || client.state.signedIn) {
      text(feedback, message);
      return;
    }
    restoreFailed = false;
    closeHomeAccount();
    showSignedOut(message, { returnToLights: true });
  }

  $('settings-sign-in').onclick = openSignIn;
  if (homeAccountEntry && homeAccountDialog) {
    homeAccountEntry.onclick = () => {
      if (busy || homeSignOutToken || homeAccountEntry.hidden) return;
      if (!client.state.signedIn) return openSignIn();
      if (!client.token || homeAccountDialog.open) return;
      shownHomeToken = client.token;
      text('home-account-dialog-feedback', '');
      homeAccountDialog.showModal();
    };
    $('home-account-dialog-close').onclick = () => {
      if (!homeSignOutToken) closeHomeAccount();
    };
    homeAccountDialog.oncancel = event => {
      if (homeSignOutToken) event.preventDefault();
    };
    homeAccountDialog.onclose = () => {
      if (!homeAccountDialog.open) shownHomeToken = '';
    };
    $('home-account-dialog-sign-out').onclick = async () => {
      const token = shownHomeToken;
      if (busy || homeSignOutToken || !homeAccountDialog.open || !client.state.signedIn || !token || token !== client.token) return;
      await signOutToLights(token, 'home-account-dialog-feedback');
    };
  }
  $('account-back-to-lights').onclick = () => {
    if (busy || homeSignOutToken) return;
    if (needsLocalSignOut()) return signOutToLights(client.token, 'account-feedback');
    if (!personalHome()) return;
    clearSecrets();
    clearProviderRegistration();
    navigation.show('home');
  };

  async function action(message, operation, success) {
    if (busy || homeSignOutToken) return;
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
    if (result?.profileRequired) {
      clearProviderRegistration();
      providerRegistrationId = result.registrationId;
      const name = typeof result.displayName === 'string' ? result.displayName.trim() : '';
      if (name && !/[\x00-\x1f\x7f]/.test(name) && new TextEncoder().encode(name).length <= 64) {
        $('account-provider-name').value = name;
      }
      if (typeof result.suggestedEmail === 'string' && result.suggestedEmail) {
        const email = $('account-provider-email');
        email.value = result.suggestedEmail;
        email.readOnly = true;
      }
      showPanel('account-provider-register');
      return;
    }
    if (result?.approvalRequired) {
      showVerification({ challengeId: result.challengeId, enrollment: true, back: 'account-sign-in' },
        'Enter the email code to give this phone access to your Homes.');
      return;
    }
    verification = null; clearProviderRegistration(); renderHomes(); navigation.show('home');
  }

  function showVerification(next, message) {
    clearSecrets();
    verification = next;
    showPanel('account-verify');
    $('account-verify-form').hidden = !next.challengeId;
    text('account-verification-back', next.entry ? 'Back' : 'Start again');
    text('verification-title', next.enrollment ? 'Approve this phone' : 'Verify your email');
    text('account-development-code', message);
  }

  function verifyEmail(result, back) {
    showVerification({ challengeId: result.challengeId, back },
      result.developmentCode ? `Development verification code: ${result.developmentCode}` : 'Check your email for the verification code.');
  }

  for (const entry of emailVerificationEntries) {
    $(`${entry.prefix}-verify-email`).onclick = () => {
      if (!needsEmailVerification()) return;
      return action('Sending verification…', async () => {
        showVerification({ entry });
        navigation.show('account-access');
        text('account-feedback', 'Sending verification…');
        const result = await client.beginEmailVerification();
        showVerification({ challengeId: result.challengeId, entry }, 'Check your email for the verification code.');
      });
    };
  }

  $('account-sign-in-form').onsubmit = event => {
    event.preventDefault();
    return action('Signing in…', () => authenticated(() => client.passwordLogin({
      email: $('account-sign-in-email').value, password: $('account-sign-in-password').value
    })), '');
  };
  const signInWithPasskey = () => action('Opening passkey sign-in…', async () => {
    try { await authenticated(() => client.passkeyLogin(nativePasskeys)); }
    catch (error) { if (error.code !== 'passkey_cancelled') throw error; }
  });
  $('account-passkey-sign-in').onclick = signInWithPasskey;
  if (stagingSignIn) stagingSignIn.onclick = () => {
    if (passkeysEnabled && !client.state.signedIn) return signInWithPasskey();
  };
  const addPasskey = (feedback, reauthenticate) => action('Adding passkey…', async () => {
    text(feedback, 'Adding passkey…');
    try {
      await client.registerPasskey(nativePasskeys);
      text(feedback, 'Passkey added. Use Face ID, Touch ID, or your device passcode next time you sign in.');
    } catch (error) {
      const message = error.code === 'sign-in-required' && reauthenticate ? reauthenticate : error.message;
      text(feedback, error.code === 'passkey_cancelled' ? '' : (message || 'Could not add a passkey.'));
    }
  });
  $('settings-add-passkey').onclick = () => addPasskey('settings-sign-in-feedback');
  if (stagingAddPasskey) stagingAddPasskey.onclick = () => {
    if (!passkeysEnabled || !client.state.signedIn || !client.session || client.state.cachedView) return;
    return addPasskey('staging-provider-test-feedback',
      `Sign out of this test account and sign in with ${signupTestLabel} again before adding a passkey.`);
  };
  $('account-open-register').onclick = () => showPanel('account-register');
  $('account-open-sign-in').onclick = () => showPanel('account-sign-in');
  $('account-register-form').onsubmit = event => {
    event.preventDefault();
    return action('Sending verification…', async () => {
      const result = await client.beginRegistration({ email: $('account-register-email').value,
        password: $('account-register-password').value, displayName: $('account-register-name').value });
      verifyEmail(result, 'account-register');
    });
  };
  $('account-provider-register-back').onclick = () => showPanel('account-sign-in');
  $('account-provider-register-form').onsubmit = event => {
    event.preventDefault();
    return action('Creating account…', async () => {
      const result = await client.beginProviderRegistration({ registrationId: providerRegistrationId,
        email: $('account-provider-email').value, displayName: $('account-provider-name').value });
      clearProviderRegistration();
      if (result.signedIn) await authenticated(() => result);
      else verifyEmail(result, 'account-sign-in');
    });
  };
  $('account-verify-form').onsubmit = event => {
    event.preventDefault();
    if (!verification?.challengeId) return;
    const { challengeId, enrollment, entry } = verification;
    const code = $('account-verification-code').value;
    if (!entry) return action('Verifying account…', () => authenticated(() => client.verifyRegistration(challengeId, code, enrollment)), 'Account verified.');
    return action('Verifying email…', async () => {
      await client.completeEmailVerification(challengeId, code);
      clearSecrets();
      verification = null;
      navigation.show(entry.page);
      text(entry.feedback, 'Email verified.');
    });
  };
  $('account-verification-back').onclick = () => {
    const back = verification;
    verification = null;
    clearSecrets();
    if (back?.entry) navigation.show(back.entry.page);
    else showPanel(back?.back ?? 'account-sign-in');
  };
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
  for (const button of providerSignIn.querySelectorAll('[data-provider]')) {
    button.onclick = () => action(`Opening ${button.textContent}…`, async () => {
      const { provider } = button.dataset;
      if (!canUseProvider(provider)) return;
      try {
        const authorization = providerAuthorization ? await providerAuthorization(provider) :
          await client.authorizeProvider(provider, nativeProviders, { nativeApple });
        await authenticated(() => client.providerLogin(provider, authorization));
      } catch (error) { if (error.code !== 'provider_cancelled') throw error; }
    });
  }
  for (const button of providerLinks.querySelectorAll('[data-provider]')) {
    button.onclick = () => action('Opening provider sign-in…', async () => {
      text('settings-sign-in-feedback', 'Opening provider sign-in…');
      const { provider } = button.dataset;
      try {
        const authorization = await client.authorizeProvider(provider, nativeProviders, { link: true });
        await client.linkProvider(provider, authorization);
        text('settings-sign-in-feedback', 'Sign-in method linked.');
      } catch (error) {
        text('settings-sign-in-feedback', error.code === 'provider_cancelled' ? '' : (error.message || 'Could not link this provider.'));
      }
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
  $('home-selector').onchange = async event => {
    const id = event.target.value;
    text('home-change-feedback', 'Switching Home…');
    await action('Switching Home…', () => client.selectHome(id));
    renderHomes();
    text('home-change-feedback', client.homeId === id ? '' : $('account-feedback').textContent);
  };

  let wasSignedIn = false, openedSavedHome = false;
  client.subscribe(() => {
    renderHomes();
    if (client.state.cachedView && !openedSavedHome) {
      $('home-restoring').hidden = true;
      openedSavedHome = true;
      navigation.show('home');
    }
    if (wasSignedIn && !client.state.signedIn && !homeSignOutToken) {
      clearSecrets(); showPanel('account-sign-in'); navigation.show('account-access');
      text('account-feedback', 'Sign in again to continue.');
    }
    wasSignedIn = client.state.signedIn;
  });
  showPanel('account-sign-in'); renderHomes(); setBusy(false);
  if (nativePasskeys) void client.passkeyAvailable().then(enabled => {
    passkeysEnabled = enabled;
    renderHomes();
  }).catch(() => {});
  if (nativeProviders) void client.availableProviders({ nativeApple }).then(providers => {
    enabledProviders = providers;
    if (signupTestProvider) providerAvailability = `${signupTestLabel} is unavailable on staging.`;
    renderHomes();
    setBusy(busy, $('account-feedback').textContent);
  }).catch(() => {
    if (signupTestProvider) {
      providerAvailability = 'Couldn’t check provider availability. Reopen this profile to try again.';
      showProviderOptions();
    }
  });
  let savedSessionRead = false;
  function sessionRead() {
    if (savedSessionRead) return;
    savedSessionRead = true;
    onRestored?.();
  }
  $('home-restoring').hidden = false;
  void client.restore({ onSessionRead: sessionRead }).then(() => {
    sessionRead();
    renderHomes();
    if (!openedSavedHome) navigation.show(client.state.signedIn || personalHome() ? 'home' : 'account-access');
  }).catch(error => {
    restoreFailed = true;
    renderHomes();
    if (client.state.signedIn) {
      if (!openedSavedHome) navigation.show('home');
      text('home-change-feedback', error.message);
    } else {
      navigation.show('account-access');
      text('account-feedback', error.message);
    }
  }).finally(() => { $('home-restoring').hidden = true; });
  function showSignedOut(message, { returnToLights = false } = {}) {
    clearSecrets();
    renderHomes();
    showPanel('account-sign-in');
    const local = returnToLights && personalHome();
    navigation.show(local ? 'home' : 'account-access');
    text(local ? 'home-change-feedback' : 'account-feedback', message);
  }
  return { showSignedOut };
}
