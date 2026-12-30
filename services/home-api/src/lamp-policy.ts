import type { PoolClient } from 'pg';
import { z } from 'zod';
import { audit, id } from './model.js';

export const lampId = z.string().regex(/^(?!0{12}$)[0-9a-f]{12}$/);
const selectedIds = z.array(lampId).min(1).max(64)
  .refine((ids) => new Set(ids).size === ids.length)
  .transform((ids) => ids.slice().sort());
export const lampAccessShape = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('all') }),
  z.strictObject({ mode: z.literal('selected'), deviceIds: selectedIds }),
]);
export type LampAccess = z.infer<typeof lampAccessShape>;

// The enclosing query joins an invitation as i. Legacy responses omit this field.
export const lampAccessProjection = `CASE i.lamp_access_mode
  WHEN 'all' THEN json_build_object('mode','all')
  WHEN 'selected' THEN json_build_object('mode','selected','deviceIds',coalesce((
    SELECT json_agg(s.device_id ORDER BY s.device_id) FROM invitation_lamps s
    WHERE s.home_id=i.home_id AND s.invitation_id=i.id
  ),'[]')) END`;

export function withoutLegacyLampAccess<T extends { lampAccess?: unknown }>(value: T) {
  if (value.lampAccess) return value;
  const { lampAccess: _legacy, ...fields } = value;
  return fields;
}

// Caller holds the Home lock. Membership, registered recipient key and exact lamp policy
// are all required. Existing unresolved physical grants must be cleared before replacing them.
export async function queueAutomaticLampDeliveries(
  db: PoolClient,
  home: string,
  actor: string,
  installation: string | null = null,
) {
  const { rows } = await db.query<{ grant_id: string; device_id: string; installation_id: string; prior_phone: string | null }>(
    `SELECT g.id AS grant_id,s.device_id,g.installation_id,(
       SELECT d.phone FROM lamp_deliveries d WHERE d.home_id=g.home_id AND d.device_id=s.device_id
         AND d.installation_id=g.installation_id AND d.removed_at IS NOT NULL ORDER BY d.removed_at DESC LIMIT 1
     ) AS prior_phone
     FROM active_access g JOIN member_lamp_scope s ON s.membership_id=g.membership_id AND s.home_id=g.home_id
     JOIN lamp_recipients k ON k.installation_id=g.installation_id
     WHERE g.home_id=$1 AND g.role='member' AND s.mode<>'legacy' AND ($2::text IS NULL OR g.installation_id=$2)
       AND NOT EXISTS (SELECT 1 FROM lamp_deliveries d WHERE d.home_id=g.home_id AND d.device_id=s.device_id
         AND d.installation_id=g.installation_id AND d.removed_at IS NULL)
     ORDER BY s.device_id,g.installation_id`, [home, installation],
  );
  for (const row of rows) {
    const deliveryId = id();
    const inserted = await db.query(
      `INSERT INTO lamp_deliveries(id,home_id,device_id,grant_id,installation_id,phone,request_id,revoke_id,
         expires_at,accepted_at,automatic) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,now(),true)
       ON CONFLICT DO NOTHING`,
      [deliveryId, home, row.device_id, row.grant_id, row.installation_id,
        row.prior_phone ?? id().slice(0, 16), id().slice(0, 16), id().slice(0, 16)],
    );
    if (inserted.rowCount) await audit(db, 'lamp.access-queued', actor, home, deliveryId);
  }
}
