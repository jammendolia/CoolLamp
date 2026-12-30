import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { schema, transact } from '../src/db.js';
import { digest, id, type Viewer } from '../src/model.js';
import { ProviderOAuth, providerCompletionUrl, type OAuthProvider } from '../src/provider-oauth.js';
import { cluster } from './postgres.js';

const origin = 'https://staging-api.coollamp.us';
const appId = '12345678901';
const config = {
  origin,
  google: { clientId: 'google-fixture', clientSecret: 'google-fixture-secret' },
  apple: { clientId: 'apple-fixture', clientSecret: 'apple-fixture-secret' },
  facebook: { clientId: appId, clientSecret: 'facebook-fixture-secret', graphVersion: 'v27.0' },
};

test('provider OAuth isolates browser completion, account linkage, and provider identity', async (t) => {
  const database = await cluster();
  t.after(() => database.close());
  const pool = database.pool;
  await schema(pool, true);
  const signer = await generateKeyPair('RS256');
  const publicKey = { ...await exportJWK(signer.publicKey), kid: 'fixture' };
  const keys = createLocalJWKSet({ keys: [publicKey] });

  let providerToken = '';
  let metaApp: number | string = appId;
  let metaUser = '27890123456';
  let metaScopes = ['public_profile'];
  let metaName: unknown;
  let metaEmail: unknown = 'nonassertion@example.org';
  let unsupportedFields: string[] = [];
  const requestedProfileFields: string[] = [];
  let requests = 0;
  const fakeFetch: typeof fetch = async (input, request) => {
    const url = new URL(String(input));
    assert.equal(request?.redirect, 'error');
    requests++;
    if (url.hostname === 'oauth2.googleapis.com' || url.hostname === 'appleid.apple.com') {
      assert.equal(request?.method, 'POST');
      assert.ok(request.body instanceof URLSearchParams);
      assert.equal(request.body.get('grant_type'), 'authorization_code');
      assert.equal(request.body.get('redirect_uri'), origin + '/v1/auth/providers/' +
        (url.hostname === 'appleid.apple.com' ? 'apple' : 'google') + '/callback');
      return Response.json({ id_token: providerToken, access_token: 'fixture-unused' });
    }
    assert.equal(url.hostname, 'graph.facebook.com');
    if (url.pathname.endsWith('/oauth/access_token')) {
      assert.equal(request?.method, 'GET');
      assert.equal(url.searchParams.get('redirect_uri'), origin + '/v1/auth/providers/facebook/callback');
      return Response.json({ access_token: 'fixture-meta-user-token' });
    }
    if (url.pathname.endsWith('/debug_token')) {
      assert.equal(url.searchParams.get('input_token'), 'fixture-meta-user-token');
      assert.match(new Headers(request?.headers).get('authorization') ?? '', /^Bearer /);
      return Response.json({
        data: { app_id: metaApp, is_valid: true, type: 'USER', user_id: '27890123456', scopes: metaScopes,
          expires_at: Math.floor(Date.now() / 1000) + 300 },
      });
    }
    assert.equal(url.pathname, '/v27.0/me');
    const fields = url.searchParams.get('fields')!;
    requestedProfileFields.push(fields);
    assert.match(url.searchParams.get('appsecret_proof') ?? '', /^[0-9a-f]{64}$/);
    if (unsupportedFields.includes(fields)) return new Response(null, { status: 400 });
    return Response.json({ id: metaUser, name: metaName, email: metaEmail, email_verified: true });
  };

  const oauth = new ProviderOAuth(pool, config, { fetch: fakeFetch, googleKeys: keys, appleKeys: keys });
  const callback = (provider: OAuthProvider, state: string) => oauth.callback(provider, { state, code: 'fixture-code' });
  const start = (provider: OAuthProvider, completionVerifier: string, viewer?: Viewer) =>
    transact(pool, (db) => oauth.start(db, provider, {
      mode: viewer ? 'link' : 'login',
      completionChallenge: digest(completionVerifier).toString('base64url'),
    }, viewer));
  const consume = (provider: OAuthProvider, attemptId: string, completionVerifier: string, viewer?: Viewer) =>
    transact(pool, (db) => oauth.consume(db, provider, { attemptId, completionVerifier }, viewer));
  const begin = async (provider: OAuthProvider, viewer?: Viewer) => {
    const verifier = randomBytes(32).toString('base64url');
    const attempt = await start(provider, verifier, viewer);
    assert.ok(attempt.url);
    assert.deepEqual(new URL(attempt.url), new URL(
      origin + '/v1/auth/providers/' + provider + '/open?attempt=' + attempt.attemptId,
    ));
    const outbound = new URL(await oauth.open(provider, { attempt: attempt.attemptId }));
    const state = outbound.searchParams.get('state')!;
    const nonce = outbound.searchParams.get('nonce')!;
    assert.notEqual(state, verifier);
    if (provider !== 'facebook') assert.notEqual(nonce, state);
    return { ...attempt, outbound, state, nonce, verifier };
  };

  function oidcToken(provider: 'apple' | 'google', nonce: string, additional: JWTPayload = {}) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      sub: 'verified-provider-subject',
      aud: config[provider].clientId,
      iss: provider === 'apple' ? 'https://appleid.apple.com' : 'https://accounts.google.com',
      iat: now,
      exp: now + 120,
      nonce,
      email: 'fixture@gmail.com',
      email_verified: true,
      ...additional,
    }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).sign(signer.privateKey);
  }

  await t.test('Google state is single-use and only the initiating verifier can consume the identity', async () => {
    assert.deepEqual(oauth.enabled(), ['google', 'apple', 'facebook']);
    const result = await begin('google');
    assert.equal(result.outbound.origin, 'https://accounts.google.com');
    assert.equal(result.outbound.searchParams.get('response_type'), 'code');
    await assert.rejects(oauth.open('google', { attempt: result.attemptId }), { code: 'provider-invalid' });
    await assert.rejects(consume('google', result.attemptId, result.verifier), { code: 'provider-invalid' });
    providerToken = await oidcToken('google', result.nonce);
    assert.equal(await callback('apple', result.state), providerCompletionUrl);
    assert.equal(await callback('google', randomBytes(32).toString('base64url')), providerCompletionUrl);
    const before = requests;
    assert.deepEqual(await Promise.all([callback('google', result.state), callback('google', result.state)]),
      [providerCompletionUrl, providerCompletionUrl]);
    assert.equal(requests - before, 1);
    await assert.rejects(consume('google', result.attemptId, 'W'.repeat(43)), { code: 'provider-invalid' });
    await assert.rejects(consume('apple', result.attemptId, result.verifier), { code: 'provider-invalid' });
    assert.deepEqual(await consume('google', result.attemptId, result.verifier), {
      mode: 'login', identity: { provider: 'google', subject: 'verified-provider-subject',
        email: 'fixture@gmail.com', emailVerified: true, displayName: null },
    });
    await assert.rejects(consume('google', result.attemptId, result.verifier), { code: 'provider-invalid' });
  });

  await t.test('OIDC issuer, audience, expiry and nonce are independently required', async () => {
    for (const claims of [
      { iss: 'https://foreign.example.org' }, { aud: 'other-client' },
      { aud: [config.google.clientId, 'other-client'] }, { nonce: 'wrong-nonce' },
      { exp: Math.floor(Date.now() / 1000) - 30 },
    ]) {
      const result = await begin('google');
      providerToken = await oidcToken('google', result.nonce, claims);
      assert.equal(await callback('google', result.state), providerCompletionUrl);
      await assert.rejects(consume('google', result.attemptId, result.verifier), { code: 'provider-invalid' });
    }
    const result = await begin('google');
    providerToken = await oidcToken('google', result.nonce, { email: 'fixture@example.org' });
    await callback('google', result.state);
    const { identity } = await consume('google', result.attemptId, result.verifier);
    assert.equal(identity.emailVerified, false);
    assert.equal(identity.suggestedEmail, 'fixture@example.org');
    assert.equal(identity.email, null);
  });

  await t.test('Apple form callback binds linking to the original account, installation and current session', async () => {
    const account = { id: id(), email: 'fixture@example.org', emailVerified: true, displayName: 'Owner', createdAt: new Date() };
    const viewer = { account, installationId: id(), sessionId: id(), fresh: true };
    await pool.query('INSERT INTO accounts(id,email,display_name) VALUES ($1,$2,$3)',
      [account.id, account.email, account.displayName]);
    await pool.query('INSERT INTO installations(id,account_id,key_id,generation,thumbprint,display_name) VALUES ($1,$2,$3,1,$4,$5)',
      [viewer.installationId, account.id, id(), id() + id(), 'Fixture phone']);
    const result = await begin('apple', viewer);
    assert.equal(result.outbound.searchParams.get('response_mode'), 'form_post');
    providerToken = await oidcToken('apple', result.nonce, {
      email: 'fixture@privaterelay.appleid.com', email_verified: 'true',
    });
    assert.equal(await oauth.callback('apple', { state: result.state, code: 'fixture-code', user: '{"name":"ignored"}' }),
      providerCompletionUrl);
    await assert.rejects(consume('apple', result.attemptId, result.verifier), { code: 'provider-invalid' });
    for (const wrong of [
      { ...viewer, account: { ...account, id: id() } }, { ...viewer, installationId: id() },
      { ...viewer, sessionId: id() },
    ]) {
      await assert.rejects(consume('apple', result.attemptId, result.verifier, wrong), { code: 'provider-invalid' });
    }
    assert.deepEqual(await consume('apple', result.attemptId, result.verifier, viewer), {
      mode: 'link', identity: { provider: 'apple', subject: 'verified-provider-subject',
        email: 'fixture@privaterelay.appleid.com', emailVerified: true, displayName: null },
    });
  });

  await t.test('Facebook requires an introspected identity for the configured app and yields no email assertion', async () => {
    for (const rejectedIdentity of ['app', 'user']) {
      const result = await begin('facebook');
      metaApp = rejectedIdentity === 'app' ? '9000' : Number(appId);
      metaUser = rejectedIdentity === 'user' ? '9001' : '27890123456';
      assert.equal(await callback('facebook', result.state), providerCompletionUrl);
      await assert.rejects(consume('facebook', result.attemptId, result.verifier), { code: 'provider-invalid' });
    }
    const result = await begin('facebook');
    metaApp = Number(appId);
    metaUser = '27890123456';
    requestedProfileFields.length = 0;
    assert.equal(result.outbound.searchParams.get('scope'), 'public_profile,email');
    assert.equal(await callback('facebook', result.state), providerCompletionUrl);
    assert.deepEqual(await consume('facebook', result.attemptId, result.verifier), {
      mode: 'login', identity: {
        provider: 'facebook', subject: metaUser, email: null, emailVerified: false, displayName: null,
      },
    });
    assert.deepEqual(requestedProfileFields, ['id,name']);
  });

  await t.test('Facebook prefills granted fields, discards invalid hints and falls back if fields are unavailable', async () => {
    const profile = async () => {
      requestedProfileFields.length = 0;
      const result = await begin('facebook');
      await callback('facebook', result.state);
      return (await consume('facebook', result.attemptId, result.verifier)).identity;
    };
    metaScopes = ['public_profile', 'email'];
    metaName = 'Fixture Name';
    metaEmail = 'PREFILL@example.org';
    const suggested = await profile();
    assert.deepEqual(requestedProfileFields, ['id,name,email']);
    assert.deepEqual(suggested, {
      provider: 'facebook', subject: metaUser, displayName: 'Fixture Name', suggestedEmail: 'prefill@example.org',
      email: null, emailVerified: false,
    });

    metaName = 123;
    metaEmail = 'not an address';
    const invalid = await profile();
    assert.equal(invalid.displayName, null);
    assert.equal(invalid.suggestedEmail, undefined);

    metaName = 'Fixture Name';
    metaEmail = 'prefill@example.org';
    unsupportedFields = ['id,name,email'];
    const emailUnsupported = await profile();
    assert.deepEqual(requestedProfileFields, ['id,name,email', 'id,name']);
    assert.equal(emailUnsupported.displayName, 'Fixture Name');
    assert.equal(emailUnsupported.suggestedEmail, undefined);

    unsupportedFields = ['id,name,email', 'id,name'];
    const bothUnsupported = await profile();
    assert.deepEqual(requestedProfileFields, ['id,name,email', 'id,name', 'id']);
    assert.equal(bothUnsupported.displayName, null);
    assert.equal(bothUnsupported.suggestedEmail, undefined);
  });

  await t.test('expired and denied attempts fail closed without provider exchange', async () => {
    const result = await begin('google');
    await pool.query("UPDATE provider_oauth_attempts SET expires_at=now()-interval '1 second' WHERE id=$1",
      [result.attemptId]);
    const before = requests;
    assert.equal(await callback('google', result.state), providerCompletionUrl);
    await assert.rejects(consume('google', result.attemptId, result.verifier), { code: 'provider-invalid' });
    await oauth.cleanup();
    assert.equal((await pool.query('SELECT 1 FROM provider_oauth_attempts WHERE id=$1', [result.attemptId])).rowCount, 0);
    const canceled = await begin('google');
    assert.equal(await oauth.callback('google', { state: canceled.state, error: 'access_denied' }), providerCompletionUrl);
    assert.equal(await callback('google', canceled.state), providerCompletionUrl);
    assert.equal(requests, before);
  });
});
