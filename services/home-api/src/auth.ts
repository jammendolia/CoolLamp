import { randomBytes, timingSafeEqual } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { transact } from './db.js';
import {
  accountFields,
  audit,
  authenticate,
  digest,
  email,
  id,
  label,
  opaque,
  phone,
  Problem,
  reauthenticationSession,
  recordReauthentication,
  type Account,
  type Phone,
  type Viewer,
} from './model.js';
import { verificationCode, type Purpose } from './mail.js';
import { prove, phoneProof } from './phone-proof.js';
import { grantActiveHomes } from './homes.js';
import type { ProviderOAuth } from './provider-oauth.js';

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
export const provider = z.enum(['apple', 'google', 'facebook']);
const providerSubject = z.string().min(1).refine((s) => Buffer.byteLength(s) <= 512);
const providerApproval = z.object({ provider, subject: providerSubject });
type ProviderApproval = z.infer<typeof providerApproval>;
const providerIdentity = providerApproval.extend({
  email: email.nullable().optional(),
  emailVerified: z.boolean(),
  displayName: z.string().max(256).nullable().optional(),
  suggestedEmail: email.optional(),
}).refine((identity) => (identity.provider !== 'facebook' || (!identity.email && !identity.emailVerified)) &&
  (identity.suggestedEmail === undefined || (!identity.email && !identity.emailVerified)));
const providerRegistration = providerApproval.extend({ providerEmail: email.nullable() });
const providerAuthorization = z.strictObject({ attemptId: opaque,
  completionVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/) });
const pendingProvider = z.strictObject({ displayName: label, installation: phone, providerIdentity: providerApproval });
export interface ProviderVerifier {
  verify(name: z.infer<typeof provider>, authorization: unknown): Promise<unknown>;
}

const hashPassword = (value: string) =>
  hash(value, { algorithm: 2, memoryCost: 32768, timeCost: 3, parallelism: 1 });
const duplicate = () => new Problem(409, 'account-exists', 'Sign in to your existing account.');
const invalidCode = () => new Problem(400, 'challenge-invalid', 'Check the code or request a new one.');
type CodeInput = z.infer<typeof challenge>;

function lockEmail(db: PoolClient, address: string) {
  return db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,3))', [address]);
}

async function createAccount(db: PoolClient, address: string, name: string, verifiedEmail = true) {
  if (verifiedEmail) await lockEmail(db, address);
  const account = (
    await db.query<Account>(
      `INSERT INTO accounts(id,email,display_name,pending_email) VALUES ($1,$2,$3,$4)
     ON CONFLICT (email) DO NOTHING RETURNING ${accountFields()}`,
      [id(), verifiedEmail ? address : null, name, verifiedEmail ? null : address],
    )
  ).rows[0];
  if (!account) throw duplicate();
  await audit(db, 'account.created', account.id);
  return account;
}

async function verifyAccountEmail(db: PoolClient, accountId: string, recipient: string) {
  await lockEmail(db, recipient);
  const promoted = (await db.query<Account>(
    `UPDATE accounts a SET email=$2,pending_email=NULL WHERE a.id=$1 AND a.pending_email=$2
      AND NOT EXISTS (SELECT 1 FROM accounts WHERE email=$2)
      RETURNING ${accountFields('a.')}`, [accountId, recipient],
  )).rows[0];
  if (promoted) {
    await audit(db, 'account.email-verified', accountId);
    return promoted;
  }
  const current = (await db.query<Account>(`SELECT ${accountFields()} FROM accounts WHERE id=$1`, [accountId])).rows[0];
  if (!current || current.email !== recipient) return invalidCode();
  if (current.emailVerified) return current;
  return new Problem(409, 'email-already-verified', 'This email is already verified on a different CoolLamp account.');
}

export async function knownPhone(db: PoolClient, account: string, p: Phone) {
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
    private oauth?: ProviderOAuth,
  ) {}

  private async limit(action: string, value: string, db: Pool | PoolClient = this.pool, maximum = 10) {
    const bucket = digest(action + ':' + value);
    const result = await db.query(
      `INSERT INTO auth_limits AS l VALUES ($1,1,now()+interval '15 minutes')
       ON CONFLICT (bucket) DO UPDATE SET
         attempts=CASE WHEN l.until_at<=now() THEN 1 ELSE l.attempts+1 END,
         until_at=CASE WHEN l.until_at<=now() THEN excluded.until_at ELSE l.until_at END
       WHERE l.until_at<=now() OR l.attempts<$2`,
      [bucket, maximum],
    );
    if (!result.rowCount) throw new Problem(429, 'auth-rate-limited', 'Wait before trying again.');
    return bucket;
  }

  async limitPasskeyOptions(installation: string, ip: string, purpose: 'login' | 'reauth' = 'login') {
    await this.limit('passkey-options-' + purpose, installation);
    await this.limit('passkey-options-ip', ip, this.pool, 300);
  }

  async limitProviderStart(ip: string) {
    await this.limit('provider-start-ip', ip, this.pool, 100);
  }

  private async approvePhone(db: PoolClient, account: Account, installation: Phone, revision: string | null,
    providerIdentity?: ProviderApproval) {
    if (!this.mailEnabled) throw new Problem(503, 'mail-unavailable', 'Phone approval requires email.');
    await this.limit('enrollment', account.email, db);
    const challengeId = id();
    await db.query(
      `INSERT INTO challenges(id,purpose,email,account_id,reset_revision,pending)
       VALUES ($1,'enrollment',$2,$3,$4,$5)`,
      [challengeId, account.email, account.id, revision, { installation, ...(providerIdentity ? { providerIdentity } : {}) }],
    );
    await db.query("INSERT INTO outbox(topic,challenge_id) VALUES ('auth-mail',$1)", [challengeId]);
    return { version: 1, approvalRequired: true, challengeId };
  }

  async finishPasskeyLogin(db: PoolClient, account: Account, installation: Phone) {
    if (await knownPhone(db, account.id, installation)) return issue(db, account, installation);
    const revision = (await db.query<{ password_revision: string }>(
      "SELECT password_revision FROM identities WHERE account_id=$1 AND provider='password'", [account.id],
    )).rows[0]?.password_revision;
    if (revision) return this.approvePhone(db, account, installation, revision);
    const externalIdentity = providerApproval.safeParse((await db.query(
      "SELECT provider,subject FROM identities WHERE account_id=$1 AND provider<>'password' ORDER BY provider,subject LIMIT 1",
      [account.id],
    )).rows[0]);
    if (!externalIdentity.success) throw new Problem(403, 'phone-approval-required', 'Use your original sign-in method to approve this phone.');
    return this.approvePhone(db, account, installation, null, externalIdentity.data);
  }

  async start(purpose: 'registration' | 'reset', body: unknown) {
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

  private async codeChallenge(db: PoolClient, purpose: Purpose, { challengeId, code }: CodeInput, viewer?: Viewer) {
    const row = (
        await db.query<{
          email: string;
          pending: unknown;
          account_id: string | null;
          attempts: number;
          reset_revision: string | null;
        }>(
          `SELECT email,pending,account_id,attempts,reset_revision FROM challenges
           WHERE id=$1 AND purpose=$2 AND used_at IS NULL AND expires_at>clock_timestamp()
             AND ($3::text IS NULL OR (account_id=$3 AND pending->>'installationId'=$4 AND pending->>'sessionId'=$5))
           FOR UPDATE`,
          [challengeId, purpose, viewer?.account.id ?? null, viewer?.installationId ?? null, viewer?.sessionId ?? null],
        )
    ).rows[0];
    if (!row) return null;
    const valid = timingSafeEqual(Buffer.from(code), Buffer.from(verificationCode(this.key, challengeId)));
    const spent = valid || row.attempts >= 4;
    await db.query(
      `UPDATE challenges SET attempts=attempts+1,
        used_at=CASE WHEN $2 THEN now() END, pending=CASE WHEN $2 THEN NULL ELSE pending END WHERE id=$1`,
      [challengeId, spent],
    );
    return valid ? row : null;
  }

  async startEmailVerification(db: PoolClient, viewer: Viewer, body: unknown) {
    z.strictObject({}).parse(body);
    if (!this.mailEnabled) throw new Problem(503, 'mail-unavailable', 'Email delivery is unavailable.');
    if (viewer.account.emailVerified) throw new Problem(409, 'email-verification-complete', 'Your email is already verified.');
    await this.limit('email-verification', viewer.account.email, db);
    const challengeId = id();
    await db.query(
      `INSERT INTO challenges(id,purpose,email,account_id,pending) VALUES ($1,'email-verification',$2,$3,$4)`,
      [challengeId, viewer.account.email, viewer.account.id, { installationId: viewer.installationId, sessionId: viewer.sessionId }],
    );
    await db.query("INSERT INTO outbox(topic,challenge_id) VALUES ('auth-mail',$1)", [challengeId]);
    return { version: 1, challengeId };
  }

  async completeEmailVerification(authorization: string | undefined, body: unknown) {
    const data = approval.parse(body);
    await prove(this.pool, 'email-verification', data.challengeId, data.installation, data.proof);
    const result = await transact(this.pool, async (db) => {
      const viewer = await authenticate(db, authorization);
      if (viewer.installationId !== data.installation.id || !(await knownPhone(db, viewer.account.id, data.installation)))
        return invalidCode();
      const row = await this.codeChallenge(db, 'email-verification', data, viewer);
      if (!row) return invalidCode();
      const promoted = await verifyAccountEmail(db, viewer.account.id, row.email);
      return promoted instanceof Problem ? promoted : { version: 1, emailVerified: true };
    });
    if (result instanceof Problem) throw result;
    return result;
  }

  async complete(purpose: Exclude<Purpose, 'email-verification'>, body: unknown) {
    const data = purpose === 'reset' ? challenge.extend({ password }).parse(body) : approval.parse(body);
    if (purpose !== 'reset' && 'proof' in data) {
      await prove(this.pool, purpose, data.challengeId, data.installation, data.proof);
    }
    // Return validation failures so attempts and single-use state commit even on a rejected code.
    const result = await transact(this.pool, async (db) => {
      const row = await this.codeChallenge(db, purpose, data);
      if (!row) return invalidCode();
      if (purpose !== 'reset') {
        if (!('installation' in data)) return invalidCode();
        const details = row.pending as { installation: Phone; providerIdentity?: unknown };
        const expected = phone.parse(details.installation);
        if (JSON.stringify(expected) !== JSON.stringify(data.installation)) return invalidCode();
        if (purpose === 'enrollment') {
          const externalIdentity = row.reset_revision === null ? providerApproval.safeParse(details.providerIdentity) : null;
          if (externalIdentity && !externalIdentity.success) return invalidCode();
          const match = externalIdentity?.success
            ? { clause: 'i.provider=$2 AND i.subject=$3', values: [row.account_id, externalIdentity.data.provider, externalIdentity.data.subject] }
            : { clause: "i.provider='password' AND i.password_revision=$2", values: [row.account_id, row.reset_revision] };
          const account = (await db.query<Account>(
            `SELECT ${accountFields('a.')}
             FROM accounts a JOIN identities i ON i.account_id=a.id
             WHERE a.id=$1 AND ${match.clause} FOR SHARE OF i`, match.values,
          )).rows[0];
          if (!account) return invalidCode();
          if (account.email !== row.email) return invalidCode();
          const approvedAccount = account.emailVerified ? account : await verifyAccountEmail(db, account.id, row.email);
          return approvedAccount instanceof Problem ? approvedAccount : issue(db, approvedAccount, expected);
        }
        if (row.account_id) return duplicate();
        const providerSignup = pendingProvider.safeParse(row.pending);
        const p = providerSignup.success ? providerSignup.data : pending.parse(row.pending);
        if (providerSignup.success) {
          const { provider, subject } = providerSignup.data.providerIdentity;
          if (!this.oauth?.enabled().includes(provider)) return new Problem(503, 'provider-unavailable', 'This provider is unavailable.');
          await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))', [JSON.stringify([provider, subject])]);
          if ((await db.query('SELECT 1 FROM identities WHERE provider=$1 AND subject=$2', [provider, subject])).rowCount) {
            return duplicate();
          }
        }
        let account: Account;
        try {
          account = await createAccount(db, row.email, p.displayName);
        } catch (error) {
          if (error instanceof Problem) return error;
          throw error;
        }
        if (providerSignup.success) {
          const { provider, subject } = providerSignup.data.providerIdentity;
          await db.query('INSERT INTO identities(provider,subject,account_id) VALUES ($1,$2,$3)', [provider, subject, account.id]);
        } else if ('passwordHash' in p) {
          await db.query(
            "INSERT INTO identities(provider,subject,account_id,password_hash) VALUES ('password',$1::text,$1::text,$2)",
            [account.id, p.passwordHash],
          );
        }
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
        await db.query('UPDATE account_passkeys SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL', [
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
        `SELECT ${accountFields('a.')}, i.password_hash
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
        // The login budget is only reset on an established phone. Apply a separate
        // email budget within the same transaction to bound pending approvals.
        return this.approvePhone(db, row, input.installation, current.rows[0].password_revision);
      }
      await db.query('DELETE FROM auth_limits WHERE bucket=$1', [bucket]);
      const { password_hash: _passwordHash, ...account } = row;
      return issue(db, account, input.installation);
    });
  }

  async reauthenticatePassword(authorization: string | undefined, body: unknown) {
    const input = z.strictObject({ password: z.string().max(256), installation: phone, proof: phoneProof }).parse(body);
    const session = await reauthenticationSession(this.pool, authorization);
    const denied = new Problem(403, 'reauth-password-invalid', 'The password was not accepted for this account.');
    if (input.installation.id !== session.installationId) throw denied;
    await prove(this.pool, 'reauth-password', session.sessionId, input.installation, input.proof);
    await this.limit('reauth-password', session.accountId);
    const saved = (await this.pool.query<{ password_hash: string }>(
      "SELECT password_hash FROM identities WHERE account_id=$1 AND provider='password'",
      [session.accountId],
    )).rows[0];
    if (!saved || !(await verify(saved.password_hash, input.password))) throw denied;
    return transact(this.pool, async db => {
      // Password reset takes the account lock before revoking sessions.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [session.accountId]);
      const viewer = await authenticate(db, authorization);
      if (viewer.sessionId !== session.sessionId || viewer.account.id !== session.accountId ||
          viewer.installationId !== input.installation.id || !(await knownPhone(db, viewer.account.id, input.installation))) throw denied;
      const unchanged = await db.query(
        "SELECT 1 FROM identities WHERE account_id=$1 AND provider='password' AND password_hash=$2 FOR SHARE",
        [viewer.account.id, saved.password_hash],
      );
      if (!unchanged.rowCount) throw denied;
      return recordReauthentication(db, viewer);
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
    if (!this.providers && !this.oauth) throw new Problem(503, 'provider-unavailable', 'This provider is unavailable.');
    const input = { ...request, proof: phoneProof.parse(request.proof) };
    const authorization = this.oauth ? providerAuthorization.parse(input.authorization) : undefined;
    await prove(this.pool, 'provider', authorization?.attemptId ?? input.provider, input.installation, input.proof);
    const result = await transact(this.pool, async (db) => {
      const claims = this.oauth && authorization ? (await this.oauth.consume(db, input.provider, authorization)).identity
        : await this.providers?.verify(input.provider, input.authorization);
      const verified = providerIdentity.safeParse(claims);
      if (!verified.success || verified.data.provider !== input.provider) {
        return new Problem(401, 'provider-invalid', 'Could not verify the provider identity.');
      }
      const identity = verified.data;
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))', [JSON.stringify([identity.provider, identity.subject])]);
      const existing = (
        await db.query<Account>(
          `SELECT ${accountFields()} FROM accounts WHERE id=(
        SELECT account_id FROM identities WHERE provider=$1 AND subject=$2)`,
          [identity.provider, identity.subject],
        )
      ).rows[0];
      if (existing) {
        if (!(await knownPhone(db, existing.id, input.installation))) {
          return this.approvePhone(db, existing, input.installation, null, { provider: identity.provider, subject: identity.subject });
        }
        return issue(db, existing, input.installation);
      }
      const displayName = label.safeParse(identity.displayName);
      if (!identity.email || !identity.emailVerified) {
        if (!this.oauth || (!this.mailEnabled && identity.provider !== 'facebook'))
          return new Problem(503, 'mail-unavailable', 'Email verification is unavailable.');
        const registrationId = id();
        await db.query(`INSERT INTO provider_registrations(id,provider,subject,installation,provider_email)
          VALUES ($1,$2,$3,$4,$5)`,
          [registrationId, identity.provider, identity.subject, input.installation, identity.suggestedEmail ?? null]);
        return {
          version: 1, profileRequired: true, registrationId,
          ...(displayName.success ? { displayName: displayName.data } : {}),
          ...(identity.suggestedEmail ? { suggestedEmail: identity.suggestedEmail } : {}),
        };
      }
      if ((await db.query('SELECT 1 FROM accounts WHERE email=$1', [identity.email])).rowCount)
        return new Problem(409, 'account-link-required', 'Sign in to the existing account before linking this provider in Settings.');
      const account = await createAccount(db, identity.email, displayName.success ? displayName.data : 'CoolLamp member');
      await db.query('INSERT INTO identities(provider,subject,account_id) VALUES ($1,$2,$3)', [
        identity.provider,
        identity.subject,
        account.id,
      ]);
      return issue(db, account, input.installation);
    });
    if (result instanceof Problem) throw result;
    return result;
  }

  async startProviderRegistration(body: unknown) {
    if (!this.oauth) throw new Problem(503, 'provider-unavailable', 'This provider is unavailable.');
    const data = z.strictObject({ registrationId: opaque, email, displayName: label, installation: phone, proof: phoneProof }).parse(body);
    await prove(this.pool, 'provider', data.registrationId, data.installation, data.proof);
    return transact(this.pool, async (db) => {
      const ticket = (await db.query(
        `DELETE FROM provider_registrations WHERE id=$1 AND expires_at>clock_timestamp()
          AND installation=$2::jsonb RETURNING provider,subject,provider_email AS "providerEmail"`,
        [data.registrationId, data.installation],
      )).rows[0];
      if (!ticket) throw invalidCode();
      const { providerEmail, ...identity } = providerRegistration.parse(ticket);
      if (!this.oauth?.enabled().includes(identity.provider)) throw new Problem(503, 'provider-unavailable', 'This provider is unavailable.');
      if (providerEmail !== null && providerEmail !== data.email)
        throw new Problem(400, 'provider-email-mismatch', 'Use the email address provided by this sign-in.');
      const recipient = providerEmail ?? data.email;
      if (identity.provider === 'facebook') {
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))', [JSON.stringify(['facebook', identity.subject])]);
        if ((await db.query("SELECT 1 FROM identities WHERE provider='facebook' AND subject=$1", [identity.subject])).rowCount)
          throw duplicate();
        const account = await createAccount(db, recipient, data.displayName, false);
        await db.query("INSERT INTO identities(provider,subject,account_id) VALUES ('facebook',$1,$2)", [identity.subject, account.id]);
        return issue(db, account, data.installation);
      }
      if (!this.mailEnabled) throw new Problem(503, 'mail-unavailable', 'Email verification is unavailable.');
      await this.limit('registration', recipient, db);
      const challengeId = id();
      await db.query(`INSERT INTO challenges(id,purpose,email,pending) VALUES ($1,'registration',$2,$3)`,
        [challengeId, recipient, { displayName: data.displayName, installation: data.installation, providerIdentity: identity }]);
      await db.query("INSERT INTO outbox(topic,challenge_id) VALUES ('auth-mail',$1)", [challengeId]);
      return { version: 1, challengeId };
    });
  }

  async linkProvider(db: PoolClient, viewer: Viewer, name: z.infer<typeof provider>, body: unknown) {
    if (!this.oauth) throw new Problem(503, 'provider-unavailable', 'This provider is unavailable.');
    const { authorization } = z.strictObject({ authorization: providerAuthorization }).parse(body);
    const { identity } = await this.oauth.consume(db, name, authorization, viewer);
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))', [JSON.stringify([name, identity.subject])]);
    const added = await db.query('INSERT INTO identities(provider,subject,account_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [name, identity.subject, viewer.account.id]);
    const linked = await db.query('SELECT 1 FROM identities WHERE provider=$1 AND subject=$2 AND account_id=$3',
      [name, identity.subject, viewer.account.id]);
    if (!linked.rowCount) return new Problem(409, 'provider-linked', 'That provider is linked to another CoolLamp account.');
    if (added.rowCount) await audit(db, 'identity.linked', viewer.account.id, undefined, viewer.installationId);
    return { version: 1, provider: name, linked: true };
  }
}
