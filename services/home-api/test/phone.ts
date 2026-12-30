import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { digest, id, type Phone } from '../src/model.js';

const keys = new Map<string, KeyObject>();
export function device() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
  const publicKeyThumbprint = digest(spki).toString('hex');
  keys.set(publicKeyThumbprint, pair.privateKey);
  return {
    id: id(),
    credentialKeyId: id(),
    publicKeyThumbprint,
    credentialGeneration: 1 as const,
    displayName: 'Test phone',
  };
}
export function signPhone(installation: Phone, nonce: string) {
  const key = keys.get(installation.publicKeyThumbprint)!;
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
  const signature = sign('sha256', Buffer.from('coollamp.us:phone:v1:' + nonce), key).toString('base64');
  return { publicKey, signature };
}
