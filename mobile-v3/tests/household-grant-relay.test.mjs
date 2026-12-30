import assert from 'node:assert/strict';
import test from 'node:test';
import { webcrypto } from 'node:crypto';
import { once } from 'node:events';
import { HouseholdDevelopmentService } from '../dev-service/home-service.mjs';
import { createHouseholdServer } from '../dev-service/server.mjs';
import { DirectHouseholdGrantAdapter } from '../src/direct-household-adapter.js';
import { HouseholdServiceClient } from '../src/household-service.js';
import { SharedLampAccess } from '../src/shared-lamp-access.js';
import { canonicalEnvelopeBinding, householdEnvelopeAlgorithm, NativeHouseholdEnvelopeCrypto, validateSealedEnvelope } from '../src/household-envelope.js';

const installation = suffix => ({ id: '5'.repeat(31) + suffix, credentialKeyId: '6'.repeat(31) + suffix,
  credentialGeneration: 1, publicKeyThumbprint: suffix.repeat(64), displayName: suffix === '1' ? "Morgan's iPhone" : "Riley's iPhone" });
const encoded = value => Buffer.from(value).toString('base64url');
const publicPoint = encoded(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 2)]));
const ephemeralPoint = encoded(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 3)]));
const recipient = installationId => ({ installationId, keyId: '7'.repeat(32), keyGeneration: 1, publicKey: publicPoint });
const sessions = () => { let saved = ''; return { read: async () => saved, write: async value => { saved = value; } }; };
const bytes = value => Uint8Array.from(Buffer.from(value, 'base64url'));

test('the specified P-256 envelope round trips and binds every delivery field as AES-GCM AAD', async () => {
  const subtle = webcrypto.subtle, encoder = new TextEncoder(), decoder = new TextDecoder();
  const recipientKeys = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const target = { installationId: '5'.repeat(31) + '2', keyId: '7'.repeat(32), keyGeneration: 1,
    publicKey: encoded(await subtle.exportKey('raw', recipientKeys.publicKey)) };
  const binding = { version: 1, homeId: '1'.repeat(32), deliveryId: '2'.repeat(32), invitationId: '3'.repeat(32),
    deviceId: 'a10000000001', installationId: target.installationId, phone: '4444444444444444', keyId: target.keyId,
    lampRequestId: '8888888888888888', keyGeneration: 1, expiresAt: '2026-12-23T18:00:00.000Z' };
  const key = async (secret, aad) => subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: await subtle.digest('SHA-256', encoder.encode(aad)),
    info: encoder.encode('CoolLamp household grant envelope v1') }, await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']),
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const sealHouseholdInvitation = async ({ recipient: destination, binding: aad, grant }) => {
    const ephemeral = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const publicKey = await subtle.importKey('raw', bytes(destination.publicKey), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const secret = await subtle.deriveBits({ name: 'ECDH', public: publicKey }, ephemeral.privateKey, 256);
    const nonce = Uint8Array.from({ length: 12 }, (_, index) => index + 1);
    const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: encoder.encode(aad), tagLength: 128 }, await key(secret, aad), encoder.encode(grant));
    return { version: 1, algorithm: householdEnvelopeAlgorithm, keyId: destination.keyId, keyGeneration: destination.keyGeneration,
      nonce: encoded(nonce), ephemeralPublicKey: encoded(await subtle.exportKey('raw', ephemeral.publicKey)), ciphertext: encoded(ciphertext) };
  };
  const openHouseholdInvitation = async ({ envelope, binding: aad }) => {
    const publicKey = await subtle.importKey('raw', bytes(envelope.ephemeralPublicKey), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const secret = await subtle.deriveBits({ name: 'ECDH', public: publicKey }, recipientKeys.privateKey, 256);
    const plaintext = await subtle.decrypt({ name: 'AES-GCM', iv: bytes(envelope.nonce), additionalData: encoder.encode(aad), tagLength: 128 },
      await key(secret, aad), bytes(envelope.ciphertext));
    return { grant: decoder.decode(plaintext) };
  };
  const owner = new NativeHouseholdEnvelopeCrypto({ isNative: true, native: { sealHouseholdInvitation } });
  const invited = new NativeHouseholdEnvelopeCrypto({ isNative: true,
    native: { homeHouseholdEnvelopeIdentity: async () => target, openHouseholdInvitation } });
  const grant = { version: 1, secret: 'never-send-this-to-the-service' }, envelope = await owner.seal(target, binding, grant);
  assert.deepEqual(await invited.open(binding, envelope), grant);
  await assert.rejects(invited.open({ ...binding, expiresAt: '2026-12-22T18:00:00.000Z' }, envelope));
});

test('Home service relays only an installation-bound opaque lamp grant', async t => {
  const service = new HouseholdDevelopmentService({ exposeDevelopmentCodes: true }), server = createHouseholdServer(service).listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const morgan = new HouseholdServiceClient({ baseUrl, identity: { ensure: async () => installation('1') }, sessions: sessions() });
  const riley = new HouseholdServiceClient({ baseUrl, identity: { ensure: async () => installation('2') }, sessions: sessions() });

  const morganRegistration = await morgan.beginRegistration({ email: 'morgan@example.com', displayName: 'Morgan', password: 'a useful long passphrase' });
  await morgan.verifyRegistration(morganRegistration.challengeId, morganRegistration.developmentCode);
  await morgan.createHome('Primary home');
  await morgan.migrateExisting({ devices: [{ id: 'a10000000001', name: 'Edison', room: 'Office', kind: 'lamp', online: true }] });
  const invitation = await morgan.invite('riley@example.com', 'Riley');
  const rileyRegistration = await riley.beginRegistration({ email: 'riley@example.com', displayName: 'Riley', password: 'another useful passphrase' });
  await riley.verifyRegistration(rileyRegistration.challengeId, rileyRegistration.developmentCode);
  await riley.registerEnvelopeRecipient(recipient(installation('2').id));
  const accepted = await riley.accept(invitation.id);
  assert.equal(accepted.targetPropagation[0].outcome, 'awaiting-owner');

  const [work] = await morgan.grantDeliveryWork();
  assert.equal(work.binding.installationId, installation('2').id);
  assert.equal(work.recipient.publicKey, publicPoint);
  const secret = '1234567890abcdef1234567890abcdef';
  const grant = { version: 1, deviceId: work.binding.deviceId, targetMac: '0100000000a1', phone: work.binding.phone,
    secret, epoch: 1, bootSession: '1234567890abcdef', requestId: work.binding.lampRequestId, expiresAtUptimeMs: 60000 };
  const envelope = { version: 1, algorithm: householdEnvelopeAlgorithm, keyId: work.binding.keyId, keyGeneration: 1,
    nonce: 'AQIDBAUGBwgJCgsM', ephemeralPublicKey: ephemeralPoint, ciphertext: 'opaque_ciphertext_only_1' };
  let sealedAad = '';
  const ownerAdapter = new DirectHouseholdGrantAdapter({ service: morgan,
    lampAdmin: { readStatus: async request => { assert.deepEqual(request, { deviceId: work.binding.deviceId });
      return { authenticated: true, confidential: true, value: { deviceId: work.binding.deviceId, revision: 7 } }; },
    createInvitation: async request => {
      assert.deepEqual(request, { deviceId: work.binding.deviceId, phone: work.binding.phone,
        requestId: work.binding.lampRequestId, expectedRevision: 7 });
      return { authenticated: true, confidential: true, grant };
    } },
    envelopeCrypto: { seal: async (actualRecipient, binding, actualGrant) => {
      assert.deepEqual(actualRecipient, work.recipient); assert.deepEqual(actualGrant, grant);
      sealedAad = canonicalEnvelopeBinding(binding); return envelope;
    } }
  });
  assert.equal((await ownerAdapter.provision(work)).outcome, 'stored');
  assert.equal(sealedAad, canonicalEnvelopeBinding(work.binding));
  assert.equal(JSON.stringify(service.snapshot()).includes(secret), false, 'the relay database must never contain the lamp secret');

  assert.deepEqual(await morgan.grantEnvelopes(), [], 'the owner installation cannot download Riley’s ciphertext');
  const [waiting] = await riley.grantEnvelopes();
  assert.deepEqual(validateSealedEnvelope(waiting.envelope, waiting.binding), envelope);
  let imported = null;
  const recipientAdapter = new DirectHouseholdGrantAdapter({ service: riley,
    envelopeCrypto: { open: async (binding, sealed) => { assert.deepEqual(binding, waiting.binding); assert.deepEqual(sealed, envelope); return grant; } },
    vault: { importAuthenticated: async exchange => { imported = await exchange.receiveAuthenticatedInvitation(); } },
    householdClient: async ({ deviceId, phone }) => {
      assert.equal(deviceId, grant.deviceId); assert.equal(phone, grant.phone);
      return { adopt: async () => ({ verified: true, deviceId, bootSession: 'fedcba0987654321', requestId: '1111222233334444' }) };
    }
  });
  assert.equal((await recipientAdapter.install(waiting)).outcome, 'verified');
  assert.equal(imported.authenticated, true); assert.equal(imported.confidential, true); assert.deepEqual(imported.grant, grant);
  assert.equal(service.snapshot().grantDeliveries[work.binding.deliveryId].state, 'delivered');
  assert.equal(service.snapshot().grantDeliveries[work.binding.deliveryId].envelope, null, 'delivered ciphertext is not retained');
});

test('a durable invitation verifies preauthorized access with a fresh read and no adoption', async () => {
  const target = recipient(installation('2').id);
  const binding = { version: 1, homeId: '1'.repeat(32), deliveryId: '2'.repeat(32), invitationId: '3'.repeat(32),
    deviceId: 'a10000000001', installationId: target.installationId, phone: '4444444444444444', keyId: target.keyId,
    lampRequestId: '8888888888888888', keyGeneration: 1, expiresAt: null };
  const envelope = { version: 1, algorithm: householdEnvelopeAlgorithm, keyId: target.keyId, keyGeneration: 1,
    nonce: 'AQIDBAUGBwgJCgsM', ephemeralPublicKey: ephemeralPoint, ciphertext: 'opaque_ciphertext_only_1' };
  const grant = { version: 1, deviceId: binding.deviceId, targetMac: '0100000000a1', phone: binding.phone,
    secret: '1234567890abcdef1234567890abcdef', epoch: 1, bootSession: '1234567890abcdef',
    requestId: binding.lampRequestId, expiresAtUptimeMs: 0, preauthorized: true };
  const confirmed = [];
  const adapter = new DirectHouseholdGrantAdapter({
    service: { confirmGrantDelivery: (...args) => confirmed.push(args) },
    envelopeCrypto: { open: async () => grant },
    vault: { importAuthenticated: async exchange => (await exchange.receiveAuthenticatedInvitation()).grant },
    householdClient: async () => ({
      adopt: async () => assert.fail('A durable invitation must never replay adoption'),
      control: async (endpoint, method) => {
        assert.deepEqual([endpoint, method], [45, 1]);
        return { verified: true, deviceId: binding.deviceId, bootSession: 'fedcba0987654321', requestId: '1111222233334444' };
      },
    }),
  });
  await adapter.install({ binding, envelope });
  assert.deepEqual(confirmed, [[binding.deliveryId, { outcome: 'verified', lampBootSession: 'fedcba0987654321',
    responseRequestId: '1111222233334444' }]]);
  grant.preauthorized = false;
  await assert.rejects(adapter.install({ binding, envelope }), /does not match this delivery/);
  assert.equal(confirmed.length, 1);
});

test('automatic Home sharing runs one reachable policy job at a time and leaves old invitations alone', async () => {
  const homeId = '1'.repeat(32);
  const ready = (suffix, deviceId, automatic, state = 'ready') => ({
    binding: { deliveryId: suffix.repeat(32), deviceId, installationId: installation('2').id }, state, automatic
  });
  const manual = ready('5', 'a10000000001', false);
  const unavailable = ready('6', 'a10000000002', true);
  const first = ready('7', 'a10000000003', true);
  const second = ready('8', 'a10000000004', true, 'remove');
  const client = {
    view: { home: { id: homeId }, viewer: { role: 'owner', installationId: installation('1').id } },
    token: 'owner-session',
    subscribe: () => () => {},
    lampWork: async () => ({ deliveries: [manual, unavailable, first, second] })
  };
  let now = 1000;
  const sharing = new SharedLampAccess({ client, now: () => now,
    setup: { canAdministerHousehold: id => id !== unavailable.binding.deviceId } });
  const processed = [];
  sharing.administer = async (deviceId, installationId, job, guard) => {
    guard();
    assert.equal(deviceId, job.binding.deviceId);
    assert.equal(installationId, job.binding.installationId);
    processed.push(job);
  };
  await sharing.processAutomatic();
  assert.deepEqual(processed, [first]);
  await sharing.processAutomatic();
  assert.deepEqual(processed, [first, second]);
  await sharing.processAutomatic();
  assert.deepEqual(processed, [first, second]);
  now += 60000;
  await sharing.processAutomatic();
  assert.deepEqual(processed, [first, second, first]);
});

test('the relay rejects plaintext and cross-installation envelope substitutions', () => {
  const service = new HouseholdDevelopmentService();
  const morgan = service.signIn({ email: 'morgan@example.com', displayName: 'Morgan', installation: installation('1') });
  const homeId = service.sessionView(morgan.sessionToken).homes[0].id;
  service.migrateExistingHome(morgan.sessionToken, homeId, { devices: [{ id: 'a10000000001', name: 'Edison', kind: 'lamp', online: true }] });
  const invitation = service.invite(morgan.sessionToken, homeId, { recipientEmail: 'riley@example.com', recipientName: 'Riley' });
  const riley = service.signIn({ email: 'riley@example.com', displayName: 'Riley', installation: installation('2') });
  service.registerEnvelopeRecipient(riley.sessionToken, recipient(installation('2').id));
  service.acceptInvitation(riley.sessionToken, invitation.id);
  const [work] = service.grantDeliveryWork(morgan.sessionToken, homeId).deliveries;
  assert.throws(() => service.uploadGrantEnvelope(morgan.sessionToken, homeId, work.binding.deliveryId, {
    binding: work.binding, envelope: { ...work, secret: 'do-not-store' }
  }), error => error.code === 'invalid-grant-envelope');
  assert.throws(() => service.uploadGrantEnvelope(morgan.sessionToken, homeId, work.binding.deliveryId, {
    binding: { ...work.binding, installationId: installation('1').id }, envelope: {}
  }), error => error.code === 'delivery-binding-changed');
});

test('expired and revoked deliveries discard ciphertext', () => {
  const clock = { value: Date.parse('2026-12-16T18:00:00.000Z') };
  const prepare = service => {
    const morgan = service.signIn({ email: 'morgan@example.com', displayName: 'Morgan', installation: installation('1') });
    const homeId = service.sessionView(morgan.sessionToken).homes[0].id;
    service.migrateExistingHome(morgan.sessionToken, homeId, { devices: [{ id: 'a10000000001', name: 'Edison', kind: 'lamp', online: true }] });
    const invitation = service.invite(morgan.sessionToken, homeId, { recipientEmail: 'riley@example.com', recipientName: 'Riley' });
    const riley = service.signIn({ email: 'riley@example.com', displayName: 'Riley', installation: installation('2') });
    service.registerEnvelopeRecipient(riley.sessionToken, recipient(installation('2').id));
    service.acceptInvitation(riley.sessionToken, invitation.id);
    return { morgan, riley, homeId, work: service.grantDeliveryWork(morgan.sessionToken, homeId).deliveries[0] };
  };
  const sealed = work => ({ version: 1, algorithm: householdEnvelopeAlgorithm, keyId: work.binding.keyId, keyGeneration: 1,
    nonce: 'AQIDBAUGBwgJCgsM', ephemeralPublicKey: ephemeralPoint, ciphertext: 'opaque_ciphertext_only_1' });

  const expiredService = new HouseholdDevelopmentService({ now: () => clock.value });
  const expired = prepare(expiredService); clock.value += 8 * 86400000;
  assert.throws(() => expiredService.uploadGrantEnvelope(expired.morgan.sessionToken, expired.homeId, expired.work.binding.deliveryId,
    { binding: expired.work.binding, envelope: sealed(expired.work) }), error => error.code === 'delivery-expired');
  assert.equal(expiredService.snapshot().grantDeliveries[expired.work.binding.deliveryId].envelope, null);

  clock.value = Date.parse('2026-12-16T18:00:00.000Z');
  const revokedService = new HouseholdDevelopmentService({ now: () => clock.value });
  const revoked = prepare(revokedService);
  revokedService.uploadGrantEnvelope(revoked.morgan.sessionToken, revoked.homeId, revoked.work.binding.deliveryId,
    { binding: revoked.work.binding, envelope: sealed(revoked.work) });
  revokedService.revokeInstallation(revoked.morgan.sessionToken, revoked.homeId, installation('2').id);
  const record = revokedService.snapshot().grantDeliveries[revoked.work.binding.deliveryId];
  assert.equal(record.state, 'revoked'); assert.equal(record.envelope, null);
});
