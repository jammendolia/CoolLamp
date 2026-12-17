import { lampAddress, validFirmwareVersion } from '../../mobile/src/lamps.js';

const storageKey = 'coollamp.preview.directory.observed.v1';
const roomKey = 'coollamp.preview.directory.rooms.v1';
const identity = /^[0-9a-f]{12}$/;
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

function localAddress(value) {
  if (typeof value !== 'string') return null;
  try {
    const origin = lampAddress(value);
    const host = new URL(origin).hostname;
    if (host.endsWith('.local')) {
      return /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.local$/.test(host) ? origin : null;
    }
    const supplied = value.replace(/^http:\/\//, '').replace(/\/$/, '');
    return supplied.replace(/:80$/, '') === host && !['0', '255'].includes(host.split('.').at(-1)) ? origin : null;
  } catch { return null; }
}

function membership(sync, id) {
  if (![0, 1, 2].includes(sync?.role)) return null;
  const role = sync.role;
  const leader = role === 0 ? null : sync.leader;
  if (role !== 0 && (!idValid(leader) || (role === 1) !== (leader === id))) return null;
  return Object.freeze({
    role, leader, active: role === 0 ? false : bool(sync.active), paused: role === 0 ? false : bool(sync.paused),
    incarnation: typeof sync.incarnation === 'string' && /^(?!0+$)[0-9a-f]{32}$/.test(sync.incarnation) ? sync.incarnation : null,
    version: [1, 2, 3].includes(sync.version) ? sync.version : null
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

function discoveryAddresses(result) {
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
  #shared = new Map();
  #sharedOnly = false;
  #rooms = new Map();
  #seen = new Map();
  #status = new Map();
  #rejected = new Map();
  #generation = 0;

  constructor({ inventory, seeds = [], discover, http, credential, factoryPassword = 'coollamp', storage = globalThis.localStorage, now = Date.now } = {}) {
    Object.assign(this, { inventory, discover, http, credential, factoryPassword, storage, now });
    for (const value of seeds) {
      const seed = imported(value);
      if (seed && !this.#seeds.has(seed.id)) this.#seeds.set(seed.id, seed);
    }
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
  }

  get rows() {
    const saved = new Map((this.inventory?.items ?? []).filter(row => idValid(row.id)).map(row => [row.id, row]));
    const ids = this.#sharedOnly ? [...this.#shared.keys()] : [...this.#seeds.keys(), ...saved.keys(), ...this.#shared.keys()];
    return [...new Set(ids)].flatMap(id => {
      if (this.inventory?.wasForgotten?.(id)) return [];
      const seed = this.#sharedOnly ? null : this.#seeds.get(id), record = this.#sharedOnly ? null : saved.get(id);
      const seen = this.#sharedOnly ? null : this.#seen.get(id), shared = this.#shared.get(id), sharedAccess = Boolean(shared && !seed && !record);
      const status = this.#status.get(id);
      const address = [status?.wifiAddress, seen?.wifiAddress, record?.wifiAddress, seed?.wifiAddress]
        .map(localAddress).find(address => address && !this.#rejected.get(id)?.has(address)) ?? null;
      const customName = record?.name !== seed?.name ? label(record?.name) : '';
      return [Object.freeze({
        id, kind: shared?.kind || 'lamp', name: shared?.name || customName || seen?.name || label(record?.name) || seed?.name || 'CoolLamp',
        room: this.#rooms.get(id) ?? (shared?.room || label(record?.room) || seed?.room || ''),
        style: shared?.style || (seen?.style === 'unspecified' ? null : seen?.style) || record?.style || seed?.style || 'generic',
        groupName: seed?.groupName || '', group: seen ? seen.group : seed?.group ?? null,
        firmwareVersion: seen?.firmwareVersion ?? record?.firmwareVersion ?? seed?.firmwareVersion ?? null,
        wifiAddress: address, factoryWifiAccess: record?.factoryWifiAccess === true || seed?.factoryWifiAccess === true,
        accessoryId: record?.accessoryId ?? null, setupComplete: record?.setupComplete ?? true,
        status: sharedAccess ? (shared.online ? 'online' : 'offline') : status && this.now() - status.checkedAt < observationMs ? status.status : 'checking',
        lastSeenAt: shared?.lastSeenAt ?? seen?.lastSeenAt ?? null, accessSource: sharedAccess ? 'household' : 'personal'
      })];
    });
  }

  entry(id) { return this.rows.find(row => row.id === id) ?? null; }

  setSharedDevices(values = [], { hidePersonal = false } = {}) {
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
    this.#shared = next;
    this.#sharedOnly = hidePersonal === true;
    return this.rows;
  }

  setRoom(id, room) {
    if (!this.entry(id)) throw new Error('Choose a saved lamp to assign a room.');
    if (!validRoom(room)) throw new Error('Use a room name with up to 48 bytes.');
    const next = new Map(this.#rooms);
    if (!next.has(id) && next.size >= 128) throw new Error('This preview has reached its room label limit.');
    next.set(id, room.trim());
    this.storage?.setItem(roomKey, JSON.stringify(Object.fromEntries(next)));
    this.#rooms = next;
  }

  async #probe(row, address, signal, discovered = false) {
    if (row.accessSource === 'household') return { status: row.status };
    if (!address) return { status: row.accessoryId ? 'unknown' : 'offline' };
    if (!this.http || this.#rejected.get(row.id)?.has(address)) return { status: 'offline' };
    const unverified = discovered || this.#status.get(row.id)?.unverifiedAddress === address;
    const saved = unverified ? null : await bounded(() => this.credential?.({ id: row.id }), readTimeoutMs, signal).catch(() => {
      signal?.throwIfAborted();
      return null;
    });
    const knownFactory = row.factoryWifiAccess || this.#seeds.get(row.id)?.factoryWifiAccess === true;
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
      const group = membership(state.sync, row.id) ?? (row.group && { ...row.group, active: null, paused: null });
      const seen = observation({
        id: row.id, lastSeenAt: this.now(), wifiAddress: address, name: state.name,
        style: state.lampStyle?.model?.artworkFamily || state.lampStyle?.family || row.style,
        firmwareVersion: state.firmware?.version, group
      });
      return { status: 'online', wifiAddress: address, seen };
    } catch {
      signal?.throwIfAborted();
      return { status: 'offline' };
    }
  }

  async refresh({ signal, onUpdate } = {}) {
    signal?.throwIfAborted();
    const generation = ++this.#generation;
    const rows = this.rows;
    const current = () => generation === this.#generation && !signal?.aborted;
    const publish = changes => {
      if (!current()) return;
      const checkedAt = this.now();
      let save = false;
      for (const [row, result] of changes) {
        if (this.inventory?.wasForgotten?.(row.id)) continue;
        if (result.rejected) {
          if (!this.#rejected.has(row.id)) this.#rejected.set(row.id, new Set());
          this.#rejected.get(row.id).add(result.rejected);
        }
        const statusAddress = result.rejected ? null : result.wifiAddress;
        this.#status.set(row.id, { status: result.status, wifiAddress: statusAddress, unverifiedAddress: result.unverifiedAddress, checkedAt });
        if (result.seen) {
          this.#seen.delete(row.id);
          if (this.#seen.size >= 128) this.#seen.delete(this.#seen.keys().next().value);
          this.#seen.set(row.id, result.seen);
          save = true;
        }
      }
      if (save) {
        try { this.storage?.setItem(storageKey, JSON.stringify([...this.#seen.values()])); } catch { /* The live read is still valid. */ }
      }
      onUpdate?.(this.rows);
    };
    const direct = await Promise.all(rows.map(async row => [row, await this.#probe(row, row.wifiAddress, signal)]));
    publish(direct);
    const unresolved = direct.filter(([, result]) => result.status === 'offline' || result.status === 'unknown');
    if (current() && unresolved.length && typeof this.discover === 'function') {
      const found = await bounded(this.discover, discoveryTimeoutMs, signal).catch(() => {
        signal?.throwIfAborted();
        return null;
      });
      if (current()) {
        const addresses = discoveryAddresses(found);
        const moves = unresolved.flatMap(([row]) => {
          const address = addresses.get(row.id);
          return address && address !== row.wifiAddress ? [[row, address]] : [];
        });
        // Untrusted Bonjour address hints may prove their identity with known
        // factory access. Never send a saved custom password to a new hint.
        if (moves.length) publish(await Promise.all(moves.map(async ([row, address]) => [row, await this.#probe(row, address, signal, true)])));
      }
    }
    signal?.throwIfAborted();
    return this.rows;
  }
}
