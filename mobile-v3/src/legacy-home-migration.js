import { normalizeLampStyle, resolveLampStyle } from '../../mobile/src/lamp-style.js';
import { lampAddress, validFirmwareVersion } from '../../mobile/src/lamps.js';

const identity = /^[0-9a-f]{12}$/;
const accessory = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const idValid = value => typeof value === 'string' && identity.test(value);
const noMigration = Object.freeze({ personalScope: false, devices: Object.freeze([]), groupNames: Object.freeze({}) });
const legacyKinds = new Set(['lamp', 'super-lamp', 'superlamp']);

function optionalJson(storage, key, limit = 131072) {
  const raw = storage.getItem(key);
  if (raw === null) return undefined;
  if (typeof raw !== 'string' || raw.length > limit) throw Error('Invalid local inventory');
  return JSON.parse(raw);
}

function label(value, maxBytes) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return '';
  const clean = value.trim();
  return new TextEncoder().encode(clean).length <= maxBytes ? clean : '';
}

export function localLampAddress(value) {
  if (typeof value !== 'string' || value.length > 260) return null;
  try {
    const origin = lampAddress(value);
    const host = new URL(origin).hostname;
    if (host.endsWith('.local')) {
      return /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.local$/.test(host) ? origin : null;
    }
    const supplied = value.replace(/^http:\/\//, '').replace(/\/$/, '').replace(/:80$/, '');
    return supplied === host && !['0', '255'].includes(host.split('.').at(-1)) ? origin : null;
  } catch { return null; }
}

function singlePersonalHome(context) {
  if (context === undefined) return true;
  if (context?.version !== 1 || context.activeHomeId !== 'local-home' ||
      !Array.isArray(context.homes) || context.homes.length !== 1) return false;
  const home = context.homes[0];
  return home?.id === 'local-home' && home.mode === 'local-only' &&
    (!Object.hasOwn(context, 'active') || (context.active?.id === home.id && context.active.mode === home.mode));
}

function forgottenDevices(entries) {
  if (!Array.isArray(entries) || entries.length > 256) throw Error('Invalid redesign inventory');
  const forgotten = new Set(), ids = new Set();
  for (const value of entries) {
    const tombstone = object(value) && idValid(value.forgottenId) && Object.keys(value).length === 1;
    const id = tombstone ? value.forgottenId : value?.id;
    if (!idValid(id) || ids.has(id) || (!tombstone && Object.hasOwn(value, 'forgottenId'))) throw Error('Invalid redesign identity');
    ids.add(id);
    if (tombstone) forgotten.add(id);
  }
  return forgotten;
}

function claimCounts(values, key) {
  const counts = new Map();
  for (const value of values) if (value[key]) counts.set(value[key], (counts.get(value[key]) ?? 0) + 1);
  return counts;
}

// Shipping stored labels and routes locally without a Home ID. Read these as
// personal display/reconnect hints only. This never writes either inventory.
export function readLegacyHomeMigration({ storage = globalThis.localStorage, localPersonal = false } = {}) {
  if (localPersonal !== true || typeof storage?.getItem !== 'function') return noMigration;
  try {
    if (!singlePersonalHome(optionalJson(storage, 'coollamp-ecosystem-v1', 16384))) return noMigration;
    const redesigned = optionalJson(storage, 'coollamp.preview.devices.v1');
    const forgotten = forgottenDevices(redesigned === undefined ? [] : redesigned);
    const inventory = optionalJson(storage, 'coollamp-lamps');
    if (inventory !== undefined && (!Array.isArray(inventory) || inventory.length > 256)) return noMigration;
    const preferences = optionalJson(storage, 'coollamp-app2');
    if (preferences !== undefined && !object(preferences)) return noMigration;
    const rooms = object(preferences?.rooms) ? preferences.rooms : {};
    const groups = object(preferences?.groups) ? preferences.groups : {};
    const entries = [...(inventory ?? [])];
    const previous = optionalJson(storage, 'coollamp-device', 4096);
    if (object(previous) && idValid(previous.lampId) && !entries.some(entry => entry?.id === previous.lampId)) {
      entries.push({ id: previous.lampId, name: previous.name, deviceId: previous.deviceId, accessoryManaged: previous.accessoryManaged });
    }

    const hints = entries.flatMap(entry => {
      if (!object(entry) || !idValid(entry.id) || entry.role === 'bridge' ||
          (entry.productKind && !legacyKinds.has(entry.productKind)) || (entry.kind && !legacyKinds.has(entry.kind))) return [];
      const { id } = entry;
      const saved = normalizeLampStyle(entry.lampStyle);
      const selected = resolveLampStyle(entry.lampStyle, entry.phoneLampStyle).id;
      const style = saved?.model?.artworkFamily || (selected === 'unspecified' ? 'generic' : selected);
      return [{ id, name: label(entry.name, 48) || 'CoolLamp', room: label(entry.room, 48) || label(rooms[id], 48), style,
        firmwareVersion: validFirmwareVersion(entry.firmwareVersion), reconnectAddress: localLampAddress(entry.address),
        legacyAccessoryId: typeof entry.deviceId === 'string' && accessory.test(entry.deviceId) ? entry.deviceId.toLowerCase() : null,
        legacyAccessoryManaged: entry.accessoryManaged === true }];
    });
    const ids = claimCounts(hints, 'id'), addresses = claimCounts(hints, 'reconnectAddress'), peripherals = claimCounts(hints, 'legacyAccessoryId');
    const devices = hints.filter(hint => ids.get(hint.id) === 1 && !forgotten.has(hint.id)).map(hint => {
      const legacyAccessoryId = peripherals.get(hint.legacyAccessoryId) === 1 ? hint.legacyAccessoryId : null;
      return Object.freeze({ ...hint, legacyAccessoryId, legacyAccessoryManaged: Boolean(legacyAccessoryId && hint.legacyAccessoryManaged),
        reconnectAddress: addresses.get(hint.reconnectAddress) === 1 ? hint.reconnectAddress : null });
    });
    const groupNames = Object.fromEntries(devices.flatMap(({ id }) => {
      const name = label(groups[id], 64);
      return name ? [[id, name]] : [];
    }));
    return Object.freeze({ personalScope: true, devices: Object.freeze(devices), groupNames: Object.freeze(groupNames) });
  } catch { return noMigration; }
}
