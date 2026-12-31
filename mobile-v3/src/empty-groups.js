import { editableName } from './inline-name.js';

const storagePrefix = 'coollamp.preview.empty-groups.v1.';
const scopeId = /^[A-Za-z0-9._-]{1,384}$/;
const lampId = /^[0-9a-f]{12}$/;
const groupIncarnation = /^(?!0+$)[0-9a-f]{32}$/;
const limit = 128;

function recordId(coordinatorId, incarnation) {
  return `${coordinatorId}.${incarnation}`;
}

function lampIds(ids, max) {
  if (!Array.isArray(ids) || ids.length > max || [...ids].some(id => typeof id !== 'string' || !lampId.test(id)) ||
      new Set(ids).size !== ids.length) throw Error('Couldn’t verify the lamps for this empty group.');
  return Object.freeze([...ids]);
}

function savedAttempt(value) {
  const { ids, leaderId, protocol, proof } = value ?? {};
  const lamps = lampIds(ids, protocol === 2 ? 9 : 32);
  if (!lamps.includes(leaderId) || ![2, 3].includes(protocol) || typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) {
    throw Error('Couldn’t verify the group setup attempt.');
  }
  return Object.freeze({ ids: lamps, leaderId, protocol, proof });
}

function savedRecord(value, scope) {
  const { id, coordinatorId, incarnation, name, phase } = value ?? {};
  if (typeof coordinatorId !== 'string' || !lampId.test(coordinatorId) ||
      typeof incarnation !== 'string' || !groupIncarnation.test(incarnation) || id !== recordId(coordinatorId, incarnation) ||
      typeof name !== 'string' || editableName(name, 64) !== name || !['preparing', 'empty'].includes(phase) ||
      value.scope !== scope || (phase === 'preparing' && value.attempt !== null)) {
    throw Error('Couldn’t read saved empty groups for this Home.');
  }
  const remaining = lampIds(value.remaining, 31);
  if (remaining.includes(coordinatorId)) throw Error('Couldn’t verify the lamps for this empty group.');
  const attempt = value.attempt === null ? null : savedAttempt(value.attempt);
  return Object.freeze({ scope, id, coordinatorId, incarnation, name, phase, remaining, attempt });
}

export class EmptyGroups {
  constructor(storage = globalThis.localStorage) {
    this.storage = storage;
  }

  #key(scope) {
    if (typeof scope !== 'string' || !scopeId.test(scope) || !this.storage) {
      throw Error('Open the Home that owns this group before changing it.');
    }
    return storagePrefix + scope;
  }

  #read(key) {
    try {
      const saved = this.storage.getItem(key);
      if (saved == null) return new Map();
      const { version, groups } = JSON.parse(saved);
      if (version !== 1 || !Array.isArray(groups) || groups.length > limit) throw Error();
      const records = new Map(groups.map(value => {
        const record = savedRecord(value, key.slice(storagePrefix.length));
        return [record.id, record];
      }));
      if (records.size !== groups.length) throw Error();
      return records;
    } catch {
      throw Error('Couldn’t read saved empty groups for this Home.');
    }
  }

  #write(key, records) {
    try {
      const value = JSON.stringify({ version: 1, groups: [...records.values()] });
      this.storage.setItem(key, value);
      if (this.storage.getItem(key) !== value) throw Error();
    } catch {
      throw Error('Couldn’t save the change to this empty group.');
    }
  }

  // Preparing entries retain their title across retries. Callers still need to
  // verify the source group has gone before displaying a preparing entry as empty.
  list(scope) {
    try { return [...this.#read(this.#key(scope)).values()]; }
    catch { return []; }
  }

  entry(scope, id) {
    return this.list(scope).find(record => record.id === id) ?? null;
  }

  prepare(scope, { id: coordinatorId, incarnation, name, remaining = [] } = {}) {
    const key = this.#key(scope);
    if (typeof coordinatorId !== 'string' || !lampId.test(coordinatorId) ||
        typeof incarnation !== 'string' || !groupIncarnation.test(incarnation)) {
      throw Error('Open this group and check its connection before removing its last lamp.');
    }
    const remainingIds = lampIds(remaining, 31);
    if (remainingIds.includes(coordinatorId)) throw Error('Couldn’t verify the lamps for this empty group.');
    const records = this.#read(key);
    const id = recordId(coordinatorId, incarnation);
    const existing = records.get(id);
    if (existing) {
      if (JSON.stringify(existing.remaining) !== JSON.stringify(remainingIds)) {
        throw Error('The group membership changed. Review its lamps before continuing.');
      }
      return existing;
    }
    const title = editableName(name, 64);
    if (!title) throw Error('Enter a valid group name.');
    if (records.size >= limit) throw Error('Delete an empty group before saving another.');
    const record = Object.freeze({ scope, id, coordinatorId, incarnation, name: title, phase: 'preparing', remaining: remainingIds, attempt: null });
    records.set(id, record);
    this.#write(key, records);
    return record;
  }

  finish(scope, id, incarnation) {
    const key = this.#key(scope);
    const records = this.#read(key);
    const record = records.get(id);
    if (!record || record.incarnation !== incarnation) throw Error('This group changed. Review it before continuing.');
    if (record.phase === 'empty') return record;
    const empty = Object.freeze({ ...record, phase: 'empty' });
    records.set(id, empty);
    this.#write(key, records);
    return empty;
  }

  rename(scope, id, name) {
    const key = this.#key(scope);
    const records = this.#read(key);
    const record = records.get(id);
    if (!record) throw Error('This empty group is no longer available.');
    const title = editableName(name, 64);
    if (!title) throw Error('Enter a valid group name.');
    if (record.name === title) return record;
    const renamed = Object.freeze({ ...record, name: title });
    records.set(id, renamed);
    this.#write(key, records);
    return renamed;
  }

  saveAttempt(scope, id, value) {
    const key = this.#key(scope);
    const records = this.#read(key);
    const record = records.get(id);
    if (record?.phase !== 'empty') throw Error('Finish saving this empty group before adding lamps.');
    const attempt = savedAttempt(value);
    if (record.attempt) {
      if (JSON.stringify(record.attempt) !== JSON.stringify(attempt)) throw Error('Check the current group setup before trying again.');
      return record;
    }
    const updated = Object.freeze({ ...record, attempt });
    records.set(id, updated);
    this.#write(key, records);
    return updated;
  }

  // Only clear after the caller verifies that the selected lamp remained solo.
  clearAttempt(scope, id) {
    const key = this.#key(scope);
    const records = this.#read(key);
    const record = records.get(id);
    if (!record?.attempt) return record ?? null;
    const updated = Object.freeze({ ...record, attempt: null });
    records.set(id, updated);
    this.#write(key, records);
    return updated;
  }

  remove(scope, id) {
    const key = this.#key(scope);
    const records = this.#read(key);
    if (!records.delete(id)) return false;
    this.#write(key, records);
    return true;
  }
}
