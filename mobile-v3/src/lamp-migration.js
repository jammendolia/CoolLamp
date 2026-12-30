import { DeviceInventory } from './device-inventory.js';
import { readLegacyHomeMigration } from './legacy-home-migration.js';

export function scopeFence(client, role) {
  const view = client.view,
    token = client.token;
  if (!view || !token || client.cachedView || view.viewer.role !== role)
    throw Error('Refresh this Home first.');
  const fence = new AbortController();
  const check = () => {
    if (
      client.token !== token ||
      client.cachedView ||
      client.view?.home.id !== view.home.id ||
      client.view?.viewer.installationId !== view.viewer.installationId ||
      client.view?.viewer.role !== role
    )
      fence.abort();
  };
  const close = client.subscribe(check);
  function guard() {
    check();
    fence.signal.throwIfAborted();
  }
  return { guard, signal: fence.signal, close };
}

export class LampMigration {
  constructor({ client, inventory, setup, storage = globalThis.localStorage }) {
    Object.assign(this, { client, inventory, setup, storage });
  }
  key(id) {
    return 'coollamp.personal.claim.v1.' + id;
  }
  candidates() {
    const { client, inventory, storage } = this;
    if (!client.localScope || client.cachedView) return [];
    const personal = readLegacyHomeMigration({ storage, localPersonal: true });
    const old = new DeviceInventory({ storage });
    const choices = new Map();
    if (personal.personalScope) {
      for (const row of personal.devices) {
        if (!row.legacyAccessoryId && !row.reconnectAddress) continue;
        choices.set(row.id, {
          ...row,
          accessoryId: row.legacyAccessoryId,
          accessoryManaged: row.legacyAccessoryManaged,
          wifiAddress: row.reconnectAddress,
          setupComplete: true,
        });
      }
      for (const row of old.items) {
        if (row.setupComplete) choices.set(row.id, row);
        else choices.delete(row.id);
      }
    }
    for (const [id] of choices) {
      const claim = storage.getItem(this.key(id));
      if (inventory.wasForgotten(id) || (claim && claim !== client.localScope)) choices.delete(id);
    }
    for (const row of inventory.items) {
      if (!row.setupComplete || client.hasDevice(row.id)) choices.delete(row.id);
      else choices.set(row.id, row);
    }
    return [...choices.values()];
  }

  async connect(id) {
    const { client, inventory, setup, storage } = this,
      scope = client.localScope;
    const fence = scopeFence(client, 'owner');
    try {
      const row = this.candidates().find((r) => r.id === id);
      if (!row) throw Error('Review the available lamps again.');
      const personal = !inventory.get(id);
      const verified = await setup.verifyExisting(row, { signal: fence.signal });
      fence.guard();
      if (verified !== id) throw Error('The lamp identity changed. Reconnect it before continuing.');
      if (personal) {
        const claim = storage.getItem(this.key(id));
        if (claim && claim !== scope) throw Error('This lamp was already connected to another Home.');
        // Reserve locally before a possibly ambiguous server write. A retry
        // can finish the same Home only. Never delete the original inventory.
        storage.setItem(this.key(id), scope);
      }
      const metadata = {
        id,
        kind: 'lamp',
        name: row.name,
        room: row.room || '',
        style: row.style || 'generic',
      };
      const existing = client.device(id);
      if (!existing) await client.migrateExisting({ devices: [metadata] });
      else await client.refresh(client.homeId);
      fence.guard();
      const saved = client.device(id);
      if (!saved || (!existing && Object.keys(metadata).some((k) => saved[k] !== metadata[k]))) {
        throw Error('The Home did not confirm this lamp. Refresh access to check it.');
      }
      if (personal && !inventory.get(id) && !inventory.wasForgotten(id))
        inventory.saveVerified(row, verified);
    } finally {
      fence.close();
    }
  }
}
