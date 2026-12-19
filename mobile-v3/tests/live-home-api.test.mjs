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

test('offline and unavailable logout clear local credentials without claiming revocation', async () => {
  for (const outcome of ['offline', 'unavailable', 'revoked', 'success']) {
    let saved = 'fixture';
    const client = new HouseholdServiceClient({
      baseUrl: liveHomeApi, sessions: { write: async value => { saved = value; } },
      fetch: async (_url, init) => {
        assert.equal(init.headers.Authorization, 'Bearer fixture');
        if (outcome === 'offline') throw Error('offline');
        if (outcome === 'unavailable') return Response.json({}, {status:503});
        if (outcome === 'revoked') return Response.json({code:'session-invalid'}, {status:401});
        return Response.json({signedOut:true});
      }
    });
    client.token = saved; client.session = {}; client.view = {};
    assert.deepEqual(await client.signOut(), {confirmed:['success','revoked'].includes(outcome)});
    assert.equal(saved, '');
    assert.equal(client.state.signedIn, false);
    assert.equal(client.view, null);
  }
});

test('a lost Home reply survives restart and is resolved without replay', async () => {
  for (const lost of ['write', 'refresh']) {
    const map = new Map();
    const storage = {getItem: k=>map.get(k),setItem: (k,v)=>map.set(k,v),removeItem: k=>map.delete(k)};
    const session = {account:{id:'a'},installationId:'p',homes:[{id:'h'}]};
    let calls = 0, requestId, failRead = lost === 'refresh';
    const fetch = async (url,init) => {
      if (url.endsWith('/v1/homes')) {
        calls++;
        requestId = JSON.parse(init.body).requestId;
        if (lost === 'write') throw Error('lost reply');
        return Response.json({homeId:'h'});
      }
      if (url.endsWith('/v1/session')) {
        if (failRead) {failRead=false; throw Error('lost refresh');}
        return Response.json(session);
      }
      if (url.endsWith('/v1/homes/h')) return Response.json({home:{id:'h'}});
      assert.equal(url,liveHomeApi+'/v1/requests/'+requestId+'/resolve');
      return Response.json({status:'applied',result:{homeId:'h'}});
    };
    const open = () => Object.assign(new HouseholdServiceClient({baseUrl:liveHomeApi,storage,fetch}),{token:'fixture',session});
    const first = open();
    await assert.rejects(first.createHome('Private Home'), {uncertain:true});
    assert.deepEqual([...map.values()],[requestId]);
    const reopened = open();
    assert.equal(reopened.pendingChange,requestId);
    await assert.rejects(reopened.createHome('Private Home'),/previous Home change/);
    assert.equal(await reopened.resolveChange(),'applied');
    assert.equal(reopened.homeId,'h');
    assert.equal(calls,1);
    assert.equal(map.size,0);
  }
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
