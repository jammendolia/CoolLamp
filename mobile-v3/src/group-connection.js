import { effectAvailable, selectableCatalog } from '../../mobile/src/catalog.js';
import { isConfirmedPreexecutionRefusal, LampExperienceSession } from '../../mobile/src/experience-contracts.js';
import { availableGroupScenes, groupSceneSettings } from '../../mobile/src/group-scenes.js';
import { lampAddress } from '../../mobile/src/lamps.js';
import { WifiTransport } from '../../mobile/src/wifi.js';

export const defaultPassword = 'coollamp';
// The native Bonjour browse normally finishes after eight seconds.
const followerDiscoveryTimeoutMs = 9000;

const isId = value => typeof value === 'string' && /^[\da-f]{12}$/.test(value);
const isSession = value => typeof value === 'string' && /^[\da-f]{16}$/.test(value) && !/^0+$/.test(value);
const isIncarnation = value => typeof value === 'string' && /^[\da-f]{32}$/.test(value) && !/^0+$/.test(value);
const isBrightness = value => Number.isInteger(value) && value >= 1 && value <= 255;
const json = value => typeof value === 'string' ? JSON.parse(value) : value;

function sceneSettings(sync) {
  try {
    // Explicit fields prevent the catalog helper's UI defaults from passing as readback.
    const value = groupSceneSettings(null, { scene: sync.scene, speed: sync.sceneSpeed, intensity: sync.sceneIntensity,
      primary: sync.scenePrimary, secondary: sync.sceneSecondary });
    return Object.freeze({ ...value, primary: Object.freeze([...value.primary]), secondary: Object.freeze([...value.secondary]) });
  } catch {
    return null;
  }
}

function sameScene(expected, observed) {
  return !!expected && !!observed && expected.scene === observed.scene && expected.speed === observed.speed &&
    expected.intensity === observed.intensity && expected.primary.every((channel, index) => channel === observed.primary[index]) &&
    expected.secondary.every((channel, index) => channel === observed.secondary[index]);
}

const orderedMemberIds = members => members.map(member => member.id).join(',');

function sameGroup(expected, observed) {
  return expected.incarnation === observed.incarnation && expected.groupVersion === observed.groupVersion &&
    expected.members.length === observed.members.length && expected.members.every((member, index) => member.id === observed.members[index].id);
}

// Bonjour only produces an address hint. The caller verifies the lamp's identity and membership.
export async function resolveFollowerAddress(discover, signal, { id, lastAddress }) {
  signal?.throwIfAborted();
  if (!isId(id)) throw new Error('Select a verified follower.');
  const fallback = lastAddress ? lampAddress(lastAddress) : null;
  if (typeof discover !== 'function') return fallback;
  let timer;
  let cancel;
  try {
    const limit = new Promise((resolve, reject) => {
      timer = setTimeout(resolve, followerDiscoveryTimeoutMs);
      cancel = () => reject(signal.reason);
      signal?.addEventListener('abort', cancel, { once: true });
    });
    const result = await Promise.race([Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return discover();
    }), limit]);
    signal?.throwIfAborted();
    const addresses = new Set();
    for (const lamp of Array.isArray(result?.lamps) ? result.lamps : []) {
      if (lamp?.id !== id || typeof lamp.address !== 'string') continue;
      try { addresses.add(lampAddress(lamp.address)); } catch { /* Skip malformed or non-LAN addresses. */ }
    }
    return addresses.size === 1 ? addresses.values().next().value : fallback;
  } catch {
    signal?.throwIfAborted();
    return fallback;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

function readSnapshot(lamp, raw, { id: target, name: label, memberName }) {
  const sync = raw?.sync;
  if (lamp.identity !== target || raw?.deviceId !== target || ![2, 3].includes(sync?.version) ||
      sync.role !== 1 || sync.leader !== target || !isIncarnation(sync.incarnation)) {
    throw new Error(`Could not confirm that ${label} is leading this group.`);
  }
  if (!Array.isArray(sync.order) || !sync.order.length || sync.order.length > 32 ||
      !sync.order.some(member => member?.id === target) || sync.order.some(member => !isId(member?.id) || typeof member.online !== 'boolean') ||
      new Set(sync.order.map(member => member.id)).size !== sync.order.length ||
      !Number.isInteger(raw.mode) || !isBrightness(raw.brightness) || typeof raw.power !== 'boolean' ||
      !Number.isInteger(sync.scene) || sync.scene < 0) {
    throw new Error(`${label} returned incomplete group settings.`);
  }
  const coordinatorSoloV1 = sync.coordinatorSoloV1 === true;
  const playback = coordinatorSoloV1 ? sync.groupPlayback : raw;
  if (coordinatorSoloV1 && (!isSession(sync.session) || typeof sync.paused !== 'boolean' ||
      !Number.isInteger(playback?.mode) || playback.mode < 1 || playback.mode > 255 || !isBrightness(playback.brightness) ||
      typeof playback.power !== 'boolean' || !Number.isInteger(playback.maxEffect) ||
      playback.maxEffect < 1 || playback.maxEffect > 255)) {
    throw new Error('The group did not confirm its playback settings.');
  }
  const catalog = selectableCatalog(lamp.catalog)
    .filter(({ id }) => !coordinatorSoloV1 || id <= playback.maxEffect)
    .map(({ id, name }) => Object.freeze({ id, name }));
  const settings = sceneSettings(sync);
  const microphone = (raw.audio ?? lamp.raw?.audio)?.installed === true;
  const sceneCatalog = availableGroupScenes(sync).map(scene => {
    const unavailableReason = !settings ? 'The group’s scene settings could not be verified.' :
      scene.audio && !scene.optionalAudio && !microphone ? `This scene needs a microphone in ${label}.` : '';
    return Object.freeze({ ...scene, available: !unavailableReason, ...(unavailableReason && { unavailableReason }) });
  });
  const members = sync.order.map(({ id, name, online }) => Object.freeze({
    id, name: memberName(id) || (typeof name === 'string' ? name.slice(0, 96) : id), online
  }));
  const revoked = sync.revokedMembers;
  const offlineRevocationV1 = sync.offlineRevocationV1 === true && isSession(sync.session) &&
    Array.isArray(revoked) && revoked.length <= 32 && new Set(revoked).size === revoked.length &&
    revoked.every(id => isId(id) && !members.some(member => member.id === id));
  return Object.freeze({
    effect: playback.mode,
    power: playback.power,
    brightness: playback.brightness,
    coordinatorSoloV1,
    coordinatorPaused: coordinatorSoloV1 && sync.paused,
    catalog: Object.freeze(catalog),
    scene: sync.scene,
    sceneCatalog: Object.freeze(sceneCatalog),
    sceneSettings: settings,
    mirror: sync.scene === 0,
    members: Object.freeze(members),
    groupVersion: sync.version,
    incarnation: sync.incarnation,
    session: offlineRevocationV1 || coordinatorSoloV1 ? sync.session : null,
    offlineRevocationV1,
    revokedMembers: Object.freeze(offlineRevocationV1 ? [...revoked] : []),
    busy: sync.membershipLocked === true || raw.calibration?.active === true || [1, 3, 4].includes(raw.firmware?.phase)
  });
}

async function readDiagnostics(lamp, target) {
  const diagnostics = json(await lamp.request('/api/diagnostics'));
  return readSnapshot(lamp, { ...diagnostics?.render, deviceId: diagnostics?.deviceId,
    sync: diagnostics?.sync, audio: diagnostics?.audio, firmware: diagnostics?.firmware }, target);
}

function changedGroup() {
  return new Error('The group changed. Check status before trying again.');
}

function changedSession(label) {
  return Object.assign(new Error(`${label}’s connection changed. Check status before trying again.`), { staleSession: true });
}

function readError(error, label) {
  if (error.confirmed && error.status === 503) return new Error(`${label} is busy. Try again in a moment.`);
  return error;
}

function candidateStatus(raw, candidate, target) {
  const sync = raw?.sync;
  if (raw?.deviceId !== candidate.id || ![1, 2, 3].includes(sync?.version)) return 'waiting';
  if (sync.role === 0 && sync.leader === '') return 'departed';
  if (sync.role === 1 && sync.leader === candidate.id) return 'departed';
  if (sync.role !== 2 || !isId(sync.leader) || sync.leader === candidate.id) return 'waiting';
  return sync.leader === target ? 'still-member' : 'departed';
}

async function readCandidate(http, candidate, target) {
  const address = lampAddress(candidate.address);
  const deadline = performance.now() + 4500;
  const options = {
    method: 'GET',
    headers: { Authorization: 'Basic ' + btoa('lamp:' + defaultPassword) },
    connectTimeout: 2200,
    readTimeout: 3000,
    responseType: 'text',
    disableRedirects: true
  };
  let timeout;
  try {
    const read = async () => {
      let reply = await http.request({ ...options, url: address + '/api/state/current' });
      if (reply?.status === 404) {
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) return 'waiting';
        reply = await http.request({ ...options, url: address + '/api/state',
          connectTimeout: Math.min(options.connectTimeout, remaining), readTimeout: Math.min(options.readTimeout, remaining) });
      }
      if (reply?.status !== 200) return 'waiting';
      const raw = typeof reply.data === 'string' ? JSON.parse(reply.data) : reply.data;
      return candidateStatus(raw, candidate, target);
    };
    return await Promise.race([read(), new Promise(resolve => { timeout = setTimeout(() => resolve('waiting'), 4500); })]);
  } catch {
    return 'waiting';
  } finally {
    clearTimeout(timeout);
  }
}

export class GroupConnection {
  #http;
  #target;
  #address;
  #removals;
  #lamp = null;
  #experience = null;
  #snapshot = null;
  #working = false;
  #needsCheck = false;
  #pendingOfflineRemoval = null;
  #beforeWrite = null;

  constructor(http, { id, name = 'CoolLamp', address = '', memberName = () => null, removals = [] } = {}) {
    if (!isId(id) || typeof memberName !== 'function') throw new Error('Select a verified group.');
    this.#http = http;
    this.#target = Object.freeze({ id, name, memberName });
    this.#address = address;
    this.#removals = removals;
  }

  get id() { return this.#target.id; }

  get name() { return this.#target.name; }

  get snapshot() { return this.#snapshot; }
  get needsCheck() { return this.#needsCheck; }
  get pendingOfflineRemoval() { return this.#pendingOfflineRemoval?.member ?? null; }

  async #run(work) {
    if (this.#working) throw new Error('Wait for the current group request to finish.');
    this.#working = true;
    try {
      return await work();
    } finally {
      this.#working = false;
    }
  }

  #connected() {
    if (!this.#lamp) throw new Error(`Connect to ${this.name} first.`);
    return this.#lamp;
  }

  async #liveGroup(lamp, signal) {
    signal?.throwIfAborted();
    const revision = await this.#experience.fresh();
    signal?.throwIfAborted();
    if (revision.bootSession !== this.#experience.descriptor.state.bootSession) throw changedSession(this.name);
    if (revision.syncRole !== 1) throw new Error(`Could not confirm that ${this.name} is leading this group.`);
    let sync;
    try {
      // Firmware uses POST to authenticate this read-only group page. It changes no group settings.
      sync = json(await lamp.request('/api/sync/page', { cursor: 0 }));
    } catch (error) {
      if (error.confirmed && error.status === 403) throw changedSession(this.name);
      throw error;
    }
    signal?.throwIfAborted();
    return { revision, snapshot: readSnapshot(lamp, { ...revision, deviceId: revision.target, sync }, this.#target) };
  }

  async connect(address = this.#address, password = defaultPassword) {
    return this.#run(async () => {
      const localAddress = lampAddress(address.trim());
      await this.#lamp?.disconnect();
      this.#lamp = null;
      this.#experience = null;
      const lamp = new WifiTransport(this.#http);
      try {
        await lamp.connect(localAddress, password, this.id, { currentStateRead: true, timeoutMs: 10000 });
        clearTimeout(lamp.timer);
        const snapshot = readSnapshot(lamp, lamp.raw, this.#target);
        const experience = new LampExperienceSession({ request: (path, data) =>
          lamp.request(path, data, undefined, path === '/api/state/patch' ? this.#beforeWrite : null)
        }, this.id);
        const descriptor = await experience.negotiate();
        if (!descriptor.capabilities.control.includes('command-receipts-v1') ||
            !descriptor.capabilities.control.includes('partial-state-v1')) {
          throw new Error(`${this.name} needs an update to confirm group changes.`);
        }
        this.#snapshot = snapshot;
        this.#lamp = lamp;
        this.#experience = experience;
        this.#settleOfflineRemoval(snapshot);
        this.#needsCheck = this.#pendingOfflineRemoval !== null;
        return this.#snapshot;
      } catch (error) {
        await lamp.disconnect();
        throw error;
      }
    });
  }

  async refresh({ signal } = {}) {
    return this.#run(async () => {
      const checkCurrent = () => signal?.throwIfAborted();
      checkCurrent();
      const lamp = this.#connected();
      let current;
      try {
        current = await this.#liveGroup(lamp, signal);
      } catch (error) {
        checkCurrent();
        if (!error.staleSession) throw readError(error, this.name);
        this.#needsCheck = true;
        await lamp.refresh(this.id, true, signal && (() => !signal.aborted)).catch(error => {
          checkCurrent();
          throw error;
        });
        checkCurrent();
        await this.#experience.negotiate();
        current = await this.#liveGroup(lamp, signal);
      }
      if (this.#experience.pending) {
        checkCurrent();
        await this.#experience.retireUncertainAfterSnapshot();
        current = await this.#liveGroup(lamp, signal);
      }
      checkCurrent();
      this.#snapshot = current.snapshot;
      this.#settleOfflineRemoval(current.snapshot);
      this.#needsCheck = this.#pendingOfflineRemoval !== null;
      return this.#snapshot;
    });
  }

  async changeEffect(id) {
    if (!Number.isInteger(id)) throw new Error(`Choose an effect from ${this.name}.`);
    return this.#change('mode', id);
  }

  async setPower(on) {
    if (typeof on !== 'boolean') throw new Error('Choose On or Off.');
    return this.#change('power', on);
  }

  async setBrightness(level, { signal } = {}) {
    if (!isBrightness(level)) throw new Error('Choose a brightness level between 1 and 255.');
    return this.#change('brightness', level, signal);
  }

  async setScene(id, { signal } = {}) {
    if (!Number.isInteger(id) || id < 0) throw new Error('Choose a group scene.');
    return this.#run(async () => {
      const lamp = this.#connected();
      const opened = this.#snapshot;
      const before = await this.#preflight(lamp, signal);
      if (!sameGroup(opened, before.snapshot)) {
        this.#needsCheck = true;
        throw changedGroup();
      }
      return this.#applyScene(lamp, before, id, signal);
    });
  }

  #applyScene(lamp, before, id, signal) {
    const current = before.snapshot;
    const choice = current.sceneCatalog.find(scene => scene.id === id);
    if (!choice) throw new Error(`That scene is unavailable on ${this.name}.`);
    if (!choice.available) throw new Error(choice.unavailableReason);
    if (current.scene === id) return current;
    const settings = { ...current.sceneSettings, scene: id };
    const [r, g, b] = settings.primary;
    const [r2, g2, b2] = settings.secondary;
    return this.#verifyGroupRoute(lamp, before, '/api/sync/scene',
      { scene: id, speed: settings.speed, intensity: settings.intensity, r, g, b, r2, g2, b2 },
      { sceneSettings: settings, power: current.power }, signal);
  }

  async #preflight(lamp, signal) {
    signal?.throwIfAborted();
    if (this.#needsCheck) throw new Error('Check status before sending another group change.');
    const openedIncarnation = this.#snapshot.incarnation;
    let before;
    try {
      before = await this.#liveGroup(lamp, signal);
    } catch (error) {
      if (error.staleSession) this.#needsCheck = true;
      signal?.throwIfAborted();
      throw readError(error, this.name);
    }
    signal?.throwIfAborted();
    if (before.snapshot.incarnation !== openedIncarnation) {
      this.#needsCheck = true;
      throw changedGroup();
    }
    this.#snapshot = before.snapshot;
    if (before.snapshot.busy) throw new Error(`Wait for ${this.name}’s setup or update to finish.`);
    return before;
  }

  async #verifyGroupRoute(lamp, before, path, fields, expected, signal) {
    // Older routes authenticate the boot token. New group playback also checks
    // the saved incarnation and session. Confirm the result after one POST.
    let dispatched = false;
    try {
      await lamp.request(path, fields, undefined, () => {
        signal?.throwIfAborted();
        dispatched = true;
      });
    } catch (error) {
      if (!dispatched) {
        signal?.throwIfAborted();
        throw error;
      }
      if (error.confirmed && error.status === 403) {
        this.#needsCheck = true;
        throw changedSession(this.name);
      }
      if (path === '/api/group/playback' && error.confirmed && error.status === 409) {
        this.#needsCheck = true;
        throw changedGroup();
      }
      if (isConfirmedPreexecutionRefusal(error)) throw readError(error, this.name);
      throw this.#uncertain();
    }

    let after;
    try {
      after = await this.#liveGroup(lamp);
    } catch {
      throw this.#uncertain();
    }
    if (before.revision.bootSession !== after.revision.bootSession ||
        !sameGroup(before.snapshot, after.snapshot) ||
        before.snapshot.coordinatorSoloV1 && before.snapshot.session !== after.snapshot.session ||
        !sameScene(expected.sceneSettings, after.snapshot.sceneSettings) ||
        after.snapshot.effect !== (expected.effect ?? before.snapshot.effect) ||
        after.snapshot.brightness !== (expected.brightness ?? before.snapshot.brightness) ||
        after.snapshot.power !== expected.power) {
      throw this.#uncertain();
    }
    this.#snapshot = after.snapshot;
    return this.#snapshot;
  }

  async #previewFromScene(lamp, opened, before, { effect, brightness }, signal) {
    const current = before.snapshot;
    if (!current.sceneSettings || !opened.sceneSettings) throw new Error('Check status to verify the group’s scene.');
    if (!sameGroup(opened, current) || !sameScene(opened.sceneSettings, current.sceneSettings) || opened.effect !== current.effect) {
      this.#needsCheck = true;
      throw changedGroup();
    }
    if (current.effect === effect && current.brightness === brightness) return current;
    let latest;
    try {
      latest = await this.#experience.fresh();
    } catch (error) {
      signal?.throwIfAborted();
      throw readError(error, this.name);
    }
    signal?.throwIfAborted();
    if (latest.bootSession !== before.revision.bootSession) {
      this.#needsCheck = true;
      throw changedSession(this.name);
    }
    if (latest.syncRole !== 1 || latest.revision !== before.revision.revision || latest.mode !== current.effect ||
        latest.power !== current.power || latest.brightness !== current.brightness) {
      this.#needsCheck = true;
      throw changedGroup();
    }
    // The receipt-based state patch rejects active scenes. Preview keeps the
    // scene for brightness changes and enters Mirror when the mode changes.
    const sceneSettings = effect === current.effect ? current.sceneSettings : { ...current.sceneSettings, scene: 0 };
    return this.#verifyGroupRoute(lamp, before, '/api/preview', { mode: effect, brightness, keepPower: 1 },
      { sceneSettings, effect, power: current.power, brightness }, signal);
  }

  #changeGroupPlayback(lamp, opened, before, field, value, signal) {
    const current = before.snapshot;
    if (!sameGroup(opened, current) || opened.session !== current.session || field === 'mode' && opened.scene !== current.scene) {
      this.#needsCheck = true;
      throw changedGroup();
    }
    if (!current.sceneSettings) throw new Error('Check status to verify the group’s playback.');
    const key = field === 'mode' ? 'effect' : field;
    if (field === 'mode' && !current.catalog.some(effect => effect.id === value)) {
      throw new Error('That effect is unavailable for group playback.');
    }
    if (current[key] === value && (field !== 'mode' || current.mirror)) return current;
    const settings = field === 'mode' ? { ...current.sceneSettings, scene: 0 } : current.sceneSettings;
    const expected = { power: current.power, [key]: value, sceneSettings: settings };
    return this.#verifyGroupRoute(lamp, before, '/api/group/playback', {
      expectedIncarnation: current.incarnation, expectedSession: current.session,
      [field]: field === 'power' ? Number(value) : value
    }, expected, signal);
  }

  async #change(field, value, signal) {
    return this.#run(async () => {
      const lamp = this.#connected();
      const opened = this.#snapshot;
      const before = await this.#preflight(lamp, signal);
      if (before.snapshot.coordinatorSoloV1) return this.#changeGroupPlayback(lamp, opened, before, field, value, signal);
      if (field === 'brightness' && (!opened.mirror || !before.snapshot.mirror)) {
        return this.#previewFromScene(lamp, opened, before, { effect: before.snapshot.effect, brightness: value }, signal);
      }
      if (!before.snapshot.mirror && field === 'power') {
        if (before.snapshot.power === value) return before.snapshot;
        if (!before.snapshot.sceneSettings) throw new Error('Check status to verify the group’s scene before changing power.');
        return this.#verifyGroupRoute(lamp, before, '/api/power', { on: Number(value) },
          { sceneSettings: before.snapshot.sceneSettings, power: value }, signal);
      }
      if (field === 'mode') {
        if (!sameGroup(opened, before.snapshot) || opened.scene !== before.snapshot.scene) {
          this.#needsCheck = true;
          throw changedGroup();
        }
        if (!effectAvailable(lamp.catalog, value)) throw new Error(`That effect is unavailable on ${this.name}.`);
        if (!before.snapshot.mirror) {
          if (before.snapshot.effect === value) return this.#applyScene(lamp, before, 0, signal);
          return this.#previewFromScene(lamp, opened, before, { effect: value, brightness: before.snapshot.brightness }, signal);
        }
      }
      if (before.revision[field] === value) return before.snapshot;

      const fields = { [field]: field === 'power' ? Number(value) : value };
      const draft = this.#experience.draft(before.revision, fields);
      let dispatched = false;
      this.#beforeWrite = () => {
        signal?.throwIfAborted();
        dispatched = true;
      };
      let receipt;
      try {
        receipt = await this.#experience.patch(draft);
      } catch (error) {
        if (!dispatched && signal?.aborted) {
          // The session reserves the command before invoking the transport. An
          // abort at the pre-write guard did not send that reserved command.
          this.#experience.pending = null;
          signal.throwIfAborted();
        }
        if (this.#experience.pending) throw this.#uncertain();
        if (error.conflict || error.confirmed && error.status === 409) {
          this.#needsCheck = true;
          throw changedGroup();
        }
        if (error.confirmed && error.status === 429) throw new Error(`${this.name} is still processing recent commands. Try again in a moment.`);
        throw readError(error, this.name);
      } finally {
        this.#beforeWrite = null;
      }
      if (receipt.outcome === 'rejected') {
        this.#needsCheck = true;
        throw new Error(`${this.name} declined the change. Check status before trying again.`);
      }
      if (receipt.outcome !== 'executed') throw this.#uncertain();

      let after;
      try {
        after = await this.#liveGroup(lamp);
      } catch {
        throw this.#uncertain();
      }
      const expected = { mode: before.snapshot.effect, power: before.snapshot.power,
        brightness: before.snapshot.brightness, [field]: value };
      if (!sameGroup(before.snapshot, after.snapshot) || !after.snapshot.mirror ||
          after.revision.revision < receipt.revision || after.snapshot.effect !== expected.mode ||
          after.snapshot.power !== expected.power || after.snapshot.brightness !== expected.brightness) {
        throw this.#uncertain();
      }
      this.#snapshot = after.snapshot;
      return this.#snapshot;
    });
  }

  #uncertain() {
    this.#needsCheck = true;
    return Object.assign(new Error(`${this.name} didn’t confirm the change. Check status before trying again.`), { uncertain: true });
  }

  async revokeOfflineMember(id, { signal } = {}) {
    if (!isId(id) || id === this.id) throw new Error('Choose an offline member of this group.');
    return this.#run(async () => {
      const lamp = this.#connected();
      const opened = this.#snapshot;
      if (this.#pendingOfflineRemoval) throw this.#uncertainOfflineRemoval();
      if (!opened.offlineRevocationV1) throw new Error(`${this.name} does not support permanent offline removal.`);
      if (!opened.members.some(member => member.id === id && !member.online)) throw new Error('Choose an offline member of this group.');
      const { snapshot: before } = await this.#preflight(lamp, signal);
      if (!before.offlineRevocationV1 || !sameGroup(opened, before) || opened.session !== before.session ||
          before.members.find(member => member.id === id).online) {
        this.#needsCheck = true;
        throw changedGroup();
      }

      const member = Object.freeze({ id, name: before.members.find(member => member.id === id).name });
      const order = orderedMemberIds(before.members);
      const pending = { member, incarnation: before.incarnation, groupVersion: before.groupVersion,
        remaining: orderedMemberIds(before.members.filter(member => member.id !== id)) };
      let refused = false;
      try {
        await lamp.request('/api/group/revoke', {
          target: id, order, session: before.session, expectedIncarnation: before.incarnation, confirm: 'REVOKE'
        }, undefined, () => {
          signal?.throwIfAborted();
          this.#pendingOfflineRemoval = pending;
          this.#needsCheck = true;
        });
      } catch (error) {
        if (!this.#pendingOfflineRemoval) throw error;
        refused = error.confirmed === true && error.status >= 400 && error.status < 500;
      }

      let after;
      try {
        ({ snapshot: after } = await this.#liveGroup(lamp));
      } catch {
        throw this.#uncertainOfflineRemoval();
      }
      if (this.#settleOfflineRemoval(after)) {
        this.#snapshot = after;
        this.#needsCheck = false;
        return this.#snapshot;
      }
      if (refused && after.offlineRevocationV1 && sameGroup(before, after) && before.session === after.session) {
        this.#pendingOfflineRemoval = null;
        this.#snapshot = after;
        this.#needsCheck = false;
        throw new Error(`${this.name} declined the removal. ${member.name} is still in this group.`);
      }
      throw this.#uncertainOfflineRemoval();
    });
  }

  #settleOfflineRemoval(snapshot) {
    const pending = this.#pendingOfflineRemoval;
    if (!pending || !snapshot.offlineRevocationV1 || snapshot.incarnation !== pending.incarnation ||
        snapshot.groupVersion !== pending.groupVersion || orderedMemberIds(snapshot.members) !== pending.remaining ||
        !snapshot.revokedMembers.includes(pending.member.id)) return false;
    this.#pendingOfflineRemoval = null;
    return true;
  }

  #uncertainOfflineRemoval() {
    return Object.assign(new Error(`${this.name} didn’t confirm the removal. Check the result before trying again.`), { uncertain: true });
  }

  async checkRemovals() {
    return this.#run(async () => {
      const lamp = this.#connected();
      const before = await readDiagnostics(lamp, this.#target);
      const reports = await Promise.all(this.#removals.map(async candidate => ({
        id: candidate.id,
        name: candidate.name,
        status: before.members.some(member => member.id === candidate.id) ? await readCandidate(this.#http, candidate, this.id) : 'waiting'
      })));
      const after = await readDiagnostics(lamp, this.#target);
      if (before.incarnation !== after.incarnation) throw new Error('The group changed during the check. Check its membership again.');
      if (!this.#needsCheck) this.#snapshot = after;
      // Coordinator order gives context, not authorization to remove a lamp.
      return reports.map(report => after.members.some(member => member.id === report.id) ? report : { ...report, status: 'cleared' });
    });
  }
}
