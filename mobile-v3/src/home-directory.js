import { validFirmwareVersion } from '../../mobile/src/lamps.js';
import { localLampAddress as localAddress } from './legacy-home-migration.js';
import { lampPreviewFromState } from './lamp-preview-state.js';

const storageKey = 'coollamp.preview.directory.observed.v1';
const roomKey = 'coollamp.preview.directory.rooms.v1';
const groupNameKey = 'coollamp.preview.directory.group-names.v1';
const personalStorage = Symbol('personal storage');
const identity = /^[0-9a-f]{12}$/;
const incarnationId = /^(?!0+$)[0-9a-f]{32}$/;
const styleKey = /^[a-z0-9-]{1,32}$/;
const observationMs = 45000;
const readTimeoutMs = 2800;
const discoveryTimeoutMs = 8500;

const idValid = value => typeof value === 'string' && identity.test(value);
const bool = value => typeof value === 'boolean' ? value : null;

function label(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return '';
  const clean = value.trim();
  return new TextEncoder().encode(clean).length <= 64 ? clean : '';
}

function validRoom(value) {
  return typeof value === 'string' && !/[\u0000-\u001f\u007f]/.test(value) &&
    new TextEncoder().encode(value.trim()).length <= 48;
}

function membership(sync, id) {
  if (![0, 1, 2].includes(sync?.role)) return null;
  const role = sync.role;
  const leader = role === 0 ? null : sync.leader;
  if (role !== 0 && (!idValid(leader) || (role === 1) !== (leader === id))) return null;
  return Object.freeze({
    role, leader, active: role === 0 ? false : bool(sync.active), paused: role === 0 ? false : bool(sync.paused),
    incarnation: typeof sync.incarnation === 'string' && incarnationId.test(sync.incarnation) ? sync.incarnation : null,
    version: [1, 2, 3].includes(sync.version) ? sync.version : null,
    ...(role === 1 && sync.coordinatorSoloV1 === true && { coordinatorSoloV1: true })
  });
}

function imported(lamp) {
  if (!idValid(lamp?.id) || !label(lamp.name)) return null;
  return {
    id: lamp.id, name: label(lamp.name), room: label(lamp.room), groupName: label(lamp.groupName),
    style: styleKey.test(lamp.style || '') ? lamp.style : 'generic',
    wifiAddress: localAddress(lamp.wifiAddress ?? lamp.address), factoryWifiAccess: lamp.factoryWifiAccess === true,
    firmwareVersion: validFirmwareVersion(lamp.firmwareVersion),
    group: membership(lamp.group, lamp.id)
  };
}

function observation(value) {
  if (!idValid(value?.id) || !Number.isFinite(value.lastSeenAt) || value.lastSeenAt <= 0) return null;
  return {
    id: value.id, lastSeenAt: value.lastSeenAt, wifiAddress: localAddress(value.wifiAddress),
    name: label(value.name), style: styleKey.test(value.style || '') ? value.style : null,
    firmwareVersion: validFirmwareVersion(value.firmwareVersion), group: membership(value.group, value.id)
  };
}

export function discoveryAddresses(result) {
  const addresses = new Map();
  const claimedBy = new Map();
  for (const lamp of Array.isArray(result?.lamps) ? result.lamps.slice(0, 64) : []) {
    const address = localAddress(lamp?.address);
    if (!idValid(lamp?.id) || !address) continue;
    if (!addresses.has(lamp.id)) addresses.set(lamp.id, new Set());
    addresses.get(lamp.id).add(address);
    if (!claimedBy.has(address)) claimedBy.set(address, new Set());
    claimedBy.get(address).add(lamp.id);
  }
  return new Map([...addresses].flatMap(([id, options]) =>
    [...options].filter(address => options.size === 1 && claimedBy.get(address).size === 1).map(address => [id, address])));
}

async function bounded(operation, timeoutMs, signal) {
  signal?.throwIfAborted();
  let timer, cancel;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        signal?.throwIfAborted();
        return operation();
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Lamp lookup timed out.')), timeoutMs);
        cancel = () => reject(signal.reason);
        signal?.addEventListener('abort', cancel, { once: true });
      })
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

// A seed is explicit setup information for a known Home device. Discovery can
// repair its address but cannot create entries or prove a device is online.
export class HomeDirectory {
  #seeds = new Map();
  #legacy = new Map();
  #legacyGroupNames = {};
  #canRecoverPersonal = false;
  #hideLegacy = false;
  #shared = new Map();
  #sharedOnly = false;
  #rooms = new Map();
  #groupNames = new Map();
  #seen = new Map();
  #status = new Map();
  #rejected = new Map();
  #generation = 0;
  #localScope;
  #baseStorage;
  #refreshTokens = new Map();
  #recoveredLamps = new Map();
  #recoveredGroups = new Map();
  #recoveryListeners = new Set();

  constructor({ inventory, seeds = [], legacyHome, discover, http, credential, factoryPassword = 'coollamp', storage = globalThis.localStorage, now = Date.now } = {}) {
    Object.assign(this, { inventory, discover, http, credential, factoryPassword, storage, now });
    for (const value of seeds) {
      const seed = imported(value);
      if (seed && !this.#seeds.has(seed.id)) this.#seeds.set(seed.id, seed);
    }
    if (legacyHome?.personalScope === true) {
      this.#canRecoverPersonal = true;
      this.#legacy = new Map(legacyHome.devices.map(value => [value.id, value]));
      this.#legacyGroupNames = legacyHome.groupNames;
    }
    this.#baseStorage = storage;
    this.#loadObservations(storage);
  }

  // Keep the original personal preview intact. A Home snapshot alone never
  // imports an old lamp, saved network address, room or pairing into a Home.
  selectLocalHome(scope, { personal = false } = {}) {
    const selected = personal ? personalStorage : scope;
    if (selected === this.#localScope) return;
    this.#localScope = selected;
    this.#generation++;
    this.#seen.clear();
    this.#rooms.clear();
    this.#groupNames.clear();
    this.#status.clear();
    this.#rejected.clear();
    this.#recoveredLamps.clear();
    this.#recoveredGroups.clear();
    this.storage = personal ? this.#baseStorage : scope ? {
      getItem: key => this.#baseStorage?.getItem(key + '.' + scope),
      setItem: (key, value) => this.#baseStorage?.setItem(key + '.' + scope, value)
    } : null;
    this.inventory.selectStorage(this.storage);
    this.#loadObservations(this.storage);
  }

  #loadObservations(storage) {
    try {
      const values = JSON.parse(storage?.getItem(storageKey) ?? '[]');
      for (const value of Array.isArray(values) ? values.slice(0, 128) : []) {
        const seen = observation(value);
        if (seen) this.#seen.set(seen.id, seen);
      }
    } catch { /* Stale cache is optional and confers no authorization. */ }
    try {
      const rooms = JSON.parse(storage?.getItem(roomKey) ?? '{}');
      for (const [id, room] of Object.entries(rooms ?? {}).slice(0, 128)) {
        if (idValid(id) && validRoom(room)) this.#rooms.set(id, room.trim());
      }
    } catch { /* A malformed room cache falls back to existing Home labels. */ }
    try {
      const groups = JSON.parse(storage?.getItem(groupNameKey) ?? '{}');
      for (const [id, value] of Object.entries(groups ?? {}).slice(0, 128)) {
        const name = label(value?.name);
        if (idValid(id) && typeof value?.incarnation === 'string' && incarnationId.test(value.incarnation) && name) {
          this.#groupNames.set(id, { name, incarnation: value.incarnation });
        }
      }
    } catch { /* The lamp’s name is available if a local group label cannot be read. */ }
  }

  get rows() {
    const saved = new Map((this.inventory?.items ?? []).filter(row => idValid(row.id)).map(row => [row.id, row]));
    const useLegacy = this.#canRecoverPersonal && !this.#hideLegacy && !this.#sharedOnly;
    // Earlier native previews cached a row only after a protected ID match.
    // Recover those rows as hints when the preview seeds are removed.
    const recoverable = useLegacy ? new Map([...this.#seen].filter(([, seen]) =>
      seen.name && seen.wifiAddress && seen.lastSeenAt <= this.now())) : new Map();
    const savedAccessories = new Set([...saved.values()].flatMap(row => row.accessoryId ? [row.accessoryId.toLowerCase()] : []));
    const ids = this.#sharedOnly ? [...this.#shared.keys()] : [
      ...this.#seeds.keys(), ...saved.keys(), ...this.#shared.keys(), ...this.#recoveredLamps.keys(),
      ...(useLegacy ? this.#legacy.keys() : []), ...recoverable.keys()
    ];
    return [...new Set(ids)].flatMap(id => {
      if (this.inventory?.wasForgotten?.(id)) return [];
      const seed = this.#sharedOnly ? null : this.#seeds.get(id), record = this.#sharedOnly ? null : saved.get(id);
      const seen = this.#sharedOnly ? null : this.#seen.get(id), shared = this.#shared.get(id), sharedAccess = Boolean(shared && !seed && !record);
      const recovered = this.#sharedOnly ? null : this.#recoveredLamps.get(id);
      const legacy = useLegacy && !shared && !recovered ? this.#legacy.get(id) : null;
      const provisional = !seed && !record && !shared && !recovered;
      const wifiRoutePending = Boolean(record?.wifiChange || record?.verifyWifiRoute);
      const cachedStatus = this.#status.get(id);
      const status = !wifiRoutePending && (!record?.wifiConfigured || cachedStatus?.savedRoute === record.wifiAddress) ? cachedStatus : null;
      const fresh = status && this.now() - status.checkedAt < observationMs ? status : null;
      const isAvailable = address => address && !this.#rejected.get(id)?.has(address);
      const verified = fresh?.status === 'online' && Boolean(fresh.wifiAddress);
      const addresses = sharedAccess || wifiRoutePending || (recovered && !record && !seed) ? [] : provisional ? [verified && fresh.wifiAddress] :
        record?.wifiConfigured && record.wifiAddress ? [status?.wifiAddress, record.wifiAddress] :
          [status?.wifiAddress, seen?.wifiAddress, record?.wifiAddress, seed?.wifiAddress];
      const address = addresses.map(localAddress).find(isAvailable) ?? null;
      const reconnectAddress = provisional && !address ?
        [fresh?.unverifiedAddress, recoverable.get(id)?.wifiAddress, legacy?.reconnectAddress].find(isAvailable) ?? null : null;
      const legacyAccessoryId = !record?.accessoryId && legacy?.legacyAccessoryId &&
        !savedAccessories.has(legacy.legacyAccessoryId) ? legacy.legacyAccessoryId : null;
      const customName = record?.name !== seed?.name ? label(record?.name) : '';
      const observedName = legacy && /^CoolLamp(?:-[0-9a-f]{6})?$/i.test(seen?.name ?? '') ? legacy.name : seen?.name;
      const lastGroup = recoverable.get(id)?.group;
      const restoredGroup = this.#recoveredGroups.get(id);
      const group = sharedAccess && !recovered ? null : provisional ?
        (verified ? seen?.group ?? null : lastGroup ? Object.freeze({ ...lastGroup, active: null, paused: null }) : null) :
        seen ? seen.group : recovered && restoredGroup ? restoredGroup : seed?.group ?? null;
      const savedGroup = this.#groupNames.get(id);
      const groupName = group?.role === 1 && savedGroup?.incarnation === group.incarnation ? savedGroup?.name : '';
      return [Object.freeze({
        id, kind: shared?.kind || 'lamp',
        name: customName || recovered?.name || shared?.name || observedName || label(record?.name) || seed?.name || legacy?.name || 'CoolLamp',
        room: recovered ? this.#rooms.get(id) ?? (record ? label(record.room) || recovered.room : recovered.room) :
          sharedAccess ? shared.room : this.#rooms.get(id) ?? shared?.room ?? (record ? label(record.room) : seed?.room ?? legacy?.room ?? ''),
        style: shared?.style || (seen?.style === 'unspecified' ? null : seen?.style) || record?.style || recovered?.style || seed?.style || legacy?.style || 'generic',
        groupName: groupName || (group?.role === 1 && group.incarnation === restoredGroup?.incarnation ? restoredGroup.name : '') || seed?.groupName || (legacy && group?.role === 1 ? this.#legacyGroupNames[id] : '') || '', group,
        firmwareVersion: sharedAccess ? null : seen?.firmwareVersion ?? record?.firmwareVersion ?? seed?.firmwareVersion ?? legacy?.firmwareVersion ?? null,
        wifiAddress: address, reconnectAddress, provisional, legacyAccessoryId, legacyAccessoryManaged: Boolean(legacyAccessoryId && legacy.legacyAccessoryManaged),
        factoryWifiAccess: record?.factoryWifiAccess === true || seed?.factoryWifiAccess === true || (provisional && address !== null && verified),
        accessoryId: record?.accessoryId ?? null, setupComplete: record?.setupComplete ?? true,
        status: sharedAccess ? (shared.online ? 'online' : 'offline') : wifiRoutePending ? 'unknown' : fresh?.status ?? 'checking',
        lastSeenAt: shared?.lastSeenAt ?? (sharedAccess ? null : seen?.lastSeenAt ?? null), accessSource: sharedAccess ? 'household' : 'personal',
        recoveredFromBackup: Boolean(recovered),
        recoveryPending: Boolean(recovered && !record && !seed),
        preview: !sharedAccess && verified ? fresh.preview : null
      })];
    });
  }

  entry(id) { return this.rows.find(row => row.id === id) ?? null; }

  legacyBluetoothDevices() {
    return this.rows.flatMap(row => row.legacyAccessoryId ? [{ deviceId: row.legacyAccessoryId, accessoryManaged: row.legacyAccessoryManaged }] : []);
  }

  setSharedDevices(values = [], { hidePersonal = false, hideLegacy = false } = {}) {
    const next = new Map();
    for (const value of values.slice(0, 256)) {
      if (!idValid(value?.id) || next.has(value.id) || !label(value.name)) continue;
      next.set(value.id, Object.freeze({
        id: value.id, name: label(value.name), room: label(value.room),
        kind: ['lamp', 'superlamp', 'strip', 'matrix', 'bridge', 'coordinator'].includes(value.kind) ? value.kind : 'lamp',
        style: styleKey.test(value.style || '') ? value.style : 'generic', online: value.online === true,
        lastSeenAt: Number.isFinite(value.lastSeenAt) ? value.lastSeenAt : null
      }));
    }
    const nextHideLegacy = hideLegacy === true || next.size !== 0;
    if (nextHideLegacy !== this.#hideLegacy || hidePersonal !== this.#sharedOnly) this.#generation += 1;
    this.#shared = next;
    this.#sharedOnly = hidePersonal === true;
    this.#hideLegacy = nextHideLegacy;
    return this.rows;
  }

  setRecoveryInventory(snapshot) {
    this.#recoveredLamps = new Map((snapshot?.lamps ?? []).map(lamp => [lamp.id, lamp]));
    this.#recoveredGroups = new Map();
    for (const { leaderId, incarnation, name, memberIds } of snapshot?.groups ?? []) {
      for (const [id, role] of [[leaderId, 1], ...memberIds.map(id => [id, 2])]) {
        this.#recoveredGroups.set(id, Object.freeze({ role, leader: leaderId, incarnation, name,
          active: null, paused: null, version: null }));
      }
    }
  }

  recoveryInventory() {
    const ids = new Set(this.inventory.items.filter(device => device.setupComplete).map(device => device.id));
    const rows = this.rows.filter(row => ids.has(row.id));
    const lamps = rows.map(row => ({
      id: row.id, name: label(this.inventory.get(row.id).name) || row.name,
      room: this.#rooms.get(row.id) ?? label(this.inventory.get(row.id).room), style: row.style
    }));
    const seen = this.#seen;
    const groups = rows.flatMap(row => {
      const leader = row.group;
      if (leader?.role !== 1 || !leader.incarnation) return [];
      return [{ leaderId: row.id, incarnation: leader.incarnation, name: row.groupName,
        memberIds: rows.filter(member => {
          const state = member.group;
          return state?.role === 2 && state.leader === row.id && state.incarnation === leader.incarnation;
        }).map(member => member.id) }];
    });
    const knownMembership = rows.flatMap(row => {
      const group = seen.get(row.id)?.group;
      return group ? [{ id: row.id, role: group.role, leader: group.leader, incarnation: group.incarnation }] : [];
    });
    return { lamps, groups, knownMembership };
  }

  subscribeRecoveryChanges(listener) {
    this.#recoveryListeners.add(listener);
    return () => this.#recoveryListeners.delete(listener);
  }

  #recoveryChanged() {
    for (const listener of this.#recoveryListeners) listener();
  }

  setRoom(id, room) {
    if (this.entry(id)?.accessSource !== 'personal') throw new Error('Choose a saved lamp to assign a room.');
    if (!validRoom(room)) throw new Error('Use a room name with up to 48 bytes.');
    const next = new Map(this.#rooms);
    if (!next.has(id) && next.size >= 128) throw new Error('This preview has reached its room label limit.');
    next.set(id, room.trim());
    this.storage?.setItem(roomKey, JSON.stringify(Object.fromEntries(next)));
    this.#rooms = next;
    this.#recoveryChanged();
  }

  confirmGroupDeleted(id, incarnation) {
    const row = this.entry(id);
    if (row?.accessSource !== 'personal' || row.group?.role !== 1 || !incarnation || row.group.incarnation !== incarnation) return;
    const seen = this.#seen.get(id);
    // The removal command verified this exact lamp's standalone state. An
    // older poll may still be in flight with the pre-removal membership.
    this.#refreshTokens.delete(id);
    this.#status.delete(id);
    this.#seen.delete(id);
    if (this.#seen.size >= 128) this.#seen.delete(this.#seen.keys().next().value);
    this.#seen.set(id, observation({
      id, lastSeenAt: this.now(), name: seen?.name || row.name, style: row.style,
      firmwareVersion: row.firmwareVersion, wifiAddress: seen?.wifiAddress || row.wifiAddress,
      group: { role: 0, version: row.group.version }
    }));
    try { this.storage?.setItem(storageKey, JSON.stringify([...this.#seen.values()])); } catch { /* The confirmed result remains available. */ }
    this.#recoveryChanged();
  }

  renameGroup(id, incarnation, value) {
    const row = this.entry(id);
    if (row?.group?.role !== 1 || row.group.incarnation !== incarnation) {
      throw Error('This group has changed. Open it again to edit its name.');
    }
    if (!this.setGroupName(id, incarnation, value, { requireStorage: true })) {
      throw Error('Couldn’t save the group name.');
    }
  }

  setGroupName(id, incarnation, value, { requireStorage = false } = {}) {
    const name = label(value);
    if (this.entry(id)?.accessSource !== 'personal' || typeof incarnation !== 'string' || !incarnationId.test(incarnation) || !name) return false;
    const groups = new Map(this.#groupNames);
    groups.delete(id);
    if (groups.size >= 128) groups.delete(groups.keys().next().value);
    groups.set(id, { name, incarnation });
    try {
      if (requireStorage && !this.storage) return false;
      this.storage?.setItem(groupNameKey, JSON.stringify(Object.fromEntries(groups)));
    } catch {
      if (requireStorage) return false;
    }
    this.#groupNames = groups;
    this.#recoveryChanged();
    return true;
  }

  async #probe(row, address, signal, discovered = false) {
    if (row.accessSource === 'household') return { status: row.status };
    if (!address) return { status: row.accessoryId || row.legacyAccessoryId ? 'unknown' : 'offline' };
    if (!this.http || this.#rejected.get(row.id)?.has(address)) return { status: 'offline' };
    const unverified = row.provisional || discovered || this.#status.get(row.id)?.unverifiedAddress === address;
    const saved = unverified ? null : await bounded(() => this.credential?.({ id: row.id }), readTimeoutMs, signal).catch(() => {
      signal?.throwIfAborted();
      return null;
    });
    const knownFactory = row.provisional || row.factoryWifiAccess || this.#seeds.get(row.id)?.factoryWifiAccess === true;
    const password = saved?.value || (knownFactory ? this.factoryPassword : null);
    const needsAccess = { status: 'needs-access', wifiAddress: address, unverifiedAddress: unverified ? address : null };
    if (typeof password !== 'string' || !password || password.length > 128) return needsAccess;
    const url = address + '/api/state/current';
    try {
      const read = access => bounded(() => this.http.request({
        method: 'GET', url, headers: { Authorization: 'Basic ' + btoa(unescape(encodeURIComponent('lamp:' + access))) },
        responseType: 'text', disableRedirects: true, connectTimeout: readTimeoutMs, readTimeout: readTimeoutMs
      }), readTimeoutMs, signal);
      const sameRoute = reply => !reply?.url || reply.url === url;
      let reply = await read(password);
      // An imported lamp may have reverted to the factory access password
      // after the owner saved a custom one. Only retry its same known route.
      if (reply?.status === 401 && sameRoute(reply) && knownFactory && this.factoryPassword && password !== this.factoryPassword) {
        reply = await read(this.factoryPassword);
      }
      if (!sameRoute(reply)) return { status: 'offline' };
      if ([401, 403].includes(reply?.status)) return needsAccess;
      if (reply?.status !== 200) return { status: 'offline' };
      const state = typeof reply.data === 'string' ? JSON.parse(reply.data) : reply.data;
      if (state?.deviceId !== row.id) return { status: 'offline', rejected: address };
      const group = membership(state.sync, row.id) ?? (!row.provisional && row.group ? { ...row.group, active: null, paused: null } : null);
      const seen = observation({
        id: row.id, lastSeenAt: this.now(), wifiAddress: address, name: state.name,
        style: state.lampStyle?.model?.artworkFamily || state.lampStyle?.family || row.style,
        firmwareVersion: state.firmware?.version, group
      });
      return { status: 'online', wifiAddress: address, seen, preview: lampPreviewFromState(state) };
    } catch {
      signal?.throwIfAborted();
      return { status: 'offline' };
    }
  }

  async refresh({ signal, onUpdate, deviceId, shouldProbe = () => true } = {}) {
    signal?.throwIfAborted();
    const generation = this.#generation;
    const token = Symbol();
    const records = new Map((this.inventory?.items ?? []).map(record => [record.id, record]));
    const rows = this.rows.filter(row => {
      const record = records.get(row.id);
      return !record?.wifiChange && !record?.verifyWifiRoute &&
        (deviceId === undefined || row.id === deviceId) && shouldProbe(row.id);
    });
    for (const row of rows) this.#refreshTokens.set(row.id, token);
    const current = row => generation === this.#generation && !signal?.aborted &&
      this.#refreshTokens.get(row.id) === token && shouldProbe(row.id);
    const publish = changes => {
      const checkedAt = this.now();
      let save = false;
      let changed = false;
      for (const [row, result] of changes) {
        if (!current(row)) continue;
        const record = this.inventory?.get?.(row.id);
        const savedRoute = records.get(row.id)?.wifiAddress;
        if (row.accessSource === 'household' || this.inventory?.wasForgotten?.(row.id) || record?.wifiChange || record?.verifyWifiRoute ||
            (record?.wifiConfigured && record.wifiAddress !== savedRoute)) continue;
        if (result.rejected) {
          if (!this.#rejected.has(row.id)) this.#rejected.set(row.id, new Set());
          this.#rejected.get(row.id).add(result.rejected);
        }
        const statusAddress = result.rejected ? null : result.wifiAddress;
        this.#status.set(row.id, { status: result.status, wifiAddress: statusAddress, savedRoute, unverifiedAddress: result.unverifiedAddress,
          preview: result.preview ?? null, checkedAt });
        changed = true;
        if (result.seen) {
          this.#seen.delete(row.id);
          if (this.#seen.size >= 128) this.#seen.delete(this.#seen.keys().next().value);
          this.#seen.set(row.id, result.seen);
          save = true;
        }
      }
      if (save) {
        try { this.storage?.setItem(storageKey, JSON.stringify([...this.#seen.values()])); } catch { /* The live read is still valid. */ }
        this.#recoveryChanged();
      }
      if (changed) onUpdate?.(this.rows);
    };
    try {
      const direct = await Promise.all(rows.map(async row => [row, await this.#probe(row, row.wifiAddress || row.reconnectAddress, signal)]));
      publish(direct);
      const unresolved = direct.filter(([row, result]) => current(row) && (result.status === 'offline' || result.status === 'unknown' ||
        (row.provisional && result.status === 'needs-access')));
      if (unresolved.length && typeof this.discover === 'function') {
        const found = await bounded(this.discover, discoveryTimeoutMs, signal).catch(() => {
          signal?.throwIfAborted();
          return null;
        });
        const addresses = discoveryAddresses(found);
        const moves = unresolved.filter(([row]) => current(row)).flatMap(([row]) => {
          const address = addresses.get(row.id);
          return address && address !== (row.wifiAddress || row.reconnectAddress) ? [[row, address]] : [];
        });
        // Untrusted Bonjour address hints may prove their identity with known
        // factory access. Never send a saved custom password to a new hint.
        if (moves.length) publish(await Promise.all(moves.map(async ([row, address]) => [row, await this.#probe(row, address, signal, true)])));
      }
      signal?.throwIfAborted();
      return this.rows;
    } finally {
      for (const row of rows) {
        if (this.#refreshTokens.get(row.id) === token) this.#refreshTokens.delete(row.id);
      }
    }
  }
}
