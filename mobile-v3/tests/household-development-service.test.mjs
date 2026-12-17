import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { HouseholdDevelopmentService, ServiceError } from '../dev-service/home-service.mjs';
import { createHouseholdServer } from '../dev-service/server.mjs';

const ids = {
  joe: { id: '5'.repeat(31) + '1', credentialKeyId: '6'.repeat(31) + '1', credentialGeneration: 1, publicKeyThumbprint: '1'.repeat(64), displayName: "Joe's iPhone" },
  lisa1: { id: '5'.repeat(31) + '2', credentialKeyId: '6'.repeat(31) + '2', credentialGeneration: 1, publicKeyThumbprint: '2'.repeat(64), displayName: "Lisa's iPhone" },
  lisa2: { id: '5'.repeat(31) + '3', credentialKeyId: '6'.repeat(31) + '3', credentialGeneration: 1, publicKeyThumbprint: '3'.repeat(64), displayName: "Lisa's new iPhone" }
};
const devices = [
  { id: 'a10000000001', kind: 'lamp', name: 'Edison', room: 'Office', style: 'edison', online: true, state: { mode: 0, power: true, brightness: 160 } },
  { id: 'a10000000002', kind: 'lamp', name: 'Helix', room: 'Living room', style: 'helix', online: true }
];

function serviceAt(clock = { value: Date.parse('2026-12-16T18:00:00.000Z') }) {
  let counter = 0;
  const randomBytes = size => {
    const source = createHash('sha256').update(String(++counter)).digest();
    return Buffer.concat(Array.from({ length: Math.ceil(size / source.length) }, () => source)).subarray(0, size);
  };
  return new HouseholdDevelopmentService({ now: () => clock.value, randomBytes });
}

test('the development service permits loopback browser previews and refuses other browser origins', async t => {
  const server = createHouseholdServer(serviceAt()).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const localService = `http://127.0.0.1:${server.address().port}`;
  const localPreview = 'http://localhost:5173';
  const preflight = await fetch(`${localService}/v1/auth/development-sign-in`, {
    method: 'OPTIONS', headers: { Origin: localPreview, 'Access-Control-Request-Method': 'POST' }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), localPreview);
  assert.equal(preflight.headers.get('Vary'), 'Origin');

  const refused = await fetch(`${localService}/v1/auth/development-sign-in`, {
    method: 'POST', headers: { Origin: 'http://localhost.example.test', 'Content-Type': 'application/json' }, body: '{}'
  });
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal((await refused.json()).code, 'development-origin');
});

function setupOwner(service) {
  const joe = service.signIn({ email: 'joe@example.com', displayName: 'Joe', installation: ids.joe });
  const homeId = service.sessionView(joe.sessionToken).homes[0].id;
  service.migrateExistingHome(joe.sessionToken, homeId, { name: 'Primary home', devices,
    groups: [{ id: '9'.repeat(32), name: 'Evening lights', room: 'Living room', leaderDeviceId: devices[0].id, members: devices.map(row => row.id) }] });
  return { joe, homeId };
}

test('one verified invitation gives Lisa stable inventory and confirmed member control', () => {
  const service = serviceAt(), { joe, homeId } = setupOwner(service);
  const invitation = service.invite(joe.sessionToken, homeId, { recipientEmail: 'lisa@example.com', recipientName: 'Lisa' });
  const lisa = service.signIn({ email: 'lisa@example.com', displayName: 'Lisa', installation: ids.lisa1 });
  assert.equal(lisa.pendingInvitations[0].id, invitation.id);
  const accepted = service.acceptInvitation(lisa.sessionToken, invitation.id);
  assert.deepEqual(accepted.targetPropagation.map(row => row.outcome), ['applied', 'applied']);

  const view = service.homeView(lisa.sessionToken, homeId);
  assert.deepEqual(view.devices.map(row => row.id), devices.map(row => row.id));
  assert.deepEqual(view.groups[0].members, devices.map(row => row.id));
  assert.equal(view.viewer.role, 'member');
  assert.equal(view.viewer.canManagePeople, false);

  const receipt = service.command(lisa.sessionToken, homeId, { requestId: 'b'.repeat(32), deviceId: devices[0].id, action: 'effect', value: 2 });
  assert.equal(receipt.outcome, 'applied');
  assert.equal(service.homeView(joe.sessionToken, homeId).devices[0].state.mode, 2);
  assert.deepEqual(service.command(lisa.sessionToken, homeId, { requestId: 'b'.repeat(32), deviceId: devices[0].id, action: 'effect', value: 2 }), receipt);
  assert.throws(() => service.invite(lisa.sessionToken, homeId, { recipientEmail: 'other@example.com', recipientName: 'Other' }),
    error => error instanceof ServiceError && error.status === 403);
  assert.throws(() => service.revokeInstallation(joe.sessionToken, homeId, ids.joe.id), error => error.code === 'owner-phone-protected');
  assert.throws(() => service.acceptInvitation(lisa.sessionToken, invitation.id), error => error.code === 'invitation-used');
  assert.throws(() => service.homeView(lisa.sessionToken, 'f'.repeat(32)), error => error.status === 404);
});

test('one-phone removal preserves Lisa membership and her second phone; membership removal stops both', () => {
  const service = serviceAt(), { joe, homeId } = setupOwner(service);
  const firstInvite = service.invite(joe.sessionToken, homeId, { recipientEmail: 'lisa@example.com', recipientName: 'Lisa' });
  const lisa1 = service.signIn({ email: 'lisa@example.com', displayName: 'Lisa', installation: ids.lisa1 });
  service.acceptInvitation(lisa1.sessionToken, firstInvite.id);
  const secondInvite = service.invite(joe.sessionToken, homeId, { recipientEmail: 'lisa@example.com', recipientName: 'Lisa' });
  const lisa2 = service.signIn({ email: 'lisa@example.com', displayName: 'Lisa', installation: ids.lisa2 });
  service.acceptInvitation(lisa2.sessionToken, secondInvite.id);

  service.revokeInstallation(joe.sessionToken, homeId, ids.lisa1.id);
  assert.throws(() => service.homeView(lisa1.sessionToken, homeId), error => error.status === 401);
  assert.equal(service.homeView(lisa2.sessionToken, homeId).viewer.role, 'member');
  const lisaAccountId = service.sessionView(lisa2.sessionToken).account.id;
  service.revokeMembership(joe.sessionToken, homeId, lisaAccountId);
  assert.throws(() => service.homeView(lisa2.sessionToken, homeId), error => error.status === 401);
  assert.equal(service.homeView(joe.sessionToken, homeId).viewer.role, 'owner');
});

test('expired invitations and offline authorization stay explicit and never queue a command', () => {
  const clock = { value: Date.parse('2026-12-16T18:00:00.000Z') }, service = serviceAt(clock), { joe, homeId } = setupOwner(service);
  const expired = service.invite(joe.sessionToken, homeId, { recipientEmail: 'lisa@example.com', recipientName: 'Lisa' });
  const lisa = service.signIn({ email: 'lisa@example.com', displayName: 'Lisa', installation: ids.lisa1 });
  clock.value += 8 * 86400000;
  assert.throws(() => service.acceptInvitation(lisa.sessionToken, expired.id), error => error.code === 'invitation-expired');

  const fresh = service.invite(joe.sessionToken, homeId, { recipientEmail: 'lisa@example.com', recipientName: 'Lisa' });
  service.state.devices[devices[1].id].online = false;
  const result = service.acceptInvitation(lisa.sessionToken, fresh.id);
  assert.equal(result.targetPropagation.find(row => row.deviceId === devices[1].id).outcome, 'unavailable');
  assert.throws(() => service.command(lisa.sessionToken, homeId, { requestId: 'c'.repeat(32), deviceId: devices[1].id, action: 'effect', value: 1 }),
    error => error.code === 'target-unavailable');
  assert.equal(Object.values(service.state.commandReceipts).length, 0);
});
