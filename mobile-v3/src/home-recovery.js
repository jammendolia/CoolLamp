import { discoveryAddresses } from './home-directory.js';
import { localLampAddress } from './legacy-home-migration.js';

const homeIdentity = /^(?!0{32}$)[a-f0-9]{32}$/;
const lampIdentity = /^[a-f0-9]{12}$/;
const knownStyle = /^[a-z0-9-]{1,32}$/;
const encoder = new TextEncoder();
const safeLabel = (value, max) => typeof value === 'string' && value === value.trim() &&
  !/[\u0000-\u001f\u007f]|\p{Surrogate}/u.test(value) && encoder.encode(value).length <= max;
const empty = () => ({ lamps: [], groups: [] });
const sorted = (values, key) => [...values].sort((a, b) => a[key].localeCompare(b[key]));

function normalizeSnapshot(value) {
  if (!Array.isArray(value?.lamps) || value.lamps.length > 128 ||
      !Array.isArray(value.groups) || value.groups.length > 128) throw Error('Invalid Home backup.');
  const ids = new Set();
  const lamps = value.lamps.map(({ id, name, room, style }) => {
    if (typeof id !== 'string' || !lampIdentity.test(id) || ids.has(id) || !name || !safeLabel(name, 64) ||
        !safeLabel(room, 48) || !knownStyle.test(style)) throw Error('Invalid lamp in Home backup.');
    ids.add(id);
    return { id, name, room, style };
  });
  const grouped = new Set();
  const incarnations = new Set();
  const groups = value.groups.map(({ leaderId, incarnation, name, memberIds }) => {
    if (!homeIdentity.test(incarnation) || !safeLabel(name, 64) || !Array.isArray(memberIds) ||
        memberIds.length > 31 || incarnations.has(incarnation)) throw Error('Invalid group in Home backup.');
    incarnations.add(incarnation);
    for (const id of [leaderId, ...memberIds]) {
      if (!ids.has(id) || grouped.has(id)) throw Error('Invalid group membership in Home backup.');
      grouped.add(id);
    }
    return { leaderId, incarnation, name, memberIds: [...memberIds].sort() };
  });
  return { lamps: sorted(lamps, 'id'), groups: sorted(groups, 'leaderId') };
}

function readBackup(response) {
  if (response?.version !== 1 || !Number.isSafeInteger(response.revision) || response.revision < 0 ||
      (response.revision === 0) !== (response.snapshot === null)) throw Error('Invalid Home backup version.');
  return { revision: response.revision, snapshot: response.snapshot === null ? null : normalizeSnapshot(response.snapshot) };
}

function localBackup(directory) {
  const { lamps, groups, knownMembership } = directory.recoveryInventory();
  return { ...normalizeSnapshot({ lamps, groups }), knownMembership };
}

export function mergeHomeBackup(remote, before, local, forgotten) {
  const lamps = new Map(remote.lamps.filter(lamp => !forgotten(lamp.id)).map(lamp => [lamp.id, lamp]));
  const previouslySaved = new Map((before?.lamps ?? []).map(lamp => [lamp.id, lamp]));
  for (const lamp of local.lamps) {
    if (forgotten(lamp.id)) continue;
    const existing = lamps.get(lamp.id);
    const original = previouslySaved.get(lamp.id);
    if (!existing) {
      // An unchanged preexisting copy cannot revive a newer remote removal.
      if (!original || JSON.stringify(original) !== JSON.stringify(lamp)) lamps.set(lamp.id, lamp);
    } else if (original) {
      const update = { ...existing };
      for (const key of ['name', 'room', 'style']) if (lamp[key] !== original[key]) update[key] = lamp[key];
      lamps.set(lamp.id, update);
    }
  }

  const observed = new Map(local.knownMembership.map(item => [item.id, item]));
  const groups = new Map(remote.groups.filter(group => {
    const state = observed.get(group.leaderId);
    return lamps.has(group.leaderId) && (!state || state.role === 1);
  }).map(group => [group.leaderId, group]));
  for (const group of local.groups) {
    if (!lamps.has(group.leaderId)) continue;
    const existing = groups.get(group.leaderId);
    const original = before?.groups.find(item => item.leaderId === group.leaderId);
    if (existing?.incarnation === group.incarnation) {
      // Preserve unobserved followers from the same incarnation. Protected new
      // observations can remove them, and changed incarnations are distinct.
      const memberIds = [...new Set([...group.memberIds, ...existing.memberIds.filter(id => {
        const state = observed.get(id);
        return !state || (state.role === 2 && state.leader === group.leaderId && state.incarnation === group.incarnation);
      })])].slice(0, 31);
      groups.set(group.leaderId, { ...existing, memberIds,
        name: original && original.name !== group.name ? group.name : existing.name || group.name });
    } else {
      if (existing && (!original || original.incarnation === group.incarnation)) continue;
      groups.set(group.leaderId, group);
    }
  }
  const assigned = new Set(groups.keys());
  const knownMembers = new Map(local.groups.flatMap(group => group.memberIds.map(id => [id, group.leaderId])));
  const snapshotGroups = sorted(groups.values(), 'leaderId').map(group => ({
    ...group, memberIds: group.memberIds.filter(id => {
      if (!lamps.has(id) || assigned.has(id) || (knownMembers.has(id) && knownMembers.get(id) !== group.leaderId)) return false;
      assigned.add(id);
      return true;
    })
  }));
  return normalizeSnapshot({ lamps: [...lamps.values()], groups: snapshotGroups });
}

export function retryRecoveredWifiRead(error) {
  return !error?.needsPassword && (error?.requestDeadline === true || error?.wifiReadUnavailable === true ||
    (error?.confirmed === true && error.status === 503));
}

function routeHint(device) {
  const wifiAddress = localLampAddress(device?.wifiAddress);
  return wifiAddress && !device?.wifiChange && !device?.verifyWifiRoute ?
    { wifiAddress, factoryWifiAccess: device.factoryWifiAccess === true } : null;
}

// This phone already established these routes. Only display metadata travels
// to the account service. The separate lamp-password Keychain entry and any
// OS Bluetooth bond are never serialized into a backup.
export class HomeRecovery {
  #active = null;
  #localWrite = Promise.resolve();

  constructor({ client, inventory, directory, setup, storage, credential, discover, onChange }) {
    Object.assign(this, { client, inventory, directory, setup, storage, credential, discover, onChange });
  }

  #scope() {
    const { client } = this;
    const view = client.view;
    const account = client.session?.account?.id;
    const home = view?.home?.id;
    if (!client.live || client.cachedView || !client.token || !client.session?.features?.inventoryRecovery ||
        view?.viewer?.role !== 'owner' || !homeIdentity.test(account) || !homeIdentity.test(home) || !client.localScope) return null;
    return { key: client.localScope + '.' + account, account, home, token: client.token };
  }

  #vaultKey(account) {
    return 'recovery.routes.v1.' + (this.client.staging ? 'stage.' : 'live.') + account;
  }

  #current(active) {
    return active && active === this.#active && !active.controller.signal.aborted &&
      this.#scope()?.key === active.key && this.client.token === active.token;
  }

  check() {
    const scope = this.#scope();
    if (this.#active?.key !== scope?.key || this.#active?.token !== scope?.token) {
      this.#active?.controller.abort();
      clearTimeout(this.#active?.timer);
      this.directory.setRecoveryInventory(null);
      this.#active = scope ? { ...scope, controller: new AbortController(), routes: {}, restoring: new Map() } : null;
      if (this.#active) {
        try {
          const prior = JSON.parse(this.storage?.getItem('coollamp.recovery.baseline.' + scope.key) ?? 'null');
          this.#active.local = prior && normalizeSnapshot(prior);
        } catch { /* A missing baseline cannot remove existing backups. */ }
      }
    }
    this.schedule();
  }

  schedule() {
    const active = this.#active;
    if (!this.#current(active)) return;
    if (active.running) {
      active.changed = true;
    } else if (!active.timer) {
      active.timer = setTimeout(() => this.#startSync(active), 250);
    }
  }

  #startSync(active) {
    if (!this.#current(active)) return;
    clearTimeout(active.timer);
    active.timer = null;
    if (active.running) return active.running;
    active.running = this.#sync(active).catch(() => {}).finally(() => {
      active.running = null;
      if (active.changed) {
        active.changed = false;
        if (this.#current(active)) this.schedule();
      }
    });
    return active.running;
  }

  async #getVault(account) {
    if (!this.credential) return {};
    const { value } = await this.credential({ id: this.#vaultKey(account) });
    const homes = JSON.parse(value || '{}');
    if (!homes || typeof homes !== 'object' || Array.isArray(homes)) throw Error('Invalid device recovery data.');
    return homes;
  }

  #saveRoutes(active) {
    if (!this.credential) return Promise.resolve();
    const saved = this.inventory.items.filter(item => item.setupComplete).flatMap(item => {
      const hint = routeHint(item);
      return hint ? [[item.id, hint]] : [];
    });
    const write = this.#localWrite.then(async () => {
      if (!this.#current(active)) return;
      const homes = await this.#getVault(active.account);
      if (!this.#current(active)) return;
      const previous = homes[active.home] ?? {};
      const entries = Object.entries(previous).filter(([id, route]) =>
        lampIdentity.test(id) && routeHint(route) && !this.inventory.wasForgotten(id));
      const next = Object.fromEntries([...new Map([...entries, ...saved])].slice(-128));
      active.routes = next;
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        homes[active.home] = next;
        await this.credential({ id: this.#vaultKey(active.account), value: JSON.stringify(homes) });
      }
    });
    this.#localWrite = write.catch(() => {});
    return write;
  }

  async purgeAccount(account) {
    if (!this.credential || !homeIdentity.test(account)) return;
    if (this.#active?.account === account) this.#active.controller.abort();
    await this.#localWrite;
    await this.credential({ id: this.#vaultKey(account), value: '' });
  }

  #request(active, method, body) {
    return this.client.request('/v1/homes/' + active.home + '/inventory', {
      method, body, token: active.token, signal: active.controller.signal
    }).then(readBackup);
  }

  #publish(active, backup) {
    if (!this.#current(active)) return;
    const updated = !active.backup || active.backup.revision !== backup.revision;
    active.backup = backup;
    if (!updated) return;
    this.directory.setRecoveryInventory(backup.snapshot);
    this.onChange?.();
  }

  async #sync(active) {
    const local = localBackup(this.directory);
    // Save device-local recovery information independently of a failed backup.
    await this.#saveRoutes(active).catch(() => {});
    if (!this.#current(active)) return;
    let backup = await this.#request(active, 'GET');
    if (!this.#current(active)) return;
    this.#publish(active, backup);
    for (let attempt = 0; attempt < 2; attempt++) {
      const snapshot = mergeHomeBackup(backup.snapshot ?? empty(), active.local, local, id => this.inventory.wasForgotten(id));
      if ((!backup.snapshot && !snapshot.lamps.length) || JSON.stringify(snapshot) === JSON.stringify(backup.snapshot)) break;
      try {
        backup = await this.#request(active, 'POST', { baseRevision: backup.revision, snapshot });
        this.#publish(active, backup);
        break;
      } catch (error) {
        if (attempt || error?.code !== 'inventory-conflict' || !this.#current(active)) throw error;
        backup = await this.#request(active, 'GET');
        if (!this.#current(active)) return;
        this.#publish(active, backup);
      }
    }
    if (!this.#current(active)) return;
    active.local = local;
    try {
      this.storage?.setItem('coollamp.recovery.baseline.' + active.key, JSON.stringify({ lamps: local.lamps, groups: local.groups }));
    } catch { /* The in-memory baseline still protects this session. */ }
    if (!active.backgroundRestore) {
      active.backgroundRestore = this.#restoreKnown(active).finally(() => { active.backgroundRestore = null; });
    }
  }

  async #restoreKnown(active) {
    for (const id of Object.keys(active.routes)) {
      if (!this.#current(active)) return;
      try { await this.restoreLamp(id); } catch { /* The card can retry later. */ }
    }
  }

  async restoreLamp(id, signal) {
    signal?.throwIfAborted();
    const active = this.#active;
    if (!this.#current(active) || !lampIdentity.test(id) || this.inventory.wasForgotten(id)) return false;
    if (this.inventory.get(id)?.setupComplete) return true;
    if (!active.backup) await this.#startSync(active);
    const lamp = active.backup?.snapshot?.lamps.find(item => item.id === id);
    const route = routeHint(active.routes[id]);
    if (!this.#current(active) || !lamp || !route) return false;
    if (!active.restoring.has(id)) {
      const restore = this.#restoreRoute(active, lamp, route).finally(() => active.restoring.delete(id));
      active.restoring.set(id, restore);
    }
    const restored = await active.restoring.get(id);
    signal?.throwIfAborted();
    return this.#current(active) && restored;
  }

  async #restoreRoute(active, lamp, hint) {
    const { signal } = active.controller;
    try { await this.setup.restoreVerifiedRoute(lamp, hint, { signal }); }
    catch (error) {
      if (!this.#current(active)) return false;
      if (!hint.factoryWifiAccess || !this.discover) throw error;
      const located = await this.discover().catch(() => null);
      if (!this.#current(active)) return false;
      const address = discoveryAddresses(located).get(lamp.id);
      if (!address || address === hint.wifiAddress) throw error;
      await this.setup.restoreVerifiedRoute(lamp, { ...hint, wifiAddress: address }, { signal, discovered: true });
    }
    if (!this.#current(active)) return false;
    this.onChange?.();
    return true;
  }
}
