import Fastify, { type FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { ZodError } from 'zod';
import { Auth, provider, type ProviderVerifier } from './auth.js';
import { challenge } from './phone-proof.js';
import { mutate, reconcile, requireRecent } from './receipts.js';
import { schema, transact } from './db.js';
import * as lamps from './lamps.js';
import * as homes from './homes.js';
import { inventoryBodyLimit, readInventory, writeInventory } from './inventory.js';
import { authenticate, audit, digest, opaque, Problem, type Viewer } from './model.js';
import { deliverNext, type Mailer } from './mail.js';
import { Passkeys } from './passkeys.js';
import type { PasskeySettings } from './config.js';
import type { ProviderOAuth } from './provider-oauth.js';
import { deleteAccount } from './account-deletion.js';

export async function createServer(
  pool: Pool,
  key: Buffer,
  adapters: { mail?: Mailer; providers?: ProviderVerifier; passkeys?: PasskeySettings; oauth?: ProviderOAuth } = {},
) {
  if (key.length !== 32) throw Error('Missing challenge key.');
  await schema(pool);
  const api = Fastify({ bodyLimit: 16384, requestTimeout: 15000, logger: false });
  const oauth = adapters.oauth;
  const auth = new Auth(pool, key, !!adapters.mail, adapters.providers, oauth);
  const passkeys = adapters.passkeys ? new Passkeys(pool, auth, adapters.passkeys) : undefined;
  const mail = adapters.mail;
  const cleanup = setInterval(async () => {
    try {
      await pool.query('UPDATE challenges SET pending=NULL WHERE pending IS NOT NULL AND expires_at<=now()');
      await pool.query(
        'UPDATE lamp_deliveries SET envelope=NULL WHERE envelope IS NOT NULL AND expires_at<=now()',
      );
      await pool.query('DELETE FROM phone_challenges WHERE expires_at<=now()');
      await pool.query('DELETE FROM passkey_challenges WHERE expires_at<=now()');
      await pool.query('DELETE FROM passkey_reauth_challenges WHERE expires_at<=now()');
      if (oauth) await oauth.cleanup();
      await pool.query('DELETE FROM provider_registrations WHERE expires_at<=now()');
      await pool.query('DELETE FROM auth_limits WHERE until_at<=now()');
      await pool.query('DELETE FROM account_deletion_receipts WHERE expires_at<=now()');
    } catch {
      console.error('Account cleanup deferred.');
    }
  }, 60000);
  cleanup.unref();
  api.addHook('onClose', async () => {
    clearInterval(cleanup);
  });
  if (mail) {
    let closing = false;
    let active: Promise<void> | undefined;
    const drain = async () => {
      for (let i = 0; i < 25 && !closing; i++) if (!(await deliverNext(pool, key, mail))) break;
    };
    const worker = setInterval(() => {
      if (active || closing) return;
      active = drain()
        .catch(() => {
          console.error('Mail delivery failed. Retrying queued work.');
        })
        .finally(() => {
          active = undefined;
        });
    }, 1000);
    worker.unref();
    api.addHook('onClose', async () => {
      closing = true;
      clearInterval(worker);
      await active;
    });
  }

  // The preview sends application/json even on POSTs without a body.
  const parse = api.getDefaultJsonParser('error', 'error');
  api.removeContentTypeParser('application/json');
  api.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) =>
    parse(req, body.toString() || '{}', done),
  );
  api.addHook('onRequest', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
  });
  api.setErrorHandler((error: Error & { code?: string; statusCode?: number }, _req, reply) => {
    if (error instanceof Problem)
      return reply.code(error.status).send({ code: error.code, message: error.message });
    if (error.code === '23505')
      return reply.code(409).send({ code: 'conflict', message: 'This record already exists.' });
    if (error instanceof ZodError || (error.statusCode && error.statusCode < 500))
      return reply
        .code(error.statusCode ?? 400)
        .send({ code: 'invalid-request', message: 'Check the supplied information.' });
    console.error('Home request failed', /^[A-Z0-9]{5}$/.test(error.code ?? '') ? error.code : 'internal');
    return reply.code(500).send({ code: 'service-error', message: 'Home service unavailable.' });
  });
  api.get('/health', async () => {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  });
  api.post('/v1/auth/phone/challenge', (req) => challenge(pool, req.body));
  api.post('/v1/auth/phone/approve', (req) => auth.complete('enrollment', req.body));
  api.post('/v1/auth/register/start', (req) => auth.start('registration', req.body));
  api.post('/v1/auth/register/verify', (req) => auth.complete('registration', req.body));
  api.post('/v1/auth/password-reset/start', (req) => auth.start('reset', req.body));
  api.post('/v1/auth/password-reset/complete', (req) => auth.complete('reset', req.body));
  api.post('/v1/auth/login/password', (req) => auth.login(req.body));
  api.post('/v1/auth/reauth/password', req => auth.reauthenticatePassword(req.headers.authorization, req.body));
  api.post('/v1/auth/login/provider', (req) => auth.providerLogin(req.body));
  api.post('/v1/auth/account/delete', (req) => deleteAccount(pool, req.headers.authorization, req.body));

  function secured(work: (db: PoolClient, viewer: Viewer, req: FastifyRequest) => Promise<unknown>) {
    return (req: FastifyRequest) =>
      transact(pool, async (db) => work(db, await authenticate(db, req.headers.authorization), req));
  }
  function param(req: FastifyRequest, name: string) {
    return opaque.parse((req.params as Record<string, string>)[name]);
  }
  api.post('/v1/auth/email/verify/start', secured((db, viewer, request) => auth.startEmailVerification(db, viewer, request.body)));
  api.post('/v1/auth/email/verify/complete', request => auth.completeEmailVerification(request.headers.authorization, request.body));
  api.get('/v1/auth/providers', async () => ({
    providers: oauth?.enabled() ?? [],
    ...(oauth?.appleNativeEnabled() ? { appleNative: true } : {}),
  }));
  if (oauth) {
    const providerParam = (request: FastifyRequest) => provider.parse((request.params as Record<string, string>).provider);
    api.post('/v1/auth/providers/register/request', request => auth.startProviderRegistration(request.body));
    api.post('/v1/auth/providers/:provider/start', async request => {
      await auth.limitProviderStart(request.ip);
      const name = providerParam(request);
      const body = request.body;
      return transact(pool, async db => {
        const link = body !== null && typeof body === 'object' && 'mode' in body && body.mode === 'link';
        const viewer = link ? await authenticate(db, request.headers.authorization) : undefined;
        if (viewer) requireRecent(viewer);
        return oauth.start(db, name, body, viewer);
      });
    });
    api.get('/v1/auth/providers/:provider/open', async (request, reply) =>
      reply.redirect(await oauth.open(providerParam(request), request.query)));
    if (oauth.appleNativeEnabled()) {
      api.post('/v1/auth/providers/apple/native/complete', async request => {
        await auth.limitProviderStart(request.ip);
        return transact(pool, async db => {
          const viewer = request.headers.authorization === undefined
            ? undefined : await authenticate(db, request.headers.authorization);
          return oauth.completeNativeApple(db, request.body, viewer);
        });
      });
    }
    api.post('/v1/auth/providers/:provider/link', async request => {
      const name = providerParam(request);
      const result = await transact(pool, async db =>
        auth.linkProvider(db, await authenticate(db, request.headers.authorization), name, request.body));
      if (result instanceof Problem) throw result;
      return result;
    });
    api.register(async callbacks => {
      callbacks.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => {
        const form = new URLSearchParams(body.toString());
        const fields = Object.fromEntries(form);
        done(Object.keys(fields).length === form.size ? null : new Problem(400, 'provider-invalid', 'Invalid provider response.'), fields);
      });
      callbacks.get('/v1/auth/providers/:provider/callback', async (request, reply) => {
        const name = providerParam(request);
        if (name === 'apple') throw new Problem(405, 'method-not-allowed', 'Use the configured provider callback.');
        return reply.redirect(await oauth.callback(name, request.query));
      });
      callbacks.post('/v1/auth/providers/apple/callback', async (request, reply) =>
        reply.redirect(await oauth.callback('apple', request.body), 303));
    });
  }
  api.get('/v1/auth/passkeys', async () => ({ enabled: Boolean(passkeys) }));
  if (passkeys) {
    api.post('/v1/auth/passkeys/register/options', secured((db, v, r) => passkeys.registerOptions(db, v, r.body)));
    api.post('/v1/auth/passkeys/register/verify', (req) => passkeys.registerVerify(req.headers.authorization, req.body));
    api.post('/v1/auth/passkeys/login/options', (req) => passkeys.loginOptions(req.body, req.ip));
    api.post('/v1/auth/passkeys/login/verify', (req) => passkeys.loginVerify(req.body));
    api.post('/v1/auth/passkeys/reauth/options', req => passkeys.reauthOptions(req.headers.authorization, req.body, req.ip));
    api.post('/v1/auth/passkeys/reauth/verify', req => passkeys.reauthVerify(req.headers.authorization, req.body));
  }
  api.post(
    '/v1/installations/envelope-key',
    secured((db, v, r) => lamps.register(db, v, r.body)),
  );
  api.post(
    '/v1/homes/:home/migrate-existing',
    secured((db, v, r) => lamps.migrate(db, v, param(r, 'home'), r.body)),
  );
  api.post(
    '/v1/homes/:home/grant-deliveries',
    secured((db, v, r) => lamps.start(db, v, param(r, 'home'), r.body)),
  );
  api.get(
    '/v1/homes/:home/grant-deliveries',
    secured((db, v, r) => lamps.list(db, v, param(r, 'home'), true)),
  );
  api.get(
    '/v1/homes/:home/grant-envelopes',
    secured((db, v, r) => lamps.list(db, v, param(r, 'home'), false)),
  );
  api.get(
    '/v1/homes/:home/grant-offers',
    secured((db, v, r) => lamps.offers(db, v, param(r, 'home'))),
  );
  for (const action of ['accept', 'cancel'] as const) {
    api.post(
      '/v1/homes/:home/grant-deliveries/:id/' + action,
      secured((db, v, r) => lamps.decideOffer(db, v, param(r, 'home'), param(r, 'id'), action, r.body)),
    );
  }
  for (const action of ['envelope', 'confirm', 'removed']) {
    api.post(
      '/v1/homes/:home/grant-deliveries/:id/' + action,
      secured((db, v, r) => lamps.update(db, v, param(r, 'home'), param(r, 'id'), action, r.body)),
    );
  }
  api.get('/v1/session', secured(homes.session));
  api.post('/v1/sessions/:id/revoke', (r) =>
    transact(pool, async (db) => {
      // All multi-session writes serialize by account before taking session row
      // locks. Authenticate again after waiting for a competing termination.
      const header = r.headers.authorization;
      if (header && /^Bearer [0-9a-f]{64}$/.test(header)) {
        await db.query(
          `SELECT pg_advisory_xact_lock(hashtextextended(id,1)) FROM accounts WHERE id=(
          SELECT account_id FROM sessions WHERE digest=$1 AND revoked_at IS NULL AND expires_at>now()
        )`,
          [digest(header.slice(7))],
        );
      }
      const v = await authenticate(db, header);
      requireRecent(v);
      const target = param(r, 'id');
      if (target === v.sessionId) throw new Problem(409, 'current-session', 'Use Sign out on this phone.');
      const ended = await db.query(
        'UPDATE sessions SET revoked_at=now() WHERE public_id=$1 AND account_id=$2 AND revoked_at IS NULL RETURNING installation_id',
        [target, v.account.id],
      );
      if (ended.rowCount)
        await audit(db, 'session.revoked', v.account.id, undefined, ended.rows[0].installation_id);
      return { version: 1, signedOut: true };
    }),
  );
  api.post(
    '/v1/requests/:id/resolve',
    secured((db, v, r) => reconcile(db, v, param(r, 'id'))),
  );
  api.post(
    '/v1/homes/:home/invitations/:invite/cancel',
    secured((db, v, r) =>
      mutate(db, v, r.url, r.body, () => homes.cancel(db, v, param(r, 'home'), param(r, 'invite'))),
    ),
  );
  api.post(
    '/v1/session/logout',
    secured(async (db, v, req) => {
      await db.query('UPDATE sessions SET revoked_at=now() WHERE digest=$1', [
        digest(req.headers.authorization!.slice(7)),
      ]);
      await audit(db, 'session.revoked', v.account.id, undefined, v.installationId);
      return { version: 1, signedOut: true };
    }),
  );
  api.post(
    '/v1/homes',
    secured((db, v, r) => mutate(db, v, r.url, r.body, (body) => homes.createHome(db, v, body))),
  );
  api.get(
    '/v1/homes/:home',
    secured((db, v, r) => homes.homeView(db, v, param(r, 'home'))),
  );
  api.get(
    '/v1/homes/:home/inventory',
    secured((db, v, r) => readInventory(db, v, param(r, 'home'))),
  );
  api.post(
    '/v1/homes/:home/inventory',
    { bodyLimit: inventoryBodyLimit },
    secured((db, v, r) => writeInventory(db, v, param(r, 'home'), r.body)),
  );
  api.post(
    '/v1/homes/:home/invitations',
    secured((db, v, r) =>
      mutate(db, v, r.url, r.body, (body) => homes.invite(db, v, param(r, 'home'), body)),
    ),
  );
  api.post(
    '/v1/invitations/:invite/accept',
    secured((db, v, r) => mutate(db, v, r.url, r.body, async ({ lampRecipient }) => {
      const result = await homes.accept(db, v, param(r, 'invite'));
      if (lampRecipient) {
        if (!result.lampAccess) throw new Problem(400, 'invalid-request', 'Lamp recipient preparation requires a scoped invite.');
        await lamps.register(db, v, lampRecipient);
      }
      return result;
    })),
  );
  api.post(
    '/v1/homes/:home/installations/:id/revoke',
    secured((db, v, r) =>
      mutate(db, v, r.url, r.body, () =>
        homes.revoke(db, v, param(r, 'home'), 'installation', param(r, 'id')),
      ),
    ),
  );
  api.post(
    '/v1/homes/:home/people/:id/revoke',
    secured((db, v, r) =>
      mutate(db, v, r.url, r.body, () => homes.revoke(db, v, param(r, 'home'), 'person', param(r, 'id'))),
    ),
  );
  return api;
}
