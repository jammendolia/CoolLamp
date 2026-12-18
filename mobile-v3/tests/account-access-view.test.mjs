import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);

test('first launch is an account gate with local registration, reset, and trusted-provider choices', async () => {
  const html = await readFile(new URL('index.html', root), 'utf8');
  assert.match(html, /<section id="account-access"/);
  assert.match(html, /<section id="home"[^>]*hidden/);
  assert.match(html, /id="account-register-password"[^>]*autocomplete="new-password"[^>]*minlength="15"/);
  assert.match(html, /id="account-verification-code"[^>]*autocomplete="one-time-code"/);
  assert.match(html, /id="account-reset-complete-form"/);
  for (const provider of ['apple', 'google', 'facebook']) assert.match(html, new RegExp(`data-provider="${provider}"`));
  assert.doesNotMatch(html, /auth\/development-sign-in|people-sign-in-form/);
});

test('account navigation restores a session, lands on Home, and keeps explicit Home creation and switching', async () => {
  const source = await readFile(new URL('src/account-access-view.js', root), 'utf8');
  assert.match(source, /client\.restore\(\)/);
  assert.match(source, /navigation\.show\(client\.state\.signedIn \? 'home' : 'account-access'\)/);
  assert.match(source, /client\.createHome/);
  assert.match(source, /create-additional-home-form/);
  assert.match(source, /client\.selectHome/);
  assert.match(source, /client\.passwordLogin/);
  assert.match(source, /client\.verifyRegistration/);
});
