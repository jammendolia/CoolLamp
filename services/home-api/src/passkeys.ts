import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { knownPhone, type Auth } from './auth.js';
import type { PasskeySettings } from './config.js';
import { transact } from './db.js';
import { accountFields, audit, authenticate, id, opaque, phone, Problem, reauthenticationSession, recordReauthentication,
  type Account, type Viewer } from './model.js';
import { phoneProof, prove } from './phone-proof.js';
import { requireRecent } from './receipts.js';

const credentialId = z.string().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/);
const payload = z.string().min(1).max(12000).regex(/^[A-Za-z0-9_-]+$/);
const credential = z.strictObject({
  id: credentialId,
  rawId: credentialId,
  type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.strictObject({}),
});
const registration = credential.extend({ response: z.strictObject({
  clientDataJSON: payload,
  attestationObject: payload,
  transports: z.array(z.enum(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb'])).max(8).optional(),
}) });
const assertion = credential.extend({ response: z.strictObject({
  clientDataJSON: payload,
  authenticatorData: payload,
  signature: payload,
  userHandle: payload.optional(),
}) });

const denied = () => new Problem(401, 'passkey-invalid', 'This passkey could not sign you in. Try again or use your password.');
const cannotReauthenticate = () => new Problem(403, 'reauth-passkey-invalid', 'This passkey could not confirm your sign-in. Try again.');
const cannotRegister = () => new Problem(400, 'passkey-registration-invalid', 'This passkey could not be added. Try again.');
type StoredCredential = { public_key: Buffer; sign_count: string };

export class Passkeys {
  constructor(private pool: Pool, private auth: Auth, private settings: PasskeySettings) {}

  private async verifiedCounter(
    response: z.infer<typeof assertion>, challenge: string, accountId: string, key: StoredCredential,
  ) {
    if (response.rawId !== response.id ||
        (response.response.userHandle && response.response.userHandle !== Buffer.from(accountId).toString('base64url'))) return;
    try {
      const { authenticatorAttachment, response: { userHandle, ...assertion }, ...fields } = response;
      const result = await verifyAuthenticationResponse({
        response: { ...fields, ...(authenticatorAttachment ? { authenticatorAttachment } : {}),
          response: { ...assertion, ...(userHandle ? { userHandle } : {}) } }, expectedChallenge: challenge,
        expectedOrigin: this.settings.origin, expectedRPID: this.settings.rpID, requireUserVerification: true,
        credential: { id: response.id, publicKey: new Uint8Array(key.public_key), counter: Number(key.sign_count) },
      });
      if (result.verified) return result.authenticationInfo.newCounter;
    } catch { /* Expose no WebAuthn internals. */ }
  }

  async registerOptions(db: PoolClient, viewer: Viewer, body: unknown) {
    z.strictObject({}).parse(body);
    requireRecent(viewer);
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,7))', [viewer.account.id]);
    if ((await db.query(
      'SELECT 1 FROM account_passkeys WHERE account_id=$1 AND revoked_at IS NULL', [viewer.account.id],
    )).rowCount) throw new Problem(409, 'passkey-configured', 'Face ID sign-in is already set up for this account.');
    const options = await generateRegistrationOptions({
      rpName: 'CoolLamp',
      rpID: this.settings.rpID,
      userName: viewer.account.email,
      userDisplayName: viewer.account.displayName,
      userID: new Uint8Array(Buffer.from(viewer.account.id)),
      attestationType: 'none',
      timeout: 120000,
      authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
    });
    const challengeId = id();
    await db.query("DELETE FROM passkey_challenges WHERE account_id=$1 AND purpose='register'", [viewer.account.id]);
    await db.query(
      `INSERT INTO passkey_challenges(id,purpose,challenge,account_id,installation_id)
       VALUES ($1,'register',$2,$3,$4)`, [challengeId, options.challenge, viewer.account.id, viewer.installationId],
    );
    return { challengeId, options };
  }

  async registerVerify(authorization: string | undefined, body: unknown) {
    const { challengeId, response } = z.strictObject({ challengeId: opaque, response: registration }).parse(body);
    const result = await transact(this.pool, async (db) => {
      const viewer = await authenticate(db, authorization);
      requireRecent(viewer);
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,7))', [viewer.account.id]);
      const challenge = (await db.query<{ challenge: string }>(
        `DELETE FROM passkey_challenges WHERE id=$1 AND purpose='register' AND account_id=$2
          AND installation_id=$3 AND expires_at>clock_timestamp() RETURNING challenge`,
        [challengeId, viewer.account.id, viewer.installationId],
      )).rows[0]?.challenge;
      if (!challenge || response.rawId !== response.id) return cannotRegister();
      let result: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
      try {
        const { authenticatorAttachment, response: { transports, ...attestation }, ...fields } = response;
        result = await verifyRegistrationResponse({
          response: { ...fields, ...(authenticatorAttachment ? { authenticatorAttachment } : {}),
            response: { ...attestation, ...(transports ? { transports } : {}) } }, expectedChallenge: challenge,
          expectedOrigin: this.settings.origin, expectedRPID: this.settings.rpID, requireUserVerification: true });
      } catch { return cannotRegister(); }
      if (!result.verified) return cannotRegister();
      const { credential: { id: keyId, publicKey, counter } } = result.registrationInfo;
      const saved = await db.query(
        `INSERT INTO account_passkeys(credential_id,account_id,public_key,sign_count)
         VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [keyId, viewer.account.id, Buffer.from(publicKey), counter],
      );
      if (!saved.rowCount) return cannotRegister();
      await audit(db, 'passkey.registered', viewer.account.id, undefined, viewer.installationId);
      return { outcome: 'registered' };
    });
    if (result instanceof Problem) throw result;
    return result;
  }

  async loginOptions(body: unknown, ip: string) {
    const { installation } = z.strictObject({ installation: phone }).parse(body);
    await this.auth.limitPasskeyOptions(installation.id, ip);
    const options = await generateAuthenticationOptions({ rpID: this.settings.rpID, timeout: 120000, userVerification: 'required' });
    const challengeId = id();
    await this.pool.query(
      `INSERT INTO passkey_challenges(id,purpose,challenge,installation_id,installation)
       VALUES ($1,'login',$2,$3,$4)`, [challengeId, options.challenge, installation.id, installation],
    );
    return { challengeId, options };
  }

  async loginVerify(body: unknown) {
    const { challengeId, response, installation, proof } = z.strictObject({
      challengeId: opaque, response: assertion, installation: phone, proof: phoneProof,
    }).parse(body);
    await prove(this.pool, 'passkey', challengeId, installation, proof);
    // Spend the one-use WebAuthn challenge before verification, including failed attempts.
    const request = (await this.pool.query<{ challenge: string; installation: unknown }>(
      `DELETE FROM passkey_challenges WHERE id=$1 AND purpose='login' AND installation_id=$2
       AND expires_at>clock_timestamp() RETURNING challenge,installation`, [challengeId, installation.id],
    )).rows[0];
    if (!request || response.rawId !== response.id || JSON.stringify(phone.parse(request.installation)) !== JSON.stringify(installation))
      throw denied();
    return transact(this.pool, async (db) => {
      const owner = (await db.query<{ account_id: string }>(
        'SELECT account_id FROM account_passkeys WHERE credential_id=$1 AND revoked_at IS NULL', [response.id],
      )).rows[0];
      if (!owner) throw denied();
      // Password recovery also takes this account lock before revoking sessions and passkeys.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [owner.account_id]);
      const key = (await db.query<Account & StoredCredential>(
        `SELECT ${accountFields('a.')},k.public_key,k.sign_count
         FROM account_passkeys k JOIN accounts a ON a.id=k.account_id
         WHERE k.credential_id=$1 AND k.account_id=$2 AND k.revoked_at IS NULL FOR UPDATE OF k`,
        [response.id, owner.account_id],
      )).rows[0];
      if (!key) throw denied();
      const counter = await this.verifiedCounter(response, request.challenge, key.id, key);
      if (counter === undefined) throw denied();
      await db.query('UPDATE account_passkeys SET sign_count=$2 WHERE credential_id=$1',
        [response.id, counter]);
      const { public_key: _publicKey, sign_count: _signCount, ...account } = key;
      return this.auth.finishPasskeyLogin(db, account, installation);
    });
  }

  async reauthOptions(authorization: string | undefined, body: unknown, ip: string) {
    z.strictObject({}).parse(body);
    const session = await reauthenticationSession(this.pool, authorization);
    await this.auth.limitPasskeyOptions(session.installationId, ip, 'reauth');
    return transact(this.pool, async db => {
      const viewer = await authenticate(db, authorization);
      const { rows } = await db.query<{ credential_id: string }>(
        'SELECT credential_id FROM account_passkeys WHERE account_id=$1 AND revoked_at IS NULL', [viewer.account.id]);
      if (!rows.length) throw new Problem(403, 'reauth-passkey-unavailable', 'This account does not have a passkey.');
      const options = await generateAuthenticationOptions({
        rpID: this.settings.rpID, timeout: 120000, userVerification: 'required',
        allowCredentials: rows.map(row => ({ id: row.credential_id })),
      });
      const challengeId = id();
      await db.query('DELETE FROM passkey_reauth_challenges WHERE session_id=$1', [viewer.sessionId]);
      await db.query(
        'INSERT INTO passkey_reauth_challenges(id,session_id,challenge) VALUES ($1,$2,$3)',
        [challengeId, viewer.sessionId, options.challenge],
      );
      return { challengeId, options };
    });
  }

  async reauthVerify(authorization: string | undefined, body: unknown) {
    const { challengeId, response, installation, proof } = z.strictObject({
      challengeId: opaque, response: assertion, installation: phone, proof: phoneProof,
    }).parse(body);
    const session = await reauthenticationSession(this.pool, authorization);
    if (installation.id !== session.installationId) throw cannotReauthenticate();
    await prove(this.pool, 'passkey', challengeId, installation, proof);
    const result = await transact(this.pool, async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [session.accountId]);
      const viewer = await authenticate(db, authorization);
      if (viewer.sessionId !== session.sessionId || viewer.account.id !== session.accountId ||
          viewer.installationId !== installation.id || !(await knownPhone(db, viewer.account.id, installation))) {
        return cannotReauthenticate();
      }
      const challenge = (await db.query<{ challenge: string }>(
        `DELETE FROM passkey_reauth_challenges WHERE id=$1 AND session_id=$2
         AND expires_at>clock_timestamp() RETURNING challenge`,
        [challengeId, viewer.sessionId],
      )).rows[0]?.challenge;
      if (!challenge) return cannotReauthenticate();
      const key = (await db.query<StoredCredential>(
        `SELECT public_key,sign_count FROM account_passkeys WHERE credential_id=$1
         AND account_id=$2 AND revoked_at IS NULL FOR UPDATE`, [response.id, viewer.account.id],
      )).rows[0];
      const counter = key && await this.verifiedCounter(response, challenge, viewer.account.id, key);
      if (counter === undefined) return cannotReauthenticate();
      await db.query('UPDATE account_passkeys SET sign_count=$2 WHERE credential_id=$1', [response.id, counter]);
      return recordReauthentication(db, viewer);
    });
    if (result instanceof Problem) throw result;
    return result;
  }
}
