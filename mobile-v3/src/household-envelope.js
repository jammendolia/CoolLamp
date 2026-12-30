const HEX_32 = /^(?!0{32}$)[a-f0-9]{32}$/;
const DEVICE_ID = /^(?!0{12}$)[a-f0-9]{12}$/;
const PHONE_ID = /^(?!0{16}$)[a-f0-9]{16}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const ALGORITHM = 'P256-HKDF-SHA256-A256GCM';

const fail = message => { throw Error(message); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, fields) => {
  if (!plain(value) || Object.keys(value).sort().join('|') !== [...fields].sort().join('|')) fail('Invalid household grant envelope.');
};
const decoded = value => {
  if (typeof value !== 'string' || !value.length || !BASE64URL.test(value)) return null;
  try {
    const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
    return Uint8Array.from(raw, character => character.charCodeAt(0));
  } catch { return null; }
};
const point = value => { const raw = decoded(value); return raw?.length === 65 && raw[0] === 4; };

export function validateEnvelopeRecipient(value) {
  exact(value, ['installationId', 'keyId', 'keyGeneration', 'publicKey']);
  if (!HEX_32.test(value.installationId) || !HEX_32.test(value.keyId) || value.keyGeneration !== 1 || !point(value.publicKey)) {
    fail('Invalid household envelope recipient.');
  }
  return Object.freeze({ ...value });
}

export function validateEnvelopeBinding(value) {
  exact(value, ['version', 'homeId', 'deliveryId', 'invitationId', 'deviceId', 'installationId', 'phone', 'lampRequestId', 'keyId', 'keyGeneration', 'expiresAt']);
  if (value.version !== 1 || !HEX_32.test(value.homeId) || !HEX_32.test(value.deliveryId) || !HEX_32.test(value.invitationId) ||
      !DEVICE_ID.test(value.deviceId) || !HEX_32.test(value.installationId) || !PHONE_ID.test(value.phone) || !PHONE_ID.test(value.lampRequestId) ||
      !HEX_32.test(value.keyId) || value.keyGeneration !== 1 ||
      (value.expiresAt !== null && (typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt))))) {
    fail('Invalid household envelope binding.');
  }
  return Object.freeze({ ...value });
}

export function validateSealedEnvelope(value, binding) {
  exact(value, ['version', 'algorithm', 'keyId', 'keyGeneration', 'nonce', 'ephemeralPublicKey', 'ciphertext']);
  const expected = validateEnvelopeBinding(binding);
  if (value.version !== 1 || value.algorithm !== ALGORITHM || value.keyId !== expected.keyId ||
      value.keyGeneration !== expected.keyGeneration || decoded(value.nonce)?.length !== 12 || !point(value.ephemeralPublicKey) ||
      !decoded(value.ciphertext) || decoded(value.ciphertext).length < 17 || decoded(value.ciphertext).length > 3072) fail('Invalid household grant envelope.');
  return Object.freeze({ ...value });
}

export function canonicalEnvelopeBinding(value) {
  const binding = validateEnvelopeBinding(value);
  return JSON.stringify({ version: binding.version, homeId: binding.homeId, deliveryId: binding.deliveryId,
    invitationId: binding.invitationId, deviceId: binding.deviceId, installationId: binding.installationId,
    phone: binding.phone, lampRequestId: binding.lampRequestId, keyId: binding.keyId,
    keyGeneration: binding.keyGeneration, expiresAt: binding.expiresAt });
}

export class NativeHouseholdEnvelopeCrypto {
  constructor({ native, isNative = false } = {}) { Object.assign(this, { native, isNative }); }

  async recipient() {
    if (!this.isNative || typeof this.native?.homeHouseholdEnvelopeIdentity !== 'function') {
      fail('Open CoolLamp on a supported phone to receive shared lamp access.');
    }
    return validateEnvelopeRecipient(await this.native.homeHouseholdEnvelopeIdentity());
  }

  async seal(recipient, binding, grant) {
    const target = validateEnvelopeRecipient(recipient), aad = canonicalEnvelopeBinding(binding);
    if (target.installationId !== binding.installationId || target.keyId !== binding.keyId || target.keyGeneration !== binding.keyGeneration) {
      fail('The household invitation recipient changed.');
    }
    if (!this.isNative || typeof this.native?.sealHouseholdInvitation !== 'function') fail('This phone cannot protect a household invitation.');
    const envelope = await this.native.sealHouseholdInvitation({ recipient: target, binding: aad, grant: JSON.stringify(grant) });
    return validateSealedEnvelope(envelope, binding);
  }

  async open(binding, envelope) {
    const expected = validateEnvelopeBinding(binding), sealed = validateSealedEnvelope(envelope, expected);
    if (!this.isNative || typeof this.native?.openHouseholdInvitation !== 'function') {
      fail('Open CoolLamp on the invited phone to receive shared lamp access.');
    }
    const own = await this.recipient();
    if (own.installationId !== expected.installationId || own.keyId !== expected.keyId || own.keyGeneration !== expected.keyGeneration) {
      fail('This household invitation belongs to another app installation.');
    }
    const result = await this.native.openHouseholdInvitation({ envelope: sealed, binding: canonicalEnvelopeBinding(expected) });
    if (!plain(result) || typeof result.grant !== 'string') fail('The household invitation could not be opened.');
    try { return JSON.parse(result.grant); } catch { return fail('The household invitation could not be opened.'); }
  }
}

export const householdEnvelopeAlgorithm = ALGORITHM;
