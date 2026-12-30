import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Pool, PoolClient } from 'pg';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { digest, email, id, label, opaque, Problem, type Viewer } from './model.js';

const providers = z.enum(['google', 'apple', 'facebook']);
export type OAuthProvider = z.infer<typeof providers>;

type Client = { clientId: string; clientSecret: string };
export type ProviderOAuthOptions = {
  origin: string;
  google?: Client & { issuer?: 'https://accounts.google.com' | 'accounts.google.com' };
  apple?: Client;
  appleNativeAudience?: string;
  facebook?: Client & { graphVersion: string };
};

const oidcEndpoints = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    keys: 'https://www.googleapis.com/oauth2/v3/certs',
    issuer: 'https://accounts.google.com',
    scope: 'openid email profile',
  },
  apple: {
    authorize: 'https://appleid.apple.com/auth/authorize',
    token: 'https://appleid.apple.com/auth/token',
    keys: 'https://appleid.apple.com/auth/keys',
    issuer: 'https://appleid.apple.com',
    scope: 'email',
  },
} as const;

export const providerCompletionUrl = 'coollamp-auth://provider/complete';

const secret = () => randomBytes(32).toString('base64url');
const encodedDigest = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
  .refine((value) => Buffer.from(value, 'base64url').toString('base64url') === value);
const startBody = z.strictObject({
  completionChallenge: encodedDigest,
  mode: z.enum(['login', 'link']),
  transport: z.literal('native').optional(),
});
const finishBody = z.strictObject({
  attemptId: opaque,
  completionVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
});
const nativeFinishBody = finishBody.extend({ identityToken: z.string().min(1).max(16384) });
const openQuery = z.strictObject({ attempt: opaque });
const callbackData = z.object({
  state: encodedDigest,
  code: z.string().min(1).max(4096).optional(),
  error: z.string().min(1).max(256).optional(),
});
const subject = z.string().min(1).regex(/^[^\x00-\x1f\x7f]+$/)
  .refine((value) => Buffer.byteLength(value) <= 512);
const identityShape = z.strictObject({
  provider: providers,
  subject,
  email: email.nullable(),
  emailVerified: z.boolean(),
  displayName: label.nullable(),
  suggestedEmail: email.optional(),
}).refine((value) => value.emailVerified === (value.email !== null) &&
  !(value.emailVerified && (value.provider === 'facebook' || value.suggestedEmail !== undefined)));
export type OAuthIdentity = z.infer<typeof identityShape>;
const storedIdentityShape = identityShape.safeExtend({ transport: z.literal('native').optional() });

const unavailable = () => new Problem(503, 'provider-unavailable', 'This sign-in provider is unavailable.');
const rejected = () => new Problem(401, 'provider-invalid', 'Could not finish sign-in with this provider.');

type OAuthConnections = {
  fetch?: typeof fetch;
  googleKeys?: JWTVerifyGetKey;
  appleKeys?: JWTVerifyGetKey;
};

function originFor(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || value !== url.origin || (!url.hostname.includes('.') || isIP(url.hostname)))
    throw Error('Provider OAuth requires one exact HTTPS service origin.');
  return url.origin;
}

function validateClients(config: ProviderOAuthOptions) {
  if (config.appleNativeAudience !== undefined &&
      (config.origin !== 'https://staging-api.coollamp.us' ||
       config.appleNativeAudience !== 'com.coollamp.controller.preview.staging' ||
       config.apple?.clientId === config.appleNativeAudience))
    throw Error('Native Apple sign-in requires the separate CoolLamp Staging app and origin.');
  for (const provider of providers.options) {
    const client = config[provider];
    if (client && (!client.clientId || !client.clientSecret ||
        /[^\x21-\x7e]/.test(client.clientId + client.clientSecret)))
      throw Error('Provider OAuth requires both credentials for each enabled provider.');
  }
  if (config.google?.issuer && !['https://accounts.google.com', 'accounts.google.com'].includes(config.google.issuer))
    throw Error('Use a documented Google OAuth issuer.');
  if (config.facebook && (!/^v[0-9]{1,2}\.[0-9]{1,2}$/.test(config.facebook.graphVersion) ||
      !/^[0-9]+$/.test(config.facebook.clientId)))
    throw Error('Facebook OAuth requires an app ID and a pinned Graph API version.');
}

export class ProviderOAuth {
  private readonly origin: string;
  private readonly fetch: typeof fetch;
  private readonly keys: Record<'google' | 'apple', JWTVerifyGetKey>;

  constructor(
    private readonly pool: Pool,
    private readonly options: ProviderOAuthOptions,
    connections: OAuthConnections = {},
  ) {
    this.origin = originFor(options.origin);
    validateClients(options);
    this.fetch = connections.fetch ?? fetch;
    this.keys = {
      google: connections.googleKeys ?? createRemoteJWKSet(new URL(oidcEndpoints.google.keys)),
      apple: connections.appleKeys ?? createRemoteJWKSet(new URL(oidcEndpoints.apple.keys)),
    };
  }

  enabled() {
    return providers.options.filter((choice) => this.options[choice] !== undefined ||
      (choice === 'apple' && this.appleNativeEnabled()));
  }

  appleNativeEnabled() {
    return this.options.appleNativeAudience !== undefined;
  }

  private client<T extends OAuthProvider>(provider: T): NonNullable<ProviderOAuthOptions[T]> {
    const client = this.options[provider];
    if (!client) throw unavailable();
    return client as NonNullable<ProviderOAuthOptions[T]>;
  }

  private url(provider: OAuthProvider, action: 'open' | 'callback') {
    return new URL('/v1/auth/providers/' + provider + '/' + action, this.origin);
  }

  async start(db: PoolClient, name: unknown, body: unknown, viewer?: Viewer) {
    const provider = providers.parse(name);
    const { completionChallenge, mode, transport } = startBody.parse(body);
    if (transport === 'native') {
      if (provider !== 'apple' || !this.appleNativeEnabled()) throw unavailable();
    } else {
      this.client(provider);
    }
    if ((mode === 'link') !== Boolean(viewer)) throw rejected();
    const attemptId = id();
    const nonce = transport === 'native' ? secret() : null;
    await db.query(
      `INSERT INTO provider_oauth_attempts
         (id,provider,mode,completion_challenge,account_id,installation_id,session_id,nonce_hash,opened_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $8::bytea IS NOT NULL THEN now() END)`,
      [attemptId, provider, mode, Buffer.from(completionChallenge, 'base64url'),
        viewer?.account.id ?? null, viewer?.installationId ?? null, viewer?.sessionId ?? null, nonce && digest(nonce)],
    );
    if (nonce) return { attemptId, nonce };
    const url = this.url(provider, 'open');
    url.searchParams.set('attempt', attemptId);
    return { attemptId, url: url.toString() };
  }

  async completeNativeApple(db: PoolClient, body: unknown, viewer?: Viewer) {
    const audience = this.options.appleNativeAudience;
    if (!audience) throw unavailable();
    const { attemptId, completionVerifier, identityToken } = nativeFinishBody.parse(body);
    // Native attempts start opened with a nonce and no OAuth state. Browser attempts have state until callback.
    const eligible = `id=$1 AND provider='apple' AND completion_challenge=$2 AND opened_at IS NOT NULL
      AND state_hash IS NULL AND nonce_hash IS NOT NULL AND callback_at IS NULL AND expires_at>clock_timestamp()
      AND ((mode='login' AND $3::text IS NULL) OR
           (mode='link' AND account_id=$3 AND installation_id=$4 AND session_id=$5))`;
    const binding = [attemptId, digest(completionVerifier), viewer?.account.id ?? null,
      viewer?.installationId ?? null, viewer?.sessionId ?? null];
    const { rows: [attempt] } = await db.query<{ nonce_hash: Buffer }>(
      `SELECT nonce_hash FROM provider_oauth_attempts WHERE ${eligible}`, binding,
    );
    if (!attempt) throw rejected();
    const identity = await this.oidcIdentity('apple', identityToken, audience, attempt.nonce_hash)
      .catch(() => { throw rejected(); });
    const { rowCount } = await db.query(
      `UPDATE provider_oauth_attempts SET callback_at=now(),identity=$6,nonce_hash=NULL WHERE ${eligible}`,
      [...binding, { ...identity, transport: 'native' }],
    );
    if (!rowCount) throw rejected();
    return { version: 1, verified: true };
  }

  async open(name: unknown, query: unknown) {
    const provider = providers.parse(name);
    const client = this.client(provider);
    const { attempt } = openQuery.parse(query);
    const state = secret();
    const nonce = provider === 'facebook' ? null : secret();
    const { rowCount } = await this.pool.query(
      `UPDATE provider_oauth_attempts SET opened_at=now(),state_hash=$3,nonce_hash=$4
       WHERE id=$1 AND provider=$2 AND opened_at IS NULL AND expires_at>clock_timestamp()`,
      [attempt, provider, digest(state), nonce && digest(nonce)],
    );
    if (!rowCount) throw rejected();
    const endpoint = provider === 'facebook'
      ? 'https://www.facebook.com/' + this.client('facebook').graphVersion + '/dialog/oauth'
      : oidcEndpoints[provider].authorize;
    const url = new URL(endpoint);
    const params = url.searchParams;
    params.set('client_id', client.clientId);
    params.set('redirect_uri', this.url(provider, 'callback').toString());
    params.set('response_type', 'code');
    params.set('state', state);
    if (provider === 'facebook') {
      params.set('scope', 'public_profile,email');
    } else {
      params.set('scope', oidcEndpoints[provider].scope);
      params.set('nonce', nonce!);
      if (provider === 'apple') params.set('response_mode', 'form_post');
    }
    return url.toString();
  }

  async callback(name: unknown, raw: unknown) {
    const provider = providers.parse(name);
    this.client(provider);
    const response = callbackData.safeParse(raw);
    if (!response.success) return providerCompletionUrl;
    const { state, code, error } = response.data;
    const { rows: [attempt] } = await this.pool.query<{ id: string; nonce_hash: Buffer | null }>(
      `UPDATE provider_oauth_attempts SET callback_at=now(),state_hash=NULL
       WHERE provider=$1 AND state_hash=$2 AND opened_at IS NOT NULL
         AND callback_at IS NULL AND expires_at>clock_timestamp()
       RETURNING id,nonce_hash`,
      [provider, digest(state)],
    );
    if (!attempt || !code || error) return providerCompletionUrl;
    let identity: OAuthIdentity;
    try {
      identity = provider === 'facebook'
        ? await this.facebook(code)
        : await this.oidc(provider, code, attempt.nonce_hash);
    } catch {
      // Provider responses and failures may contain credentials. Keep them out of the caller response and logs.
      return providerCompletionUrl;
    }
    await this.pool.query(
      `UPDATE provider_oauth_attempts SET identity=$3,nonce_hash=NULL
       WHERE id=$1 AND provider=$2 AND callback_at IS NOT NULL
         AND identity IS NULL AND expires_at>clock_timestamp()`,
      [attempt.id, provider, identity],
    );
    return providerCompletionUrl;
  }

  async consume(db: PoolClient, name: unknown, body: unknown, viewer?: Viewer) {
    const provider = providers.parse(name);
    if (!(provider === 'apple' && this.appleNativeEnabled())) this.client(provider);
    const { attemptId, completionVerifier } = finishBody.parse(body);
    const { rows: [attempt] } = await db.query<{ mode: 'login' | 'link'; identity: unknown }>(
      `DELETE FROM provider_oauth_attempts
       WHERE id=$1 AND provider=$2 AND callback_at IS NOT NULL AND identity IS NOT NULL
         AND completion_challenge=$3 AND expires_at>clock_timestamp()
         AND ((mode='login' AND $4::text IS NULL) OR
              (mode='link' AND account_id=$4 AND installation_id=$5 AND session_id=$6))
         AND (provider <> 'apple' OR ($7::boolean AND identity->>'transport'='native') OR
              ($8::boolean AND identity->>'transport' IS NULL))
       RETURNING mode,identity`,
      [attemptId, provider, digest(completionVerifier),
        viewer?.account.id ?? null, viewer?.installationId ?? null, viewer?.sessionId ?? null,
        this.appleNativeEnabled(), this.options.apple !== undefined],
    );
    if (!attempt) throw rejected();
    const { transport: _transport, ...identity } = storedIdentityShape.parse(attempt.identity);
    if (identity.provider !== provider) throw rejected();
    return { mode: attempt.mode, identity };
  }

  async cleanup() {
    await this.pool.query('DELETE FROM provider_oauth_attempts WHERE expires_at<=now()');
  }

  private async request(url: URL, init: RequestInit) {
    const response = await this.fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok || !response.body) throw rejected();
    const reader = response.body.getReader();
    let size = 0, text = '';
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return JSON.parse(text + decoder.decode()) as unknown;
        size += value.byteLength;
        if (size > 64 * 1024) throw rejected();
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  private async oidc(provider: 'google' | 'apple', code: string, nonceHash: Buffer | null) {
    const client = this.client(provider);
    const endpoints = oidcEndpoints[provider];
    const body = new URLSearchParams({
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: this.url(provider, 'callback').toString(),
      grant_type: 'authorization_code',
    });
    const { id_token: token } = z.object({ id_token: z.string().min(1).max(16384) })
      .parse(await this.request(new URL(endpoints.token), { method: 'POST', body }));
    return this.oidcIdentity(provider, token, client.clientId, nonceHash);
  }

  private async oidcIdentity(provider: 'google' | 'apple', token: string, audience: string, nonceHash: Buffer | null) {
    const endpoints = oidcEndpoints[provider];
    const { payload } = await jwtVerify(token, this.keys[provider], {
      issuer: provider === 'google' ? this.options.google?.issuer ?? endpoints.issuer : endpoints.issuer,
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub', 'nonce'],
      maxTokenAge: '10m',
      clockTolerance: 5,
    });
    if (payload.aud !== audience || (payload.azp !== undefined && payload.azp !== audience) ||
        !nonceHash || typeof payload.nonce !== 'string' || !timingSafeEqual(nonceHash, digest(payload.nonce)))
      throw rejected();
    const address = email.safeParse(payload.email);
    const verified = address.success && (provider === 'apple'
      ? payload.email_verified === true || payload.email_verified === 'true'
      : payload.email_verified === true &&
        (address.data.endsWith('@gmail.com') || (typeof payload.hd === 'string' && payload.hd.length > 0)));
    const name = label.safeParse(payload.name);
    return identityShape.parse({
      provider,
      subject: payload.sub,
      email: verified ? address.data : null,
      emailVerified: verified,
      displayName: name.success ? name.data : null,
      ...(!verified && address.success ? { suggestedEmail: address.data } : {}),
    });
  }

  private async facebook(code: string) {
    const client = this.client('facebook');
    const graph = 'https://graph.facebook.com/' + client.graphVersion;
    const exchange = new URL(graph + '/oauth/access_token');
    exchange.search = new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: this.url('facebook', 'callback').toString(),
      code,
    }).toString();
    const { access_token: accessToken } = z.object({ access_token: z.string().min(1).max(4096) })
      .parse(await this.request(exchange, { method: 'GET' }));
    const debug = new URL(graph + '/debug_token');
    debug.searchParams.set('input_token', accessToken);
    const { data } = z.object({
      data: z.object({
        is_valid: z.literal(true),
        type: z.literal('USER'),
        app_id: z.union([z.string(), z.number().int().safe()])
          .refine((value) => String(value) === client.clientId),
        user_id: z.string().regex(/^[0-9]{1,64}$/),
        expires_at: z.number().int(),
        data_access_expires_at: z.number().int().optional(),
        scopes: z.unknown().optional(),
      }),
    }).parse(await this.request(debug, {
      method: 'GET',
      headers: { authorization: 'Bearer ' + client.clientId + '|' + client.clientSecret },
    }));
    const now = Date.now() / 1000;
    if (data.expires_at <= now || (data.data_access_expires_at && data.data_access_expires_at <= now))
      throw rejected();
    const scopes = z.array(z.string()).safeParse(data.scopes);
    const emailGranted = scopes.success && scopes.data.includes('email');
    const profile = new URL(graph + '/me');
    profile.searchParams.set('appsecret_proof', createHmac('sha256', client.clientSecret).update(accessToken).digest('hex'));
    const profileRequest = {
      method: 'GET',
      headers: { authorization: 'Bearer ' + accessToken },
    };
    const fields = emailGranted ? ['id,name,email', 'id,name', 'id'] : ['id,name', 'id'];
    const profileShape = z.object({ id: z.literal(data.user_id), name: z.unknown().optional(), email: z.unknown().optional() });
    for (const selection of fields) {
      profile.searchParams.set('fields', selection);
      const response = await this.request(profile, profileRequest).catch(() => null);
      if (response === null) continue;
      const { id: userId, name, email: profileEmail } = profileShape.parse(response);
      const displayName = selection.includes('name') ? label.safeParse(name).data ?? null : null;
      // Facebook's profile address selects the verification recipient. CoolLamp still requires its own email proof.
      const suggestedEmail = selection.includes('email') ? email.safeParse(profileEmail).data : undefined;
      return identityShape.parse({
        provider: 'facebook', subject: userId, email: null, emailVerified: false, displayName,
        ...(suggestedEmail ? { suggestedEmail } : {}),
      });
    }
    throw rejected();
  }
}
