import { validateHouseholdGrant } from '../../mobile/src/household.js';
import { validateEnvelopeBinding, validateEnvelopeRecipient, validateSealedEnvelope } from './household-envelope.js';

const same = (value, expected) => {
  if (value !== expected) throw Error('The lamp invitation does not match this delivery.');
};

export class DirectHouseholdGrantAdapter {
  constructor({ service, envelopeCrypto, lampAdmin, vault, householdClient } = {}) {
    Object.assign(this, { service, envelopeCrypto, lampAdmin, vault, householdClient });
  }

  async provision(delivery) {
    const binding = validateEnvelopeBinding(delivery?.binding), recipient = validateEnvelopeRecipient(delivery?.recipient);
    const durable = binding.expiresAt === null;
    if (typeof this.lampAdmin?.readStatus !== 'function' || typeof this.lampAdmin?.createInvitation !== 'function') throw Error('Protected Bluetooth lamp administration is required.');
    const status = await this.lampAdmin.readStatus({ deviceId: binding.deviceId });
    if (status?.authenticated !== true || status?.confidential !== true || status.value?.deviceId !== binding.deviceId ||
        !Number.isInteger(status.value?.revision) || status.value.revision < 1) throw Error('The lamp household status was not verified.');
    const received = await this.lampAdmin.createInvitation({ deviceId: binding.deviceId, phone: binding.phone,
      requestId: binding.lampRequestId, expectedRevision: status.value.revision, ...(durable ? { durable: true } : {}) });
    if (received?.authenticated !== true || received?.confidential !== true) throw Error('The lamp invitation channel is not protected.');
    const grant = validateHouseholdGrant(received.grant);
    same(received.grant?.preauthorized === true, durable);
    if (durable) same(grant.expiresAtUptimeMs, 0);
    same(grant.deviceId, binding.deviceId); same(grant.phone, binding.phone); same(grant.requestId, binding.lampRequestId);
    const envelope = validateSealedEnvelope(await this.envelopeCrypto.seal(recipient, binding,
      durable ? { ...grant, preauthorized: true } : grant), binding);
    return this.service.uploadGrantEnvelope(binding.deliveryId, { binding, envelope });
  }

  async install(delivery) {
    const binding = validateEnvelopeBinding(delivery?.binding), envelope = validateSealedEnvelope(delivery?.envelope, binding);
    const durable = binding.expiresAt === null;
    const opened = await this.envelopeCrypto.open(binding, envelope);
    const grant = validateHouseholdGrant(opened);
    same(opened?.preauthorized === true, durable);
    if (durable) same(grant.expiresAtUptimeMs, 0);
    same(grant.deviceId, binding.deviceId); same(grant.phone, binding.phone); same(grant.requestId, binding.lampRequestId);
    await this.vault.importAuthenticated({ receiveAuthenticatedInvitation: async () => ({ authenticated: true, confidential: true, grant }) });
    const client = await this.householdClient({ deviceId: grant.deviceId, phone: grant.phone });
    // An owner preauthorized this credential when sending the offer. The
    // recipient verifies it in place without attempting another enrollment.
    const readback = durable ? await client.control(45, 1) : await client.adopt();
    if (readback?.verified !== true || readback.deviceId !== grant.deviceId) throw Error('The lamp did not return verified household state.');
    return this.service.confirmGrantDelivery(binding.deliveryId, { outcome: 'verified', lampBootSession: readback.bootSession,
      responseRequestId: readback.requestId });
  }
}
