import { HouseholdClient, HouseholdVault } from '../../mobile/src/household.js';
import { LampExperienceSession, revisionSnapshot } from '../../mobile/src/experience-contracts.js';
import { effectAvailable } from '../../mobile/src/catalog.js';
import { lightWithGroup, readEffectCatalog } from './device-inventory.js';
import { discoveryAddresses } from './home-directory.js';
import { DirectHouseholdGrantAdapter } from './direct-household-adapter.js';
import { NativeHouseholdEnvelopeCrypto, validateEnvelopeBinding, validateSealedEnvelope } from './household-envelope.js';
import { scopeFence } from './lamp-migration.js';

const phoneId = /^(?!0{16}$)[a-f0-9]{16}$/;
const day = 24 * 60 * 60 * 1000;
const changed = () => Error('Lamp access changed. Refresh People & access.');
const pending = () => Error('Open People & access to finish sharing this lamp.');
const ambiguous = () =>
  Object.assign(Error('The lamp may have changed. Read its state before trying again.'), { uncertain: true });
const paths = new Map([
  ['/api/descriptor', 40],
  ['/api/revision', 45],
  ['/api/state/patch', 42],
  ['/api/receipt', 44],
]);

export async function memberOperation({ lamp, device, operation, value, guard }) {
  const call = async (endpoint, method = 1, fields) => {
    guard();
    const reply = await lamp.control(endpoint, method, fields);
    guard();
    if (!reply.verified || reply.deviceId !== device.id) throw changed();
    return reply.data;
  };
  const snapshot = async () => {
    const state = revisionSnapshot(await call(45), device.id);
    return lightWithGroup(state, state.syncRole === 0 ? null : JSON.parse(await call(2)));
  };
  const result = (state) => ({
    device: { ...device, accessSource: 'household', setupComplete: true },
    route: 'household',
    state,
  });
  if (operation === 'read') return result(await snapshot());
  if (operation === 'effects') return readEffectCatalog(await call(26));
  let patch;
  if (operation === 'setPower' && typeof value === 'boolean') patch = { power: Number(value) };
  if (Number.isInteger(value) && value >= 1 && value <= 255) {
    if (operation === 'setBrightness') patch = { brightness: value };
    if (operation === 'selectEffect' && effectAvailable(readEffectCatalog(await call(26)), value))
      patch = { mode: value };
  }
  if (!patch) throw Error('This shared lamp control is unavailable.');
  let submitted = false;
  const session = new LampExperienceSession(
    {
      request: async (path, fields) => {
        if (!paths.has(path)) throw changed();
        if (path === '/api/revision') {
          const state = await snapshot();
          if (state.group.role !== 0) throw Error('Ask the owner to manage grouped lamps.');
          return state;
        }
        if (path === '/api/state/patch') submitted = true;
        return call(paths.get(path), fields === undefined ? 1 : 2, fields);
      },
    },
    device.id,
  );
  await session.negotiate();
  try {
    const receipt = await session.change(patch);
    if (receipt.outcome === 'rejected') {
      submitted = false;
      throw Error('The lamp rejected this change.');
    }
    if (receipt.outcome !== 'executed') throw ambiguous();
    const after = await snapshot();
    if (!Object.entries(patch).every(([key, wanted]) => Number(after[key]) === wanted)) throw ambiguous();
    return result(after);
  } catch (error) {
    if (submitted) throw ambiguous();
    throw error;
  }
}

export class SharedLampAccess {
  constructor({ client, setup, native, credential, http, envelopeCrypto, now = Date.now }) {
    Object.assign(this, { client, setup, native, credential, http, now });
    this.crypto = envelopeCrypto ?? new NativeHouseholdEnvelopeCrypto({ native, isNative: true });
    this.tail = Promise.resolve();
    this.adminTail = Promise.resolve();
    this.needsRead = new Set();
    this.vaults = new Map();
    this.routes = new Map();
    this.automaticAttempts = new Map();
  }

  // The display-only Home cache never carries a credential or grant reference.
  // The offline lease is session-bound. Online Home readback supersedes it.
  async cache(view, token) {
    const scope = this.client.staging ? 'stage' : 'live';
    const id = 'lamp-lease-v1.' + scope;
    if (!token || view?.viewer.role !== 'member') return this.credential({ id, value: '' });
    const issued = this.now();
    const phones = Object.fromEntries(
      view.devices.filter((d) => phoneId.test(d.grantPhone)).map((d) => [d.id, d.grantPhone]),
    );
    const session = await this.sessionTag(token);
    await this.credential({
      id,
      value: JSON.stringify({
        session,
        home: view.home.id,
        installation: view.viewer.installationId,
        issued,
        phones,
      }),
    });
  }

  async sessionTag(token) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async authority(id) {
    const { client } = this;
    const device = client.device(id);
    if (!device || client.view.viewer.role !== 'member' || !client.token) throw changed();
    if (!client.cachedView) {
      if (!phoneId.test(device.grantPhone)) throw pending();
      return { phone: device.grantPhone, until: client.viewCheckedAt + day };
    }
    const saved = await this.credential({ id: 'lamp-lease-v1.' + (client.staging ? 'stage' : 'live') });
    const lease = JSON.parse(saved?.value || 'null');
    if (
      !lease ||
      lease.home !== client.homeId ||
      lease.installation !== client.view.viewer.installationId ||
      lease.session !== (await this.sessionTag(client.token)) ||
      !Number.isSafeInteger(lease.issued) ||
      lease.issued > this.now() ||
      !phoneId.test(lease.phones?.[id])
    )
      throw pending();
    return { phone: lease.phones[id], until: lease.issued + day };
  }

  vault() {
    const { client } = this;
    const prefix = [client.staging ? 's' : 'p', client.homeId, client.view.viewer.installationId, ''].join(
      '.',
    );
    if (!this.vaults.has(prefix))
      this.vaults.set(
        prefix,
        new HouseholdVault({
          isNative: true,
          credential: (id, value) =>
            this.credential({ id: prefix + id, ...(value === undefined ? {} : { value }) }),
        }),
      );
    return this.vaults.get(prefix);
  }

  async connection({ deviceId, phone }, guard) {
    guard();
    const key = [this.client.homeId, deviceId, phone].join('.');
    const previous = this.routes.get(key);
    let address =
      previous?.until > this.now() && previous.view === this.client.view ? previous.address : null;
    if (!address) {
      address = discoveryAddresses(await this.native.discover()).get(deviceId);
      guard();
      if (!address) throw Error('Join the lamp’s Wi-Fi network and check that the lamp is on.');
      if (this.routes.size >= 64) this.routes.clear();
      this.routes.set(key, { address, until: this.now() + 60000, view: this.client.view });
    }
    // Discovery supplies a route only. Every response must pass lamp proof verification.
    return new HouseholdClient({
      deviceId,
      phone,
      address,
      vault: this.vault(),
      http: {
        request: async (options) => {
          guard();
          try {
            return await this.http.request(options);
          } catch (error) {
            this.routes.delete(key);
            throw error;
          }
        },
      },
    });
  }

  run(context) {
    const { client } = this,
      view = client.view,
      token = client.token;
    const { signal, deviceId, operation } = context;
    const execute = async () => {
      let until;
      const guard = () => {
        signal?.throwIfAborted();
        if (view !== client.view || token !== client.token || !client.hasDevice(deviceId)) throw changed();
        if (until !== undefined && (!Number.isFinite(until) || this.now() >= until))
          throw Error('Reconnect to refresh lamp access.');
      };
      guard();
      const authority = await this.authority(deviceId);
      until = authority.until;
      const key = [client.homeId, deviceId, authority.phone].join('.');
      if (this.needsRead.has(key) && !['read', 'effects'].includes(operation)) throw ambiguous();
      const lamp = await this.connection({ deviceId, phone: authority.phone }, guard);
      try {
        const result = await memberOperation({ ...context, lamp, guard, device: client.device(deviceId) });
        if (operation === 'read') this.needsRead.delete(key);
        return result;
      } catch (error) {
        this.routes.delete(key);
        if (error.uncertain && !['read', 'effects'].includes(operation)) this.needsRead.add(key);
        throw error;
      }
    };
    const task = this.tail.then(execute);
    this.tail = task.catch(() => {});
    return task;
  }

  async prepare() {
    const fence = scopeFence(this.client, 'member');
    try {
      const recipient = await this.crypto.recipient();
      fence.guard();
      if (recipient.installationId !== this.client.view.viewer.installationId) throw changed();
      await this.client.registerEnvelopeRecipient(recipient);
      fence.guard();
    } finally {
      fence.close();
    }
  }

  receive(options) {
    if (this.receiving) return this.receiving;
    const task = this.receiveOffers(options).finally(() => {
      if (this.receiving === task) this.receiving = null;
    });
    this.receiving = task;
    return task;
  }

  async receiveOffers({ durableOnly = false, deliveryId } = {}) {
    const service = this.client,
      fence = scopeFence(service, 'member');
    try {
      const jobs = (await service.grantEnvelopes()).filter(({ binding }) =>
        (!durableOnly || binding?.expiresAt === null) && (!deliveryId || binding?.deliveryId === deliveryId));
      fence.guard();
      if (!jobs.length && durableOnly) return false;
      if (!jobs.length)
        throw Error(
          'No invitation is ready. Ask the owner to share a lamp, then check again within two minutes.',
        );
      if (durableOnly && jobs.some(job => !service.hasDevice(job.binding?.deviceId))) {
        await service.refresh(service.homeId);
        fence.guard();
      }
      let confirmed = false;
      for (const job of jobs) {
        const b = validateEnvelopeBinding(job.binding);
        if (
          b.homeId !== service.homeId ||
          !service.hasDevice(b.deviceId) ||
          b.installationId !== service.view.viewer.installationId ||
          (b.expiresAt !== null && Date.parse(b.expiresAt) <= this.now())
        )
          throw changed();
        const adapter = new DirectHouseholdGrantAdapter({
          envelopeCrypto: this.crypto,
          vault: this.vault(),
          householdClient: (target) => this.connection(target, fence.guard),
          service: {
            confirmGrantDelivery: (...args) => {
              fence.guard();
              return service.confirmGrantDelivery(...args);
            },
          },
        });
        try {
          await adapter.install(job);
          fence.guard();
          await service.refresh(b.homeId);
          fence.guard();
          if (service.device(b.deviceId)?.grantPhone !== b.phone) throw changed();
          confirmed = true;
        } catch (error) {
          fence.guard();
          if (deliveryId || !durableOnly) throw error;
          // An offline lamp keeps its queued delivery while other lamps finish.
        }
      }
      return confirmed;
    } finally {
      fence.close();
    }
  }

  async processAutomatic() {
    const { client, setup } = this;
    const fence = scopeFence(client, 'owner');
    try {
      const { deliveries } = await client.lampWork();
      fence.guard();
      const eligible = deliveries.filter(job => job.automatic === true && ['ready', 'remove'].includes(job.state) &&
        setup.canAdministerHousehold?.(job.binding.deviceId));
      const key = job => `${job.binding.deliveryId}.${job.state}`;
      const pending = new Set(eligible.map(key));
      for (const attempt of this.automaticAttempts.keys()) {
        if (!pending.has(attempt)) this.automaticAttempts.delete(attempt);
      }
      const job = eligible.find(item => (this.automaticAttempts.get(key(item)) ?? 0) <= this.now());
      if (!job) return;
      this.automaticAttempts.set(key(job), this.now() + 60000);
      await this.administer(job.binding.deviceId, job.binding.installationId, job, fence.guard);
      return true;
    } finally {
      fence.close();
    }
  }

  administer(deviceId, installationId, prior, guard) {
    const task = this.adminTail.then(() => {
      guard?.();
      return this.administerGrant(deviceId, installationId, prior);
    });
    this.adminTail = task.catch(() => {});
    return task;
  }

  async administerGrant(deviceId, installationId, prior) {
    const service = this.client,
      fence = scopeFence(service, 'owner');
    const admin = async (fields) => {
      fence.guard();
      if (!service.hasDevice(deviceId)) throw changed();
      const result = await this.setup.householdAdmin(deviceId, fields, { signal: fence.signal });
      fence.guard();
      return result;
    };
    try {
      const work = await service.lampWork();
      fence.guard();
      const current = prior && work.deliveries.find(job => job.binding.deliveryId === prior.binding.deliveryId);
      const deliveryKey = current?.automatic === true ? `lamp-auto-v1.${current.binding.deliveryId}` : null;
      if (deliveryKey && current.state === 'ready') {
        const stored = await this.credential({ id: deliveryKey });
        fence.guard();
        if (stored?.value) {
          const saved = JSON.parse(stored.value);
          if (saved.state !== 'sealed') throw Error('The lamp hasn’t confirmed the last sharing attempt.');
          const binding = validateEnvelopeBinding(current.binding);
          if (binding.homeId !== service.homeId || binding.deviceId !== deviceId || binding.installationId !== installationId)
            throw changed();
          const envelope = validateSealedEnvelope(saved.envelope, binding);
          await service.uploadGrantEnvelope(binding.deliveryId, { binding, envelope });
          fence.guard();
          await this.credential({ id: deliveryKey, value: '' });
          return;
        }
      }
      const status = await admin({ action: 'status' });
      if (
        !status.available ||
        status.deviceId !== deviceId ||
        status.bleBondRequired !== true ||
        status.permissions !== 'light-control' ||
        !Number.isInteger(status.revision)
      )
        throw changed();
      const durable = !prior || prior.binding.expiresAt === null;
      if (durable && prior?.state !== 'remove' && status.preauthorization !== true) {
        throw Error('Update this lamp to send an invitation that stays open.');
      }
      const deliveryId = prior?.binding.deliveryId ?? (await service.startLampGrant(deviceId, installationId, { durable })).deliveryId;
      fence.guard();
      const deliveries = prior ? work.deliveries : await service.grantDeliveryWork();
      const job = deliveries.find((j) => j.binding.deliveryId === deliveryId);
      fence.guard();
      const b = validateEnvelopeBinding(job?.binding);
      if (b.homeId !== service.homeId || b.deviceId !== deviceId || b.installationId !== installationId)
        throw changed();
      if (prior?.state === 'remove' && job.state === 'remove') {
        const ack = await admin({
          action: 'revoke',
          phone: b.phone,
          requestId: job.revokeId,
          expectedRevision: status.revision,
        });
        const after = await admin({ action: 'status' });
        if (
          ack.outcome !== 'persisted' ||
          !after.available ||
          after.bootSession !== status.bootSession ||
          after.revision !== ack.status?.revision ||
          after.revision < status.revision
        )
          throw changed();
        await service.confirmLampRemoval(deliveryId, job.revokeId);
        fence.guard();
        if (deliveryKey) await this.credential({ id: deliveryKey, value: '' });
        if ((await service.grantDeliveryWork()).some((d) => d.binding.deliveryId === deliveryId))
          throw changed();
        return;
      }
      if (job.state !== 'ready' || prior?.state === 'remove' ||
          (b.expiresAt !== null && Date.parse(b.expiresAt) <= this.now()))
        throw changed();
      const adapter = new DirectHouseholdGrantAdapter({
        service: {
          uploadGrantEnvelope: async (id, data) => {
            if (deliveryKey) await this.credential({ id: deliveryKey,
              value: JSON.stringify({ state: 'sealed', envelope: data.envelope }) });
            fence.guard();
            const result = await service.uploadGrantEnvelope(id, data);
            fence.guard();
            if (deliveryKey) await this.credential({ id: deliveryKey, value: '' });
            return result;
          },
        },
        envelopeCrypto: this.crypto,
        lampAdmin: {
          readStatus: async () => ({ authenticated: true, confidential: true, value: status }),
          createInvitation: async ({ phone, requestId, expectedRevision, durable }) => {
            if (deliveryKey) await this.credential({ id: deliveryKey, value: JSON.stringify({ state: 'dispatching' }) });
            const grant = await admin({ action: durable ? 'preauthorize' : 'invite', phone, requestId, expectedRevision });
            return { authenticated: true, confidential: true, grant };
          },
        },
      });
      await adapter.provision(job);
      fence.guard();
      const readback = (await service.grantDeliveryWork()).find((j) => j.binding.deliveryId === deliveryId);
      if (!(durable ? ['held', 'sealed', 'verified'] : ['sealed', 'verified']).includes(readback?.state)) throw changed();
    } finally {
      fence.close();
    }
  }
}
