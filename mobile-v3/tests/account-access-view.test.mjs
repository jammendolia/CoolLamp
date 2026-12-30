import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { mountAccountAccess } from '../src/account-access-view.js';
import configure from '../vite.config.mjs';

const root = new URL('../', import.meta.url);

test('first launch waits for account restore and has local and account navigation', async () => {
  const html = await readFile(new URL('index.html', root), 'utf8');
  assert.match(html, /<section id="account-access"/);
  assert.match(html, /<section id="home"[^>]*hidden/);
  assert.match(html, /id="settings-sign-in"/);
  assert.match(html, /id="account-back-to-lights"/);
  assert.match(html, /id="account-register-password"[^>]*autocomplete="new-password"[^>]*minlength="15"/);
  assert.match(html, /id="account-verification-code"[^>]*autocomplete="one-time-code"/);
  assert.match(html, /id="account-reset-complete-form"/);
  for (const provider of ['apple', 'google', 'facebook']) assert.match(html, new RegExp(`data-provider="${provider}"`));
  assert.doesNotMatch(html, /auth\/development-sign-in|people-sign-in-form/);
});

test('account navigation restores a session, lands on Home, and keeps explicit Home creation and switching', async () => {
  const source = await readFile(new URL('src/account-access-view.js', root), 'utf8');
  assert.match(source, /client\.restore\(\)/);
  assert.match(source, /navigation\.show\(client\.state\.signedIn \|\| personalHome\(\) \? 'home' : 'account-access'\)/);
  assert.match(source, /client\.createHome/);
  assert.match(source, /create-additional-home-form/);
  assert.match(source, /client\.selectHome/);
  assert.match(source, /client\.passwordLogin/);
  assert.match(source, /client\.verifyRegistration/);
});

function mountFixture(t, client, options = {}, ids) {
  const previousDocument = globalThis.document;
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });
  const nodes = new Map();
  const signIn = { dataset: { provider: 'facebook' }, textContent: 'Facebook' };
  const field = id => {
    if (ids && !ids.has(id)) return null;
    if (!nodes.has(id)) nodes.set(id, {
      dataset: {}, value: '', readOnly: false,
      replaceChildren() {},
      querySelector: selector => field(id + '-' + selector),
      querySelectorAll: selector => id === 'account-provider-actions' && selector === '[data-provider]' ? [signIn] : []
    });
    return nodes.get(id);
  };
  globalThis.document = { getElementById: field };
  const pages = [];
  const view = mountAccountAccess({
    client,
    navigation: { show(page) { pages.push(page); } },
    providerAuthorization: async () => ({}),
    ...options
  });
  return { field, signIn, pages, view };
}

test('iOS release opens a signed-out local Home with staging controls removed', async t => {
  const html = await readFile(new URL('index.html', root), 'utf8');
  const release = configure({ mode: 'ios-release' }).plugins[0].transformIndexHtml(html);
  const ids = new Set(Array.from(release.matchAll(/\bid="([^"]+)"/g), match => match[1]));
  assert.equal(ids.has('staging-provider-test-verify-email'), false);
  assert.equal(ids.has('staging-provider-test-passkey-sign-in'), false);
  const { field, pages } = mountFixture(t, {
    live: true,
    staging: false,
    state: { signedIn: false },
    restore: async () => {},
    subscribe() {}
  }, { personalHome: () => true }, ids);
  await Promise.resolve();
  assert.deepEqual(pages, ['home']);
  assert.equal(field('settings-sign-in').hidden, false);
});

test('older provider signup response keeps its email-code flow and testing an absent email allows manual entry', async t => {
  const registrationId = '2'.repeat(32);
  const challengeId = '3'.repeat(32);
  const suggested = { displayName: 'Facebook Name', suggestedEmail: 'suggested@example.org' };
  let profile = suggested, submitted;
  const { field, signIn } = mountFixture(t, {
    live: true,
    staging: true,
    state: { signedIn: false },
    restore: async () => {},
    subscribe() {},
    providerLogin: async () => ({ profileRequired: true, registrationId, ...profile }),
    beginProviderRegistration: async value => { submitted = value; return { challengeId }; }
  });

  const panel = field('account-provider-register');
  const name = field('account-provider-name');
  const email = field('account-provider-email');
  await signIn.onclick();
  assert.equal(panel.hidden, false);
  assert.equal(name.value, suggested.displayName);
  assert.equal(name.readOnly, false);
  assert.equal(email.value, suggested.suggestedEmail);
  assert.equal(email.readOnly, true);
  name.value = 'Edited Name';
  await field('account-provider-register-form').onsubmit({ preventDefault() {} });
  assert.deepEqual(submitted, { registrationId, displayName: 'Edited Name', email: suggested.suggestedEmail });
  assert.equal(field('account-verify').hidden, false);
  assert.equal(field('verification-title').textContent, 'Verify your email');

  field('account-verification-back').onclick();
  profile = { displayName: 'a'.repeat(65) };
  await signIn.onclick();
  assert.equal(panel.hidden, false);
  assert.equal(name.value, '');
  assert.equal(email.value, '');
  assert.equal(email.readOnly, false);
  name.value = 'Manual Name';
  email.value = 'manual@example.org';
  await field('account-provider-register-form').onsubmit({ preventDefault() {} });
  assert.deepEqual(submitted, { registrationId, displayName: 'Manual Name', email: 'manual@example.org' });
  assert.equal(field('account-verify').hidden, false);
});

test('Facebook signup opens Home before email verification and offers the same code screen later', async t => {
  const registrationId = '2'.repeat(32);
  const challengeId = '3'.repeat(32);
  const email = 'suggested@example.org';
  let verificationStarts = 0, verifiedCode;
  const client = {
    live: true,
    staging: true,
    state: { signedIn: false },
    restore: async () => {},
    subscribe() {},
    providerLogin: async () => ({ profileRequired: true, registrationId, suggestedEmail: email }),
    async beginProviderRegistration(value) {
      assert.deepEqual(value, { registrationId, email, displayName: 'Test Member' });
      this.session = { account: { displayName: 'Test Member', email, emailVerified: false }, homes: [] };
      this.state.signedIn = true;
      return this.state;
    },
    beginEmailVerification: async () => { ++verificationStarts; return { challengeId }; },
    async completeEmailVerification(id, code) {
      assert.equal(id, challengeId);
      verifiedCode = code;
      this.session.account.emailVerified = true;
    }
  };
  const { field, signIn, pages } = mountFixture(t, client);
  const event = { preventDefault() {} };
  await signIn.onclick();
  field('account-provider-name').value = 'Test Member';
  await field('account-provider-register-form').onsubmit(event);
  assert.equal(pages.at(-1), 'home');
  assert.equal(field('account-verify').hidden, true);
  assert.equal(verificationStarts, 0);
  assert.equal(field('settings-email-verification').hidden, false);
  assert.equal(field('people-email-verification').hidden, false);
  assert.equal(field('staging-provider-test-email-verification').hidden, false);

  await field('people-verify-email').onclick();
  assert.equal(pages.at(-1), 'account-access');
  assert.equal(field('account-verify').hidden, false);
  assert.equal(verificationStarts, 1);
  field('account-verification-code').value = '87654321';
  await field('account-verify-form').onsubmit(event);
  assert.equal(verifiedCode, '87654321');
  assert.equal(pages.at(-1), 'people-access');
  assert.equal(field('people-feedback').textContent, 'Email verified.');
  assert.equal(field('settings-email-verification').hidden, true);
  assert.equal(field('people-email-verification').hidden, true);
});

test('Facebook staging profile can add a passkey and sign in again in that same profile', async t => {
  const nativePasskeys = {};
  const session = { account: { displayName: 'Facebook Member', email: 'member@example.org' }, homes: [] };
  let recent = false, registered = false, passkeySignIns = 0;
  const client = {
    live: true,
    staging: true,
    state: { signedIn: true, cachedView: false },
    session,
    restore: async () => {},
    subscribe() {},
    passkeyAvailable: async () => true,
    async providerLogin(provider) {
      assert.equal(provider, 'facebook');
      this.state.signedIn = true;
      this.session = session;
      recent = true;
      return this.state;
    },
    async registerPasskey(native) {
      assert.equal(native, nativePasskeys);
      assert.equal(this.session, session);
      if (!recent) throw Object.assign(Error('Sign in again.'), { code: 'sign-in-required' });
      registered = true;
    },
    async passkeyLogin(native) {
      assert.equal(native, nativePasskeys);
      assert.equal(registered, true);
      ++passkeySignIns;
      this.state.signedIn = true;
      this.session = session;
      return this.state;
    }
  };
  const { field, view, pages, signIn } = mountFixture(t, client, {
    signupTestProvider: 'facebook', signupTestLabel: 'Facebook', nativePasskeys
  });
  const enroll = field('staging-provider-test-add-passkey');
  const unlock = field('staging-provider-test-passkey-sign-in');
  const feedback = field('staging-provider-test-feedback');
  const signOut = () => {
    client.state.signedIn = false;
    client.session = null;
    view.showSignedOut('Signed out of this test account.');
  };
  await Promise.resolve();
  assert.equal(enroll.hidden, false);
  assert.equal(unlock.hidden, true);
  await enroll.onclick();
  assert.match(feedback.textContent, /sign in with Facebook again/);
  signOut();
  assert.equal(enroll.hidden, true);
  assert.equal(unlock.hidden, false);
  assert.equal(field('account-sign-in').hidden, true);

  await signIn.onclick();
  await enroll.onclick();
  assert.equal(registered, true);
  assert.match(feedback.textContent, /Passkey added/);
  signOut();
  await unlock.onclick();
  assert.equal(passkeySignIns, 1);
  assert.equal(pages.at(-1), 'home');
  assert.equal(client.session, session);
  assert.equal(unlock.hidden, true);
});
