import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceInventory } from '../src/device-inventory.js';
import { HouseholdServiceClient } from '../src/household-service.js';
import { stagingHomeApi } from '../src/home-api-endpoint.js';
import { linkedDeviceControl } from '../src/household-device-control.js';
import { LampMigration } from '../src/lamp-migration.js';
import { SharedLampAccess } from '../src/shared-lamp-access.js';
import {
  householdCommandProof,
  householdResponseProof,
  householdAdoptionProof,
} from '../../mobile/src/household.js';

const id = '050403020102',
  installationId = '1'.repeat(32);
const home = { id: '2'.repeat(32), name: 'Office' };
const device = { id, kind: 'lamp', name: 'Reading', room: 'Desk', style: 'generic' };
const record = {
  ...device,
  setupComplete: true,
  accessoryId: null,
  wifiAddress: 'http://192.168.1.9',
  factoryWifiAccess: true,
};
function makeClient(role) {
  const client = new HouseholdServiceClient({ baseUrl: stagingHomeApi });
  client.token = 'test-session';
  client.view = { home, viewer: { role, installationId }, devices: [], groups: [], people: [] };
  client.viewCheckedAt = Date.now();
  return client;
}
function migration() {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const old = new DeviceInventory({ storage });
  old.saveVerified(record, id);
  const inventory = new DeviceInventory({ storage: { getItem: () => null, setItem: () => {} } });
  const client = makeClient('owner');
  const setup = { verifyExisting: async (saved) => saved.id };
  const migration = new LampMigration({ client, storage, setup, inventory });
  return { client, setup, storage, inventory, migration };
}

test('only a verified, reviewed lamp crosses to the selected Home, with no private route in the API body', async () => {
  const { client, storage, inventory, migration: flow } = migration();
  const before = storage.getItem('coollamp.preview.devices.v1');
  client.migrateExisting = async (payload) => {
    assert.deepEqual(payload, { devices: [device] });
    assert.equal(inventory.get(id), null);
    client.view.devices = payload.devices;
  };
  await flow.connect(id);
  assert.equal(inventory.get(id).wifiAddress, record.wifiAddress);
  assert.equal(storage.getItem('coollamp.preview.devices.v1'), before);
  assert.deepEqual(flow.candidates(), []);
  client.view = { ...client.view, home: { id: '3'.repeat(32) }, devices: [] };
  inventory.selectStorage(null);
  assert.deepEqual(flow.candidates(), []);
});

test('a member, stale owner, wrong lamp and mid-check Home switch cannot import', async () => {
  const { client, setup, inventory, migration: flow } = migration();
  client.migrateExisting = () => assert.fail('unexpected request');
  client.view.viewer.role = 'member';
  assert.deepEqual(flow.candidates(), []);
  await assert.rejects(flow.connect(id));
  client.view.viewer.role = 'owner';
  client.cachedView = true;
  await assert.rejects(flow.connect(id));
  client.cachedView = false;
  setup.verifyExisting = async () => 'bbbbbbbbbbbb';
  await assert.rejects(flow.connect(id), /identity/);
  setup.verifyExisting = async () => {
    client.view = { ...client.view, home: { id: '4'.repeat(32) } };
    client.publish();
    return id;
  };
  await assert.rejects(flow.connect(id), { name: 'AbortError' });
  assert.equal(inventory.get(id), null);
});

test('failed readback keeps the previous inventory intact and attaches no route', async () => {
  const { client, inventory, storage, migration: flow } = migration();
  client.migrateExisting = async () => {};
  await assert.rejects(flow.connect(id), /did not confirm/);
  assert.equal(inventory.get(id), null);
  assert.equal(new DeviceInventory({ storage }).get(id).name, record.name);
});

const phone = '0102030405060708',
  bootSession = '0123456789abcdef',
  deliveryId = '5'.repeat(32);
const grant = {
  version: 1,
  deviceId: id,
  targetMac: '020102030405',
  phone,
  secret: '000102030405060708090a0b0c0d0e0f',
  epoch: 7,
  bootSession,
  requestId: '1112131415161718',
  expiresAtUptimeMs: 121000,
};
const challenge = {
  version: 1,
  deviceId: id,
  targetMac: grant.targetMac,
  phone,
  epoch: 7,
  bootSession,
  nonce: '1'.repeat(32),
};
const point = Buffer.concat([Buffer.of(4), Buffer.alloc(64, 3)]).toString('base64url');
const recipient = { installationId, keyId: '6'.repeat(32), keyGeneration: 1, publicKey: point };
const binding = {
  version: 1,
  homeId: home.id,
  deliveryId,
  invitationId: '7'.repeat(32),
  deviceId: id,
  installationId,
  phone,
  lampRequestId: grant.requestId,
  keyId: recipient.keyId,
  keyGeneration: 1,
  expiresAt: new Date(Date.now() + 120000).toISOString(),
};
const envelope = {
  version: 1,
  algorithm: 'P256-HKDF-SHA256-A256GCM',
  keyId: recipient.keyId,
  keyGeneration: 1,
  ephemeralPublicKey: point,
  nonce: 'A'.repeat(16),
  ciphertext: 'A'.repeat(32),
};
function simulatedLamp() {
  const state = {
    version: 1,
    target: id,
    bootSession,
    nextCommandId: '1234567812345678',
    revision: 1,
    power: true,
    brightness: 127,
    mode: 1,
    syncRole: 0,
  };
  const descriptor = {
    descriptorVersion: 2,
    deviceId: id,
    firmwareVersion: '1.15.19',
    state,
    model: {
      version: 1,
      id: 'treble-clef',
      displayName: 'Treble Clef',
      artworkFamily: 'treble-clef',
      hardwareRevision: 'rev-a',
      preconfigured: true,
    },
    limits: {
      groupMembers: 32,
      legacyGroupMembers: 9,
      localPresence: 16,
      forwardingHops: 4,
      bleConnections: 1,
      bleBonds: 3,
      requestBytes: 1024,
      responseBytes: 8192,
      schemaPageEntries: 4,
      schemaPageBytes: 4096,
      receipts: 8,
      receiptLifetimeMs: 120000,
      appearanceWriteIntervalMs: 2000,
    },
    capabilities: {
      catalogVersions: [1, 2],
      sceneVersions: [1],
      control: ['command-receipts-v1'],
      persistence: [],
      updates: [],
      commissioning: [],
    },
  };
  const http = {
    writes: 0,
    active: false,
    async request(options) {
      const fields = Object.fromEntries(new URLSearchParams(options.data));
      assert.equal(fields.phone, phone);
      assert.equal(options.disableRedirects, true);
      if (fields.action === 'challenge') return { status: 200, data: challenge };
      if (fields.action === 'adopt') {
        assert.equal(fields.proof, await householdAdoptionProof(grant, challenge));
        http.active = true;
        return { status: 200, data: { outcome: 'persisted' } };
      }
      assert.equal(http.active, true);
      const auth = {
        sequence: +fields.sequence,
        requestId: fields.requestId,
        endpoint: +fields.endpoint,
        method: +fields.method,
      };
      assert.equal(fields.proof, await householdCommandProof(grant, challenge, auth, fields.body));
      let result;
      switch (auth.endpoint) {
        case 1:
          result = { deviceId: id };
          break;
        case 40:
          result = descriptor;
          break;
        case 45:
          result = state;
          break;
        case 26:
          if (http.catalogLost) throw Object.assign(Error('lost catalog reply'), { uncertain: true });
          result = [1, 2].map((id) => ({ id, name: 'Effect ' + id, category: 'calm', speed: true }));
          break;
        case 42: {
          const change = Object.fromEntries(new URLSearchParams(fields.body));
          assert.equal(+change.expectedRevision, state.revision);
          for (const key of ['power', 'brightness', 'mode'])
            if (key in change) state[key] = key === 'power' ? Boolean(+change[key]) : +change[key];
          http.writes++;
          result = {
            version: 1,
            target: id,
            requestBoot: bootSession,
            bootSession,
            commandId: change.commandId,
            revision: ++state.revision,
            executed: true,
            persisted: false,
            httpStatus: 200,
            outcome: 'executed',
          };
          if (http.lost) throw Error('lost reply');
          break;
        }
        default:
          throw Error('Unsupported endpoint');
      }
      const data = JSON.stringify(result),
        proof = await householdResponseProof(grant, challenge, auth, 200, data);
      return {
        status: 200,
        data: {
          ...challenge,
          sequence: auth.sequence,
          requestId: auth.requestId,
          status: 200,
          bodyEncoding: 'base64',
          body: btoa(data),
          proof: http.tamper ? '0'.repeat(64) : proof,
        },
      };
    },
  };
  return http;
}

async function member() {
  const client = makeClient('member'),
    values = new Map(),
    http = simulatedLamp();
  const native = { discover: async () => ({ lamps: [{ id, address: record.wifiAddress }] }) };
  const credential = async ({ id, value }) => {
    assert.ok(id.length <= 128);
    if (value !== undefined) values.set(id, value);
    return { value: values.get(id) };
  };
  const deps = {
    client,
    credential,
    native,
    http,
    envelopeCrypto: { recipient: async () => recipient, open: async () => grant },
  };
  const sharing = (client.sharedLamps = new SharedLampAccess(deps));
  const control = linkedDeviceControl({
    household: client,
    inventory: { get: () => record },
    setup: { read: () => assert.fail('owner route') },
  });
  client.view.devices = [device];
  client.registerEnvelopeRecipient = async (key) => assert.deepEqual(key, recipient);
  client.grantEnvelopes = async () => [{ binding, envelope }];
  client.confirmGrantDelivery = async (delivery) => {
    assert.equal(delivery, deliveryId);
    assert.equal(http.active, true);
  };
  client.refresh = async () =>
    client.setView({ ...client.view, devices: [{ ...device, grantPhone: phone }] });
  await assert.rejects(control.read(id), /finish sharing/);
  await sharing.prepare();
  await sharing.receive();
  return { deps, client, control, http };
}

test('a simulated member adopts, confirms three signed controls and reopens on Wi-Fi without the service', async () => {
  const { deps, client, control, http } = await member();
  assert.equal((await control.setPower(id, false)).state.power, false);
  assert.equal((await control.setBrightness(id, 217)).state.brightness, 217);
  assert.equal((await control.selectEffect(id, 2)).state.mode, 2);
  client.cachedView = true;
  client.view.devices = [device];
  client.sharedLamps = new SharedLampAccess(deps);
  assert.equal((await control.setBrightness(id, 181)).state.brightness, 181);
  assert.equal(http.writes, 4);
  client.sharedLamps.now = () => Date.now() + 86400001;
  await assert.rejects(control.read(id), /refresh lamp/);
  client.sharedLamps.now = Date.now;
  client.token = 'different session';
  await assert.rejects(control.read(id), /finish sharing/);
});

test('invalid responses, uncertain writes and membership removal never use owner or relay fallback', async () => {
  const { client, control, http } = await member();
  http.lost = true;
  await assert.rejects(control.setPower(id, false), { uncertain: true });
  await assert.rejects(control.setPower(id, true), { uncertain: true });
  assert.equal(http.writes, 1);
  http.tamper = true;
  await assert.rejects(control.read(id), { uncertain: true });
  http.tamper = false;
  assert.equal((await control.read(id)).state.power, false);
  await client.setView(null);
  await assert.rejects(control.read(id), { code: 'home-access-denied' });
  assert.equal(http.writes, 1);
});

test('a failed member catalog read leaves brightness available while an uncertain write stays fenced', async () => {
  const { control, http } = await member();
  http.catalogLost = true;
  await assert.rejects(control.effects(id), { uncertain: true });
  assert.equal((await control.setBrightness(id, 128)).state.brightness, 128);
  assert.equal(http.writes, 1);

  http.lost = true;
  await assert.rejects(control.setBrightness(id, 100), { uncertain: true });
  http.lost = false;
  http.catalogLost = false;
  assert.equal((await control.effects(id)).length, 2);
  await assert.rejects(control.setBrightness(id, 128), { uncertain: true });
  assert.equal(http.writes, 2);
  assert.equal((await control.read(id)).state.brightness, 100);
});

test('owner provisions only the selected phone and records removal after protected status readback', async () => {
  const client = makeClient('owner'),
    status = {
      deviceId: id,
      available: true,
      revision: 1,
      bootSession,
      permissions: 'light-control',
      bleBondRequired: true,
    };
  client.view.devices = [device];
  const durableBinding = { ...binding, expiresAt: null };
  let jobs = [{ binding: durableBinding, recipient, state: 'ready' }],
    removed = false, lampCalls = 0;
  const setup = {
    householdAdmin: async (target, fields) => {
      ++lampCalls;
      assert.equal(target, id);
      if (fields.action === 'status') return { ...status };
      assert.equal(fields.phone, phone);
      assert.equal(fields.expectedRevision, status.revision++);
      if (fields.action === 'preauthorize') return { ...grant, preauthorized: true, expiresAtUptimeMs: 0 };
      assert.equal(fields.action, 'revoke');
      return { outcome: 'persisted', status: { ...status } };
    },
  };
  // Older servers reported session recency; the app must let a valid owner continue.
  client.lampWork = async () => ({ deliveries: jobs, canChangeAccess: false });
  client.startLampGrant = async (target, installation, options) => {
    assert.equal(target, id);
    assert.equal(installation, installationId);
    assert.deepEqual(options, { durable: true });
    return { deliveryId };
  };
  client.grantDeliveryWork = async () => jobs;
  client.uploadGrantEnvelope = async (delivery, payload) => {
    assert.equal(delivery, deliveryId);
    assert.deepEqual(payload, { binding: durableBinding, envelope });
    jobs = [{ binding: durableBinding, state: 'held' }];
  };
  client.confirmLampRemoval = async (delivery, requestId) => {
    assert.equal(status.revision, 3);
    assert.equal(requestId, '8'.repeat(16));
    removed = true;
    jobs = [];
  };
  const access = new SharedLampAccess({ client, setup, envelopeCrypto: { seal: async () => envelope } });
  await assert.rejects(access.administer(id, installationId), /Update this lamp/);
  assert.equal(lampCalls, 1);
  status.preauthorization = true;
  await access.administer(id, installationId);
  jobs = [{ binding: durableBinding, state: 'remove', revokeId: '8'.repeat(16) }];
  await access.administer(id, installationId, jobs[0]);
  assert.ok(removed);
});
