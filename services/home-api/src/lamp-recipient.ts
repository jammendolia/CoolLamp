import { ECDH } from 'node:crypto';
import { z } from 'zod';
import { opaque } from './model.js';

export const encoded = (min: number, max: number) =>
  z
    .string()
    .max(4096)
    .regex(/^[A-Za-z0-9_-]+$/)
    .refine((value) => {
      const bytes = Buffer.from(value, 'base64url');
      return bytes.length >= min && bytes.length <= max && bytes.toString('base64url') === value;
    });

export const point = encoded(65, 65).refine((value) => {
  try {
    const bytes = Buffer.from(value, 'base64url');
    return bytes[0] === 4 && Buffer.from(ECDH.convertKey(bytes, 'prime256v1')).equals(bytes);
  } catch {
    return false;
  }
});

export const lampRecipientShape = z.strictObject({
  installationId: opaque,
  keyId: opaque,
  keyGeneration: z.literal(1),
  publicKey: point,
});
