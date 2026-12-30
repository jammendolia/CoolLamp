import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';

export type Purpose = 'registration' | 'reset' | 'enrollment' | 'email-verification';
export interface Mailer {
  send(message: {
    challengeId: string;
    email: string;
    purpose: Purpose;
    expiresAt: Date;
    code: string;
  }): Promise<void>;
}

// A random challenge ID and a separate server key let the worker reconstruct
// the same code on retry without storing it in either database table.
export function verificationCode(key: Buffer, challengeId: string) {
  const mac = createHmac('sha256', key)
    .update('coollamp:code:v1:' + challengeId)
    .digest();
  return String(mac.readUIntBE(0, 6) % 100000000).padStart(8, '0');
}

export async function deliverNext(pool: Pool, key: Buffer, mail: Mailer) {
  // Lease one job in a single statement. SMTP never holds a database transaction open.
  // The attempt counter fences a delayed acknowledgement from a previous worker.
  const job = (
    await pool.query<{
      id: string;
      attempts: number;
      challengeId: string;
      email: string;
      purpose: Purpose;
      expiresAt: Date;
      valid: boolean;
    }>(`WITH next_job AS (
       SELECT id FROM outbox WHERE topic='auth-mail' AND delivered_at IS NULL
         AND discarded_at IS NULL AND available_at<=now()
       ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE outbox o SET attempts=o.attempts+1,available_at=now()+interval '30 seconds'
     FROM next_job n, challenges c
     WHERE o.id=n.id AND c.id=o.challenge_id
     RETURNING o.id,o.attempts,c.id AS "challengeId",c.email,c.purpose,c.expires_at AS "expiresAt",
       c.used_at IS NULL AND c.expires_at>now() AND (c.purpose='registration' OR
       (c.purpose='email-verification' AND EXISTS (
         SELECT 1 FROM accounts a JOIN sessions s ON s.account_id=a.id WHERE a.id=c.account_id
           AND a.pending_email=c.email AND s.public_id=c.pending->>'sessionId'
           AND s.installation_id=c.pending->>'installationId' AND s.revoked_at IS NULL
           AND s.expires_at>now() AND s.last_seen>now()-interval '7 days'
       )) OR EXISTS (
         SELECT 1 FROM identities i WHERE i.account_id=c.account_id
           AND i.provider='password' AND i.password_revision=c.reset_revision
       ) OR (c.purpose='enrollment' AND c.reset_revision IS NULL AND EXISTS (
         SELECT 1 FROM identities i WHERE i.account_id=c.account_id AND i.provider<>'password'
           AND i.provider=c.pending->'providerIdentity'->>'provider' AND i.subject=c.pending->'providerIdentity'->>'subject'
       ))) AS valid`)
  ).rows[0];
  if (!job) return false;
  const { id, attempts, valid, ...message } = job;
  if (valid) {
    try {
      await mail.send({ ...message, code: verificationCode(key, message.challengeId) });
    } catch {
      // Do not log provider responses. They can contain credentials and addresses.
      console.error('Account email deferred.');
      return true;
    }
  }
  await pool.query(
    `UPDATE outbox SET delivered_at=CASE WHEN $3 THEN now() END,
       discarded_at=CASE WHEN NOT $3 THEN now() END WHERE id=$1 AND attempts=$2`,
    [id, attempts, valid],
  );
  return true;
}
