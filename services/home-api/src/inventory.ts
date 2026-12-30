import type { PoolClient } from 'pg';
import { z } from 'zod';
import { access } from './homes.js';
import { opaque, Problem, type Viewer } from './model.js';

export const inventoryBodyLimit = 65536;
const deviceId = z.string().regex(/^[0-9a-f]{12}$/);

function appLabel(maxBytes: number) {
  return z.string()
    .refine((value) => !/[\x00-\x1f\x7f]|\p{Surrogate}/u.test(value))
    .transform((value) => value.trim())
    .refine((value) => Buffer.byteLength(value) <= maxBytes);
}

const lamp = z.strictObject({
  id: deviceId,
  name: appLabel(64).refine((value) => value.length > 0),
  room: appLabel(48),
  style: z.string().regex(/^[a-z0-9-]{1,32}$/),
});
const group = z.strictObject({
  leaderId: deviceId,
  incarnation: opaque,
  name: appLabel(64),
  memberIds: z.array(deviceId).max(31),
});
const inventory = z.strictObject({
  lamps: z.array(lamp).max(128),
  groups: z.array(group).max(128),
}).refine(({ lamps, groups }) => {
  const ids = new Set(lamps.map(({ id }) => id));
  if (ids.size !== lamps.length) return false;
  const assigned = new Set<string>();
  const incarnations = new Set<string>();
  for (const { leaderId, incarnation, memberIds } of groups) {
    if (incarnations.has(incarnation)) return false;
    incarnations.add(incarnation);
    for (const id of [leaderId, ...memberIds]) {
      if (!ids.has(id) || assigned.has(id)) return false;
      assigned.add(id);
    }
  }
  return true;
});
const update = z.strictObject({
  baseRevision: z.number().int().min(0).max(2147483646),
  snapshot: inventory,
});

type Snapshot = z.infer<typeof inventory>;
type Saved = { revision: number; snapshot: Snapshot };

export async function readInventory(db: PoolClient, viewer: Viewer, homeId: string) {
  const { role } = await access(db, viewer, homeId, false);
  if (role !== 'owner') throw new Problem(403, 'permission-denied', 'This Home does not allow this action.');
  const { rows } = await db.query<Saved>('SELECT revision,snapshot FROM home_inventory WHERE home_id=$1', [homeId]);
  return { version: 1, ...(rows[0] ?? { revision: 0, snapshot: null }) };
}

export async function writeInventory(db: PoolClient, viewer: Viewer, homeId: string, body: unknown) {
  // The Home row is locked by owner access. The same lock serializes membership
  // changes and all writes, including concurrent attempts at the first snapshot.
  await access(db, viewer, homeId, true);
  const { baseRevision, snapshot } = update.parse(body);
  const encoded = JSON.stringify(snapshot);
  const current = (await db.query<{ revision: number; same: boolean }>(
    'SELECT revision,snapshot=$2::jsonb AS same FROM home_inventory WHERE home_id=$1',
    [homeId, encoded],
  )).rows[0];
  const revision = current?.revision ?? 0;
  // A repeat of the exact last write is safe after a lost response. A stale
  // write with different content must not overwrite a newer inventory.
  if (current?.same && (baseRevision === revision || baseRevision + 1 === revision)) {
    return { version: 1, revision, snapshot };
  }
  if (revision !== baseRevision) {
    throw new Problem(409, 'inventory-conflict', 'This Home changed on another phone. Refresh its inventory.');
  }
  await db.query(
    `INSERT INTO home_inventory(home_id,revision,snapshot) VALUES ($1,$2,$3::jsonb)
     ON CONFLICT (home_id) DO UPDATE SET revision=EXCLUDED.revision,snapshot=EXCLUDED.snapshot`,
    [homeId, revision + 1, encoded],
  );
  return { version: 1, revision: revision + 1, snapshot };
}
