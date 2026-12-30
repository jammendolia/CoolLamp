import { createPublicKey, verify } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { digest, email, id, opaque, phone, Problem, type Phone } from './model.js';

const purpose = z.enum(['login', 'registration', 'enrollment', 'provider', 'passkey', 'email-verification', 'reauth-password']);
const scope = z.strictObject({ purpose, subject: z.string().min(1).max(254), installation: phone });
export const phoneProof = z.strictObject({
  nonce: opaque,
  publicKey: z.string().length(124),
  signature: z.string().min(8).max(100),
});

function binding(input: z.infer<typeof scope>) {
  const s = input.purpose === 'login' ? email.parse(input.subject) : input.subject;
  const p = input.installation;
  return digest(
    JSON.stringify([
      input.purpose,
      s,
      p.id,
      p.credentialKeyId,
      p.credentialGeneration,
      p.publicKeyThumbprint,
      p.displayName,
    ]),
  );
}

export async function challenge(pool: Pool, body: unknown) {
  const input = scope.parse(body);
  const nonce = id();
  await pool.query('INSERT INTO phone_challenges(nonce,binding) VALUES ($1,$2)', [nonce, binding(input)]);
  return { nonce };
}

export async function prove(
  pool: Pool,
  use: z.infer<typeof purpose>,
  subject: string,
  installation: Phone,
  value: z.infer<typeof phoneProof>,
) {
  const denied = new Problem(403, 'phone-proof-invalid', 'Verify this phone again.');
  // Consume separately, including on rejected signatures or later transaction rollback.
  const consumed = await pool.query(
    'DELETE FROM phone_challenges WHERE nonce=$1 AND binding=$2 AND expires_at>clock_timestamp()',
    [value.nonce, binding({ purpose: use, subject, installation })],
  );
  if (!consumed.rowCount) throw denied;
  try {
    const der = Buffer.from(value.publicKey, 'base64');
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (
      key.asymmetricKeyType !== 'ec' ||
      key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
      !key.export({ format: 'der', type: 'spki' }).equals(der) ||
      digest(der).toString('hex') !== installation.publicKeyThumbprint ||
      !verify(
        'sha256',
        Buffer.from('coollamp.us:phone:v1:' + value.nonce),
        key,
        Buffer.from(value.signature, 'base64'),
      )
    )
      throw denied;
  } catch {
    throw denied;
  }
}
