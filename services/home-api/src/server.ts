import Fastify, { type FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { ZodError } from 'zod';
import { Auth, type ProviderVerifier } from './auth.js';
import { challenge } from './phone-proof.js';
import { mutate, reconcile, requireRecent } from './receipts.js';
import { schema, transact } from './db.js';
import * as homes from './homes.js';
import { authenticate, audit, digest, opaque, Problem, type Viewer } from './model.js';
import { deliverNext, type Mailer } from './mail.js';

export async function createServer(
  pool: Pool,
  key: Buffer,
  adapters: { mail?: Mailer; providers?: ProviderVerifier } = {},
) {
  if (key.length !== 32) throw Error('Missing challenge key.');
  await schema(pool);
  const api = Fastify({ bodyLimit: 16384, requestTimeout: 15000, logger: false });
  const auth = new Auth(pool, key, !!adapters.mail, adapters.providers);
  const mail = adapters.mail;
  const cleanup = setInterval(async () => {
    try {
      await pool.query('UPDATE challenges SET pending=NULL WHERE pending IS NOT NULL AND expires_at<=now()');
      await pool.query('DELETE FROM phone_challenges WHERE expires_at<=now()');
      await pool.query('DELETE FROM auth_limits WHERE until_at<=now()');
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
  api.post('/v1/auth/login/provider', (req) => auth.providerLogin(req.body));

  function secured(work: (db: PoolClient, viewer: Viewer, req: FastifyRequest) => Promise<unknown>) {
    return (req: FastifyRequest) =>
      transact(pool, async (db) => work(db, await authenticate(db, req.headers.authorization), req));
  }
  function param(req: FastifyRequest, name: string) {
    return opaque.parse((req.params as Record<string, string>)[name]);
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
  api.post(
    '/v1/homes/:home/invitations',
    secured((db, v, r) =>
      mutate(db, v, r.url, r.body, (body) => homes.invite(db, v, param(r, 'home'), body)),
    ),
  );
  api.post(
    '/v1/invitations/:invite/accept',
    secured((db, v, r) => mutate(db, v, r.url, r.body, () => homes.accept(db, v, param(r, 'invite')))),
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
