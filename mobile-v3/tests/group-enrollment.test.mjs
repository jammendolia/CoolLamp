import assert from 'node:assert/strict';
import test from 'node:test';
import { GroupEnrollment } from '../src/group-enrollment.js';

const first = '110010000002';
const main = '120010000002';
const last = '130010000002';
const other = '140010000002';
const incarnation = '1'.repeat(32);
const token = 'simulated-session';
const catalog = [{ id: 1, name: 'Fire', category: 'classic', speed: true }];

function showMode(raw, mode) {
  raw.mode = mode;
  raw.colors = raw.effects.map((_, index) => index === mode - 1 ? [0, 0, 0, 0] : null);
  raw.effectOptions = raw.effects.map((_, index) => index === mode - 1 ? [50, 0, 0, 0, 0, 0] : null);
}

function showSoloEffect(record, mode, name, { fire = 4, fireAvailable = true, pacifica = 1 } = {}) {
  record.catalog = Array.from({ length: mode }, (_, index) => ({ id: index + 1,
    name: index + 1 === fire ? 'Fire' : index + 1 === pacifica ? 'Pacifica' : index + 1 === mode ? name : `Effect ${index + 1}`,
    category: 'classic', speed: true, available: index + 1 !== fire || fireAvailable }));
  record.raw.effects = record.catalog.map(effect => effect.name);
  showMode(record.raw, mode);
  record.row.preview = { state: { mode } };
}

function scenario(enrollmentOptions = {}) {
  const endpoints = new Map();
  const records = new Map();
  const requests = [];
  const hook = { before() {}, after() {} };
  const active = new Set([first, main, last, other]);
  const data = (value, status = 200) => ({ status, data: typeof value === 'string' ? value : structuredClone(value) });
  for (const [index, id] of [first, main, last, other].entries()) {
    const host = `192.168.80.${index + 20}`;
    const row = { id, name: ['First lamp', 'Main lamp', 'Last lamp', 'Other lamp'][index], accessSource: 'personal', kind: 'lamp',
      setupComplete: true, factoryWifiAccess: true, wifiAddress: `http://${host}`, status: 'online', group: { role: 0, version: 2 } };
    const sync = { role: 0, leader: '', session: (index + 4).toString().repeat(16), version: 2, protocolVersions: [2, 3],
      maxMembers: 9, maxSupportedMembers: 32, membershipLocked: false, active: false, paused: false, order: [], members: 0 };
    const raw = { stateView: 1, deviceId: id, hostname: `test-${index}.local`, token, catalogVersion: 1, mode: 1, brightness: 30,
      power: true, effects: ['Fire'], colors: [[0, 0, 0, 0]], effectOptions: [[50, 0, 0, 0, 0, 0]], firmware: { phase: 0 },
      audio: { installed: id === main }, sync };
    endpoints.set(host, id);
    records.set(id, { row, raw, privateKey: null, catalog, revision: 1 });
  }
  function revisionState(target) {
    const { raw, revision } = target;
    return { version: 1, target: raw.deviceId, revision, bootSession: '4'.repeat(16),
      nextCommandId: revision.toString(16).padStart(16, '0'), mode: raw.mode, power: raw.power,
      brightness: raw.brightness, syncRole: raw.sync.role };
  }
  function coordinate(id = main, version = 2) {
    const target = records.get(id);
    Object.assign(target.raw.sync, { role: 1, leader: id, incarnation, version, maxMembers: version === 3 ? 32 : 9,
      order: [{ id, online: true }], members: 0 });
    target.privateKey = '2'.repeat(32);
    target.row.group = { role: 1, version };
  }
  function admit(id, leader = main) {
    const member = records.get(id).raw.sync;
    const group = records.get(leader).raw.sync;
    member.active = true;
    if (!group.order.some(row => row.id === id)) group.order.push({ id, online: true });
    group.members = group.order.length - 1;
  }
  const http = { async request(options) {
    const url = new URL(options.url);
    const id = endpoints.get(url.hostname);
    const target = records.get(id);
    assert.ok(target);
    assert.notEqual(options.disableRedirects, false);
    const body = new URLSearchParams(options.data);
    const route = { id, path: url.pathname, method: options.method, role: Number(body.get('role')), protocol: Number(body.get('protocol')) || 2,
      mode: Number(body.get('mode')) };
    requests.push(route);
    const override = hook.before(route, target);
    if (override) return override;
    switch (route.path) {
      case '/api/state/current': return data(target.raw);
      case '/api/effects': return data(target.catalog);
      case '/api/revision': return data(revisionState(target));
      case '/api/descriptor': return data({ descriptorVersion: 2, deviceId: id, firmwareVersion: '1.15.36',
        model: { version: 1, id: 'helix', displayName: 'Helix', artworkFamily: 'helix', hardwareRevision: 'rev-a', preconfigured: true },
        state: revisionState(target),
        limits: { groupMembers: 32, legacyGroupMembers: 9, localPresence: 16, forwardingHops: 4, bleConnections: 1, bleBonds: 3,
          requestBytes: 1024, responseBytes: 8192, schemaPageEntries: 4, schemaPageBytes: 4096, receipts: 8, receiptLifetimeMs: 120000,
          appearanceWriteIntervalMs: 2000 },
        capabilities: { catalogVersions: [1], sceneVersions: [2, 3], control: ['partial-state-v1', 'command-receipts-v1'], persistence: [],
          updates: [], commissioning: [] } });
      case '/api/state/patch': {
        assert.equal(options.headers['X-Lamp-Token'], target.raw.token);
        assert.equal(target.raw.sync.role, 0);
        assert.equal(body.get('target'), id);
        assert.equal(body.get('commandId'), revisionState(target).nextCommandId);
        assert.equal(body.get('bootSession'), revisionState(target).bootSession);
        assert.equal(body.get('expectedRevision'), String(target.revision));
        assert.equal(body.get('scope'), 'lamp');
        assert.equal(body.has('brightness') || body.has('power'), false);
        showMode(target.raw, route.mode);
        target.revision++;
        return hook.after(route, target) ?? data({ version: 1, target: id, commandId: body.get('commandId'), bootSession: body.get('bootSession'),
          requestBoot: body.get('bootSession'), revision: target.revision, outcome: 'executed', executed: true, persisted: false, httpStatus: 200 });
      }
      case '/api/sync/invite': {
        assert.equal(options.headers['X-Lamp-Token'], target.raw.token);
        assert.equal(target.raw.sync.role, 1);
        const type = target.raw.sync.version === 3 ? 'CL3' : 'CL1';
        return data(`${type}-${id}-${target.privateKey}`);
      }
      case '/api/sync': {
        assert.equal(options.headers['X-Lamp-Token'], target.raw.token);
        assert.equal(target.raw.sync.role, 0);
        const leader = body.get('leader');
        if (route.role === 1) {
          assert.equal(leader, id);
          coordinate(id, route.protocol);
          target.privateKey = body.get('key');
        } else {
          const coordinator = records.get(leader);
          assert.equal(body.get('key') === coordinator.privateKey, true);
          Object.assign(target.raw.sync, { role: 2, leader, incarnation: coordinator.raw.sync.incarnation,
            version: route.protocol, active: false, paused: false, maxMembers: coordinator.raw.sync.maxMembers });
          if (active.has(id)) admit(id, leader);
        }
        return hook.after(route, target) ?? data('Group settings saved.');
      }
      default: assert.fail('Unexpected enrollment route');
    }
  } };
  const directory = { get rows() { return [...records.values()].map(record => record.row); }, entry: id => records.get(id)?.row };
  return { enrollment: new GroupEnrollment(http, { directory, wait: async () => {}, ...enrollmentOptions }), records, hook, active, requests, coordinate, admit,
    http, directory,
    writes: () => requests.filter(route => route.path === '/api/sync'), patches: () => requests.filter(route => route.path === '/api/state/patch') };
}

test('creates one group and verifies each enrolled lamp, preferring a main lamp with a microphone', async () => {
  const f = scenario();
  f.records.get(last).raw.sync.protocolVersions = [2];
  const result = await f.enrollment.create([first, main, last]);
  assert.equal(result.leaderId, main);
  assert.equal(result.leaderStatus, 'ready');
  assert.deepEqual(result.members.map(({ id, status }) => [id, status]), [[first, 'joined'], [last, 'joined']]);
  assert.deepEqual(f.writes().map(({ id, role, protocol }) => [id, role, protocol]), [[main, 1, 2], [first, 2, 2], [last, 2, 2]]);
  assert.ok(!/CL[13]-|privateKey|token/.test(JSON.stringify(result)));
});

test('refills a dormant group with one selected lamp and leaves the other lamps independent', async () => {
  const f = scenario();
  await assert.rejects(f.enrollment.create([first]), /at least two/);
  await assert.rejects(f.enrollment.create([], { allowSingle: true }), /at least one/);
  assert.deepEqual(f.requests, []);

  const result = await f.enrollment.create([first], { allowSingle: true });
  assert.deepEqual([result.leaderId, result.leaderStatus, result.incarnation, result.members], [first, 'ready', incarnation, []]);
  assert.deepEqual(f.writes().map(({ id, role, protocol }) => [id, role, protocol]), [[first, 1, 3]]);
  assert.deepEqual(f.records.get(first).raw.sync.order.map(({ id }) => id), [first]);
  assert.equal(f.records.get(main).raw.sync.role, 0);
});

test('stages a private proof before creating a group and verifies its exact remaining lamps after relaunch', async () => {
  const f = scenario();
  let savedAttempt;
  const result = await f.enrollment.create([last, main], { allowSingle: true, beforeCreate(attempt) {
    assert.deepEqual(f.writes(), []);
    assert.deepEqual(Object.keys(attempt).sort(), ['leaderId', 'proof', 'protocol']);
    assert.match(attempt.proof, /^[0-9a-f]{64}$/);
    savedAttempt = attempt;
  } });
  assert.equal(result.leaderStatus, 'ready');
  assert.deepEqual(result.members.map(member => member.id), [last]);
  assert.deepEqual(f.writes().map(({ id, role }) => [id, role]), [[main, 1], [last, 2]]);

  const reopened = new GroupEnrollment(f.http, { directory: f.directory });
  assert.deepEqual(await reopened.checkCreation(savedAttempt), { status: 'ready', leaderId: main, incarnation, memberIds: [main, last] });
  await assert.rejects(reopened.checkCreation({ ...savedAttempt, proof: 'f'.repeat(64) }), /did not match/);
  await assert.rejects(reopened.checkCreation({ ...savedAttempt, protocol: 2 }), /did not match/);
  assert.equal(f.writes().length, 2);
  assert.deepEqual(f.patches(), []);
});

test('checks the saved creation attempt as empty when saving the plan stops the coordinator write', async () => {
  const f = scenario();
  let attempt;
  await assert.rejects(f.enrollment.create([first], { allowSingle: true, beforeCreate(value) {
    attempt = value;
    throw Error('Could not store the plan');
  } }), /Could not store/);
  assert.deepEqual(await f.enrollment.checkCreation(attempt), { status: 'empty' });
  assert.deepEqual(f.writes(), []);
});

test('an independent lamp can be selected again after rechecking its stored creation attempt', async () => {
  const f = scenario();
  let attempt;
  f.hook.before = route => route.path === '/api/sync' ? { status: 503, data: 'Busy' } : null;
  const uncertain = await f.enrollment.create([first], { allowSingle: true, beforeCreate(value) { attempt = value; } });
  assert.equal(uncertain.leaderStatus, 'uncertain');
  assert.equal(f.enrollment.candidates().find(row => row.id === first).eligible, false);
  assert.deepEqual(await f.enrollment.checkCreation(attempt), { status: 'empty' });
  assert.equal(f.enrollment.candidates().find(row => row.id === first).eligible, true);
  assert.equal(f.writes().length, 1);
});

test('checks the active Home before selection and each enrollment mutation', async t => {
  await t.test('selection', async () => {
    const f = scenario();
    await assert.rejects(f.enrollment.create([first], { allowSingle: true, isCurrent: () => false }), /selected Home/);
    assert.deepEqual(f.requests, []);
  });
  await t.test('coordinator mutation after storing the plan', async () => {
    const f = scenario();
    let current = true;
    await assert.rejects(f.enrollment.create([first], { allowSingle: true, isCurrent: () => current,
      beforeCreate() { current = false; } }), /selected Home/);
    assert.deepEqual(f.writes(), []);
  });
  await t.test('effect preparation', async () => {
    const f = scenario();
    showSoloEffect(f.records.get(first), 48, 'Solo light');
    let current = true;
    await assert.rejects(f.enrollment.create([first], { allowSingle: true, isCurrent: () => current,
      onProgress(message) { if (message.startsWith('Switching ')) current = false; } }));
    assert.deepEqual(f.patches(), []);
    assert.deepEqual(f.writes(), []);
  });
  await t.test('membership continuation', async () => {
    const f = scenario();
    f.coordinate();
    let current = true;
    await assert.rejects(f.enrollment.add(main, [first], { expectedIncarnation: incarnation, expectedMembers: [main],
      isCurrent: () => current, onProgress(message) { if (message.startsWith('Adding ')) current = false; } }), /selected Home/);
    assert.deepEqual(f.writes(), []);
    assert.deepEqual(f.patches(), []);
  });
});

test('reports a saved but inactive lamp as waiting and checks it without sending again', async () => {
  const f = scenario();
  f.active.delete(first);
  f.coordinate(main, 3);
  const result = await f.enrollment.add(main, [first], { expectedIncarnation: incarnation, expectedMembers: [main] });
  assert.equal(result.members[0].status, 'waiting');
  assert.equal(f.enrollment.candidates().find(row => row.id === first).eligible, false);
  const writes = f.writes().length;
  const requestCount = f.requests.length;
  f.admit(first);
  const finished = await f.enrollment.check(result);
  assert.equal(finished.members[0].status, 'joined');
  assert.equal(f.writes().length, writes);
  assert.ok(f.requests.slice(requestCount).every(route => route.method === 'GET'));
});

test('reconciles a lost reply and continues safely after another lamp refuses', async () => {
  const f = scenario();
  f.coordinate();
  f.hook.after = route => {
    if (route.id === first) throw Error('Simulated dropped reply');
  };
  f.hook.before = route => {
    if (route.id === last && route.path === '/api/sync') return { status: 409, data: 'Do not display this firmware response' };
  };
  const result = await f.enrollment.add(main, [first, last, other], { expectedIncarnation: incarnation, expectedMembers: [main] });
  assert.deepEqual(result.members.map(row => row.status), ['joined', 'failed', 'joined']);
  assert.deepEqual(f.writes().map(row => row.id), [first, last, other]);
  assert.doesNotMatch(JSON.stringify(result), /Do not display/);
});

test('validates the reviewed coordinator and full roster before distributing an invitation', async () => {
  const f = scenario();
  f.coordinate();
  await assert.rejects(f.enrollment.add(main, [first], { expectedIncarnation: '2'.repeat(32) }), /group changed/i);
  await assert.rejects(f.enrollment.add(main, [first], { expectedIncarnation: incarnation, expectedMembers: [main, last] }), /saved group members changed/i);
  assert.equal(f.requests.filter(row => row.method === 'POST').length, 0);
});

test('refuses previously grouped, foreign, permanently removed and over-capacity candidates', async () => {
  const f = scenario();
  f.coordinate();
  f.records.get(first).row.accessSource = 'household';
  f.records.get(last).row.group.role = 2;
  assert.deepEqual(f.enrollment.candidates({ leaderId: main }).map(row => [row.id, row.eligible]), [[last, false], [other, true]]);
  const sync = f.records.get(main).raw.sync;
  sync.offlineRevocationV1 = true;
  sync.revokedMembers = [other];
  const removed = await f.enrollment.add(main, [other], { expectedIncarnation: incarnation });
  assert.equal(removed.members[0].status, 'failed');
  assert.match(removed.members[0].message, /permanently removed/i);
  sync.revokedMembers = [];
  sync.order.push(...Array.from({ length: 8 }, (_, i) => ({ id: `${i}`.repeat(12), online: false })));
  await assert.rejects(f.enrollment.add(main, [other], { expectedIncarnation: incarnation }), /up to 9 lamps/);
  assert.equal(f.requests.filter(row => row.method === 'POST').length, 0);
});

test('stops if an independent lamp changed role after discovery and preserves the existing group', async () => {
  const f = scenario();
  f.coordinate();
  let read = 0;
  f.hook.before = (route, target) => {
    if (route.id === first && route.path === '/api/state/current' && ++read === 3) {
      Object.assign(target.raw.sync, { role: 2, leader: last, incarnation: '3'.repeat(32) });
    }
  };
  const result = await f.enrollment.add(main, [first], { expectedIncarnation: incarnation });
  assert.equal(result.members[0].status, 'failed');
  assert.equal(f.records.get(first).raw.sync.leader, last);
  assert.equal(f.writes().length, 0);
});

test('blocks reassignment after an unconfirmed create and recognizes only the exact private invitation on a read-only check', async () => {
  const f = scenario();
  f.hook.before = route => route.path === '/api/sync/invite' ? { status: 503, data: 'Unreconciled lamp' } : undefined;
  const result = await f.enrollment.create([first, main]);
  assert.equal(result.leaderStatus, 'uncertain');
  assert.equal(result.incarnation, null);
  assert.equal(result.members[0].status, 'failed');
  assert.deepEqual(f.writes().map(row => row.id), [main]);
  assert.equal(f.enrollment.candidates().find(row => row.id === main).eligible, false);
  const requestCount = f.requests.length;
  assert.equal((await f.enrollment.check(result)).leaderStatus, 'uncertain');
  const matching = f.records.get(main).privateKey;
  f.hook.before = () => undefined;
  f.records.get(main).privateKey = '0'.repeat(32);
  assert.equal((await f.enrollment.check(result)).leaderStatus, 'uncertain');
  f.records.get(main).privateKey = matching;
  const confirmed = await f.enrollment.check(result);
  assert.equal(confirmed.leaderStatus, 'ready');
  assert.equal(confirmed.incarnation, incarnation);
  assert.ok(f.requests.slice(requestCount).every(route => route.method === 'GET' || route.path === '/api/sync/invite'));
  assert.equal(f.writes().length, 1);
});

test('a new independent session resolves an uncertain coordinator creation', async () => {
  const f = scenario();
  f.hook.before = route => route.path === '/api/sync' ? { status: 503, data: 'could not confirm' } : undefined;
  const result = await f.enrollment.create([first, main]);
  assert.equal(result.leaderStatus, 'uncertain');
  assert.equal((await f.enrollment.check(result)).leaderStatus, 'uncertain');
  f.records.get(main).raw.sync.session = '9'.repeat(16);
  const verified = await f.enrollment.check(result);
  assert.equal(verified.leaderStatus, 'failed');
  assert.equal(f.enrollment.candidates().find(row => row.id === main).eligible, true);
  assert.deepEqual(f.writes().map(row => row.id), [main]);
});

test('a new independent session resolves an uncertain follower write without resending it', async () => {
  const f = scenario();
  f.coordinate();
  f.hook.before = route => route.path === '/api/sync' ? { status: 503, data: 'could not confirm' } : undefined;
  const result = await f.enrollment.add(main, [first], { expectedIncarnation: incarnation });
  assert.equal(result.members[0].status, 'uncertain');
  assert.equal((await f.enrollment.check(result)).members[0].status, 'uncertain');
  f.records.get(first).raw.sync.session = '9'.repeat(16);
  const verified = await f.enrollment.check(result);
  assert.equal(verified.members[0].status, 'failed');
  assert.equal(f.enrollment.candidates({ leaderId: main }).find(row => row.id === first).eligible, true);
  assert.deepEqual(f.writes().map(row => row.id), [first]);
});

test('unavailable late-proof digest never blocks a normally confirmed group creation', async () => {
  let digests = 0;
  const digestInvitation = async () => { digests++; throw Error('Simulated WebCrypto rejection'); };
  const normal = scenario({ digestInvitation });
  assert.equal((await normal.enrollment.create([main, first])).leaderStatus, 'ready');
  assert.equal(digests, 0);

  const ambiguous = scenario({ digestInvitation });
  ambiguous.hook.before = route => route.path === '/api/sync/invite' ? { status: 503, data: 'Unreconciled lamp' } : undefined;
  const result = await ambiguous.enrollment.create([main, first]);
  assert.equal(result.leaderStatus, 'uncertain');
  assert.equal(digests, 1);
  const checksStart = ambiguous.requests.length;
  ambiguous.hook.before = () => undefined;
  assert.equal((await ambiguous.enrollment.check(result)).leaderStatus, 'uncertain');
  assert.ok(ambiguous.requests.slice(checksStart).every(route => route.method === 'GET'));
  assert.deepEqual(ambiguous.writes().map(row => row.id), [main]);
});

test('prepares both solo-only lamps on their advertised Fire slots before creating any membership', async () => {
  const f = scenario();
  const clover = f.records.get(first), edison = f.records.get(main);
  showSoloEffect(clover, 65, 'KaleidoBeat');
  showSoloEffect(edison, 51, 'Induction', { fire: 7 });
  clover.raw.power = false;
  clover.raw.brightness = 109;
  edison.raw.brightness = 183;
  assert.deepEqual(f.enrollment.candidates().map(row => row.needsSharedEffect), [true, true, false, false]);
  const progress = [];
  const result = await f.enrollment.create([first, main, last], { onProgress: message => progress.push(message) });
  assert.deepEqual(result.effectChanges, [
    { id: first, name: 'First lamp', effectName: 'Fire' }, { id: main, name: 'Main lamp', effectName: 'Fire' }
  ]);
  assert.ok(progress.includes('Switching First lamp to Fire for group playback…'));
  assert.deepEqual(f.requests.filter(row => ['/api/sync', '/api/state/patch'].includes(row.path)).map(({ id, path, mode }) => [id, path, mode]), [
    [first, '/api/state/patch', 4], [main, '/api/state/patch', 7], [main, '/api/sync', 0], [first, '/api/sync', 0], [last, '/api/sync', 0]
  ]);
  assert.equal(clover.raw.power, false);
  assert.equal(clover.raw.brightness, 109);
  assert.equal(edison.raw.brightness, 183);
  assert.equal(f.records.get(last).raw.mode, 1);
});

test('adds a prepared member without touching the coordinator playing an existing scene', async () => {
  const f = scenario();
  f.coordinate();
  f.records.get(main).raw.sync.scene = 4;
  const follower = f.records.get(first);
  showSoloEffect(follower, 65, 'KaleidoBeat', { fireAvailable: false });
  const result = await f.enrollment.add(main, [first], { expectedIncarnation: incarnation, expectedMembers: [main] });
  assert.equal(result.members[0].status, 'joined');
  assert.equal(result.effectChanges[0].effectName, 'Pacifica');
  assert.deepEqual(f.patches().map(row => [row.id, row.mode]), [[first, 1]]);
  assert.equal(f.records.get(main).raw.sync.scene, 4);
});

test('checks every selected lamp and the destination before changing effects', async () => {
  const f = scenario();
  f.coordinate();
  showSoloEffect(f.records.get(first), 65, 'KaleidoBeat');
  showSoloEffect(f.records.get(last), 51, 'Induction');
  f.records.get(last).catalog = f.records.get(last).catalog.map(effect => ({ ...effect, available: effect.id > 47 }));
  await assert.rejects(f.enrollment.add(main, [first, last], { expectedIncarnation: incarnation }), /Last lamp did not report an available shared effect/);
  assert.equal(f.patches().length + f.writes().length, 0);

  showSoloEffect(f.records.get(main), 51, 'Induction');
  await assert.rejects(f.enrollment.add(main, [first], { expectedIncarnation: incarnation }), /Main lamp is playing a solo effect/);
  assert.equal(f.patches().length + f.writes().length, 0);
});

test('an uncertain shared-effect switch stops membership and later reconciles without another patch', async () => {
  const f = scenario();
  showSoloEffect(f.records.get(main), 51, 'Induction');
  let unavailable = false;
  f.hook.before = route => unavailable && route.id === main && route.path === '/api/state/current' ?
    { status: 503, data: 'Simulated verification loss' } : undefined;
  f.hook.after = route => {
    if (route.path === '/api/state/patch') { unavailable = true; throw Error('Simulated dropped reply'); }
  };
  await assert.rejects(f.enrollment.create([first, main]), /Main lamp hasn’t confirmed/);
  assert.equal(f.patches().length, 1);
  assert.equal(f.writes().length, 0);
  unavailable = false;
  const recovered = await f.enrollment.create([first, main]);
  assert.equal(recovered.leaderStatus, 'ready');
  assert.deepEqual(recovered.effectChanges, [{ id: main, name: 'Main lamp', effectName: 'Fire' }]);
  assert.equal(f.patches().length, 1);
  assert.deepEqual(f.writes().map(row => row.id), [main, first]);
});
