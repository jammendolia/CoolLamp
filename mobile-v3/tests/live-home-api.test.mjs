import assert from 'node:assert/strict';
import test from 'node:test';
import { homeApiEndpoint, liveHomeApi, stagingHomeApi } from '../src/home-api-endpoint.js';
import { HouseholdServiceClient, HouseholdSessionStore } from '../src/household-service.js';

test('passkey sign-in uses the staging relying party and the usual per-phone approval flow', async () => {
  const challengeId = '1'.repeat(32);
  const installation = { id: '2'.repeat(32) };
  const options = { rpId: 'staging-api.coollamp.us', userVerification: 'required', challenge: 'fixture' };
  const response = { id: 'credential', type: 'public-key' };
  const calls = [];
  const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi,
    identity: { ensure: async () => installation, sign: async nonce => ({ nonce, publicKey: 'fixture', signature: 'fixture' }) },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body);
      assert.equal(init.headers.Authorization, undefined);
      calls.push(path);
      if (path.endsWith('/options')) return Response.json({ challengeId, options });
      if (path.endsWith('/phone/challenge')) {
        assert.deepEqual(body, { purpose: 'passkey', subject: challengeId, installation });
        return Response.json({ nonce: '3'.repeat(32) });
      }
      assert.deepEqual(body, { challengeId, response, installation,
        proof: { nonce: '3'.repeat(32), publicKey: 'fixture', signature: 'fixture' } });
      return Response.json({ approvalRequired: true, challengeId: '4'.repeat(32) });
    }
  });
  const native = { getHomePasskey: async input => {
    assert.deepEqual(input, { rpId: options.rpId, options });
    return response;
  } };
  assert.deepEqual(await client.passkeyLogin(native), { approvalRequired: true, challengeId: '4'.repeat(32) });
  assert.equal(client.state.signedIn, false);
  assert.deepEqual(calls, ['/v1/auth/passkeys/login/options', '/v1/auth/phone/challenge', '/v1/auth/passkeys/login/verify']);
  options.rpId = 'api.coollamp.us';
  await assert.rejects(client.passkeyLogin(native), /invalid passkey request/);
  assert.equal(calls.length, 4);
});

test('provider sign-in keeps its completion verifier inside the app until the trusted browser returns', async () => {
  const attemptId = '5'.repeat(32);
  const url = `${stagingHomeApi}/v1/auth/providers/google/open?attempt=${attemptId}`;
  let challenge, requested = 0;
  const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi, fetch: async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(Object.keys(body).sort(), ['completionChallenge', 'mode']);
    assert.equal(body.mode, 'login');
    assert.equal(init.headers.Authorization, undefined);
    challenge = body.completionChallenge;
    return Response.json({ attemptId, url: ++requested === 1 ? url : url.replace('staging-api.', 'api.') });
  } });
  let opened = 0;
  const native = { startHomeProvider: async input => {
    ++opened;
    assert.deepEqual(input, { provider: 'google', url });
    return { completed: true };
  } };
  const result = await client.authorizeProvider('google', native);
  assert.equal(result.attemptId, attemptId);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(result.completionVerifier));
  assert.equal(Buffer.from(hash).toString('base64url'), challenge);
  await assert.rejects(client.authorizeProvider('google', native), /invalid provider sign-in/);
  assert.equal(opened, 1);
});

test('Facebook login checks only the original attempt after an iOS handoff failure', async () => {
  const attemptId = '5'.repeat(32);
  const nonce = '6'.repeat(32);
  const installation = { id: '7'.repeat(32) };
  const proof = { nonce, publicKey: 'fixture-key', signature: 'fixture-signature' };
  const registration = { profileRequired: true, registrationId: '8'.repeat(32) };
  const expected = ['/v1/auth/providers/facebook/start', '/v1/auth/phone/challenge', '/v1/auth/login/provider'];
  let challenge, browserStarts = 0, login;
  const url = `${stagingHomeApi}/v1/auth/providers/facebook/open?attempt=${attemptId}`;
  const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi, identity: {
    ensure: async () => installation,
    sign: async value => {
      assert.equal(value, nonce);
      return { publicKey: proof.publicKey, signature: proof.signature };
    }
  }, fetch: async (requestUrl, init) => {
    const path = expected.shift();
    assert.equal(requestUrl, stagingHomeApi + path);
    assert.equal(init.headers.Authorization, undefined);
    const body = JSON.parse(init.body);
    if (path.endsWith('/start')) {
      assert.equal(body.mode, 'login');
      challenge = body.completionChallenge;
      return Response.json({ attemptId, url });
    }
    if (path.endsWith('/phone/challenge')) {
      assert.deepEqual(body, { purpose: 'provider', subject: attemptId, installation });
      return Response.json({ nonce });
    }
    login = body;
    return Response.json(registration);
  } });
  const native = { startHomeProvider: async input => {
    assert.deepEqual(input, { provider: 'facebook', url });
    ++browserStarts;
    throw Object.assign(Error('Couldn’t finish signing in.'), { code: 'provider_failed' });
  } };
  const authorization = await client.authorizeProvider('facebook', native);
  assert.equal(authorization.attemptId, attemptId);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(authorization.completionVerifier));
  assert.equal(Buffer.from(hash).toString('base64url'), challenge);
  assert.deepEqual(await client.providerLogin('facebook', authorization), registration);
  assert.deepEqual(login, { provider: 'facebook', authorization, installation, proof });
  assert.equal(expected.length, 0);
  assert.equal(browserStarts, 1);
});

test('Facebook handoff recovery preserves cancellation, other errors, providers, and account linking', async () => {
  for (const [provider, link, code] of [
    ['facebook', false, 'provider_cancelled'],
    ['facebook', false, 'provider_invalid_options'],
    ['facebook', false, 'UNIMPLEMENTED'],
    ['facebook', true, 'provider_failed'],
    ['google', false, 'provider_failed'],
    ['apple', false, 'provider_failed']
  ]) {
    const attemptId = '5'.repeat(32);
    const error = Object.assign(Error('Native result'), { code });
    let starts = 0;
    const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi, fetch: async (requestUrl, init) => {
      ++starts;
      assert.equal(requestUrl, `${stagingHomeApi}/v1/auth/providers/${provider}/start`);
      assert.equal(JSON.parse(init.body).mode, link ? 'link' : 'login');
      return Response.json({ attemptId, url: `${stagingHomeApi}/v1/auth/providers/${provider}/open?attempt=${attemptId}` });
    } });
    client.token = 'fixture';
    const native = { startHomeProvider: async () => { throw error; } };
    await assert.rejects(client.authorizeProvider(provider, native, { link }), value => value === error);
    assert.equal(starts, 1);
  }
});

test('staging Apple signup verifies native completion before the normal phone proof', async () => {
  const attemptId = '5'.repeat(32);
  const appleNonce = 'a'.repeat(64);
  const phoneNonce = '6'.repeat(32);
  const installation = { id: '7'.repeat(32) };
  const nativeToken = 'apple.payload.signature';
  const created = { profileRequired: true, registrationId: '8'.repeat(32) };
  let expected = [];
  let challenge;
  const fetch = async (url, init) => {
    assert.equal(init.headers.Authorization, undefined);
    const [path, reply] = expected.shift();
    assert.equal(url, stagingHomeApi + path);
    return Response.json(reply(init.body && JSON.parse(init.body)));
  };
  const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi, fetch, identity: {
    ensure: async () => installation,
    sign: async nonce => {
      assert.equal(nonce, phoneNonce);
      return { publicKey: 'fixture-key', signature: 'fixture-signature' };
    }
  } });
  expected = [
    ['/v1/auth/providers', () => ({ providers: ['google', 'facebook'], appleNative: true })],
    ['/v1/auth/providers', () => ({ providers: ['google', 'facebook'], appleNative: true })],
    ['/v1/auth/providers/apple/start', body => {
      assert.deepEqual(body, { mode: 'login', transport: 'native', completionChallenge: body.completionChallenge });
      challenge = body.completionChallenge;
      return { attemptId, nonce: appleNonce };
    }],
    ['/v1/auth/providers/apple/native/complete', body => {
      assert.deepEqual(body, { attemptId, completionVerifier: body.completionVerifier, identityToken: nativeToken });
      return { completed: true };
    }],
  ];
  assert.deepEqual(await client.availableProviders(), ['google', 'facebook']);
  assert.deepEqual(await client.availableProviders({ nativeApple: true }), ['apple']);
  const native = {
    startNativeAppleHomeProvider: async input => {
      assert.deepEqual(input, { nonce: appleNonce });
      return { identityToken: nativeToken };
    },
    startHomeProvider: async () => assert.fail('Native Apple signup opened a browser')
  };
  const options = { nativeApple: true };
  const authorization = await client.authorizeProvider('apple', native, options);
  assert.deepEqual(Object.keys(authorization).sort(), ['attemptId', 'completionVerifier']);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(authorization.completionVerifier));
  assert.equal(Buffer.from(hash).toString('base64url'), challenge);
  assert.equal(expected.length, 0);
  expected = [
    ['/v1/auth/phone/challenge', body => {
      assert.deepEqual(body, { purpose: 'provider', subject: attemptId, installation });
      return { nonce: phoneNonce };
    }],
    ['/v1/auth/login/provider', body => {
      assert.deepEqual(body, { provider: 'apple', authorization, installation,
        proof: { nonce: phoneNonce, publicKey: 'fixture-key', signature: 'fixture-signature' } });
      return created;
    }]
  ];
  assert.deepEqual(await client.providerLogin('apple', authorization), created);
  assert.equal(expected.length, 0);

  const live = new HouseholdServiceClient({ baseUrl: liveHomeApi, fetch });
  assert.deepEqual(await live.availableProviders(options), []);
  await assert.rejects(live.authorizeProvider('apple', native, options), /staging test profile only/);
  await assert.rejects(client.authorizeProvider('google', native, options), /staging test profile only/);
  await assert.rejects(client.authorizeProvider('apple', native, { ...options, link: true }), /staging test profile only/);
});

test('provider signup verifies the email and native phone before saving the session', async () => {
  const attemptId = '1'.repeat(32);
  const registrationId = '2'.repeat(32);
  const challengeId = '3'.repeat(32);
  const nonce = '4'.repeat(32);
  const installation = { id: '5'.repeat(32) };
  const authorization = { attemptId, completionVerifier: 'test-completion-verifier' };
  const proof = { nonce, publicKey: 'fixture-key', signature: 'fixture-signature' };
  const email = 'member@example.org';
  const displayName = 'Test Member';
  const profile = { profileRequired: true, registrationId,
    displayName: 'Suggested Member', suggestedEmail: email };
  const expected = [
    ['/v1/auth/phone/challenge', { purpose: 'provider', subject: attemptId, installation }, { nonce }],
    ['/v1/auth/login/provider', { provider: 'facebook', authorization, installation, proof }, profile],
    ['/v1/auth/phone/challenge', { purpose: 'provider', subject: registrationId, installation }, { nonce }],
    ['/v1/auth/providers/register/request', { registrationId, email, displayName, installation, proof }, { challengeId }],
    ['/v1/auth/phone/challenge', { purpose: 'registration', subject: challengeId, installation }, { nonce }],
    ['/v1/auth/register/verify', { challengeId, code: '87654321', installation, proof }, { sessionToken: 'verified-session' }],
  ];
  const saved = [];
  const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi,
    sessions: { write: async token => saved.push(token) },
    identity: { ensure: async () => installation, sign: async () => ({ publicKey: proof.publicKey, signature: proof.signature }) },
    fetch: async (url, init) => {
      if (url === `${stagingHomeApi}/v1/session`) {
        assert.equal(init.headers.Authorization, 'Bearer verified-session');
        return Response.json({ homes: [], account: { id: 'account' }, installationId: installation.id });
      }
      const [route, request, result] = expected.shift();
      assert.equal(url, stagingHomeApi + route);
      assert.equal(init.headers.Authorization, undefined);
      assert.deepEqual(JSON.parse(init.body), request);
      return Response.json(result);
    },
  });
  assert.deepEqual(await client.providerLogin('facebook', authorization), profile);
  assert.deepEqual(await client.beginProviderRegistration({ registrationId, email, displayName }), { challengeId });
  assert.deepEqual(saved, []);
  await client.verifyRegistration(challengeId, '87654321');
  assert.deepEqual(saved, ['verified-session']);
  assert.equal(expected.length, 0);
});

test('staging provider signup saves its session before verifying the provider email', async () => {
  const registrationId = '2'.repeat(32);
  const nonce = '4'.repeat(32);
  const installation = { id: '5'.repeat(32) };
  const proof = { nonce, publicKey: 'fixture-key', signature: 'fixture-signature' };
  const account = { email: 'pending@example.org', displayName: 'Test Member', emailVerified: false };
  const saved = [];
  const expected = [
    ['/v1/auth/phone/challenge', { purpose: 'provider', subject: registrationId, installation }, { nonce }],
    ['/v1/auth/providers/register/request',
      { registrationId, email: account.email, displayName: account.displayName, installation, proof },
      { sessionToken: 'new-session' }],
    ['/v1/session', undefined, { account, installationId: installation.id, homes: [] }]
  ];
  const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi,
    sessions: { write: async token => saved.push(token) },
    identity: { ensure: async () => installation, sign: async () => ({ publicKey: proof.publicKey, signature: proof.signature }) },
    fetch: async (url, init) => {
      const [path, body, result] = expected.shift();
      assert.equal(url, stagingHomeApi + path);
      assert.equal(init.headers.Authorization, path === '/v1/session' ? 'Bearer new-session' : undefined);
      assert.deepEqual(init.body && JSON.parse(init.body), body);
      return Response.json(result);
    }
  });
  const result = await client.beginProviderRegistration({ registrationId, email: account.email, displayName: account.displayName });
  assert.equal(result.signedIn, true);
  assert.deepEqual(result.session.account, account);
  assert.deepEqual(saved, ['new-session']);
  assert.equal(expected.length, 0);
});

test('email verification uses the original staging session and fetches invitations after code and phone proof', async () => {
  const challengeId = '3'.repeat(32);
  const nonce = '4'.repeat(32);
  const installation = { id: '5'.repeat(32) };
  const proof = { nonce, publicKey: 'fixture-key', signature: 'fixture-signature' };
  const account = { email: 'pending@example.org', emailVerified: false };
  const pendingInvitations = [{ id: '6'.repeat(32) }];
  const bearer = 'Bearer original-session';
  const expected = [
    ['/v1/auth/email/verify/start', bearer, {}, { version: 1, challengeId }],
    ['/v1/auth/phone/challenge', undefined, { purpose: 'email-verification', subject: challengeId, installation }, { nonce }],
    ['/v1/auth/email/verify/complete', bearer, { challengeId, code: '87654321', installation, proof },
      { version: 1, emailVerified: true }],
    ['/v1/session', bearer, undefined,
      { account: { ...account, emailVerified: true }, homes: [], pendingInvitations }]
  ];
  const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi,
    identity: {
      ensure: async () => installation,
      sign: async value => {
        assert.equal(value, nonce);
        return { publicKey: proof.publicKey, signature: proof.signature };
      }
    },
    fetch: async (url, init) => {
      const [path, authorization, body, result] = expected.shift();
      assert.equal(url, stagingHomeApi + path);
      assert.equal(init.headers.Authorization, authorization);
      assert.equal(init.method, body === undefined ? 'GET' : 'POST');
      assert.deepEqual(init.body && JSON.parse(init.body), body);
      return Response.json(result);
    }
  });
  client.token = 'original-session';
  client.session = { account, homes: [], pendingInvitations: [] };
  assert.deepEqual(await client.beginEmailVerification(), { version: 1, challengeId });
  assert.deepEqual(await client.completeEmailVerification(challengeId, '87654321'), { version: 1, emailVerified: true });
  assert.equal(client.token, 'original-session');
  assert.deepEqual(client.session.pendingInvitations, pendingInvitations);
  assert.equal(expected.length, 0);
});

test('inviting all lamps and joining with a recipient key use the existing Home receipt protocol', async () => {
  const homeId = '1'.repeat(32);
  const inviteId = '2'.repeat(32);
  const lampRecipient = { installationId: '3'.repeat(32), keyId: '4'.repeat(32), keyGeneration: 1, publicKey: 'fixture-public-key' };
  const initialView = { home: { id: homeId }, viewer: { role: 'owner', installationId: '5'.repeat(32) } };
  const changes = [];
  const client = new HouseholdServiceClient({
    baseUrl: stagingHomeApi,
    storage: null,
    fetch: async (url, options) => {
      changes.push([url.slice(stagingHomeApi.length), options.headers.Authorization, JSON.parse(options.body)]);
      return Response.json({ homeId });
    }
  });
  client.token = 'original-session';
  client.session = { account: { id: '6'.repeat(32) }, installationId: initialView.viewer.installationId };
  client.view = initialView;
  client.refresh = async () => {};
  await client.invite('member@example.org', 'Member', { mode: 'all' });
  await client.accept(inviteId, lampRecipient);
  assert.equal(changes[0][0], `/v1/homes/${homeId}/invitations`);
  assert.equal(changes[1][0], `/v1/invitations/${inviteId}/accept`);
  for (const [, token, body] of changes) {
    assert.equal(token, 'Bearer original-session');
    assert.match(body.requestId, /^[0-9a-f]{32}$/);
    delete body.requestId;
  }
  assert.deepEqual(changes.map(([, , body]) => body), [
    { recipientEmail: 'member@example.org', recipientName: 'Member', lampAccess: { mode: 'all' } },
    { lampRecipient }
  ]);
  assert.equal(client.view, initialView);
});

test('password confirmation refreshes authorization without replacing the native session or view', async () => {
  const sessionId = '1'.repeat(32);
  const installation = { id: '2'.repeat(32) };
  const nonce = '3'.repeat(32);
  const proof = { nonce, publicKey: 'fixture-public-key', signature: 'fixture-signature' };
  const expected = [
    ['/v1/auth/phone/challenge', undefined, { purpose: 'reauth-password', subject: sessionId, installation }, { nonce }],
    ['/v1/auth/reauth/password', 'Bearer original-session', { password: 'fixture-password', installation, proof },
      { version: 1, reauthenticated: true }]
  ];
  const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi,
    identity: {
      ensure: async () => installation,
      sign: async value => {
        assert.equal(value, nonce);
        return { publicKey: proof.publicKey, signature: proof.signature };
      }
    },
    sessions: { write: () => assert.fail('Confirmation must not replace or clear the session') },
    fetch: async (url, options) => {
      const [path, authorization, body, result] = expected.shift();
      assert.equal(url, stagingHomeApi + path);
      assert.equal(options.headers.Authorization, authorization);
      assert.deepEqual(JSON.parse(options.body), body);
      return Response.json(result);
    }
  });
  const view = { home: { id: '4'.repeat(32) } };
  client.view = view;
  client.session = { sessions: [{ id: sessionId, current: true }] };
  client.token = 'original-session';
  await client.confirmHomeChange({ password: 'fixture-password' });
  assert.equal(client.token, 'original-session');
  assert.equal(client.view, view);
  assert.equal(expected.length, 0);
});

test('native web view uses window fetch and logout does not declare an empty JSON body', async (t) => {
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
      baseUrl: liveHomeApi,
      sessions: {
        write: async (value) => {
          saved = value;
        },
      },
      fetch: async (_url, init) => {
        assert.equal(init.headers.Authorization, 'Bearer fixture');
        if (outcome === 'offline') throw Error('offline');
        if (outcome === 'unavailable') return Response.json({}, { status: 503 });
        if (outcome === 'revoked') return Response.json({ code: 'session-invalid' }, { status: 401 });
        return Response.json({ signedOut: true });
      },
    });
    client.token = saved;
    client.session = {};
    client.view = {};
    assert.deepEqual(await client.signOut(), { confirmed: ['success', 'revoked'].includes(outcome) });
    assert.equal(saved, '');
    assert.equal(client.state.signedIn, false);
    assert.equal(client.view, null);
  }
});

test('a lost Home reply survives restart and is resolved without replay', async () => {
  for (const lost of ['write', 'refresh']) {
    const map = new Map();
    const storage = {
      getItem: (k) => map.get(k),
      setItem: (k, v) => map.set(k, v),
      removeItem: (k) => map.delete(k),
    };
    const session = { account: { id: 'a' }, installationId: 'p', homes: [{ id: 'h' }] };
    let calls = 0,
      requestId,
      failRead = lost === 'refresh';
    const fetch = async (url, init) => {
      if (url.endsWith('/v1/homes')) {
        calls++;
        requestId = JSON.parse(init.body).requestId;
        if (lost === 'write') throw Error('lost reply');
        return Response.json({ homeId: 'h' });
      }
      if (url.endsWith('/v1/session')) {
        if (failRead) {
          failRead = false;
          throw Error('lost refresh');
        }
        return Response.json(session);
      }
      if (url.endsWith('/v1/homes/h')) return Response.json({ home: { id: 'h' } });
      assert.equal(url, liveHomeApi + '/v1/requests/' + requestId + '/resolve');
      return Response.json({ status: 'applied', result: { homeId: 'h' } });
    };
    const open = () =>
      Object.assign(new HouseholdServiceClient({ baseUrl: liveHomeApi, storage, fetch }), {
        token: 'fixture',
        session,
      });
    const first = open();
    await assert.rejects(first.createHome('Private Home'), { uncertain: true });
    assert.deepEqual([...map.values()], [requestId]);
    const reopened = open();
    assert.equal(reopened.pendingChange, requestId);
    await assert.rejects(reopened.createHome('Private Home'), /previous Home change/);
    assert.equal(await reopened.resolveChange(), 'applied');
    assert.equal(reopened.homeId, 'h');
    assert.equal(calls, 1);
    assert.equal(map.size, 0);
  }
});

test('a definitive Home denial clears stale state and rechecks the directory', async () => {
  for (const operation of ['refresh', 'change', 'reauth']) {
    let reads = 0;
    const session = { account: { id: 'acct' }, installationId: 'phone', homes: [{ id: 'old' }] };
    const client = new HouseholdServiceClient({
      baseUrl: liveHomeApi,
      fetch: async (url) => {
        if (url.endsWith('/v1/session')) {
          reads++;
          return Response.json(operation === 'refresh' && reads === 1 ? session : { ...session, homes: [] });
        }
        return Response.json(
          { code: operation === 'reauth' ? 'sign-in-required' : 'permission-denied' },
          { status: 403 },
        );
      },
    });
    Object.assign(client, { session, token: 'fixture', view: { home: { id: 'old' } } });
    const action = operation === 'refresh' ? client.refresh() : client.cancelInvite('pending');
    await assert.rejects(action, { status: 403 });
    if (operation === 'reauth') {
      assert.equal(client.view.home.id, 'old');
      assert.equal(reads, 0);
    } else {
      assert.equal(client.view, null);
      assert.deepEqual(client.session.homes, []);
      assert.ok(reads > 0);
    }
  }
});

test('approval on a replacement phone signs two distinct challenges and persists only the approved session', async () => {
  const calls = [],
    signatures = [],
    writes = [];
  const installation = { id: 'phone' };
  const nonce = ['1'.repeat(32), '2'.repeat(32)];
  const client = new HouseholdServiceClient({
    baseUrl: stagingHomeApi,
    sessions: { write: async (value) => writes.push(value) },
    identity: {
      ensure: async () => installation,
      sign: async (value) => {
        signatures.push(value);
        return { publicKey: 'fixture', signature: 'test-signature' };
      },
    },
    fetch: async (url, init) => {
      const body = init.body && JSON.parse(init.body);
      calls.push([url.slice(stagingHomeApi.length), body]);
      if (url.endsWith('/challenge')) return Response.json({ nonce: nonce[signatures.length] });
      if (url.endsWith('/password'))
        return Response.json({ approvalRequired: true, challengeId: 'fixture-approval' });
      if (url.endsWith('/approve')) return Response.json({ sessionToken: 'approved' });
      return Response.json({ homes: [], account: { id: 'account' }, installationId: installation.id });
    },
  });
  const result = await client.passwordLogin({ email: 'owner@example.org', password: 'fixture' });
  assert.equal(result.approvalRequired, true);
  assert.equal(client.state.signedIn, false);
  assert.deepEqual(writes, []);
  await client.verifyRegistration(result.challengeId, '12345678', true);
  assert.deepEqual(signatures, nonce);
  assert.deepEqual(writes, ['approved']);
  assert.deepEqual(calls[0][1], { purpose: 'login', subject: 'owner@example.org', installation });
  assert.deepEqual(calls[2][1], { purpose: 'enrollment', subject: result.challengeId, installation });
  assert.equal(calls[3][1].proof.nonce, nonce[1]);
  assert.ok(client.state.signedIn);
});

test('protected native staging isolates stored sessions and refuses browser access', async () => {
  assert.equal(homeApiEndpoint(true, stagingHomeApi), stagingHomeApi);
  assert.throws(() => homeApiEndpoint(false, stagingHomeApi));
  const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi });
  assert.ok(client.protectedApi && client.staging);
  const store = (baseUrl) => new HouseholdSessionStore({ isNative: true, baseUrl });
  assert.notEqual(store(stagingHomeApi).id, store(liveHomeApi).id);
  assert.notEqual(store(stagingHomeApi).id, store('http://localhost').id);
});

test('native account traffic uses the live HTTPS endpoint and development stays isolated', () => {
  assert.equal(homeApiEndpoint(true), 'https://api.coollamp.us');
  assert.equal(homeApiEndpoint(false), 'http://127.0.0.1:4317');
  assert.equal(homeApiEndpoint(true, 'http://127.0.0.1:4319/'), 'http://127.0.0.1:4319');
  assert.throws(() => homeApiEndpoint(false, liveHomeApi));
  for (const url of [
    'http://api.coollamp.us',
    'https://api.coollamp.us.example.org',
    'https://user@api.coollamp.us',
    'https://api.coollamp.us/path',
    'http://192.168.1.1',
  ]) {
    assert.throws(() => homeApiEndpoint(true, url));
  }
});

test('live account tokens use a separate native credential and never go to a preview server', async () => {
  const map = new Map();
  const credential = async ({ id, value }) => {
    if (value !== undefined) map.set(id, value);
    return { value: map.get(id) };
  };
  const store = (baseUrl) => new HouseholdSessionStore({ isNative: true, credential, baseUrl });
  const live = store(homeApiEndpoint(true)),
    fixture = store(homeApiEndpoint(false));
  await fixture.write('fixture');
  assert.equal(await live.read(), '');
  await live.write('live');
  assert.equal(await fixture.read(), 'fixture');
  assert.equal(await live.read(), 'live');
  await live.write('');
  assert.equal(await fixture.read(), 'fixture');
});

test('client refuses redirects, cookies and caching and handles gateway throttling', async () => {
  const client = new HouseholdServiceClient({
    baseUrl: liveHomeApi,
    fetch: async (url, init) => {
      assert.equal(url, liveHomeApi + '/v1/auth/password-reset/start');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      assert.equal(init.cache, 'no-store');
      assert.equal(init.headers.Authorization, undefined);
      return new Response('slow down', { status: 429 });
    },
  });
  await assert.rejects(client.beginPasswordReset('local@example.org'), { status: 429 });
});
