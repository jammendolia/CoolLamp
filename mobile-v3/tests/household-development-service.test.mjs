import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { HouseholdDevelopmentService, ServiceError } from '../dev-service/home-service.mjs';
import { createHouseholdServer } from '../dev-service/server.mjs';

const ids = {
  morgan: { id: '5'.repeat(31) + '1', credentialKeyId: '6'.repeat(31) + '1', credentialGeneration: 1, publicKeyThumbprint: '1'.repeat(64), displayName: "Morgan's iPhone" },
  riley1: { id: '5'.repeat(31) + '2', credentialKeyId: '6'.repeat(31) + '2', credentialGeneration: 1, publicKeyThumbprint: '2'.repeat(64), displayName: "Riley's iPhone" },
  riley2: { id: '5'.repeat(31) + '3', credentialKeyId: '6'.repeat(31) + '3', credentialGeneration: 1, publicKeyThumbprint: '3'.repeat(64), displayName: "Riley's new iPhone" }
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
  const preflight = await fetch(`${localService}/v1/auth/register/start`, {
    method: 'OPTIONS', headers: { Origin: localPreview, 'Access-Control-Request-Method': 'POST' }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), localPreview);
  assert.equal(preflight.headers.get('Vary'), 'Origin');

  const refused = await fetch(`${localService}/v1/auth/register/start`, {
    method: 'POST', headers: { Origin: 'http://localhost.example.test', 'Content-Type': 'application/json' }, body: '{}'
  });
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal((await refused.json()).code, 'development-origin');
});

function setupOwner(service) {
  const morgan = service.signIn({ email: 'morgan@example.com', displayName: 'Morgan', installation: ids.morgan });
  const homeId = service.sessionView(morgan.sessionToken).homes[0].id;
  service.migrateExistingHome(morgan.sessionToken, homeId, { name: 'Primary home', devices,
    groups: [{ id: '9'.repeat(32), name: 'Evening lights', room: 'Living room', leaderDeviceId: devices[0].id, members: devices.map(row => row.id) }] });
  return { morgan, homeId };
}

test('one verified invitation gives Riley stable inventory and confirmed member control', () => {
  const service = serviceAt(), { morgan, homeId } = setupOwner(service);
  const invitation = service.invite(morgan.sessionToken, homeId, { recipientEmail: 'riley@example.com', recipientName: 'Riley' });
  const riley = service.signIn({ email: 'riley@example.com', displayName: 'Riley', installation: ids.riley1 });
  assert.equal(riley.pendingInvitations[0].id, invitation.id);
  const accepted = service.acceptInvitation(riley.sessionToken, invitation.id);
  assert.deepEqual(accepted.targetPropagation.map(row => row.outcome), ['applied', 'applied']);

  const view = service.homeView(riley.sessionToken, homeId);
  assert.deepEqual(view.devices.map(row => row.id), devices.map(row => row.id));
  assert.deepEqual(view.groups[0].members, devices.map(row => row.id));
  assert.equal(view.viewer.role, 'member');
  assert.equal(view.viewer.canManagePeople, false);

  const receipt = service.command(riley.sessionToken, homeId, { requestId: 'b'.repeat(32), deviceId: devices[0].id, action: 'effect', value: 2 });
  assert.equal(receipt.outcome, 'applied');
  assert.equal(service.homeView(morgan.sessionToken, homeId).devices[0].state.mode, 2);
  assert.deepEqual(service.command(riley.sessionToken, homeId, { requestId: 'b'.repeat(32), deviceId: devices[0].id, action: 'effect', value: 2 }), receipt);
  assert.throws(() => service.invite(riley.sessionToken, homeId, { recipientEmail: 'other@example.com', recipientName: 'Other' }),
    error => error instanceof ServiceError && error.status === 403);
  assert.throws(() => service.revokeInstallation(morgan.sessionToken, homeId, ids.morgan.id), error => error.code === 'owner-phone-protected');
  assert.throws(() => service.acceptInvitation(riley.sessionToken, invitation.id), error => error.code === 'invitation-used');
  assert.throws(() => service.homeView(riley.sessionToken, 'f'.repeat(32)), error => error.status === 404);
});

test('one-phone removal preserves Riley membership and her second phone; membership removal stops both', () => {
  const service = serviceAt(), { morgan, homeId } = setupOwner(service);
  const firstInvite = service.invite(morgan.sessionToken, homeId, { recipientEmail: 'riley@example.com', recipientName: 'Riley' });
  const riley1 = service.signIn({ email: 'riley@example.com', displayName: 'Riley', installation: ids.riley1 });
  service.acceptInvitation(riley1.sessionToken, firstInvite.id);
  const secondInvite = service.invite(morgan.sessionToken, homeId, { recipientEmail: 'riley@example.com', recipientName: 'Riley' });
  const riley2 = service.signIn({ email: 'riley@example.com', displayName: 'Riley', installation: ids.riley2 });
  service.acceptInvitation(riley2.sessionToken, secondInvite.id);

  service.revokeInstallation(morgan.sessionToken, homeId, ids.riley1.id);
  assert.throws(() => service.homeView(riley1.sessionToken, homeId), error => error.status === 401);
  assert.equal(service.homeView(riley2.sessionToken, homeId).viewer.role, 'member');
  const rileyAccountId = service.sessionView(riley2.sessionToken).account.id;
  service.revokeMembership(morgan.sessionToken, homeId, rileyAccountId);
  assert.throws(() => service.homeView(riley2.sessionToken, homeId), error => error.status === 401);
  assert.equal(service.homeView(morgan.sessionToken, homeId).viewer.role, 'owner');
});

test('a Home invitation remains pending for a year and offline access never queues a command', () => {
  const clock = { value: Date.parse('2026-12-16T18:00:00.000Z') }, service = serviceAt(clock), { morgan, homeId } = setupOwner(service);
  const invitation = service.invite(morgan.sessionToken, homeId, { recipientEmail: 'riley@example.com', recipientName: 'Riley' });
  assert.equal(invitation.expiresAt, null);
  clock.value += 366 * 86400000;
  const riley = service.signIn({ email: 'riley@example.com', displayName: 'Riley', installation: ids.riley1 });
  assert.deepEqual(riley.pendingInvitations.map(row => row.id), [invitation.id]);

  service.state.devices[devices[1].id].online = false;
  const result = service.acceptInvitation(riley.sessionToken, invitation.id);
  assert.equal(result.targetPropagation.find(row => row.deviceId === devices[1].id).outcome, 'unavailable');
  assert.throws(() => service.command(riley.sessionToken, homeId, { requestId: 'c'.repeat(32), deviceId: devices[1].id, action: 'effect', value: 1 }),
    error => error.code === 'target-unavailable');
  assert.equal(Object.values(service.state.commandReceipts).length, 0);
});
