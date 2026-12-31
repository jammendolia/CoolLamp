import assert from 'node:assert/strict';
import test from 'node:test';
import { GroupConnection, resolveFollowerAddress } from '../src/group-connection.js';

// Invented LAN addresses are needed to exercise the private-IPv4 transport rules.
const leaderId = '110010000002';
const followerId = '120010000002';
const leaderName = 'Main fixture lamp';
const followerName = 'Follower fixture lamp';
const defaultAddress = '192.168.80.20';
const lastAddress = 'http://192.168.80.21';
const removalCandidates = [
  { id: '140010000002', name: 'Former fixture lamp A', address: '192.168.80.22' },
  { id: '150010000002', name: 'Former fixture lamp B', address: '192.168.80.23' }
];
const locateFollower = (discover, signal) => resolveFollowerAddress(discover, signal, { id: followerId, lastAddress });

const catalog = [
  { id: 1, name: 'Pacifica', category: 'calm', speed: true },
  { id: 2, name: 'Aurora', category: 'color', speed: true },
  { id: 3, name: 'Other', category: 'other', speed: false, available: false }
];

test('finds the follower by exact identity and normalizes the discovered LAN origin', async () => {
  const discover = async () => ({ lamps: [
    { id: leaderId, name: followerName, address: '192.168.80.15' },
    { id: followerId, name: 'Changed name', address: 'Fixture-Follower.LOCAL' },
    { id: followerId, address: 'http://fixture-follower.local:80/' }
  ] });
  assert.equal(await locateFollower(discover), 'http://fixture-follower.local');
});

test('falls back to the last locator without a unique matching LAN origin', async () => {
  assert.equal(await locateFollower(), lastAddress);
  assert.equal(await locateFollower(async () => { throw Error('Discovery unavailable'); }), lastAddress);
  assert.equal(await locateFollower(async () => ({ lamps: [
    { id: leaderId, name: followerName, address: '192.168.80.15' },
    { id: followerId, address: 'http://guest:pass@fixture-follower.local/' },
    { id: followerId, address: '8.8.8.8' },
    { id: followerId, address: null }
  ] })), lastAddress);
  assert.equal(await locateFollower(async () => ({ lamps: [
    { id: followerId, address: '192.168.80.15' },
    { id: followerId, address: '192.168.80.16' }
  ] })), lastAddress);
});

test('cancels follower discovery without returning the last locator', async () => {
  const controller = new AbortController();
  let invoked = false;
  const search = locateFollower(() => {
    invoked = true;
    return new Promise(() => {});
  }, controller.signal);
  await Promise.resolve();
  assert.equal(invoked, true);
  controller.abort();
  await assert.rejects(search, { name: 'AbortError' });
  await assert.rejects(locateFollower(() => assert.fail('Discovery started after cancellation'), controller.signal),
    { name: 'AbortError' });
});

function fixture(selected) {
  const raw = {
    stateView: 1, deviceId: leaderId, hostname: 'fixture-leader.local', token: 'test-session', name: leaderName,
    apiVersion: 2, catalogVersion: 1, mode: 1, power: false, brightness: 55,
    effects: catalog.map(({ name }) => name), firmware: { phase: 0 }, audio: { installed: true },
    sync: { version: 2, role: 1, leader: leaderId, scene: 0, sceneCount: 8, sceneSpeed: 63, sceneIntensity: 0,
      scenePrimary: [4, 210, 17], sceneSecondary: [69, 0, 133], incarnation: '1'.repeat(32), order: [
      { id: leaderId, name: 'This lamp', online: true },
      { id: followerId, name: followerName, online: false },
      ...removalCandidates.map(({ id }) => ({ id, name: id, online: false }))
    ] }
  };
  const requests = [];
  const coordinatorAddress = selected?.address ?? defaultAddress;
  const followers = new Map();
  const args = { afterWrite() {}, beforeWrite() {}, beforeRead() {} };
  let revision = 8;
  let nextCommand = 12;
  const revisionState = () => ({
    version: 1, target: raw.deviceId, bootSession: raw.bootSession || '1'.repeat(16),
    revision, nextCommandId: nextCommand.toString(16).padStart(16, '0'),
    mode: raw.mode, brightness: raw.brightness, power: raw.power, syncRole: raw.sync.role
  });
  const descriptor = () => ({
    descriptorVersion: 2, deviceId: raw.deviceId, firmwareVersion: '1.15.17',
    model: { version: 1, id: 'helix', displayName: 'Helix', artworkFamily: 'helix', hardwareRevision: 'rev-a', preconfigured: true },
    state: revisionState(),
    limits: { groupMembers: 32, legacyGroupMembers: 9, localPresence: 16, forwardingHops: 4,
      bleConnections: 1, bleBonds: 3, requestBytes: 1024, responseBytes: 8192, schemaPageEntries: 4,
      schemaPageBytes: 4096, receipts: 8, receiptLifetimeMs: 120000, appearanceWriteIntervalMs: 2000 },
    capabilities: { catalogVersions: [1, 2], sceneVersions: [2, 3],
      control: ['partial-state-v1', 'revision-snapshot-v1', 'command-receipts-v1'],
      persistence: ['per-effect-appearance-v2'], updates: ['https-pinned'], commissioning: ['physical-comparison-v2'] }
  });
  const http = { async request(options) {
    const url = new URL(options.url);
    const fields = Object.fromEntries(new URLSearchParams(options.data));
    requests.push({ method: options.method, host: url.hostname, path: url.pathname, fields,
      session: options.headers['X-Lamp-Token'] });
    if (url.hostname !== coordinatorAddress) {
      const response = followers.get(url.hostname);
      if (!response) throw new Error('Lamp unavailable');
      if (response instanceof Function) return response(url.pathname);
      return { status: 200, data: response };
    }
    if (options.method === 'POST') {
      if (options.headers['X-Lamp-Token'] !== raw.token) return { status: 403, data: 'Refresh the page and try again.' };
      if (url.pathname === '/api/sync/page') {
        assert.deepEqual(fields, { cursor: '0' });
        return args.beforeRead(url.pathname) || { status: 200, data: structuredClone(raw.sync) };
      }
      const refused = args.beforeWrite(url.pathname);
      if (refused) return refused;
      if (url.pathname === '/api/sync/scene') {
        raw.sync.scene = Number(fields.scene);
        raw.sync.sceneSpeed = Number(fields.speed);
        raw.sync.sceneIntensity = Number(fields.intensity);
        raw.sync.scenePrimary = ['r', 'g', 'b'].map(key => Number(fields[key]));
        raw.sync.sceneSecondary = ['r2', 'g2', 'b2'].map(key => Number(fields[key]));
        revision++;
        return args.afterWrite() || { status: 200, data: 'Group scene saved.' };
      }
      if (url.pathname === '/api/group/playback') {
        if (fields.expectedIncarnation !== raw.sync.incarnation || fields.expectedSession !== raw.sync.session) {
          return { status: 409, data: 'Group changed.' };
        }
        const playback = raw.sync.groupPlayback;
        if ('mode' in fields) {
          playback.mode = Number(fields.mode);
          raw.sync.scene = 0;
        }
        if ('power' in fields) playback.power = fields.power === '1';
        if ('brightness' in fields) playback.brightness = Number(fields.brightness);
        revision++;
        return args.afterWrite() || { status: 200, data: 'Group playback saved.' };
      }
      if (url.pathname === '/api/group/revoke') return args.revoke(fields);
      if (url.pathname === '/api/power') {
        raw.power = fields.on === '1';
        revision++;
        return args.afterWrite() || { status: 200, data: raw.power ? 'Light on.' : 'Light off.' };
      }
      if (url.pathname === '/api/preview') {
        const mode = Number(fields.mode);
        if (raw.mode !== mode) raw.sync.scene = 0;
        raw.mode = mode;
        raw.brightness = Number(fields.brightness);
        if (fields.keepPower !== '1') raw.power = true;
        revision++;
        return args.afterWrite() || { status: 200, data: 'Preview applied. Save settings to keep it after restart.' };
      }
      assert.equal(url.pathname, '/api/state/patch');
      assert.equal(fields.target, raw.deviceId);
      assert.equal(fields.bootSession, revisionState().bootSession);
      assert.equal(fields.commandId, revisionState().nextCommandId);
      assert.equal(fields.expectedRevision, String(revision));
      if (raw.sync.scene !== 0) {
        nextCommand++;
        return { status: 409, data: {
          version: 1, target: raw.deviceId, bootSession: fields.bootSession, requestBoot: fields.bootSession,
          commandId: fields.commandId, revision, outcome: 'rejected', executed: false, persisted: false, httpStatus: 409
        } };
      }
      if ('mode' in fields) raw.mode = Number(fields.mode);
      if ('power' in fields) raw.power = fields.power === '1';
      if ('brightness' in fields) raw.brightness = Number(fields.brightness);
      revision++;
      nextCommand++;
      return args.afterWrite() || { status: 200, data: {
        version: 1, target: raw.deviceId, bootSession: fields.bootSession, requestBoot: fields.bootSession,
        commandId: fields.commandId, revision, outcome: 'executed', executed: true, persisted: false, httpStatus: 200
      } };
    }
    const refused = args.beforeRead(url.pathname);
    if (refused) return refused;
    if (url.pathname === '/api/descriptor') return { status: 200, data: descriptor() };
    if (url.pathname === '/api/revision') return { status: 200, data: revisionState() };
    if (url.pathname === '/api/diagnostics') return { status: 200, data: {
      deviceId: raw.deviceId, firmware: { ...raw.firmware }, sync: structuredClone(raw.sync),
      render: { mode: raw.mode, power: raw.power, brightness: raw.brightness }
    } };
    if (url.pathname === '/api/effects') return { status: 200, data: structuredClone(catalog) };
    return { status: 200, data: { ...structuredClone(raw),
      colors: catalog.map(({ id }) => id === raw.mode ? [0, 0, 0, 0] : null),
      effectOptions: catalog.map(({ id }) => id === raw.mode ? [55, 80, 0, 255, 255, 255] : null) } };
  } };
  const memberNames = new Map([[leaderId, leaderName], [followerId, followerName],
    ...removalCandidates.map(member => [member.id, member.name])]);
  const connection = new GroupConnection(http, selected ?? {
    id: leaderId, name: leaderName, address: defaultAddress, removals: removalCandidates,
    memberName: id => memberNames.get(id)
  });
  return { connection, raw, requests, followers, args,
    posts: () => requests.filter(call => call.method === 'POST' && call.path !== '/api/sync/page') };
}

test('routes a second group through its own verified coordinator and member names', async () => {
  const sonataLeft = '160010000002';
  const sonataRight = '170010000002';
  const address = '192.168.80.197';
  const f = fixture({
    id: sonataLeft, name: 'Sonata fixture A', address,
    memberName: id => id === sonataLeft ? 'Sonata fixture A' : 'Sonata fixture B'
  });
  f.raw.deviceId = sonataLeft;
  f.raw.sync.leader = sonataLeft;
  f.raw.sync.version = 3;
  f.raw.sync.order = [{ id: sonataLeft, online: true }, { id: sonataRight, online: true }];
  const group = await f.connection.connect();
  assert.deepEqual(group.members.map(row => row.name), ['Sonata fixture A', 'Sonata fixture B']);
  await f.connection.changeEffect(2);
  assert.equal(f.posts().length, 1);
  assert.equal(f.posts()[0].fields.target, sonataLeft);
  assert.ok(f.requests.every(row => row.host === address));
});

test('connects to the verified coordinator, exposes available effects and named members only', async () => {
  const f = fixture();
  const group = await f.connection.connect();
  assert.deepEqual(group.catalog, [{ id: 1, name: 'Pacifica' }, { id: 2, name: 'Aurora' }]);
  assert.deepEqual(group.members.map(({ name }) => name), [leaderName, followerName, ...removalCandidates.map(row => row.name)]);
  assert.equal(group.incarnation, f.raw.sync.incarnation);
  assert.equal(group.mirror, true);
  assert.equal(group.brightness, 55);
  assert.doesNotMatch(JSON.stringify(group), /test-session|Authorization|token/i);
  assert.deepEqual(f.requests.map(({ method, path }) => [method, path]),
    [['GET', '/api/state/current'], ['GET', '/api/effects'], ['GET', '/api/descriptor']]);
});

test('group controls stay routed to group playback as the coordinator goes solo', async () => {
  const f = fixture();
  Object.assign(f.raw.sync, { paused: false, coordinatorSoloV1: true, session: 'c'.repeat(16), scene: 1,
    groupPlayback: { mode: 1, power: false, brightness: 55, maxEffect: 2 } });
  const group = await f.connection.connect();
  assert.equal(group.coordinatorPaused, false);
  assert.deepEqual(group.catalog.map(effect => effect.id), [1, 2]);

  f.raw.sync.paused = true;
  Object.assign(f.raw, { mode: 3, power: true, brightness: 90 });
  assert.equal((await f.connection.setPower(true)).scene, 1);
  assert.equal((await f.connection.setBrightness(120)).scene, 1);
  const changed = await f.connection.changeEffect(2);
  assert.equal(changed.coordinatorPaused, true);
  assert.deepEqual([changed.effect, changed.power, changed.brightness, changed.mirror], [2, true, 120, true]);
  assert.deepEqual([f.raw.mode, f.raw.power, f.raw.brightness], [3, true, 90]);
  assert.deepEqual(changed.members, group.members);
  assert.equal(changed.incarnation, group.incarnation);
  const fence = { expectedIncarnation: group.incarnation, expectedSession: f.raw.sync.session };
  assert.deepEqual(f.posts().map(({ path, fields }) => [path, fields]), [
    ['/api/group/playback', { ...fence, power: '1' }],
    ['/api/group/playback', { ...fence, brightness: '120' }],
    ['/api/group/playback', { ...fence, mode: '2' }]
  ]);
});

test('a group can turn off or change an effect it no longer supports', async () => {
  const f = fixture();
  Object.assign(f.raw.sync, { paused: true, coordinatorSoloV1: true, session: 'c'.repeat(16),
    groupPlayback: { mode: 3, power: true, brightness: 55, maxEffect: 2 } });
  const group = await f.connection.connect();
  assert.equal(group.effect, 3);
  assert.deepEqual(group.catalog.map(effect => effect.id), [1, 2]);
  assert.equal((await f.connection.setPower(false)).power, false);
  assert.equal((await f.connection.changeEffect(2)).effect, 2);
});

test('the group never falls back to local playback when a separate group state is missing', async () => {
  const f = fixture();
  Object.assign(f.raw.sync, { paused: true, coordinatorSoloV1: true, session: 'c'.repeat(16) });
  await assert.rejects(f.connection.connect(), /did not confirm its playback/);
  assert.deepEqual(f.posts(), []);
});

test('changes the effect on low-heap firmware without rereading full state or changing power or brightness', async () => {
  const f = fixture();
  await f.connection.connect();
  f.args.beforeRead = path => ['/api/state', '/api/state/current', '/api/diagnostics'].includes(path)
    ? { status: 503, data: 'Snapshot memory unavailable.' } : undefined;
  f.args.beforeWrite = path => ['/api/preview', '/api/power'].includes(path)
    ? { status: 503, data: 'Control resources unavailable. No command executed.' } : undefined;
  const from = f.requests.length;
  const group = await f.connection.changeEffect(2);
  assert.equal(group.effect, 2);
  assert.equal(group.power, false);
  assert.equal(f.raw.brightness, 55);
  assert.deepEqual(f.posts(), [{ method: 'POST', host: defaultAddress, path: '/api/state/patch',
    fields: { target: leaderId, bootSession: '1'.repeat(16), commandId: '000000000000000c',
      expectedRevision: '8', scope: 'lamp', mode: '2' }, session: 'test-session' }]);
  assert.deepEqual(new Set(f.requests.slice(from).map(call => call.path)),
    new Set(['/api/revision', '/api/sync/page', '/api/state/patch']));
});

test('group power sets an explicit value and reads it back independently of effect', async () => {
  const f = fixture();
  await f.connection.connect();
  const group = await f.connection.setPower(true);
  assert.equal(group.power, true);
  assert.equal(group.effect, 1);
  await f.connection.setPower(true);
  assert.equal(f.raw.brightness, 55);
  assert.deepEqual(f.posts().map(({ path, fields }) => [path, fields.power, fields.mode, fields.brightness]),
    [['/api/state/patch', '1', undefined, undefined]]);
});

test('group brightness sends only brightness and confirms it without changing effect, power, or saved members', async () => {
  const f = fixture();
  const initial = await f.connection.connect();
  const group = await f.connection.setBrightness(255);
  assert.equal(group.brightness, 255);
  assert.equal(group.effect, initial.effect);
  assert.equal(group.power, initial.power);
  assert.deepEqual(group.members, initial.members);
  assert.deepEqual(f.posts(), [{ method: 'POST', host: defaultAddress, path: '/api/state/patch',
    fields: { target: leaderId, bootSession: '1'.repeat(16), commandId: '000000000000000c',
      expectedRevision: '8', scope: 'lamp', brightness: '255' }, session: 'test-session' }]);
  await f.connection.setBrightness(255);
  assert.equal(f.posts().length, 1);
});

test('group brightness validates the 1–255 scale before starting a connection or write', async () => {
  const f = fixture();
  for (const level of [0, 256, 1.5, '25', null]) {
    await assert.rejects(f.connection.setBrightness(level), /between 1 and 255/);
  }
  assert.equal(f.requests.length, 0);
  await f.connection.connect();
  assert.equal((await f.connection.setBrightness(1)).brightness, 1);
});

test('cancellation during the last preflight read prevents the brightness write and releases its reservation', async () => {
  const f = fixture();
  await f.connection.connect();
  const controller = new AbortController();
  let revisions = 0;
  f.args.beforeRead = path => {
    if (path === '/api/revision' && ++revisions === 2) controller.abort();
  };
  await assert.rejects(f.connection.setBrightness(90, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.posts().length, 0);
  assert.equal(f.connection.snapshot.brightness, 55);
  assert.equal(f.connection.needsCheck, false);
  assert.equal((await f.connection.setBrightness(90)).brightness, 90);
  assert.equal(f.posts().length, 1);
});

test('a brightness write already dispatched still verifies the receipt and resulting state after cancellation', async () => {
  const f = fixture();
  await f.connection.connect();
  const controller = new AbortController();
  f.args.afterWrite = () => controller.abort();
  assert.equal((await f.connection.setBrightness(90, { signal: controller.signal })).brightness, 90);
  assert.equal(f.posts().length, 1);
  assert.equal(f.connection.needsCheck, false);
});

test('unexpected power, effect, membership, or brightness after an ACK stays unconfirmed without replay', async () => {
  for (const alter of [
    raw => { raw.power = true; },
    raw => { raw.mode = 2; },
    raw => { raw.sync.order.pop(); },
    raw => { raw.brightness = 55; }
  ]) {
    const f = fixture();
    await f.connection.connect();
    f.args.afterWrite = () => alter(f.raw);
    await assert.rejects(f.connection.setBrightness(90), error => error.uncertain === true);
    assert.equal(f.connection.snapshot.brightness, 55);
    assert.equal(f.connection.needsCheck, true);
    await assert.rejects(f.connection.setBrightness(98), /Check status/);
    assert.equal(f.posts().length, 1);
  }
});

test('rejects a stale address, a non-coordinator, or an unsupported effect without a write', async () => {
  const other = fixture();
  other.raw.deviceId = followerId;
  await assert.rejects(other.connection.connect(), /different lamp/);
  assert.equal(other.posts().length, 0);
  const follower = fixture();
  follower.raw.sync.role = 2;
  await assert.rejects(follower.connection.connect(), /leading/);
  assert.equal(follower.posts().length, 0);
  const f = fixture();
  await f.connection.connect();
  await assert.rejects(f.connection.changeEffect(3), /unavailable/);
  assert.equal(f.posts().length, 0);
});

test('a new group scene or a changed incarnation cannot be silently overwritten', async () => {
  const f = fixture();
  await f.connection.connect();
  f.raw.sync.scene = 1;
  await assert.rejects(f.connection.changeEffect(2), /group changed/);
  assert.equal(f.posts().length, 0);
  await f.connection.refresh();
  f.raw.sync.scene = 0;
  f.raw.sync.incarnation = '2'.repeat(32);
  await assert.rejects(f.connection.changeEffect(2), /group changed/);
  assert.equal(f.posts().length, 0);
  assert.equal(f.connection.needsCheck, true);
});

test('selecting a Mirror effect from Across the room uses one write and preserves brightness and power', async () => {
  for (const effect of [1, 2]) {
    const f = fixture();
    f.raw.sync.scene = 6;
    const before = await f.connection.connect();
    const after = await f.connection.changeEffect(effect);
    assert.deepEqual(after, { ...before, effect, mirror: true, scene: 0, sceneSettings: { ...before.sceneSettings, scene: 0 } });
    const [post] = f.posts();
    assert.equal(f.posts().length, 1);
    if (effect === before.effect) {
      assert.equal(post.path, '/api/sync/scene');
      assert.equal(post.fields.scene, '0');
    } else {
      assert.equal(post.path, '/api/preview');
      assert.deepEqual(post.fields, { mode: String(effect), brightness: '55', keepPower: '1' });
    }
    await f.connection.changeEffect(effect);
    assert.equal(f.posts().length, 1);
  }
});

test('a preview acknowledgment alone cannot confirm Mirror while playback still reports a scene', async () => {
  const f = fixture();
  f.raw.sync.scene = 6;
  await f.connection.connect();
  f.args.afterWrite = () => { f.raw.sync.scene = 6; };
  await assert.rejects(f.connection.changeEffect(2), error => error.uncertain === true);
  assert.equal(f.connection.snapshot.scene, 6);
  assert.equal(f.connection.needsCheck, true);
  assert.equal(f.posts().length, 1);
});

test('a dropped scene-to-Mirror reply is reconciled without resending the selected effect', async () => {
  const f = fixture();
  f.raw.sync.scene = 6;
  await f.connection.connect();
  f.args.afterWrite = () => { throw Error('Preview reply lost'); };

  await assert.rejects(f.connection.changeEffect(2), { uncertain: true });
  assert.equal(f.connection.snapshot.scene, 6);
  assert.equal(f.connection.needsCheck, true);
  assert.equal(f.posts().length, 1);

  const playback = await f.connection.refresh();
  assert.equal(playback.mirror, true);
  assert.equal(playback.effect, 2);
  assert.equal(playback.power, false);
  assert.equal(f.connection.needsCheck, false);
  assert.equal(f.posts().length, 1);
});

test('an explicit scene-to-Mirror resource refusal does not lock further choices', async () => {
  const f = fixture();
  f.raw.sync.scene = 6;
  await f.connection.connect();
  f.args.beforeWrite = () => ({ status: 503, data: 'HTTP resources unavailable. No command was executed.' });
  await assert.rejects(f.connection.changeEffect(2), /busy/);
  assert.equal(f.connection.snapshot.scene, 6);
  assert.equal(f.connection.needsCheck, false);
  assert.equal(f.posts().length, 1);
});

test('selects an advertised scene then returns to Mirror without changing other group settings', async () => {
  const f = fixture();
  const before = await f.connection.connect();
  assert.equal(before.sceneCatalog[0].id, 0);
  assert.equal(before.sceneCatalog.at(-1).id, 8);
  assert.equal(before.sceneCatalog.some(scene => scene.id === 6 && scene.available), true);
  assert.equal(await f.connection.setScene(0), f.connection.snapshot);
  assert.equal(f.posts().length, 0);
  const playing = await f.connection.setScene(6);
  assert.deepEqual(playing, { ...before, scene: 6, mirror: false, sceneSettings: { ...before.sceneSettings, scene: 6 } });
  assert.deepEqual(await f.connection.setScene(0), before);
  assert.deepEqual(f.posts().map(({ path, fields, session }) => ({ path, fields, session })), ['6', '0'].map(scene => ({
    path: '/api/sync/scene', session: f.raw.token,
    fields: { scene, speed: '63', intensity: '0', r: '4', g: '210', b: '17', r2: '69', g2: '0', b2: '133' }
  })));
});

test('suppresses unsupported scene writes and requires a verified scene configuration', async () => {
  const f = fixture();
  f.raw.audio.installed = false;
  await f.connection.connect();
  assert.equal(f.connection.snapshot.sceneCatalog.find(scene => scene.id === 2).available, true);
  assert.equal(f.connection.snapshot.sceneCatalog.find(scene => scene.id === 3).available, false);
  await assert.rejects(f.connection.setScene(3), /microphone/);
  await assert.rejects(f.connection.setScene(9), /unavailable/);
  delete f.raw.sync.sceneSpeed;
  await assert.rejects(f.connection.setScene(2), /settings could not be verified/);
  assert.equal(f.posts().length, 0);
});

test('checks order, boot and scene settings before reporting the change, and never retries a lost write', async () => {
  for (const alter of [
    () => { throw Error('Lost scene reply'); },
    raw => { raw.sync.order.reverse(); },
    raw => { raw.sync.sceneSecondary[1] = 48; },
    raw => { raw.mode = 2; },
    raw => { raw.brightness = 70; },
    raw => { raw.power = true; },
    raw => { raw.bootSession = '2'.repeat(16); }
  ]) {
    const f = fixture();
    await f.connection.connect();
    f.args.afterWrite = () => alter(f.raw);
    await assert.rejects(f.connection.setScene(5), error => error.uncertain === true);
    assert.equal(f.connection.snapshot.scene, 0);
    assert.equal(f.connection.needsCheck, true);
    await assert.rejects(f.connection.setScene(2), /Check status/);
    assert.equal(f.posts().length, 1);
    assert.equal((await f.connection.refresh()).scene, 5);
    assert.equal(f.posts().length, 1);
  }
});

test('checks current group and abort signal before dispatching a scene write', async () => {
  const f = fixture();
  await f.connection.connect();
  const controller = new AbortController();
  f.args.beforeRead = path => { if (path === '/api/revision') controller.abort(); };
  await assert.rejects(f.connection.setScene(5, { signal: controller.signal }), { name: 'AbortError' });
  f.args.beforeRead = () => {};
  f.raw.sync.order.reverse();
  await assert.rejects(f.connection.setScene(5), /group changed/);
  assert.equal(f.posts().length, 0);
  assert.equal(f.connection.needsCheck, true);
});

test('scene power is a single absolute command with the active scene preserved', async () => {
  const f = fixture();
  f.raw.sync.scene = 1;
  const before = await f.connection.connect();
  assert.deepEqual(await f.connection.setPower(true), { ...before, power: true });
  assert.deepEqual(await f.connection.setPower(false), before);
  assert.deepEqual(f.posts().map(({ path, fields }) => ({ path, fields })), [
    { path: '/api/power', fields: { on: '1' } }, { path: '/api/power', fields: { on: '0' } }
  ]);
  f.args.afterWrite = () => { f.raw.sync.scene = 0; };
  await assert.rejects(f.connection.setPower(true), error => error.uncertain === true);
  assert.equal(f.connection.snapshot.scene, 1);
  assert.equal(f.posts().length, 3);
});

test('scene brightness preserves the underlying effect, live power, palette and member order', async () => {
  for (const power of [false, true]) {
    const f = fixture();
    f.raw.sync.scene = 6;
    f.raw.power = power;
    f.raw.mode = 2;
    const before = await f.connection.connect();
    await f.connection.setBrightness(before.brightness);
    assert.equal(f.posts().length, 0);
    const start = f.requests.length;
    assert.deepEqual(await f.connection.setBrightness(89), { ...before, brightness: 89 });
    assert.deepEqual(f.requests.slice(start).map(({ path }) => path),
      ['/api/revision', '/api/sync/page', '/api/revision', '/api/preview', '/api/revision', '/api/sync/page']);
    assert.deepEqual(f.posts().map(({ path, fields, session }) => ({ path, fields, session })), [{
      path: '/api/preview', fields: { mode: '2', brightness: '89', keepPower: '1' }, session: f.raw.token
    }]);
  }
});

test('scene brightness refuses a stale scene, group or effect before a write', async () => {
  for (const alter of [
    raw => { raw.sync.scene = 0; }, raw => { raw.sync.scene = 2; }, raw => { raw.sync.sceneSpeed = 22; },
    raw => { raw.mode = 2; }, raw => { raw.sync.order.reverse(); }, raw => { raw.sync.incarnation = '2'.repeat(32); }
  ]) {
    const f = fixture();
    f.raw.sync.scene = 6;
    await f.connection.connect();
    alter(f.raw);
    await assert.rejects(f.connection.setBrightness(89), /group changed/);
    assert.equal(f.connection.needsCheck, true);
    assert.equal(f.posts().length, 0);
  }
});

test('scene brightness rechecks critical state right before dispatch', async () => {
  for (const alter of [raw => { raw.mode = 2; }, raw => { raw.power = true; }, raw => { raw.bootSession = '2'.repeat(16); }]) {
    const f = fixture();
    f.raw.sync.scene = 6;
    await f.connection.connect();
    let checks = 0;
    f.args.beforeRead = path => { if (path === '/api/revision' && ++checks === 2) alter(f.raw); };
    await assert.rejects(f.connection.setBrightness(89), /changed/);
    assert.equal(f.connection.needsCheck, true);
    assert.equal(f.posts().length, 0);
  }
});

test('scene brightness leaves a lost reply or changed readback for an explicit status check', async () => {
  for (const alter of [
    () => { throw Error('Lost scene brightness reply'); },
    raw => { raw.sync.scene = 0; }, raw => { raw.sync.sceneSecondary[0] = 120; }, raw => { raw.power = true; },
    raw => { raw.mode = 1; }, raw => { raw.sync.order.reverse(); }, raw => { raw.brightness = 45; }
  ]) {
    const f = fixture();
    f.raw.sync.scene = 6;
    f.raw.mode = 2;
    await f.connection.connect();
    f.args.afterWrite = () => alter(f.raw);
    await assert.rejects(f.connection.setBrightness(89), error => error.uncertain === true);
    assert.equal(f.connection.snapshot.brightness, 55);
    assert.equal(f.connection.needsCheck, true);
    await assert.rejects(f.connection.setBrightness(97), /Check status/);
    assert.equal(f.posts().length, 1);
    assert.equal((await f.connection.refresh()).brightness, f.raw.brightness);
    assert.equal(f.posts().length, 1);
  }
});

test('a mode change in the legacy write gap is detected after the firmware exits the scene', async () => {
  const f = fixture();
  f.raw.sync.scene = 6;
  await f.connection.connect();
  f.args.beforeWrite = path => { if (path === '/api/preview') f.raw.mode = 2; };
  await assert.rejects(f.connection.setBrightness(89), error => error.uncertain === true);
  assert.equal(f.raw.sync.scene, 0);
  assert.equal(f.connection.snapshot.scene, 6);
  assert.equal(f.connection.needsCheck, true);
  assert.equal((await f.connection.refresh()).scene, 0);
  assert.equal(f.posts().length, 1);
});

test('a confirmed resource refusal permits a later explicit tap without a duplicate write', async () => {
  const f = fixture();
  await f.connection.connect();
  f.args.beforeWrite = () => ({ status: 503, data: 'Control resources unavailable. No command executed.' });
  await assert.rejects(f.connection.changeEffect(2), /busy/);
  assert.equal(f.connection.snapshot.effect, 1);
  assert.equal(f.connection.needsCheck, false);
  assert.equal(f.posts().length, 1);
  f.args.beforeWrite = () => {};
  assert.equal((await f.connection.changeEffect(2)).effect, 2);
  assert.equal(f.posts().length, 2);
});

test('a read-only refresh sees the coordinator’s current playback and member state', async () => {
  const f = fixture();
  await f.connection.connect();
  await f.connection.refresh();
  f.raw.mode = 2;
  f.raw.brightness = 75;
  f.raw.power = true;
  f.raw.sync.scene = 5;
  f.raw.sync.order.find(member => member.id === followerId).online = true;

  const from = f.requests.length;
  const snapshot = await f.connection.refresh({ signal: new AbortController().signal });
  assert.deepEqual(f.requests.slice(from).map(({ path }) => path), ['/api/revision', '/api/sync/page']);
  assert.equal(snapshot.effect, 2);
  assert.equal(snapshot.brightness, 75);
  assert.equal(snapshot.power, true);
  assert.equal(snapshot.scene, 5);
  assert.equal(snapshot.members.find(member => member.id === followerId).online, true);
  assert.equal(f.posts().length, 0);
});

test('cancels a poll before dispatching a read or before requesting the group page', async () => {
  const f = fixture();
  const confirmed = await f.connection.connect();
  const from = f.requests.length;
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(f.connection.refresh({ signal: stopped.signal }), { name: 'AbortError' });
  assert.equal(f.requests.length, from);

  const interrupted = new AbortController();
  f.args.beforeRead = path => { if (path === '/api/revision') interrupted.abort(); };
  await assert.rejects(f.connection.refresh({ signal: interrupted.signal }), { name: 'AbortError' });
  assert.deepEqual(f.requests.slice(from).map(({ path }) => path), ['/api/revision']);
  assert.equal(f.connection.snapshot, confirmed);
  assert.equal(f.connection.needsCheck, false);
});

test('ignores an obsolete group page after a cancelled poll', async () => {
  const f = fixture();
  const confirmed = await f.connection.connect();
  const controller = new AbortController();
  f.raw.mode = 2;
  f.raw.sync.scene = 5;
  f.args.beforeRead = path => { if (path === '/api/sync/page') controller.abort(); };

  await assert.rejects(f.connection.refresh({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.connection.snapshot, confirmed);
  assert.equal(f.posts().length, 0);
  f.args.beforeRead = () => {};
  assert.equal((await f.connection.refresh()).scene, 5);
});

test('an interrupted session refresh retains the write guard and previous snapshot', async () => {
  const f = fixture();
  const confirmed = await f.connection.connect();
  const controller = new AbortController();
  f.raw.bootSession = '2'.repeat(16);
  f.raw.token = 'new-session';
  f.raw.sync.scene = 5;
  f.args.beforeRead = path => { if (path === '/api/state/current') controller.abort(); };

  const from = f.requests.length;
  await assert.rejects(f.connection.refresh({ signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(f.requests.slice(from).map(({ path }) => path), ['/api/revision', '/api/state/current']);
  assert.equal(f.connection.snapshot, confirmed);
  assert.equal(f.connection.needsCheck, true);
  await assert.rejects(f.connection.setScene(2), /Check status/);
  assert.equal(f.posts().length, 0);
  f.args.beforeRead = () => {};
  assert.equal((await f.connection.refresh()).scene, 5);
  assert.equal(f.connection.needsCheck, false);
});

test('a reboot requires a verified session refresh before any change is sent', async () => {
  const f = fixture();
  await f.connection.connect();
  f.raw.bootSession = '2'.repeat(16);
  f.raw.token = 'new-session';
  await assert.rejects(f.connection.changeEffect(2), /connection changed/);
  assert.equal(f.connection.needsCheck, true);
  assert.equal(f.posts().length, 0);
  await f.connection.refresh();
  assert.equal(f.connection.needsCheck, false);
  assert.equal((await f.connection.changeEffect(2)).effect, 2);
  assert.equal(f.posts()[0].session, 'new-session');
});

test('a lost command reply keeps the confirmed effect until an explicit status read', async () => {
  const f = fixture();
  await f.connection.connect();
  f.args.afterWrite = () => { throw new Error('Connection reset'); };
  await assert.rejects(f.connection.changeEffect(2), error => error.uncertain === true);
  assert.equal(f.connection.snapshot.effect, 1);
  assert.equal(f.connection.needsCheck, true);
  await assert.rejects(f.connection.changeEffect(2), /Check status/);
  assert.equal(f.posts().length, 1);
  const current = await f.connection.refresh();
  assert.equal(current.effect, 2);
  assert.equal(f.connection.needsCheck, false);
  assert.equal(f.posts().length, 1);
});

test('an ACK cannot confirm an effect that changed the lamp power unexpectedly', async () => {
  const f = fixture();
  await f.connection.connect();
  f.args.afterWrite = () => { f.raw.power = true; };
  await assert.rejects(f.connection.changeEffect(2), error => error.uncertain === true);
  assert.equal(f.connection.snapshot.power, false);
  assert.equal(f.connection.needsCheck, true);
  assert.equal(f.posts().length, 1);
});

test('the removal check reads known devices and retains offline and still-following results', async () => {
  const f = fixture();
  const [offline, member] = removalCandidates;
  f.followers.set(member.address, { deviceId: member.id, sync: { version: 2, role: 2, leader: leaderId } });
  await f.connection.connect();
  const from = f.requests.length;
  assert.deepEqual(await f.connection.checkRemovals(), [
    { id: offline.id, name: offline.name, status: 'waiting' },
    { id: member.id, name: member.name, status: 'still-member' }
  ]);
  assert.equal(f.posts().length, 0);
  assert(f.requests.slice(from).every(call => call.method === 'GET'));
  assert(!f.requests.some(call => call.host === new URL(lastAddress).hostname));
  assert.equal(f.connection.snapshot.members.length, 4);
});

test('a confirmed departure or an absent coordinator entry is reported and never pruned', async () => {
  const f = fixture();
  const [departed, absent] = removalCandidates;
  f.followers.set(departed.address, path => path === '/api/state/current' ? { status: 404 } :
    { status: 200, data: { deviceId: departed.id, sync: { version: 2, role: 0, leader: '' } } });
  f.raw.sync.order = f.raw.sync.order.filter(lamp => lamp.id !== absent.id);
  await f.connection.connect();
  assert.deepEqual(await f.connection.checkRemovals(), [
    { id: departed.id, name: departed.name, status: 'departed' },
    { id: absent.id, name: absent.name, status: 'cleared' }
  ]);
  assert.equal(f.posts().length, 0);
  assert(!f.requests.some(call => call.host === absent.address));
  assert(f.raw.sync.order.some(member => member.id === departed.id));
});

test('a different identity or a recreated group cannot confirm a removal', async () => {
  const f = fixture();
  const [candidate] = removalCandidates;
  f.followers.set(candidate.address, { deviceId: followerId, sync: { version: 2, role: 0, leader: '' } });
  await f.connection.connect();
  assert.equal((await f.connection.checkRemovals())[0].status, 'waiting');
  f.followers.set(candidate.address, () => {
    f.raw.sync.incarnation = '3'.repeat(32);
    return { status: 200, data: { deviceId: candidate.id, sync: { version: 2, role: 0, leader: '' } } };
  });
  await assert.rejects(f.connection.checkRemovals(), /group changed/);
  assert.equal(f.posts().length, 0);
});

function removalSupport(f, target = removalCandidates[0].id) {
  const session = '0123456789abcdef';
  Object.assign(f.raw.sync, { offlineRevocationV1: true, revokedMembers: [], session });
  const apply = () => {
    f.raw.sync.order = f.raw.sync.order.filter(member => member.id !== target);
    f.raw.sync.revokedMembers.push(target);
    f.raw.sync.session = 'fedcba9876543210';
  };
  f.args.revoke = () => {
    apply();
    return { status: 200, data: { removed: true, persisted: true } };
  };
  return { target, session, apply };
}

test('permanently removes the exact offline member and verifies the roster and revocation', async () => {
  const f = fixture();
  const { target, session } = removalSupport(f);
  const before = await f.connection.connect();
  assert.equal(before.offlineRevocationV1, true);
  assert.equal(before.members.find(member => member.id === target).name, removalCandidates[0].name);

  const start = f.requests.length;
  const after = await f.connection.revokeOfflineMember(target);
  assert.deepEqual(after.members, before.members.filter(member => member.id !== target));
  assert.deepEqual(after.revokedMembers, [target]);
  assert.notEqual(after.session, session);
  assert.equal(f.connection.pendingOfflineRemoval, null);
  assert.equal(f.connection.needsCheck, false);
  assert.deepEqual(f.requests.slice(start).map(({ path }) => path),
    ['/api/revision', '/api/sync/page', '/api/group/revoke', '/api/revision', '/api/sync/page']);
  assert.deepEqual(f.posts(), [{
    method: 'POST', host: defaultAddress, path: '/api/group/revoke', session: f.raw.token,
    fields: { target, order: before.members.map(member => member.id).join(','), session,
      expectedIncarnation: before.incarnation, confirm: 'REVOKE' }
  }]);
});

test('never attempts permanent removal without verified support or an eligible identity', async () => {
  const unsupported = fixture();
  assert.equal((await unsupported.connection.connect()).offlineRevocationV1, false);
  await assert.rejects(unsupported.connection.revokeOfflineMember(removalCandidates[0].id), /does not support/);
  assert.equal(unsupported.posts().length, 0);

  const f = fixture();
  const { target } = removalSupport(f);
  f.raw.sync.order.find(member => member.id === target).online = true;
  await f.connection.connect();
  for (const id of [leaderId, target, '990010000001', target.slice(6)]) {
    await assert.rejects(f.connection.revokeOfflineMember(id), /choose an offline member/i);
  }
  assert.equal(f.posts().length, 0);
});

test('suppresses removal when the freshly read coordinator group has changed', async () => {
  for (const alter of [
    (raw, id) => { raw.sync.order.find(member => member.id === id).online = true; },
    raw => { raw.sync.session = 'a'.repeat(16); },
    raw => { raw.sync.incarnation = 'a'.repeat(32); },
    raw => { raw.sync.order.reverse(); },
    raw => { raw.sync.revokedMembers = [raw.deviceId]; },
    raw => { raw.sync.membershipLocked = true; }
  ]) {
    const f = fixture();
    const { target } = removalSupport(f);
    await f.connection.connect();
    alter(f.raw, target);
    await assert.rejects(f.connection.revokeOfflineMember(target), /group changed|update to finish/i);
    assert.equal(f.posts().length, 0);
    assert.equal(f.connection.pendingOfflineRemoval, null);
  }
});

test('requires exact proof after a lost reply and reconciles after reconnect without replaying', async () => {
  const f = fixture();
  const { target } = removalSupport(f);
  await f.connection.connect();
  f.args.revoke = () => {
    f.raw.sync.order = f.raw.sync.order.filter(member => member.id !== target);
    throw Error('Response lost');
  };
  await assert.rejects(f.connection.revokeOfflineMember(target), error => error.uncertain === true);
  assert.deepEqual(f.connection.pendingOfflineRemoval, { id: target, name: removalCandidates[0].name });
  assert.equal(f.connection.needsCheck, true);
  await f.connection.connect();
  assert.equal(f.connection.needsCheck, true);
  await assert.rejects(f.connection.revokeOfflineMember(target), error => error.uncertain === true);

  f.raw.sync.revokedMembers = [target];
  f.raw.sync.session = 'fedcba9876543210';
  f.raw.sync.order.reverse();
  await f.connection.refresh();
  assert.equal(f.connection.needsCheck, true);
  f.raw.sync.order.reverse();
  assert.deepEqual((await f.connection.refresh()).revokedMembers, [target]);
  assert.equal(f.connection.needsCheck, false);
  assert.equal(f.connection.pendingOfflineRemoval, null);
  assert.equal(f.posts().length, 1);
});

test('confirms a successful write after a dropped reply with one independent readback', async () => {
  const f = fixture();
  const { target, apply } = removalSupport(f);
  await f.connection.connect();
  f.args.revoke = () => { apply(); throw Error('Response lost'); };
  assert.deepEqual((await f.connection.revokeOfflineMember(target)).revokedMembers, [target]);
  assert.equal(f.posts().length, 1);
});

test('a confirmed rejection clears the guard only with an unchanged group, while a 5xx stays unconfirmed', async () => {
  const f = fixture();
  const { target } = removalSupport(f);
  await f.connection.connect();
  f.args.revoke = () => ({ status: 409, data: 'Removal rejected' });
  await assert.rejects(f.connection.revokeOfflineMember(target), /declined the removal/);
  assert.equal(f.connection.pendingOfflineRemoval, null);
  f.args.revoke = () => ({ status: 503, data: 'Save unconfirmed' });
  await assert.rejects(f.connection.revokeOfflineMember(target), error => error.uncertain === true);
  assert.equal(f.connection.pendingOfflineRemoval.id, target);
  assert.equal(f.posts().length, 2);
});
