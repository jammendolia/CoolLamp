import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';

export const id = () => randomBytes(16).toString('hex');
export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest();
export const opaque = z.string().regex(/^(?!0{32}$)[0-9a-f]{32}$/);
export const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
export function lockEmail(db: PoolClient, address: string) {
  return db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,3))', [address]);
}
export const label = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\x00-\x1f\x7f]+$/)
  .refine((s) => Buffer.byteLength(s) <= 64);
export const phone = z
  .strictObject({
    id: opaque,
    displayName: label,
    credentialKeyId: opaque,
    credentialGeneration: z.literal(1),
    publicKeyThumbprint: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine((p) => p.id !== p.credentialKeyId);
export type Phone = z.infer<typeof phone>;
export type Account = { id: string; displayName: string; email: string; emailVerified: boolean; createdAt: Date };
export function accountFields(prefix: '' | 'a.' = '') {
  return `${prefix}id, coalesce(${prefix}email,${prefix}pending_email) AS email,
    (${prefix}email IS NOT NULL) AS "emailVerified", ${prefix}display_name AS "displayName",
    ${prefix}verified_at AS "createdAt"`;
}
export type Viewer = { account: Account; installationId: string; sessionId: string; fresh: boolean };

export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export function requireVerifiedEmail(account: Account) {
  if (!account.emailVerified) throw new Problem(403, 'email-verification-required', 'Verify your email to use Home invitations.');
}
export function audit(db: PoolClient, event: string, actor: string, home?: string, target?: string) {
  return db.query('INSERT INTO audit_events(event,actor_id,home_id,target_id) VALUES ($1,$2,$3,$4)', [
    event,
    actor,
    home,
    target,
  ]);
}

export async function authenticate(db: PoolClient, authorization?: string): Promise<Viewer> {
  const token = /^Bearer ([0-9a-f]{64})$/.exec(authorization ?? '')?.[1];
  const row =
    token &&
    (
      await db.query<Account & { installationId: string; sessionId: string; fresh: boolean }>(
        `SELECT ${accountFields('a.')},
            s.installation_id AS "installationId",s.public_id AS "sessionId",
            coalesce(s.reauthenticated_at,s.issued_at) > now()-interval '15 minutes' AS fresh
       FROM sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.digest=$1 AND s.revoked_at IS NULL AND s.expires_at>now()
        AND s.last_seen>now()-interval '7 days' FOR UPDATE OF s`,
        [digest(token)],
      )
    ).rows[0];
  if (!row) throw new Problem(401, 'session-invalid', 'Sign in again to continue.');
  const { installationId, sessionId, fresh, ...account } = row;
  await db.query(
    "UPDATE sessions SET last_seen=now() WHERE public_id=$1 AND last_seen<now()-interval '1 minute'",
    [sessionId],
  );
  return { installationId, sessionId, fresh, account };
}

export async function reauthenticationSession(db: Pool, authorization?: string) {
  const token = /^Bearer ([0-9a-f]{64})$/.exec(authorization ?? '')?.[1];
  const row = token && (await db.query<{ sessionId: string; accountId: string; installationId: string }>(
    `SELECT public_id AS "sessionId",account_id AS "accountId",installation_id AS "installationId"
     FROM sessions WHERE digest=$1 AND revoked_at IS NULL AND expires_at>now()
       AND last_seen>now()-interval '7 days'`,
    [digest(token)],
  )).rows[0];
  if (!row) throw new Problem(401, 'session-invalid', 'Sign in again to continue.');
  return row;
}

export async function recordReauthentication(db: PoolClient, viewer: Viewer) {
  const changed = await db.query(
    `UPDATE sessions SET reauthenticated_at=clock_timestamp() WHERE public_id=$1 AND account_id=$2
     AND installation_id=$3 AND revoked_at IS NULL AND expires_at>clock_timestamp()`,
    [viewer.sessionId, viewer.account.id, viewer.installationId],
  );
  if (!changed.rowCount) throw new Problem(401, 'session-invalid', 'Sign in again to continue.');
  await audit(db, 'session.reauthenticated', viewer.account.id, undefined, viewer.installationId);
  return { version: 1, reauthenticated: true };
}
