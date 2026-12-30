import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { schema } from '../src/db.js';
import { digest, id, type Phone } from '../src/model.js';
import { ProviderOAuth, providerCompletionUrl, type OAuthProvider } from '../src/provider-oauth.js';
import { providerSettings } from '../src/provider-settings.js';
import { createServer } from '../src/server.js';
import { device, signPhone } from './phone.js';
import { cluster, runtimePool } from './postgres.js';

const origin = 'https://staging-api.coollamp.us';
const googleClient = 'google-http-fixture';
const appleClient = 'apple-http-fixture';
const appleNativeAudience = 'com.coollamp.controller.preview.staging';
const facebookApp = '555001';
const facebookSubject = '555002';
const googleEmail = 'provider-owner@gmail.com';
const facebookEmail = 'provider-member@example.org';

test('configured providers register and link through the isolated HTTP API', async (t) => {
  const database = await cluster();
  await schema(database.pool, true);
  const runtime = await runtimePool(database);
  const signer = await generateKeyPair('RS256');
  const keys = createLocalJWKSet({ keys: [{ ...await exportJWK(signer.publicKey), kid: 'fixture' }] });
  const mail = new Map<string, { code: string; email: string }>();
  let identityToken = '';
  let facebookScopes = ['public_profile', 'email'];
  let facebookProfileEmail = facebookEmail;
  let metaSubject = facebookSubject;
  const remote: typeof fetch = async (input, request) => {
    const url = new URL(String(input));
    assert.equal(request?.redirect, 'error');
    if (url.hostname === 'oauth2.googleapis.com' || url.hostname === 'appleid.apple.com') {
      assert.equal(request?.method, 'POST');
      return Response.json({ id_token: identityToken });
    }
    assert.equal(url.hostname, 'graph.facebook.com');
    if (url.pathname.endsWith('/oauth/access_token')) {
      return Response.json({ access_token: 'opaque-token-fixture' });
    }
    if (url.pathname.endsWith('/debug_token')) {
      return Response.json({ data: {
        app_id: facebookApp, is_valid: true, type: 'USER', user_id: metaSubject,
        scopes: facebookScopes,
        expires_at: Math.floor(Date.now() / 1000) + 300,
      } });
    }
    assert.equal(url.pathname, '/v27.0/me');
    assert.equal(url.searchParams.get('fields'), facebookScopes.includes('email') ? 'id,name,email' : 'id,name');
    return Response.json({ id: metaSubject, name: 'Facebook Fixture', email: facebookProfileEmail, email_verified: true });
  };
  const broker = new ProviderOAuth(runtime, {
    origin,
    google: { clientId: googleClient, clientSecret: 'fixture' },
    apple: { clientId: appleClient, clientSecret: 'fixture' },
    appleNativeAudience,
    facebook: { clientId: facebookApp, clientSecret: 'fixture', graphVersion: 'v27.0' },
  }, { fetch: remote, googleKeys: keys, appleKeys: keys });
  const api = await createServer(runtime, randomBytes(32), {
    oauth: broker,
    mail: { async send(message) { mail.set(message.challengeId, message); } },
  });
  t.after(async () => {
    await api.close();
    await runtime.end();
    await database.close();
  });

  function auth(token?: string) {
    return token ? { authorization: 'Bearer ' + token } : {};
  }
  async function post(url: string, payload: object, status = 200, token?: string) {
    const response = await api.inject({ method: 'POST', url, payload, headers: auth(token) });
    assert.equal(response.statusCode, status, url + (response.statusCode >= 400 ? ' ' + response.body : ''));
    return response.json();
  }
  async function get(url: string, token?: string) {
    const response = await api.inject({ url, headers: auth(token) });
    assert.equal(response.statusCode, 200, url);
    return response.json();
  }
  async function proof(installation: Phone, purpose: string, subject: string) {
    const { nonce } = await post('/v1/auth/phone/challenge', { installation, purpose, subject });
    return { installation, proof: { nonce, ...signPhone(installation, nonce) } };
  }
  async function code(challengeId: string, intendedEmail: string) {
    for (let attempt = 0; attempt < 100 && !mail.has(challengeId); attempt++) await delay(35);
    const message = mail.get(challengeId);
    assert.equal(message?.email, intendedEmail);
    assert.match(message?.code ?? '', /^\d{8}$/);
    return message!.code;
  }

  async function browse(provider: OAuthProvider, claims: JWTPayload = {}, ownerToken?: string) {
    const root = '/v1/auth/providers/' + provider;
    const completionVerifier = randomBytes(32).toString('base64url');
    const { attemptId, url } = await post(root + '/start', {
      mode: ownerToken ? 'link' : 'login',
      completionChallenge: digest(completionVerifier).toString('base64url'),
    }, 200, ownerToken);
    const gatewayUrl = new URL(url);
    assert.equal(gatewayUrl.origin, origin);
    assert.equal(gatewayUrl.pathname, root + '/open');
    assert.deepEqual([...gatewayUrl.searchParams], [['attempt', attemptId]]);
    const open = await api.inject({ url: gatewayUrl.pathname + gatewayUrl.search });
    assert.equal(open.statusCode, 302);
    const remoteUrl = new URL(open.headers.location!);
    const state = remoteUrl.searchParams.get('state')!;
    assert.equal(remoteUrl.searchParams.get('redirect_uri'), origin + root + '/callback');

    if (provider !== 'facebook') {
      const apple = provider === 'apple';
      const now = Math.floor(Date.now() / 1000);
      identityToken = await new SignJWT({
        aud: apple ? appleClient : googleClient,
        iss: apple ? 'https://appleid.apple.com' : 'https://accounts.google.com',
        sub: provider + '-fixture-subject',
        nonce: remoteUrl.searchParams.get('nonce')!,
        iat: now,
        exp: now + 300,
        ...claims,
      }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).sign(signer.privateKey);
    }

    const form = new URLSearchParams({ state, code: 'remote-fixture' });
    if (provider === 'apple') {
      assert.equal((await api.inject({ url: root + '/callback?' + form })).statusCode, 405);
    }
    const callback = provider === 'apple'
      ? await api.inject({ method: 'POST', url: root + '/callback', payload: form.toString(),
          headers: { 'content-type': 'application/x-www-form-urlencoded' } })
      : await api.inject({ url: root + '/callback?' + form });
    assert.equal(callback.statusCode, provider === 'apple' ? 303 : 302);
    assert.equal(callback.headers.location, providerCompletionUrl);
    assert.equal(callback.body, '');
    return { attemptId, completionVerifier };
  }

  async function login(
    provider: OAuthProvider,
    authorization: { attemptId: string; completionVerifier: string },
    installation: Phone,
    status = 200,
  ) {
    return post('/v1/auth/login/provider', {
      provider, authorization, ...await proof(installation, 'provider', authorization.attemptId),
    }, status);
  }

  let googleOwnerToken = '', appleOwnerToken = '', googleAccountId = '';
  const googlePhone = device();
  await t.test('authoritative Google and Apple claims create distinct accounts through browser callbacks', async () => {
    assert.deepEqual(await get('/v1/auth/providers'), { providers: ['google', 'apple', 'facebook'], appleNative: true });
    const google = await browse('google', { email: googleEmail, email_verified: true, name: 'Fixture owner' });
    const googleSession = await login('google', google, googlePhone);
    googleOwnerToken = googleSession.sessionToken;
    googleAccountId = googleSession.account.id;
    assert.equal((await get('/v1/session', googleOwnerToken)).account.email, googleEmail);
    assert.equal((await login('google', google, googlePhone, 401)).code, 'provider-invalid');

    const apple = await browse('apple', { email: 'fixture@privaterelay.appleid.com', email_verified: 'true' });
    const appleSession = await login('apple', apple, device());
    appleOwnerToken = appleSession.sessionToken;
    assert.equal((await get('/v1/session', appleOwnerToken)).account.email, 'fixture@privaterelay.appleid.com');
    assert.notEqual(appleSession.account.id, googleAccountId);
    assert.equal(mail.size, 0);
  });

  await t.test('the same verified email cannot link accounts without an authenticated link attempt', async () => {
    const claims = { sub: 'another-apple-identity', email: googleEmail, email_verified: true };
    const signup = await browse('apple', claims);
    assert.equal((await login('apple', signup, googlePhone, 409)).code, 'account-link-required');
    assert.equal((await login('apple', signup, googlePhone, 401)).code, 'provider-invalid');
    const savedBefore = await database.pool.query('SELECT 1 FROM identities WHERE provider=$1 AND subject=$2',
      ['apple', claims.sub]);
    assert.equal(savedBefore.rowCount, 0);

    const authorization = await browse('apple', claims, googleOwnerToken);
    const route = '/v1/auth/providers/apple/link';
    await post(route, { authorization }, 401);
    await post(route, { authorization }, 401, appleOwnerToken);
    assert.deepEqual(await post(route, { authorization }, 200, googleOwnerToken), {
      version: 1, provider: 'apple', linked: true,
    });
    await post(route, { authorization }, 401, googleOwnerToken);
    const subsequent = await browse('apple', { sub: claims.sub });
    const signed = await login('apple', subsequent, googlePhone);
    assert.equal(signed.account.id, googleAccountId);
    assert.equal(signed.account.email, googleEmail);
  });

  await t.test('native Apple verifies one exact staging attempt and preserves phone and link authorization', async () => {
    const config = providerSettings({ COOLLAMP_PROVIDER_ORIGIN: origin, COOLLAMP_APPLE_NATIVE_AUDIENCE: appleNativeAudience });
    assert.deepEqual(config, { origin, appleNativeAudience });
    assert.deepEqual(new ProviderOAuth(runtime, config!).enabled(), ['apple']);
    assert.throws(() => new ProviderOAuth(runtime, { ...config!, origin: 'https://api.coollamp.us' }));
    assert.throws(() => new ProviderOAuth(runtime, { ...config!, appleNativeAudience: 'com.coollamp.controller' }));
    const root = '/v1/auth/providers/apple';
    const complete = root + '/native/complete';
    const nativeEmail = 'native-fixture@privaterelay.appleid.com';
    const nativePhone = device();
    const completionVerifier = randomBytes(32).toString('base64url');
    const request = { mode: 'login', completionChallenge: digest(completionVerifier).toString('base64url') };
    await post('/v1/auth/providers/google/start', { ...request, transport: 'native' }, 503);
    const { attemptId, nonce, url } = await post(root + '/start', { ...request, transport: 'native' });
    assert.match(nonce, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(url, undefined);
    assert.equal((await api.inject({ url: root + '/open?attempt=' + attemptId })).statusCode, 401);

    async function token(boundNonce: string, claims: JWTPayload = {}) {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({
        aud: appleNativeAudience, iss: 'https://appleid.apple.com', sub: 'native-fixture-subject', nonce: boundNonce,
        iat: now, exp: now + 180, email: nativeEmail, email_verified: 'true', ...claims,
      }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).sign(signer.privateKey);
    }

    const authorization = { attemptId, completionVerifier };
    const identityToken = await token(nonce);
    const body = { ...authorization, identityToken };
    const browser = await browse('apple', { sub: 'native-cross-transport-fixture' });
    await post(complete, { ...browser, identityToken }, 401);
    await post(complete, { ...body, completionVerifier: randomBytes(32).toString('base64url') }, 401);
    await post(complete, { ...body, identityToken: await token(nonce, { aud: appleClient }) }, 401);
    await post(complete, { ...body, identityToken: await token(randomBytes(32).toString('base64url')) }, 401);
    await login('apple', authorization, nativePhone, 401);

    const results = await Promise.all([0, 1].map(() => api.inject({ method: 'POST', url: complete, payload: body })));
    assert.deepEqual(results.map((result) => result.statusCode).sort(), [200, 401]);
    assert.deepEqual(results.find((result) => result.statusCode === 200)?.json(), { version: 1, verified: true });
    const row = (await database.pool.query(`SELECT identity ? 'identityToken' AS "tokenStored",
      nonce_hash IS NULL AS "nonceCleared" FROM provider_oauth_attempts WHERE id=$1`, [attemptId])).rows[0];
    assert.deepEqual(row, { tokenStored: false, nonceCleared: true });
    await post('/v1/auth/login/provider', { provider: 'apple', authorization, installation: nativePhone }, 400);
    const signed = await login('apple', authorization, nativePhone);
    assert.equal(signed.account.email, nativeEmail);
    assert.equal(signed.installationId, nativePhone.id);
    await post(complete, body, 401);
    await login('apple', authorization, nativePhone, 401);

    const link = await post(root + '/start', { ...request, mode: 'link', transport: 'native' }, 200, googleOwnerToken);
    const linkAuthorization = { attemptId: link.attemptId, completionVerifier };
    const linkBody = { ...linkAuthorization, identityToken: await token(link.nonce, { sub: 'native-apple-link-fixture' }) };
    await post(complete, linkBody, 401);
    await post(complete, linkBody, 401, appleOwnerToken);
    await post(complete, linkBody, 200, googleOwnerToken);
    assert.deepEqual(await post(root + '/link', { authorization: linkAuthorization }, 200, googleOwnerToken), {
      version: 1, provider: 'apple', linked: true,
    });
  });

  const registrationPath = '/v1/auth/providers/register/request';
  async function providerProfile(installation: Phone, expectedAddress: string | undefined) {
    const browser = await browse('facebook');
    const setup = await login('facebook', browser, installation);
    assert.equal(setup.profileRequired, true);
    assert.equal(setup.sessionToken, undefined);
    assert.equal(setup.email, undefined);
    assert.equal(setup.displayName, 'Facebook Fixture');
    assert.equal(setup.suggestedEmail, expectedAddress);
    await login('facebook', browser, installation, 401);
    return setup.registrationId as string;
  }
  async function finishProvider(registrationId: string, installation: Phone, status = 200, address = facebookEmail) {
    return post(registrationPath, {
      registrationId, email: address, displayName: 'Fixture member',
      ...await proof(installation, 'provider', registrationId),
    }, status);
  }
  async function verifyEmail(session: string, challengeId: string, value: string, installation: Phone, status = 200) {
    return post('/v1/auth/email/verify/complete', {
      challengeId, code: value, ...await proof(installation, 'email-verification', challengeId),
    }, status, session);
  }

  await t.test('Facebook signup is immediate, but invites and phone approval require exact email verification', async () => {
    const memberPhone = device();
    const secondPhone = device();
    const ticket = await providerProfile(memberPhone, facebookEmail);
    await finishProvider(ticket, secondPhone, 400);
    assert.equal((await finishProvider(ticket, memberPhone, 400, 'alternate-fixture@example.org')).code,
      'provider-email-mismatch');
    const signup = await finishProvider(ticket, memberPhone);
    assert.equal(signup.installationId, memberPhone.id);
    assert.equal(signup.account.email, facebookEmail);
    assert.equal(signup.account.displayName, 'Fixture member');
    assert.equal(signup.account.emailVerified, false);
    assert.equal(signup.challengeId, undefined);
    assert.equal((await database.pool.query("SELECT 1 FROM outbox WHERE topic='auth-mail'")).rowCount, 0);
    await finishProvider(ticket, memberPhone, 400);
    const pending = await get('/v1/session', signup.sessionToken);
    assert.equal(pending.account.emailVerified, false);
    const own = await post('/v1/homes', { name: 'Personal Fixture', requestId: id() }, 200, signup.sessionToken);
    const other = await post('/v1/homes', { name: 'Inviting Fixture', requestId: id() }, 200, googleOwnerToken);
    const invitation = { recipientEmail: facebookEmail, recipientName: 'Fixture member', requestId: id() };
    const open = await post(`/v1/homes/${other.homeId}/invitations`, invitation, 200, googleOwnerToken);
    assert.deepEqual((await get('/v1/session', signup.sessionToken)).pendingInvitations, []);
    assert.equal((await post(`/v1/invitations/${open.id}/accept`, { requestId: id() }, 403, signup.sessionToken)).code,
      'email-verification-required');
    const outgoing = { recipientEmail: googleEmail, recipientName: 'Fixture owner', requestId: id() };
    assert.equal((await post(`/v1/homes/${own.homeId}/invitations`, outgoing, 403, signup.sessionToken)).code,
      'email-verification-required');

    const { challengeId } = await post('/v1/auth/email/verify/start', {}, 200, signup.sessionToken);
    const messageCode = await code(challengeId, facebookEmail);
    const samePhone = await login('facebook', await browse('facebook'), memberPhone);
    await verifyEmail(samePhone.sessionToken, challengeId, messageCode, memberPhone, 400);
    await verifyEmail(signup.sessionToken, challengeId, messageCode, secondPhone, 400);
    assert.deepEqual(await verifyEmail(signup.sessionToken, challengeId, messageCode, memberPhone), { version: 1, emailVerified: true });
    await verifyEmail(signup.sessionToken, challengeId, messageCode, memberPhone, 400);
    const member = await get('/v1/session', signup.sessionToken);
    assert.equal(member.account.emailVerified, true);
    assert.equal(member.pendingInvitations[0].id, open.id);
    await post(`/v1/invitations/${open.id}/accept`, { requestId: id() }, 200, signup.sessionToken);
    await post(`/v1/homes/${own.homeId}/invitations`, outgoing, 200, signup.sessionToken);

    const approval = await login('facebook', await browse('facebook'), secondPhone);
    assert.equal(approval.approvalRequired, true);
    assert.equal(approval.sessionToken, undefined);
    assert.equal(approval.profileRequired, undefined);
    const approvalCode = await code(approval.challengeId, facebookEmail);
    const approved = await post('/v1/auth/phone/approve', {
      challengeId: approval.challengeId, code: approvalCode,
      ...await proof(secondPhone, 'enrollment', approval.challengeId),
    });
    assert.equal(approved.installationId, secondPhone.id);
    assert.equal(approved.account.id, member.account.id);
    const approvedView = await get('/v1/session', approved.sessionToken);
    assert.equal(approvedView.homes.length, 2);
    assert.equal(approvedView.account.emailVerified, true);
  });

  await t.test('an address already verified on another account can never merge a deferred Facebook account', async () => {
    metaSubject = '555003';
    facebookProfileEmail = googleEmail;
    const firstPhone = device();
    const signup = await finishProvider(await providerProfile(firstPhone, googleEmail), firstPhone, 200, googleEmail);
    assert.equal(signup.account.emailVerified, false);
    assert.notEqual(signup.account.id, googleAccountId);
    const { challengeId } = await post('/v1/auth/email/verify/start', {}, 200, signup.sessionToken);
    const value = await code(challengeId, googleEmail);
    assert.equal((await verifyEmail(signup.sessionToken, challengeId, value, firstPhone, 409)).code, 'email-already-verified');
    const session = await get('/v1/session', signup.sessionToken);
    assert.equal(session.account.emailVerified, false);
    assert.deepEqual(session.pendingInvitations, []);
    assert.equal((await get('/v1/session', googleOwnerToken)).account.id, googleAccountId);
  });

  await t.test('Facebook with no email permission can save a manual address and verify it when approving another phone', async () => {
    metaSubject = '555004';
    facebookScopes = ['public_profile'];
    const firstPhone = device();
    const address = 'missing-meta-email@example.org';
    const signup = await finishProvider(await providerProfile(firstPhone, undefined), firstPhone, 200, address);
    assert.equal(signup.account.emailVerified, false);
    const secondPhone = device();
    const { challengeId } = await login('facebook', await browse('facebook'), secondPhone);
    const value = await code(challengeId, address);
    const approved = await post('/v1/auth/phone/approve', {
      challengeId, code: value, ...await proof(secondPhone, 'enrollment', challengeId),
    });
    assert.equal(approved.account.id, signup.account.id);
    assert.equal(approved.account.emailVerified, true);
    assert.equal((await get('/v1/session', signup.sessionToken)).account.emailVerified, true);
  });

  await t.test('non-authoritative Google email still requires verification before any new account session', async () => {
    const installation = device();
    const address = 'external-google-fixture@example.org';
    const authorization = await browse('google', { sub: 'external-google-subject', email: address, email_verified: true });
    const setup = await login('google', authorization, installation);
    assert.equal(setup.profileRequired, true);
    assert.equal(setup.suggestedEmail, address);
    assert.equal((await finishProvider(setup.registrationId, installation, 400, facebookEmail)).code, 'provider-email-mismatch');
    const result = await finishProvider(setup.registrationId, installation, 200, address);
    assert.equal(result.sessionToken, undefined);
    await code(result.challengeId, address);
  });
});
