import type { Pool } from 'pg';
import { z } from 'zod';
import { transact } from './db.js';
import { revokeMember } from './homes.js';
import { authenticate, digest, lockEmail, Problem } from './model.js';
import { requireRecent } from './receipts.js';

const confirmation = z.strictObject({ confirm: z.literal(true) });
const deleted = (appleManual: boolean) => ({
  deleted: true as const,
  ...(appleManual ? { appleRevocation: 'manual-required' as const } : {}),
});

export async function deleteAccount(pool: Pool, authorization: string | undefined, body: unknown) {
  confirmation.parse(body);
  const token = /^Bearer ([0-9a-f]{64})$/.exec(authorization ?? '')?.[1];
  if (!token) throw new Problem(401, 'session-invalid', 'Sign in again to continue.');
  const sessionDigest = digest(token);
  // Competing password changes, sessions, or Home operations can acquire
  // locks first. Retry a whole rolled-back deletion, never a partial erase.
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await transact(pool, async (db) => {
        const account = (await db.query<{ account_id: string }>(
          'SELECT account_id FROM sessions WHERE digest=$1', [sessionDigest],
        )).rows[0];
        if (account) {
          await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [account.account_id]);
          await db.query('SELECT digest FROM sessions WHERE account_id=$1 ORDER BY digest FOR UPDATE', [account.account_id]);
        }
        const prior = (await db.query<{ apple_manual: boolean }>(
          'SELECT apple_manual FROM account_deletion_receipts WHERE session_digest=$1 AND expires_at>now()',
          [sessionDigest],
        )).rows[0];
        if (prior) return deleted(prior.apple_manual);

        const viewer = await authenticate(db, authorization);
        requireRecent(viewer);
        const accountId = viewer.account.id;
        const address = viewer.account.emailVerified ? viewer.account.email : null;
        if (address) await lockEmail(db, address);
        // Lock all affected Homes in the same order as phone enrollment.
        // Recheck ownership, membership and delivery rows after acquiring locks.
        await db.query(
          `SELECT h.id FROM homes h WHERE EXISTS (
             SELECT 1 FROM memberships m WHERE m.home_id=h.id AND m.account_id=$1
           ) OR EXISTS (
             SELECT 1 FROM invitations i WHERE i.home_id=h.id
             AND (i.inviter_id=$1 OR i.recipient_email=$2)
           ) ORDER BY h.id FOR UPDATE`, [accountId, address],
        );
        const protectedHome = await db.query(
          `SELECT 1 FROM memberships owner WHERE owner.account_id=$1 AND owner.role='owner'
           AND owner.revoked_at IS NULL AND (
             EXISTS (SELECT 1 FROM memberships other WHERE other.home_id=owner.home_id
                     AND other.account_id<>$1 AND other.revoked_at IS NULL)
             OR EXISTS (SELECT 1 FROM lamp_deliveries d WHERE d.home_id=owner.home_id AND d.removed_at IS NULL)
           ) LIMIT 1`, [accountId],
        );
        if (protectedHome.rowCount) throw new Problem(409, 'account-delete-home-owner',
          'In People & access, remove other members from the Homes you own and finish any pending lamp removals. Then try again.');

        const { rows: pending } = await db.query<{ home_id: string }>(
          `SELECT DISTINCT d.home_id FROM lamp_deliveries d JOIN home_grants g ON g.id=d.grant_id
           WHERE g.account_id=$1 AND d.removed_at IS NULL`, [accountId],
        );
        const { rows: memberships } = await db.query<{ home_id: string }>(
          `SELECT home_id FROM memberships WHERE account_id=$1 AND role='member' AND revoked_at IS NULL
           ORDER BY home_id`, [accountId],
        );
        const waiting = new Set(pending.map(({ home_id }) => home_id));
        for (const { home_id } of memberships) {
          if (!waiting.size || waiting.has(home_id)) await revokeMember(db, accountId, home_id, accountId);
        }
        if (waiting.size) {
          // Commit the access revocation so the Home owner can deliver and
          // confirm removal on the lamps, even if the member's phone is away.
          return new Problem(409, 'account-delete-lamp-access-pending',
            'Ask the Home owner to finish removing your lamp access. Then try deleting your account again.');
        }
        const erased = (await db.query<{ apple_manual: boolean }>(
          'SELECT erase_coollamp_account($1) AS apple_manual', [sessionDigest],
        )).rows[0]!;
        return deleted(erased.apple_manual);
      });
      if (result instanceof Problem) throw result;
      return result;
    } catch (error) {
      if (attempt >= 3 || !error || typeof error !== 'object' || !('code' in error) ||
          (error.code !== '40001' && error.code !== '40P01')) throw error;
    }
  }
}
