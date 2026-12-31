import { Groups, removalIntents } from '../../mobile/src/groups.js';
import { lampAddress } from '../../mobile/src/lamps.js';
import { WifiTransport } from '../../mobile/src/wifi.js';
import { discoveryAddresses } from './home-directory.js';

const lampId = /^[0-9a-f]{12}$/;
const groupId = /^(?!0+$)[0-9a-f]{32}$/;
const syncSession = /^(?!0+$)[0-9a-f]{16}$/;
const homeScope = /^[A-Za-z0-9._-]{1,384}$/;
const keyFor = scope => `coollamp.preview.group-deletions.v1.${scope}`;

function currentHome(isCurrent) {
  if (isCurrent?.() !== true) throw Error('This Home or group selection changed. Review it before continuing.');
}

function personalLamp(row) {
  return row?.accessSource === 'personal' && row.setupComplete && ['lamp', 'superlamp'].includes(row.kind) &&
    (!row.provisional || row.status === 'online' && Boolean(row.wifiAddress) && row.factoryWifiAccess === true);
}

function groupRoster(sync, id) {
  const ids = Array.isArray(sync.order) ? sync.order.map(member => member?.id) : null;
  if (sync.version !== 3 || sync.dissolutionV1 !== true || !syncSession.test(sync.session || '')) {
    throw Error('This group needs compatible lamp firmware and group format before it can be deleted.');
  }
  if (!ids?.includes(id) || ids.length > 32 || ids.some(value => !lampId.test(value || '')) || new Set(ids).size !== ids.length) {
    throw Error('The lamp didn’t confirm the group’s members. Try again when it is reachable.');
  }
  return ids;
}

function requireActiveGroup(sync, id, incarnation) {
  if (sync?.role !== 1 || sync.leader !== id || sync.incarnation !== incarnation) {
    throw Error('The lamp no longer reports this group. Refresh before trying again.');
  }
}

function peerName(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return '';
  const name = value.trim();
  return new TextEncoder().encode(name).length <= 48 ? name : '';
}

function checkDeletionReadiness(raw, name) {
  if (raw.firmware?.phase === 1) {
    throw Object.assign(Error(name + ' is checking for updates.'), { recheck: true });
  }
  if (raw.firmware?.phase === 3 || raw.firmware?.phase === 4) {
    const action = raw.firmware.phase === 3 ? ' is updating.' : ' is restarting after an update.';
    throw Object.assign(Error(name + action + ' Keep it powered.'), { recheck: true });
  }
  if (raw.calibration?.active) {
    throw Error('Finish setup on ' + name + ', then check again.');
  }
  if (raw.sync.membershipLocked) {
    throw Error(name + ' reports that group changes are locked. If a group update is in progress, finish it before checking again.');
  }
}

export class GroupDeletion {
  #reviewed = new WeakMap();
  #busy = false;

  constructor(http, { directory, credential, storage = globalThis.localStorage, factoryPassword = 'coollamp',
    discover, canRecoverMember, saveMember } = {}) {
    Object.assign(this, { http, directory, credential, storage, factoryPassword, discover, canRecoverMember, saveMember });
  }

  #memberCanBeRecovered(id) {
    return typeof this.discover === 'function' && typeof this.saveMember === 'function' &&
      typeof this.canRecoverMember === 'function' && !this.directory.entry(id) && this.canRecoverMember(id) === true;
  }

  #load(scope) {
    if (!homeScope.test(scope || '') || !this.storage) throw Error('Couldn’t read saved group deletions for this Home.');
    try {
      const stored = this.storage.getItem(keyFor(scope));
      return removalIntents(stored == null ? null : JSON.parse(stored));
    } catch {
      throw Error('Couldn’t read saved group deletions for this Home.');
    }
  }

  pending(scope) {
    try {
      return this.#load(scope).sources.filter(row => row.dissolve).map(row => ({
        id: row.source, incarnation: row.incarnation, pendingCount: row.targets.length
      }));
    } catch {
      // A malformed journal never authorizes removal. review() surfaces the problem.
      return [];
    }
  }

  pendingMembers(scope, coordinator, incarnation) {
    if (!lampId.test(coordinator || '') || !groupId.test(incarnation || '')) return [];
    try {
      const retained = this.#load(scope).sources.find(row =>
        !row.dissolve && row.source === coordinator && row.incarnation === incarnation);
      return retained?.targets ?? [];
    } catch { return []; }
  }

  async #acquire(id, isCurrent) {
    currentHome(isCurrent);
    const row = this.directory.entry(id);
    if (!personalLamp(row) || !row.wifiAddress) throw Error('Connect to this lamp over Wi-Fi to confirm its group.');
    const address = lampAddress(row.wifiAddress);
    const guard = () => {
      currentHome(isCurrent);
      const fresh = this.directory.entry(id);
      if (!personalLamp(fresh) || fresh.wifiAddress !== row.wifiAddress || fresh.provisional !== row.provisional) {
        throw Error('The lamp’s saved connection changed. Open the group again.');
      }
    };
    // A recovered legacy address may be used only with the factory access value.
    const saved = row.provisional ? null : await this.credential?.({ id }).catch(() => null);
    guard();
    const password = saved?.value || (row.factoryWifiAccess ? this.factoryPassword : '');
    if (!password) throw Error('Open this lamp over Wi-Fi with its access password before deleting the group.');
    const lamp = new WifiTransport({ request: async request => {
      guard();
      const reply = await this.http.request(request);
      if (reply.url && reply.url !== request.url) throw Error('The lamp’s Wi-Fi route changed.');
      return reply;
    } }, {}, { backgroundAllowed: () => false });
    try {
      await lamp.connect(address, password, id, { timeoutMs: 10000, currentStateRead: true, guard });
      guard();
      if (lamp.raw.deviceId !== id) throw Error('The lamp didn’t confirm its identity.');
      return { lamp, release: () => lamp.disconnect() };
    } catch (error) {
      await lamp.disconnect();
      throw error;
    }
  }

  async coordinatorIsIndependent({ id, scope, incarnation }, { isCurrent } = {}) {
    currentHome(isCurrent);
    if (!lampId.test(id || '') || !groupId.test(incarnation || '')) throw Error('Review this group before checking its timing lamp.');
    const hasRetainedChange = () => this.#load(scope).sources.some(row => row.source === id && row.incarnation === incarnation);
    if (this.#busy || hasRetainedChange()) return false;
    const lease = await this.#acquire(id, isCurrent);
    try {
      currentHome(isCurrent);
      return lease.lamp.raw.sync?.role === 0 && !this.#busy && !hasRetainedChange();
    } finally { await lease.release(); }
  }

  async review({ id, scope, incarnation }, { isCurrent } = {}) {
    currentHome(isCurrent);
    if (!lampId.test(id || '') || !groupId.test(incarnation || '')) throw Error('Open this group and check its connection before deleting it.');
    if (this.#busy) throw Error('Wait for the current group deletion to finish.');
    const retained = this.#load(scope).sources.find(row => row.source === id);
    if (retained && retained.incarnation !== incarnation) throw Error('A pending deletion belongs to an earlier group on this lamp.');
    const lease = await this.#acquire(id, isCurrent);
    try {
      currentHome(isCurrent);
      const raw = lease.lamp.raw;
      const sync = raw.sync;
      const stopped = sync?.role === 0 && retained?.dissolve === true;
      const row = this.directory.entry(id);
      if (!stopped) {
        requireActiveGroup(sync, id, incarnation);
        checkDeletionReadiness(raw, row.name);
      }
      const roster = stopped ? [] : groupRoster(sync, id);
      const peers = Array.isArray(sync?.peers) ? sync.peers.slice(0, 8) : [];
      const members = [...new Set([id, ...roster, ...(retained?.targets ?? [])])].map(memberId => Object.freeze({
        id: memberId, name: this.directory.entry(memberId)?.name || peerName(peers.find(peer => peer?.id === memberId)?.name) || memberId
      }));
      const missingMembers = members.filter(member => member.id !== id && roster.includes(member.id) &&
        this.#memberCanBeRecovered(member.id));
      const reviewed = Object.freeze({ id, scope, incarnation, name: row.groupName || row.name,
        members: Object.freeze(members), missingMembers: Object.freeze(missingMembers), pending: retained?.dissolve === true });
      this.#reviewed.set(reviewed, { roster, retained: retained?.targets ?? [], stopped });
      return reviewed;
    } finally { await lease.release(); }
  }

  async recoverMembers(reviewed, { isCurrent, signal } = {}) {
    const guard = () => {
      signal?.throwIfAborted();
      currentHome(isCurrent);
      return true;
    };
    guard();
    const state = this.#reviewed.get(reviewed);
    if (!state || this.#busy) throw Error('Review this group again before looking for its lamps.');
    if (!reviewed.missingMembers.length) throw Error('No missing lamps are eligible to be saved from this group.');
    this.#reviewed.delete(reviewed);
    this.#busy = true;
    const { id, incarnation, missingMembers } = reviewed;
    try {
      let addresses;
      try {
        addresses = discoveryAddresses(await this.discover());
      } catch {
        guard();
        throw Error('Couldn’t search for the missing lamps. Check Local Network access and try again.');
      }
      guard();
      const saved = [];
      for (const member of missingMembers) {
        const address = addresses.get(member.id);
        if (!address || !this.#memberCanBeRecovered(member.id)) continue;
        const lease = await this.#acquire(id, guard);
        try {
          guard();
          const raw = lease.lamp.raw;
          requireActiveGroup(raw.sync, id, incarnation);
          checkDeletionReadiness(raw, reviewed.name);
          const roster = groupRoster(raw.sync, id);
          if (roster.length !== state.roster.length || roster.some((lamp, index) => lamp !== state.roster[index])) {
            throw Error('The group membership changed. Review its lamps before continuing.');
          }
          if (!this.#memberCanBeRecovered(member.id)) continue;
          try {
            await this.saveMember({ ...member, address, leader: id, incarnation }, { signal });
          } catch {
            guard();
            continue;
          }
          guard();
          const row = this.directory.entry(member.id);
          if (personalLamp(row) && !row.provisional && row.wifiAddress) saved.push({ id: member.id, name: row.name || member.name });
        } finally { await lease.release(); }
      }
      guard();
      if (!saved.length) {
        throw Error('Couldn’t verify and save the missing lamps. Make sure they’re on this Wi-Fi and still in this group.');
      }
      return saved;
    } finally { this.#busy = false; }
  }

  async #mutateReviewed(reviewed, isCurrent, operation) {
    currentHome(isCurrent);
    const reviewedState = this.#reviewed.get(reviewed);
    if (!reviewedState || this.#busy) throw Error('Review this group again before deleting it.');
    this.#reviewed.delete(reviewed);
    const { id, scope, incarnation } = reviewed;
    const { retained } = reviewedState;
    this.#busy = true;
    try {
      const ids = reviewed.members.map(member => member.id);
      const groups = new Groups({
        getLamps: () => {
          currentHome(isCurrent);
          return ids.map(memberId => this.directory.entry(memberId)).filter(row => personalLamp(row) && row.wifiAddress)
            .map(row => ({ id: row.id, name: row.name, address: row.wifiAddress }));
        },
        acquire: lamp => this.#acquire(lamp, isCurrent),
        loadRemovalIntents: () => this.#load(scope),
        saveRemovalIntents: value => {
          currentHome(isCurrent);
          return this.storage.setItem(keyFor(scope), JSON.stringify(value));
        }
      });
      await groups.removalReady;
      if (groups.removalStorageError) throw Error('Couldn’t read saved group deletions. No group changes were made.');
      const current = [...(groups.pendingRemovals.get(id) ?? [])];
      if (JSON.stringify(current) !== JSON.stringify(retained) || groups.dissolving.has(id) !== reviewed.pending ||
          (groups.removalIncarnations.has(id) && groups.removalIncarnations.get(id) !== incarnation)) {
        throw Error('The saved deletion changed. Review this group again.');
      }
      return await operation(groups, reviewedState);
    } finally { this.#busy = false; }
  }

  async remove(reviewed, { isCurrent } = {}) {
    return this.#mutateReviewed(reviewed, isCurrent, (groups, { roster, retained, stopped }) => {
      const { id, incarnation } = reviewed;
      const reconfirm = reviewed.pending && !stopped && roster.some(member => member !== id && !retained.includes(member));
      return groups.dissolve(id, { expectedIncarnation: incarnation, expectedMemberIds: roster,
        isCurrent, requireExpanded: true, reconfirm });
    });
  }

  async removeMember(reviewed, id, { isCurrent } = {}) {
    return this.#mutateReviewed(reviewed, isCurrent, (groups, { roster, retained, stopped }) => {
      if (stopped || reviewed.pending) throw Error('Finish the saved group deletion before removing a lamp.');
      if (!lampId.test(id || '') || id === reviewed.id || !roster.includes(id) && !retained.includes(id)) {
        throw Error('Choose a lamp that belongs to this group and does not run its timing.');
      }
      return groups.removeMember(reviewed.id, id, { expectedIncarnation: reviewed.incarnation,
        expectedMemberIds: roster, isCurrent, keepCoordinator: true });
    });
  }
}
