import assert from 'node:assert/strict';
import test from 'node:test';
import { homeApiEndpoint, liveHomeApi } from '../src/home-api-endpoint.js';
import { HouseholdServiceClient, HouseholdSessionStore } from '../src/household-service.js';

test('native web view uses window fetch and logout does not declare an empty JSON body', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async function (url, init) {
    calls.push({ receiver: this, url, init });
    return Response.json({ signedOut: true });
  });
  const client = new HouseholdServiceClient({ baseUrl: liveHomeApi, sessions: { write: async () => {} } });
  client.token = 'fixture';
  await client.signOut();
  assert.equal(calls.length, 1);
  const { receiver, url, init } = calls[0];
  assert.ok(receiver === globalThis);
  assert.equal(url, liveHomeApi + '/v1/session/logout');
  assert.equal(init.headers.Authorization, 'Bearer fixture');
  assert.equal(init.headers['Content-Type'], undefined);
  assert.equal(init.body, undefined);
});

test('native account traffic uses the live HTTPS endpoint and development stays isolated', () => {
  assert.equal(homeApiEndpoint(true), 'https://api.coollamp.us');
  assert.equal(homeApiEndpoint(false), 'http://127.0.0.1:4317');
  assert.equal(homeApiEndpoint(true, 'http://127.0.0.1:4319/'), 'http://127.0.0.1:4319');
  assert.throws(() => homeApiEndpoint(false, liveHomeApi));
  for (const url of ['http://api.coollamp.us', 'https://api.coollamp.us.example.org',
    'https://user@api.coollamp.us', 'https://api.coollamp.us/path', 'http://192.168.1.1']) {
    assert.throws(() => homeApiEndpoint(true, url));
  }
});

test('live account tokens use a separate native credential and never go to a preview server', async () => {
  const map = new Map();
  const credential = async ({ id, value }) => {
    if (value !== undefined) map.set(id, value);
    return { value: map.get(id) };
  };
  const store = baseUrl => new HouseholdSessionStore({ isNative: true, credential, baseUrl });
  const live = store(homeApiEndpoint(true)), fixture = store(homeApiEndpoint(false));
  await fixture.write('fixture');
  assert.equal(await live.read(), '');
  await live.write('live');
  assert.equal(await fixture.read(), 'fixture');
  assert.equal(await live.read(), 'live');
  await live.write('');
  assert.equal(await fixture.read(), 'fixture');
});

test('client refuses redirects, cookies and caching and handles gateway throttling', async () => {
  const client = new HouseholdServiceClient({ baseUrl: liveHomeApi, fetch: async (url, init) => {
    assert.equal(url, liveHomeApi + '/v1/auth/password-reset/start');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.headers.Authorization, undefined);
    return new Response('slow down', { status: 429 });
  } });
  await assert.rejects(client.beginPasswordReset('local@example.org'), { status: 429 });
});
