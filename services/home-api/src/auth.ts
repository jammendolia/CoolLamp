import { randomBytes, timingSafeEqual } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { transact } from './db.js';
import {
  audit,
  digest,
  email,
  id,
  label,
  opaque,
  phone,
  Problem,
  type Account,
  type Phone,
} from './model.js';
import { verificationCode, type Purpose } from './mail.js';
import { prove, phoneProof } from './phone-proof.js';
import { grantActiveHomes } from './homes.js';

const password = z
  .string()
  .refine(
    (p) =>
      [...p].length >= 15 &&
      [...p].length <= 128 &&
      !/^(123456789012345|qwertyuiopasdfg|letmeinletmein|password1234567)$/i.test(p),
    'Use a less common passphrase of 15 to 128 characters.',
  );
const pending = z.strictObject({ displayName: label, passwordHash: z.string(), installation: phone });
const challenge = z.strictObject({ challengeId: opaque, code: z.string().regex(/^\d{8}$/) });
const approval = challenge.extend({ installation: phone, proof: phoneProof });
const provider = z.enum(['apple', 'google', 'facebook']);
export interface ProviderVerifier {
  verify(name: z.infer<typeof provider>, authorization: unknown): Promise<unknown>;
}

const hashPassword = (value: string) =>
  hash(value, { algorithm: 2, memoryCost: 32768, timeCost: 3, parallelism: 1 });
const accountFields = 'id,email,display_name AS "displayName",verified_at AS "createdAt"';
const duplicate = () => new Problem(409, 'account-exists', 'Sign in to your existing account.');
const invalidCode = () => new Problem(400, 'challenge-invalid', 'Check the code or request a new one.');

async function createAccount(db: PoolClient, address: string, name: string) {
  const account = (
    await db.query<Account>(
      `INSERT INTO accounts(id,email,display_name) VALUES ($1,$2,$3)
     ON CONFLICT (email) DO NOTHING RETURNING ${accountFields}`,
      [id(), address, name],
    )
  ).rows[0];
  if (!account) throw duplicate();
  await audit(db, 'account.created', account.id);
  return account;
}

async function knownPhone(db: PoolClient, account: string, p: Phone) {
  const match = await db.query(
    `SELECT 1 FROM installations WHERE id=$1 AND account_id=$2 AND key_id=$3
       AND generation=$4 AND thumbprint=$5 AND verified_at IS NOT NULL`,
    [p.id, account, p.credentialKeyId, p.credentialGeneration, p.publicKeyThumbprint],
  );
  return Boolean(match.rowCount);
}

async function issue(db: PoolClient, account: Account, installation: Phone) {
  const p = installation;
  const saved = await db.query(
    `INSERT INTO installations(id,account_id,key_id,generation,thumbprint,display_name,verified_at) VALUES ($1,$2,$3,$4,$5,$6,now())
     ON CONFLICT (id) DO UPDATE SET display_name=excluded.display_name,verified_at=now()
     WHERE installations.account_id=excluded.account_id AND installations.key_id=excluded.key_id
       AND installations.generation=excluded.generation AND installations.thumbprint=excluded.thumbprint`,
    [p.id, account.id, p.credentialKeyId, p.credentialGeneration, p.publicKeyThumbprint, p.displayName],
  );
  if (!saved.rowCount)
    throw new Problem(
      409,
      'installation-conflict',
      'This phone is already registered with another account or key.',
    );
  await grantActiveHomes(db, account.id, p.id);
  const sessionToken = randomBytes(32).toString('hex');
  await db.query('INSERT INTO sessions(digest,account_id,installation_id,public_id) VALUES ($1,$2,$3,$4)', [
    digest(sessionToken),
    account.id,
    p.id,
    id(),
  ]);
  await audit(db, 'session.created', account.id, undefined, p.id);
  return { version: 1, sessionToken, account: { ...account, verified: true }, installationId: p.id };
}

export class Auth {
  constructor(
    private pool: Pool,
    private key: Buffer,
    private mailEnabled: boolean,
    private providers?: ProviderVerifier,
  ) {}

  private async limit(action: string, value: string, db: Pool | PoolClient = this.pool) {
    const bucket = digest(action + ':' + value);
    const result = await db.query(
      `INSERT INTO auth_limits AS l VALUES ($1,1,now()+interval '15 minutes')
       ON CONFLICT (bucket) DO UPDATE SET
         attempts=CASE WHEN l.until_at<=now() THEN 1 ELSE l.attempts+1 END,
         until_at=CASE WHEN l.until_at<=now() THEN excluded.until_at ELSE l.until_at END
       WHERE l.until_at<=now() OR l.attempts<10`,
      [bucket],
    );
    if (!result.rowCount) throw new Problem(429, 'auth-rate-limited', 'Wait before trying again.');
    return bucket;
  }

  async start(purpose: Exclude<Purpose, 'enrollment'>, body: unknown) {
    if (!this.mailEnabled) throw new Problem(503, 'mail-unavailable', 'Email delivery is unavailable.');
    const registrationInput = z.strictObject({ email, password, displayName: label, installation: phone });
    const signup = purpose === 'registration' ? registrationInput.parse(body) : null;
    const data = signup ?? z.strictObject({ email }).parse(body);
    await this.limit(purpose, data.email);
    const registration = signup
      ? {
          displayName: signup.displayName,
          installation: signup.installation,
          passwordHash: await hashPassword(signup.password),
        }
      : null;
    return transact(this.pool, async (db) => {
      const challengeId = id();
      const result = await db.query<{ expiresAt: Date }>(
        `INSERT INTO challenges(id,email,purpose,pending,account_id,reset_revision)
         VALUES ($1,$2,$3,$4,(SELECT id FROM accounts WHERE email=$2),
           (SELECT i.password_revision FROM accounts a JOIN identities i ON i.account_id=a.id
            WHERE a.email=$2 AND i.provider='password'))
         RETURNING expires_at AS "expiresAt"`,
        [challengeId, data.email, purpose, registration],
      );
      // Preserve the same public response even when no password can be reset.
      await db.query(
        `INSERT INTO outbox(topic,challenge_id)
         SELECT 'auth-mail',id FROM challenges WHERE id=$1
         AND (purpose='registration' OR reset_revision IS NOT NULL)`,
        [challengeId],
      );
      return {
        version: 1,
        challengeId,
        expiresAt: result.rows[0]!.expiresAt,
        message: 'If eligible, you will receive an email with further instructions.',
      };
    });
  }

  async complete(purpose: Purpose, body: unknown) {
    const data = purpose === 'reset' ? challenge.extend({ password }).parse(body) : approval.parse(body);
    if (purpose !== 'reset' && 'proof' in data) {
      await prove(this.pool, purpose, data.challengeId, data.installation, data.proof);
    }
    const { challengeId, code } = data;
    // Return validation failures so attempts and single-use state commit even on a rejected code.
    const result = await transact(this.pool, async (db) => {
      const row = (
        await db.query<{
          email: string;
          pending: unknown;
          account_id: string | null;
          attempts: number;
          reset_revision: string | null;
        }>(
          `SELECT * FROM challenges WHERE id=$1 AND purpose=$2 AND used_at IS NULL
         AND expires_at>clock_timestamp() FOR UPDATE`,
          [challengeId, purpose],
        )
      ).rows[0];
      if (!row) return invalidCode();
      const valid = timingSafeEqual(Buffer.from(code), Buffer.from(verificationCode(this.key, challengeId)));
      const spent = valid || row.attempts >= 4;
      await db.query(
        `UPDATE challenges SET attempts=attempts+1,
        used_at=CASE WHEN $2 THEN now() END, pending=CASE WHEN $2 THEN NULL ELSE pending END WHERE id=$1`,
        [challengeId, spent],
      );
      if (!valid) return invalidCode();
      if (purpose !== 'reset') {
        if (!('installation' in data)) return invalidCode();
        const expected = phone.parse((row.pending as { installation: Phone }).installation);
        if (JSON.stringify(expected) !== JSON.stringify(data.installation)) return invalidCode();
        if (purpose === 'enrollment') {
          const account = (
            await db.query<Account>(
              `SELECT a.id,a.email,a.display_name AS "displayName",a.verified_at AS "createdAt"
             FROM accounts a JOIN identities i ON i.account_id=a.id
             WHERE a.id=$1 AND i.provider='password' AND i.password_revision=$2 FOR SHARE OF i`,
              [row.account_id, row.reset_revision],
            )
          ).rows[0];
          if (!account) return invalidCode();
          return issue(db, account, expected);
        }
        if (row.account_id) return duplicate();
        const p = pending.parse(row.pending);
        let account: Account;
        try {
          account = await createAccount(db, row.email, p.displayName);
        } catch (error) {
          if (error instanceof Problem) return error;
          throw error;
        }
        await db.query(
          "INSERT INTO identities(provider,subject,account_id,password_hash) VALUES ('password',$1::text,$1::text,$2)",
          [account.id, p.passwordHash],
        );
        return issue(db, account, p.installation);
      }
      if (row.account_id && row.reset_revision && 'password' in data && typeof data.password === 'string') {
        const updated = await db.query(
          `UPDATE identities SET password_hash=$2,password_revision=password_revision+1
           WHERE provider='password' AND account_id=$1 AND password_revision=$3`,
          [row.account_id, await hashPassword(data.password), row.reset_revision],
        );
        if (!updated.rowCount) return invalidCode();
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [row.account_id]);
        await db.query('UPDATE sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL', [
          row.account_id,
        ]);
        await audit(db, 'password.reset', row.account_id);
      }
      return { version: 1, outcome: 'complete' };
    });
    if (result instanceof Problem) throw result;
    return result;
  }

  async login(body: unknown) {
    const input = z
      .strictObject({ email, password: z.string().max(256), installation: phone, proof: phoneProof })
      .parse(body);
    await prove(this.pool, 'login', input.email, input.installation, input.proof);
    const bucket = await this.limit('login', input.email);
    const row = (
      await this.pool.query<Account & { password_hash: string }>(
        `SELECT a.id, a.email, a.display_name AS "displayName", a.verified_at AS "createdAt", i.password_hash
       FROM accounts a JOIN identities i ON i.account_id=a.id WHERE a.email=$1 AND i.provider='password'`,
        [input.email],
      )
    ).rows[0];
    const denied = new Problem(401, 'login-invalid', 'The email or password was not accepted.');
    if (!row) {
      await hashPassword('unused login timing padding');
      throw denied;
    }
    if (!(await verify(row.password_hash, input.password))) throw denied;
    return transact(this.pool, async (db) => {
      // Fence an in-flight password reset before minting a session.
      const current = await db.query(
        `SELECT password_revision FROM identities WHERE account_id=$1 AND provider='password'
        AND password_hash=$2 FOR SHARE`,
        [row.id, row.password_hash],
      );
      if (!current.rowCount) throw denied;
      if (!(await knownPhone(db, row.id, input.installation))) {
        if (!this.mailEnabled) throw new Problem(503, 'mail-unavailable', 'Phone approval requires email.');
        // The login budget is only reset on an established phone. Apply a separate
        // email budget within the same transaction to bound pending approvals.
        await this.limit('enrollment', input.email, db);
        const challengeId = id();
        await db.query(
          `INSERT INTO challenges(id,purpose,email,account_id,reset_revision,pending)
           VALUES ($1,'enrollment',$2,$3,$4,$5)`,
          [
            challengeId,
            input.email,
            row.id,
            current.rows[0].password_revision,
            { installation: input.installation },
          ],
        );
        await db.query("INSERT INTO outbox(topic,challenge_id) VALUES ('auth-mail',$1)", [challengeId]);
        return { version: 1, approvalRequired: true, challengeId };
      }
      await db.query('DELETE FROM auth_limits WHERE bucket=$1', [bucket]);
      const { id: accountId, email, displayName, createdAt } = row;
      return issue(db, { id: accountId, email, displayName, createdAt }, input.installation);
    });
  }

  async providerLogin(body: unknown) {
    const request = z
      .strictObject({
        provider,
        authorization: z.unknown(),
        installation: phone,
        proof: phoneProof.optional(),
      })
      .parse(body);
    if (!this.providers) throw new Problem(503, 'provider-unavailable', 'This provider is unavailable.');
    const input = { ...request, proof: phoneProof.parse(request.proof) };
    await prove(this.pool, 'provider', input.provider, input.installation, input.proof);
    const verified = z
      .object({
        provider: z.literal(input.provider),
        subject: z
          .string()
          .min(1)
          .refine((s) => Buffer.byteLength(s) <= 512),
        email,
        emailVerified: z.literal(true),
        displayName: label,
      })
      .safeParse(await this.providers.verify(input.provider, input.authorization));
    if (!verified.success)
      throw new Problem(401, 'provider-invalid', 'Could not verify the provider identity.');
    const identity = verified.data;
    return transact(this.pool, async (db) => {
      const existing = (
        await db.query<Account>(
          `SELECT ${accountFields} FROM accounts WHERE id=(
        SELECT account_id FROM identities WHERE provider=$1 AND subject=$2)`,
          [identity.provider, identity.subject],
        )
      ).rows[0];
      if (existing) {
        if (!(await knownPhone(db, existing.id, input.installation)))
          throw new Problem(403, 'approval-required', 'Provider phone enrollment is not available.');
        return issue(db, existing, input.installation);
      }
      if ((await db.query('SELECT 1 FROM accounts WHERE email=$1', [identity.email])).rowCount)
        throw new Problem(409, 'account-link-required', 'Sign in to the existing account before linking.');
      const account = await createAccount(db, identity.email, identity.displayName);
      await db.query('INSERT INTO identities(provider,subject,account_id) VALUES ($1,$2,$3)', [
        identity.provider,
        identity.subject,
        account.id,
      ]);
      return issue(db, account, input.installation);
    });
  }
}
