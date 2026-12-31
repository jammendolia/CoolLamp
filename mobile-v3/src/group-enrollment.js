import { selectableCatalog } from '../../mobile/src/catalog.js';
import { LampExperienceSession, revisionSnapshot } from '../../mobile/src/experience-contracts.js';
import { groupCreationPlan } from '../../mobile/src/groups.js';
import { lampAddress } from '../../mobile/src/lamps.js';
import { createGroupCode, groupMemberLimit, parseGroupCode, supportsGroupProtocol } from '../../mobile/src/sync.js';
import { WifiTransport } from '../../mobile/src/wifi.js';
import { defaultPassword } from './group-connection.js';

const idValid = value => typeof value === 'string' && /^[0-9a-f]{12}$/.test(value);
const groupIdValid = value => typeof value === 'string' && /^(?!0+$)[0-9a-f]{32}$/.test(value);
const sessionValid = value => typeof value === 'string' && /^(?!0+$)[0-9a-f]{16}$/.test(value);
const membershipError = message => Object.assign(new Error(message), { groupPublic: true });
const waitFor = ms => new Promise(resolve => setTimeout(resolve, ms));
const createProofLifetimeMs = 15 * 60_000;
// The compatible firmware group renderer accepts the legacy 47 shared effects.
const lastSharedEffectId = 47;
const orderIds = sync => sync.order.map(member => member.id);
const sameIds = (first, second) => first.length === second.length && first.every((id, index) => second[index] === id);
const needsSharedEffect = mode => Number.isInteger(mode) && mode > lastSharedEffectId;

function sharedEffectOption(catalog) {
  const compatible = selectableCatalog(catalog).filter(effect => effect.id <= lastSharedEffectId);
  const named = name => compatible.find(effect => effect.name.trim().toLowerCase() === name);
  return named('fire') ?? named('pacifica') ?? compatible[0];
}

function confirmsLight(raw, revision) {
  return revision.syncRole === raw.sync.role && revision.mode === raw.mode &&
    revision.power === raw.power && revision.brightness === raw.brightness;
}

async function invitationProof(code) {
  const bytes = new TextEncoder().encode(code);
  try {
    return [...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))]
      .map(byte => byte.toString(16).padStart(2, '0')).join('');
  } finally { bytes.fill(0); }
}

function personalLamp(row) {
  return row?.accessSource === 'personal' && ['lamp', 'superlamp'].includes(row.kind) && row.setupComplete === true && idValid(row.id);
}

function unavailableReason(row) {
  if (row.group?.role === 1 || row.group?.role === 2) return 'Already in a group';
  if (!row.wifiAddress) return 'Connect to Wi-Fi first';
  if (row.status !== 'online' || row.group?.role !== 0) return 'Check the lamp’s connection';
  if (![2, 3].includes(row.group.version)) return 'Update lamp firmware first';
  return '';
}

function checkSync(raw, id) {
  const sync = raw?.sync;
  if (raw?.deviceId !== id || ![2, 3].includes(sync?.version) || ![0, 1, 2].includes(sync.role) ||
      !sessionValid(sync.session) || typeof raw.token !== 'string' || !raw.token ||
      (sync.role === 0 ? sync.leader !== '' || Boolean(sync.incarnation) :
        !groupIdValid(sync.incarnation) || !idValid(sync.leader) || (sync.leader === id) !== (sync.role === 1))) {
    throw membershipError('This lamp did not report verified group settings. Check its connection and firmware.');
  }
  if (sync.role === 1) {
    const limit = groupMemberLimit(sync);
    if (!limit || !Array.isArray(sync.order) || sync.order.length < 1 || sync.order.length > limit ||
        sync.order.some(member => !idValid(member?.id) || typeof member.online !== 'boolean') ||
        new Set(orderIds(sync)).size !== sync.order.length || !orderIds(sync).includes(id) ||
        !Number.isInteger(sync.members) || sync.members < 0 || sync.members >= limit ||
        (sync.offlineRevocationV1 === true && (!Array.isArray(sync.revokedMembers) || sync.revokedMembers.length > 32 ||
          sync.revokedMembers.some(member => !idValid(member) || orderIds(sync).includes(member))))) {
      throw membershipError('Could not verify the group’s saved places. Check its membership and try again.');
    }
  }
  return sync;
}

function ready(raw) {
  if (raw.sync.membershipLocked === true || raw.calibration?.active === true || [1, 3, 4].includes(raw.firmware?.phase)) {
    throw membershipError('Finish lamp setup or updating before changing the group.');
  }
}

function ungrouped(raw) {
  ready(raw);
  if (raw.sync.role !== 0) throw membershipError('This lamp already belongs to a group.');
}

function report(entry, status, message = '') {
  return { id: entry.id, name: entry.name, status, message };
}

function reason(error, fallback) {
  if (error?.groupPublic) return error.message;
  return error?.needsPassword || error?.status === 401 ? 'Connect to this lamp with its access password first.' : fallback;
}

function matchesGroup(sync, leader, incarnation, protocol) {
  return sync.role === 2 && sync.leader === leader && sync.incarnation === incarnation && sync.version === protocol;
}

export class GroupEnrollment {
  #working = false;
  #pending = new Map();
  #effectPending = new Map();

  constructor(http, { directory, credential, wait = waitFor, now = Date.now, digestInvitation = invitationProof } = {}) {
    Object.assign(this, { http, directory, credential, wait, now, digestInvitation });
  }

  candidates({ leaderId = null } = {}) {
    return this.directory.rows.filter(row => personalLamp(row) && row.id !== leaderId).map(row => {
      const blocked = this.#pending.has(row.id) ? 'Check the last group change first' : unavailableReason(row);
      return { id: row.id, name: row.name, eligible: !blocked, reason: blocked,
        needsSharedEffect: !blocked && needsSharedEffect(row.preview?.state?.mode) };
    });
  }

  #selection(ids, leaderId = null, allowSingle = false) {
    if (!Array.isArray(ids) || ids.length < (leaderId || allowSingle ? 1 : 2) || ids.length > (leaderId ? 31 : 32) ||
        new Set(ids).size !== ids.length || ids.some(id => !idValid(id) || id === leaderId)) {
      throw membershipError(leaderId || allowSingle ? 'Choose at least one lamp to add.' : 'Choose at least two independent lamps.');
    }
    const available = new Map(this.candidates({ leaderId }).map(row => [row.id, row]));
    const selected = ids.map(id => available.get(id));
    if (selected.some(row => !row?.eligible)) throw membershipError('A selected lamp is unavailable. Refresh Devices and select again.');
    return selected;
  }

  async #perform(work, isCurrent = () => true) {
    const checkCurrent = () => {
      if (!isCurrent()) throw membershipError('The selected Home or group changed. Open it again to continue.');
    };
    checkCurrent();
    if (this.#working) throw membershipError('Wait for the current group change.');
    this.#working = true;
    const leases = [];
    const effectChanges = [];
    try {
      const result = await work(async id => {
        const lease = await this.#open(id, checkCurrent);
        leases.push(lease);
        return lease;
      }, effectChanges);
      checkCurrent();
      return result;
    } catch (error) {
      if (effectChanges.length) {
        throw Object.assign(membershipError(reason(error, 'Could not finish the group change after preparing the lamps.')), { effectChanges });
      }
      throw error;
    } finally {
      try { await Promise.allSettled(leases.map(lease => lease.lamp.disconnect())); }
      finally { this.#working = false; }
    }
  }

  async #open(id, checkCurrent) {
    checkCurrent();
    const saved = this.directory.entry(id);
    if (!personalLamp(saved) || !saved.wifiAddress) throw membershipError('Connect this saved lamp to Wi-Fi first.');
    const address = lampAddress(saved.wifiAddress);
    const record = await this.credential?.({ id }).catch(() => null);
    checkCurrent();
    const password = typeof record?.value === 'string' && record.value ? record.value : saved.factoryWifiAccess === true ? defaultPassword : '';
    if (!password) throw membershipError('Connect to this lamp with its access password first.');
    const lamp = new WifiTransport(this.http);
    const lease = { lamp, address, entry: { id, name: saved.name }, token: null, epoch: null, checkCurrent };
    try {
      const raw = await lamp.connect(address, password, id, { currentStateRead: true, timeoutMs: 10000, guard: checkCurrent });
      clearTimeout(lamp.timer);
      checkSync(raw, id);
      lease.token = raw.token;
      lease.epoch = lamp.epoch;
      this.#guard(lease);
      return lease;
    } catch (error) {
      await lamp.disconnect();
      throw membershipError(reason(error, 'Could not verify this lamp over Wi-Fi.'));
    }
  }

  #guard({ lamp, address, entry, epoch, token, checkCurrent }) {
    checkCurrent();
    const saved = this.directory.entry(entry.id);
    if (!personalLamp(saved) || !saved.wifiAddress || lampAddress(saved.wifiAddress) !== address ||
        lamp.identity !== entry.id || lamp.raw?.deviceId !== entry.id || lamp.base !== address ||
        lamp.epoch !== epoch || lamp.raw.token !== token) {
      throw membershipError('This lamp’s connection changed. Check the result before trying again.');
    }
  }

  async #fresh(lease) {
    this.#guard(lease);
    const raw = await lease.lamp.refresh(lease.entry.id, true, lease.checkCurrent);
    this.#guard(lease);
    checkSync(raw, lease.entry.id);
    return raw;
  }

  #sharedReady(lease, raw) {
    const mode = raw.sync.coordinatorSoloV1 === true && raw.sync.role === 1 ? raw.sync.groupPlayback?.mode : raw.mode;
    if (!Number.isInteger(mode)) throw membershipError('Check the group’s current effect before changing its members.');
    if (needsSharedEffect(mode)) {
      throw membershipError(`${lease.entry.name} is playing a solo effect. Choose a shared effect such as Fire before changing group membership.`);
    }
  }

  async #confirmEffect(lease, attempt) {
    const { id, name } = lease.entry;
    let raw, revision;
    try {
      raw = await this.#fresh(lease);
      revision = revisionSnapshot(await lease.lamp.request('/api/revision', undefined, undefined, null, lease.checkCurrent), id);
      this.#guard(lease);
    } catch {
      throw membershipError(`${name} hasn’t confirmed the switch to ${attempt.effect.name}. Check the lamp and try again.`);
    }
    if (raw.sync.role !== 0 || raw.sync.session !== attempt.groupSession || raw.sync.version !== attempt.version ||
        !confirmsLight(raw, revision) || raw.mode !== attempt.effect.id || raw.power !== attempt.power ||
        raw.brightness !== attempt.brightness || revision.bootSession !== attempt.bootSession || revision.revision < attempt.minimumRevision) {
      // A new independent session cannot still execute the old boot-fenced command.
      // Let a later explicit attempt prepare it, without sending another command now.
      if (raw.sync.role === 0 && confirmsLight(raw, revision) && revision.bootSession !== attempt.bootSession) {
        this.#effectPending.delete(id);
      }
      throw membershipError(`${name} hasn’t confirmed ${attempt.effect.name} with its brightness and power preserved. Check the lamp and try again.`);
    }
    this.#effectPending.delete(id);
    return { id, name, effectName: attempt.effect.name };
  }

  async #prepareEffects(leases, onProgress, effectChanges) {
    const preparations = [];
    for (const lease of leases) {
      const { id, name } = lease.entry;
      const pending = this.#effectPending.get(id);
      if (pending) {
        onProgress(`Checking ${name}’s change to ${pending.effect.name}…`);
        effectChanges.push(await this.#confirmEffect(lease, pending));
        continue;
      }
      const raw = lease.lamp.raw;
      if (!needsSharedEffect(raw.mode)) continue;
      const effect = sharedEffectOption(lease.lamp.catalog);
      if (!effect) throw membershipError(`${name} did not report an available shared effect. Choose one on the lamp and try again.`);
      const preparation = { lease, effect, beforeWrite: null };
      const experience = new LampExperienceSession({ request: (path, data) => lease.lamp.request(path, data, undefined,
        path === '/api/state/patch' ? preparation.beforeWrite : null, lease.checkCurrent) }, id);
      try {
        const descriptor = await experience.negotiate();
        if (!descriptor.capabilities.control.includes('partial-state-v1') || !descriptor.capabilities.control.includes('command-receipts-v1')) {
          throw Error('Unsupported effect control');
        }
      } catch {
        throw membershipError(`${name} couldn’t verify a change to ${effect.name}. Choose a shared effect on the lamp and try again.`);
      }
      preparation.experience = experience;
      preparations.push(preparation);
    }
    for (const preparation of preparations) {
      const change = await this.#switchEffect(preparation, onProgress);
      if (change) effectChanges.push(change);
    }
  }

  async #switchEffect(preparation, onProgress) {
    const { lease, effect, experience } = preparation;
    const { id, name } = lease.entry;
    let raw, revision;
    try {
      const reviewed = lease.lamp.raw;
      raw = await this.#fresh(lease);
      ungrouped(raw);
      if (!needsSharedEffect(raw.mode)) return null;
      if (raw.sync.session !== reviewed.sync.session || raw.sync.version !== reviewed.sync.version ||
          !lease.lamp.catalog.some(option => option.id === effect.id && option.name === effect.name && option.available !== false)) {
        throw Error('Effect preparation changed');
      }
      revision = await experience.fresh();
      if (!confirmsLight(raw, revision) || revision.bootSession !== experience.descriptor.state.bootSession) throw Error('Playback changed');
    } catch {
      throw membershipError(`${name}’s playback changed before setup. Check the lamp and try again.`);
    }
    const attempt = { effect, groupSession: raw.sync.session, version: raw.sync.version, bootSession: revision.bootSession,
      brightness: raw.brightness, power: raw.power, minimumRevision: revision.revision + 1 };
    let dispatched = false;
    preparation.beforeWrite = () => {
      this.#guard(lease);
      if (lease.lamp.raw !== raw) throw Error('Playback changed');
      dispatched = true;
      this.#effectPending.set(id, attempt);
    };
    onProgress(`Switching ${name} to ${effect.name} for group playback…`);
    let receipt;
    try {
      receipt = await experience.patch(experience.draft(revision, { mode: effect.id }));
    } catch (error) {
      if (!dispatched || error.preexecution === true || error.confirmed === true && error.uncertain !== true) {
        this.#effectPending.delete(id);
        throw membershipError(`${name} couldn’t switch to ${effect.name}. Check the lamp and try again.`);
      }
    } finally { preparation.beforeWrite = null; }
    if (receipt?.outcome === 'rejected') {
      this.#effectPending.delete(id);
      throw membershipError(`${name} declined the switch to ${effect.name}. Check the lamp and try again.`);
    }
    if (receipt?.outcome === 'executed') attempt.minimumRevision = Math.max(attempt.minimumRevision, receipt.revision);
    return this.#confirmEffect(lease, attempt);
  }

  async #setRole(lease, before, role, code) {
    const fields = parseGroupCode(code);
    let dispatched = false;
    let refused = false;
    try {
      await lease.lamp.request('/api/sync', { role, ...fields }, undefined, () => {
        this.#guard(lease);
        if (lease.lamp.raw !== before) throw membershipError('Group settings changed. Refresh and try again.');
        ungrouped(before);
        this.#sharedReady(lease, before);
        dispatched = true;
      }, lease.checkCurrent);
    } catch (error) {
      if (!dispatched) throw error;
      refused = error.confirmed === true && [400, 401, 403, 409].includes(error.status);
    }
    try { return { raw: await this.#fresh(lease), refused }; }
    catch { return { raw: null, refused }; }
  }

  #coordinator(raw, leaderId, incarnation, protocol, members, attempted) {
    ready(raw);
    if (raw.deviceId !== leaderId || raw.sync.role !== 1 || raw.sync.incarnation !== incarnation || raw.sync.version !== protocol) {
      throw membershipError('This group changed. Open Add lamps again and check its membership.');
    }
    const roster = orderIds(raw.sync);
    if (members && (!sameIds(roster.slice(0, members.length), members) || roster.slice(members.length).some(id => !attempted.has(id)))) {
      throw membershipError('The saved group members changed. Check the latest members before adding lamps.');
    }
    return raw.sync;
  }

  async #invite(coordinator, before) {
    this.#guard(coordinator);
    // This authenticated endpoint uses POST to return the existing invite.
    const code = await coordinator.lamp.request('/api/sync/invite', {}, undefined, null, coordinator.checkCurrent);
    this.#guard(coordinator);
    const fields = parseGroupCode(code);
    if (fields.leader !== coordinator.entry.id || (fields.protocol ?? 2) !== before.sync.version) {
      throw membershipError('The coordinator could not verify its private invitation.');
    }
    return code;
  }

  async #provesCreation(coordinator, raw, protocol, verifiesInvite) {
    if (raw?.sync.role !== 1 || raw.sync.version !== protocol) return false;
    try {
      const invite = await this.#invite(coordinator, raw);
      const matchingProof = await verifiesInvite(invite);
      const verified = await this.#fresh(coordinator);
      return matchingProof && verified.sync.role === 1 && verified.sync.version === protocol &&
        verified.sync.incarnation === raw.sync.incarnation && verified.sync.session === raw.sync.session;
    } catch { return false; }
  }

  #result(coordinator, incarnation, leaderStatus, members, message = '', effectChanges = []) {
    return { leaderId: coordinator.id, leaderName: coordinator.name, incarnation, leaderStatus, members, message, effectChanges };
  }

  async create(ids, { allowSingle = false, isCurrent, onProgress = () => {}, beforeCreate } = {}) {
    return this.#perform(async (open, effectChanges) => {
      const selected = this.#selection(ids, null, allowSingle);
      const leases = new Map();
      const choices = [];
      for (const entry of selected) {
        onProgress(`Checking ${entry.name}…`);
        const lease = await open(entry.id);
        const raw = lease.lamp.raw;
        ungrouped(raw);
        choices.push({ id: entry.id, verified: true, available: true, role: 0, sync: raw.sync, audio: raw.audio });
        leases.set(entry.id, lease);
      }
      const plan = choices.length === 1 ? this.#planSingle(choices[0]) : groupCreationPlan(choices);
      if (allowSingle && plan.protocol !== 3) throw membershipError('Update the selected lamps to add them to this saved group.');
      await this.#prepareEffects(leases.values(), onProgress, effectChanges);
      const coordinator = leases.get(plan.leader.id);
      const code = createGroupCode(coordinator.entry.id, undefined, plan.protocol);
      let before = await this.#fresh(coordinator);
      ungrouped(before);
      this.#sharedReady(coordinator, before);
      if (!supportsGroupProtocol(before.sync, plan.protocol)) throw membershipError('Group support on the lamp changed. Select again.');
      let proof = null;
      if (beforeCreate) {
        proof = await this.digestInvitation(code);
        if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) throw membershipError('Could not save the group setup. Try again.');
        this.#guard(coordinator);
        await beforeCreate({ leaderId: coordinator.entry.id, protocol: plan.protocol, proof });
        const verified = await this.#fresh(coordinator);
        if (verified.sync.session !== before.sync.session || !supportsGroupProtocol(verified.sync, plan.protocol)) {
          throw membershipError('Group settings changed. Refresh and try again.');
        }
        before = verified;
      }
      onProgress(`Creating a group on ${coordinator.entry.name}…`);
      const { raw, refused } = await this.#setRole(coordinator, before, 1, code);
      if (refused && raw?.sync.role === 0) throw membershipError('The lamp declined the group change. Check its settings and try again.');
      const confirmed = await this.#provesCreation(coordinator, raw, plan.protocol, invite => invite === code);
      if (!confirmed) {
        // Normal confirmation compares the in-memory invite directly. Hash it
        // only for late reconciliation, which can remain uncertain without WebCrypto.
        if (!proof) {
          try {
            const digest = await this.digestInvitation(code);
            if (/^[0-9a-f]{64}$/.test(digest)) proof = digest;
          } catch { /* An unavailable digest must not leave a reusable invitation. */ }
        }
        this.#pending.set(coordinator.entry.id, { leaderId: coordinator.entry.id, incarnation: null, beforeSession: before.sync.session,
          protocol: plan.protocol, proof, expiresAt: this.now() + createProofLifetimeMs });
        return this.#result(coordinator.entry, null, 'uncertain', plan.followers.map(row => report(leases.get(row.id).entry, 'failed', 'Joining has not started.')),
          'Could not confirm the new group. Check the result before trying again.', effectChanges);
      }
      const incarnation = raw.sync.incarnation;
      const order = orderIds(coordinator.lamp.raw.sync);
      if (!sameIds(order, [coordinator.entry.id])) {
        return this.#result(coordinator.entry, incarnation, 'ready', plan.followers.map(row => report(leases.get(row.id).entry, 'failed', 'Review the group’s saved members before adding lamps.')),
          'The group has saved places that need review.', effectChanges);
      }
      const members = await this.#joinAll(coordinator, plan.followers.map(row => leases.get(row.id).entry), { incarnation, protocol: plan.protocol, order, onProgress,
        open: id => leases.get(id) });
      return this.#result(coordinator.entry, incarnation, 'ready', members, '', effectChanges);
    }, isCurrent);
  }

  #planSingle(row) {
    const protocol = [3, 2].find(version => supportsGroupProtocol(row.sync, version));
    if (!protocol) throw membershipError('Update the selected lamp to compatible group firmware first.');
    const active = groupMemberLimit(row.sync);
    const maximum = row.sync.maxSupportedMembers;
    if (protocol === 3 && (!active || maximum !== undefined && (!Number.isInteger(maximum) || maximum < active || maximum > 32))) {
      throw membershipError('The selected lamp did not report a valid group capacity. Refresh its connection.');
    }
    return { leader: row, followers: [], protocol };
  }

  async checkCreation(attempt, { isCurrent } = {}) {
    return this.#perform(async open => {
      const { leaderId, protocol, proof } = attempt ?? {};
      if (!idValid(leaderId) || ![2, 3].includes(protocol) || typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) {
        throw membershipError('Could not verify the saved group setup.');
      }
      const coordinator = await open(leaderId);
      const raw = await this.#fresh(coordinator);
      const empty = raw.sync.role === 0;
      if (!empty && !await this.#provesCreation(coordinator, raw, protocol, async invite => await this.digestInvitation(invite) === proof)) {
        throw membershipError('This lamp’s current group did not match the saved setup.');
      }
      const pending = this.#pending.get(leaderId);
      if (pending?.incarnation === null && pending.protocol === protocol && pending.proof === proof) this.#pending.delete(leaderId);
      if (empty) return { status: 'empty' };
      const sync = coordinator.lamp.raw.sync;
      return { status: 'ready', leaderId, incarnation: sync.incarnation, memberIds: orderIds(sync) };
    }, isCurrent);
  }

  async add(leaderId, ids, { expectedIncarnation, expectedMembers, isCurrent, onProgress = () => {} } = {}) {
    return this.#perform(async (open, effectChanges) => {
      if (!idValid(leaderId) || !groupIdValid(expectedIncarnation) || (expectedMembers != null &&
          (!Array.isArray(expectedMembers) || !expectedMembers.includes(leaderId) || expectedMembers.some(id => !idValid(id)) || new Set(expectedMembers).size !== expectedMembers.length))) {
        throw membershipError('Check this group’s saved members before adding lamps.');
      }
      const selected = this.#selection(ids, leaderId);
      const coordinator = await open(leaderId);
      const raw = coordinator.lamp.raw;
      const protocol = raw.sync.version;
      const sync = this.#coordinator(raw, leaderId, expectedIncarnation, protocol, expectedMembers, new Set());
      this.#sharedReady(coordinator, raw);
      const order = orderIds(sync);
      const limit = groupMemberLimit(sync);
      const requested = selected.filter(entry => !order.includes(entry.id)).length;
      if (Math.max(order.length, sync.members + 1) + requested > limit) {
        throw membershipError(`This group supports up to ${limit} lamps. Choose fewer lamps.`);
      }
      const leases = new Map();
      const failures = new Map();
      for (const entry of selected) {
        onProgress(`Checking ${entry.name}…`);
        try {
          if (sync.revokedMembers?.includes(entry.id)) throw membershipError('This lamp was permanently removed from this group.');
          const follower = await open(entry.id);
          const before = follower.lamp.raw;
          ungrouped(before);
          if (!supportsGroupProtocol(before.sync, protocol)) throw membershipError('Update this lamp to compatible group firmware first.');
          leases.set(entry.id, follower);
        } catch (error) {
          failures.set(entry.id, reason(error, 'Could not verify this lamp over Wi-Fi.'));
        }
      }
      if (failures.size) {
        const members = selected.map(entry => report(entry, 'failed', failures.get(entry.id) ?? 'Joining has not started.'));
        return this.#result(coordinator.entry, expectedIncarnation, 'ready', members, 'Check the selected lamps before adding them to the group.');
      }
      const fresh = await this.#fresh(coordinator);
      const reviewed = this.#coordinator(fresh, leaderId, expectedIncarnation, protocol, order, new Set());
      this.#sharedReady(coordinator, fresh);
      if (reviewed.session !== sync.session || selected.some(entry => reviewed.revokedMembers?.includes(entry.id))) {
        throw membershipError('This group changed while checking the lamps. Open Add lamps again.');
      }
      await this.#prepareEffects(leases.values(), onProgress, effectChanges);
      const members = await this.#joinAll(coordinator, selected, { incarnation: expectedIncarnation, protocol, order, onProgress,
        open: id => leases.get(id) });
      return this.#result(coordinator.entry, expectedIncarnation, 'ready', members, '', effectChanges);
    }, isCurrent);
  }

  async #joinAll(coordinator, selected, { incarnation, protocol, order, open, onProgress }) {
    const members = [];
    const attempted = new Set();
    const leaderId = coordinator.entry.id;
    for (const entry of selected) {
      onProgress(`Adding ${entry.name}…`);
      try {
        const follower = await open(entry.id);
        const initial = await this.#fresh(follower);
        ungrouped(initial);
        this.#sharedReady(follower, initial);
        if (!supportsGroupProtocol(initial.sync, protocol)) throw membershipError('Update this lamp to compatible group firmware first.');
        const verifyLeader = raw => this.#coordinator(raw, leaderId, incarnation, protocol, order, attempted);
        const first = await this.#fresh(coordinator);
        const initialGroup = verifyLeader(first);
        this.#sharedReady(coordinator, first);
        if (initialGroup.revokedMembers?.includes(entry.id)) throw membershipError('This lamp was permanently removed from this group.');
        const code = await this.#invite(coordinator, first);
        const latest = await this.#fresh(coordinator);
        const group = verifyLeader(latest);
        this.#sharedReady(coordinator, latest);
        if (group.session !== initialGroup.session || !sameIds(orderIds(group), orderIds(initialGroup))) {
          throw membershipError('The group changed while preparing to add this lamp. Check its members.');
        }
        const saved = orderIds(group);
        const reserved = [...attempted].filter(id => !saved.includes(id)).length;
        if (!saved.includes(entry.id) && Math.max(saved.length, group.members + 1) + reserved >= groupMemberLimit(group)) {
          throw membershipError('This group is full.');
        }
        const before = await this.#fresh(follower);
        if (before.sync.session !== initial.sync.session || before.sync.version !== initial.sync.version) {
          throw membershipError('The lamp’s group settings changed. Check its membership before adding it.');
        }
        ungrouped(before);
        this.#sharedReady(follower, before);
        this.#guard(coordinator);
        const { raw, refused } = await this.#setRole(follower, before, 2, code);
        if (refused && raw?.sync.role === 0) {
          members.push(report(entry, 'failed', 'This lamp declined the group change. Check its settings.'));
          continue;
        }
        attempted.add(entry.id);
        this.#pending.set(entry.id, { leaderId, incarnation, beforeSession: before.sync.session });
        const outcome = await this.#observeMember(coordinator, follower, incarnation, protocol, raw, { verifyLeader, wait: true });
        if (outcome.status === 'joined' || outcome.status === 'failed') this.#pending.delete(entry.id);
        members.push(outcome);
      } catch (error) {
        const unconfirmed = this.#pending.has(entry.id);
        members.push(report(entry, unconfirmed ? 'uncertain' : 'failed', reason(error, 'Could not verify this lamp over Wi-Fi.')));
      }
    }
    return members;
  }

  async #observeMember(coordinator, follower, incarnation, protocol, first = null, { verifyLeader, wait = false } = {}) {
    let matching = false;
    const leaderId = coordinator.entry.id;
    for (const delay of wait ? [0, 500, 900] : [0]) {
      if (delay) await this.wait(delay);
      const raw = first ?? await this.#fresh(follower).catch(() => null);
      first = null;
      if (!raw) continue;
      if (!matchesGroup(raw.sync, leaderId, incarnation, protocol)) {
        if (matching || raw.sync.role > 0) return report(follower.entry, 'uncertain', 'This lamp reported different group settings. Check its membership.');
        const pending = this.#pending.get(follower.entry.id);
        if (pending?.leaderId === leaderId && pending.incarnation === incarnation && raw.sync.session !== pending.beforeSession) {
          return report(follower.entry, 'failed', 'The lamp’s new session confirms it is still independent.');
        }
        continue;
      }
      matching = true;
      const leader = await this.#fresh(coordinator).catch(() => null);
      if (!leader) continue;
      const sync = verifyLeader ? verifyLeader(leader) : this.#coordinator(leader, leaderId, incarnation, protocol);
      if (sync.order.some(member => member.id === follower.entry.id && member.online === true) && raw.sync.active === true && raw.sync.paused === false) {
        return report(follower.entry, 'joined', 'Playing with the group');
      }
    }
    return matching ? report(follower.entry, 'waiting', 'Group saved on this lamp. Waiting for playback to connect.') :
      report(follower.entry, 'uncertain', 'Could not confirm the group change. Check the result.');
  }

  async #checkCreation(coordinator, result) {
    const raw = coordinator.lamp.raw;
    const intent = this.#pending.get(coordinator.entry.id);
    const creation = intent?.leaderId === coordinator.entry.id && intent.incarnation === null ? intent : null;
    if (creation && raw.sync.role === 0 && raw.sync.session !== creation.beforeSession) {
      this.#pending.delete(coordinator.entry.id);
      return this.#result(coordinator.entry, null, 'failed', result.members, 'The lamp still reports independent playback.', result.effectChanges);
    }
    if (creation?.proof && this.now() <= creation.expiresAt &&
        await this.#provesCreation(coordinator, raw, creation.protocol, async invite => await this.digestInvitation(invite) === creation.proof)) {
      this.#pending.delete(coordinator.entry.id);
      return this.#result(coordinator.entry, raw.sync.incarnation, 'ready', result.members,
        'The new group is confirmed. Open it to finish adding the other lamps.', result.effectChanges);
    }
    if (creation?.proof && this.now() > creation.expiresAt) delete creation.proof;
    return this.#result(coordinator.entry, null, 'uncertain', result.members, raw.sync.role === 0 ?
      'The lamp currently reports no group. No membership was verified.' :
      'The lamp already belongs to a group. Open its current group in Devices to review it.', result.effectChanges);
  }

  async check(result, { isCurrent, onProgress = () => {} } = {}) {
    return this.#perform(async open => {
      if (!idValid(result?.leaderId) || !Array.isArray(result.members)) throw membershipError('Open the group to check its members.');
      const coordinator = await open(result.leaderId);
      const raw = coordinator.lamp.raw;
      if (!groupIdValid(result.incarnation)) return this.#checkCreation(coordinator, result);
      this.#coordinator(raw, result.leaderId, result.incarnation, raw.sync.version);
      const members = [];
      for (const previous of result.members) {
        if (!idValid(previous.id) || previous.id === result.leaderId) throw membershipError('The previous lamp selection is no longer valid.');
        if (previous.status === 'failed') { members.push(previous); continue; }
        onProgress(`Checking ${previous.name}…`);
        try {
          const follower = await open(previous.id);
          const outcome = await this.#observeMember(coordinator, follower, result.incarnation, raw.sync.version, follower.lamp.raw);
          if (outcome.status === 'joined' || outcome.status === 'failed') this.#pending.delete(previous.id);
          members.push(outcome);
        } catch (error) {
          members.push(report(previous, 'uncertain', reason(error, 'Could not check this lamp over Wi-Fi.')));
        }
      }
      return this.#result(coordinator.entry, result.incarnation, 'ready', members, '', result.effectChanges);
    }, isCurrent);
  }
}
