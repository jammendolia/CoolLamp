import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { HouseholdDevelopmentService } from '../dev-service/home-service.mjs';
import { createHouseholdServer } from '../dev-service/server.mjs';
import { HouseholdServiceClient, PreviewInstallationIdentity } from '../src/household-service.js';

const identity = suffix => ({ id: '5'.repeat(31) + suffix, credentialKeyId: '6'.repeat(31) + suffix, credentialGeneration: 1,
  publicKeyThumbprint: suffix.repeat(64), displayName: suffix === '1' ? "Morgan's iPhone" : "Riley's iPhone" });

test('native installation identity stays distinct from the signed-in account', async () => {
  const nativeRecord = { version: 1, installationId: '5'.repeat(32), credentialKeyId: '6'.repeat(32), credentialGeneration: 1,
    publicKeyThumbprint: 'a'.repeat(64), displayName: 'This iPhone', keyState: 'active' };
  const result = await new PreviewInstallationIdentity({ isNative: true, native: { homeInstallationIdentity: async () => nativeRecord } }).ensure();
  assert.deepEqual(result, { id: nativeRecord.installationId, credentialKeyId: nativeRecord.credentialKeyId,
    credentialGeneration: 1, publicKeyThumbprint: nativeRecord.publicKeyThumbprint, displayName: nativeRecord.displayName });
});

test('client restores a joined phone and reconciles a lost command response without replay', async t => {
  const service = new HouseholdDevelopmentService({ exposeDevelopmentCodes: true });
  const server = createHouseholdServer(service).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const morgan = service.signIn({ email: 'morgan@example.com', displayName: 'Morgan', installation: identity('1') });
  const homeId = service.sessionView(morgan.sessionToken).homes[0].id;
  service.migrateExistingHome(morgan.sessionToken, homeId, { devices: [{ id: 'a10000000001', name: 'Edison', room: 'Office', kind: 'lamp', online: true }] });
  const invitation = service.invite(morgan.sessionToken, homeId, { recipientEmail: 'riley@example.com', recipientName: 'Riley' });

  let saved = '';
  const sessions = { read: async () => saved, write: async value => { saved = value; } };
  const installation = { ensure: async () => identity('2') };
  const client = new HouseholdServiceClient({ baseUrl, identity: installation, sessions });
  const registration = await client.beginRegistration({ email: 'riley@example.com', displayName: 'Riley', password: 'a useful long passphrase' });
  await client.verifyRegistration(registration.challengeId, registration.developmentCode);
  await client.accept(invitation.id);
  assert.deepEqual(client.directoryDevices().map(row => row.id), ['a10000000001']);

  let dropped = false;
  const flaky = new HouseholdServiceClient({ baseUrl, identity: installation, sessions, fetch: async (...args) => {
    const response = await fetch(...args);
    if (!dropped && args[0].endsWith('/commands') && args[1]?.method === 'POST') { dropped = true; throw Error('lost final reply'); }
    return response;
  } });
  await flaky.restore();
  const result = await flaky.selectEffect('a10000000001', 2);
  assert.equal(result.state.mode, 2);
  assert.equal(Object.keys(service.state.commandReceipts).length, 1);

  const reopened = new HouseholdServiceClient({ baseUrl, identity: installation, sessions });
  await reopened.restore();
  assert.equal(reopened.state.view.devices[0].state.mode, 2);
  assert.equal(reopened.state.view.viewer.role, 'member');
});

test('account deletion sends only the session-bound confirmation and clears local access after success', async () => {
  const persisted = [];
  const requests = [];
  const client = new HouseholdServiceClient({
    baseUrl: 'https://staging-api.coollamp.us',
    sessions: { write: async value => persisted.push(['session', value]) },
    offlineView: { write: async value => persisted.push(['view', value]) },
    fetch: async (url, options) => {
      requests.push([url, options.method, options.headers.Authorization, JSON.parse(options.body)]);
      return Response.json({ deleted: true, appleRevocation: 'manual-required' });
    }
  });
  client.token = 'throwaway-session';
  client.session = { account: { id: '1'.repeat(32) }, features: { accountDeletion: true } };
  client.view = { home: { id: '2'.repeat(32) } };

  assert.deepEqual(await client.deleteAccount(), { deleted: true, appleRevocation: 'manual-required', localCleared: true });
  assert.deepEqual(requests, [['https://staging-api.coollamp.us/v1/auth/account/delete', 'POST', 'Bearer throwaway-session', { confirm: true }]]);
  assert.deepEqual(client.state, { session: null, view: null, cachedView: false, signedIn: false });
  assert.deepEqual(new Map(persisted), new Map([['session', ''], ['view', null]]));
});

test('an explicit account deletion refusal preserves the session; an unconfirmed outcome clears offline access', async () => {
  let response;
  const sessionWrites = [];
  const client = new HouseholdServiceClient({
    baseUrl: 'https://staging-api.coollamp.us',
    sessions: { write: async value => sessionWrites.push(value) },
    fetch: async () => { if (response) return response; throw Error('network disconnected'); }
  });
  client.token = 'throwaway-session';
  client.session = { account: { id: '1'.repeat(32) }, features: { accountDeletion: true } };
  response = Response.json({ code: 'sign-in-required', message: 'Confirm it’s you.' }, { status: 403 });
  await assert.rejects(client.deleteAccount(), { code: 'sign-in-required' });
  assert.equal(client.token, 'throwaway-session');
  assert.deepEqual(sessionWrites, []);

  response = null;
  await assert.rejects(client.deleteAccount(), { code: 'account-delete-unconfirmed' });
  assert.equal(client.token, '');
  assert.deepEqual(sessionWrites, ['']);
});

test('a deletion response cannot sign out a different account opened while the request was in flight', async () => {
  const sessions = [];
  const client = new HouseholdServiceClient({
    baseUrl: 'https://staging-api.coollamp.us',
    sessions: { write: async value => sessions.push(value) },
    fetch: async () => {
      client.token = 'next-session';
      client.session = { account: { id: '2'.repeat(32) }, features: { accountDeletion: true } };
      return Response.json({ deleted: true });
    }
  });
  client.token = 'throwaway-session';
  client.session = { account: { id: '1'.repeat(32) }, features: { accountDeletion: true } };
  await client.deleteAccount();
  assert.equal(client.token, 'next-session');
  assert.deepEqual(sessions, []);
});

test('pending physical lamp removal immediately discards cached shared access without losing sign-in', async () => {
  const views = [];
  const client = new HouseholdServiceClient({
    baseUrl: 'https://staging-api.coollamp.us',
    offlineView: { write: async view => views.push(view) },
    fetch: async url => {
      if (url.endsWith('/v1/session')) throw Error('network disconnected after revocation');
      return Response.json({ code: 'account-delete-lamp-access-pending', message: 'Finish removing lamp access.' }, { status: 409 });
    }
  });
  client.token = 'throwaway-session';
  client.session = { account: { id: '1'.repeat(32) }, features: { accountDeletion: true } };
  client.view = { home: { id: '2'.repeat(32) } };
  client.cachedView = true;

  await assert.rejects(client.deleteAccount(), { code: 'account-delete-lamp-access-pending' });
  assert.equal(client.token, 'throwaway-session');
  assert.equal(client.view, null);
  assert.equal(client.cachedView, false);
  assert.deepEqual(views, [null]);
});
