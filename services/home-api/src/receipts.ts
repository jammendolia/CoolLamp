import type { PoolClient } from 'pg';
import { z } from 'zod';
import { digest, opaque, Problem, type Viewer } from './model.js';
import { access } from './homes.js';
import { lampAccessShape } from './lamp-policy.js';
import { lampRecipientShape } from './lamp-recipient.js';

export function requireRecent(v: Viewer) {
  if (!v.fresh)
    throw new Problem(403, 'sign-in-required', 'Sign out and sign back in before changing access.');
}

const change = z.strictObject({
  requestId: opaque,
  name: z.string().optional(),
  recipientEmail: z.string().optional(),
  recipientName: z.string().optional(),
  lampAccess: lampAccessShape.optional(),
  lampRecipient: lampRecipientShape.optional(),
});
type Work = (body: Omit<z.infer<typeof change>, 'requestId'>) => Promise<{ homeId: string }>;
type Receipt = { fingerprint: Buffer | null; home_id: string; owner_only: boolean; result: object | null };

// Serialize a change and its status check even when neither has committed yet.
// The full key, not the advisory lock hash, scopes the durable record.
export async function reconcile(
  db: PoolClient,
  v: Viewer,
  requestId: string,
  intent?: { fingerprint: Buffer; ownerOnly: boolean; run: () => Promise<{ homeId: string }> },
) {
  const key = [v.account.id, v.installationId, requestId];
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key.join(':')]);
  const prior = (
    await db.query<Receipt>(
      'SELECT * FROM home_receipts WHERE account_id=$1 AND installation_id=$2 AND request_id=$3',
      key,
    )
  ).rows[0];
  if (prior) {
    if (intent && !prior.fingerprint?.equals(intent.fingerprint))
      throw new Problem(
        409,
        'request-conflict',
        'This request ID is already closed or belongs to another change.',
      );
    if (!prior.result) return { status: 'not-applied' };
    if (intent) {
      await access(db, v, prior.home_id, prior.owner_only);
      return prior.result;
    }
    // Resolution discloses no Home details once the actor has lost access.
    const grant = await db.query(
      'SELECT role FROM active_access WHERE home_id=$1 AND account_id=$2 AND installation_id=$3',
      [prior.home_id, v.account.id, v.installationId],
    );
    return grant.rowCount && (!prior.owner_only || grant.rows[0].role === 'owner')
      ? { status: 'applied', result: prior.result }
      : { status: 'access-ended' };
  }
  // A check that beats a late write permanently fences that request ID.
  const result = intent ? await intent.run() : null;
  await db.query(
    `INSERT INTO home_receipts(account_id,installation_id,request_id,fingerprint,home_id,owner_only,result)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [...key, intent?.fingerprint ?? null, result?.homeId ?? null, intent?.ownerOnly ?? false, result],
  );
  return result ?? { status: 'not-applied' };
}

export async function mutate(db: PoolClient, v: Viewer, path: string, body: unknown, work: Work) {
  requireRecent(v);
  const { requestId, ...payload } = change.parse(body);
  const invitation = path.endsWith('/invitations');
  const accept = /^\/v1\/invitations\/[a-f0-9]{32}\/accept$/.test(path);
  const generic = !invitation && path !== '/v1/homes';
  if ((!invitation && payload.lampAccess) || (!accept && payload.lampRecipient) ||
    (generic && Object.keys(payload).some((field) => !accept || field !== 'lampRecipient')))
    throw new Problem(400, 'invalid-request', 'Unexpected change fields.');
  return reconcile(db, v, requestId, {
    fingerprint: digest(JSON.stringify([path, payload])),
    ownerOnly: !path.endsWith('/accept'),
    run: () => work(payload),
  });
}
