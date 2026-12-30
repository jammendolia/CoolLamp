import type { PoolClient } from 'pg';
import { z } from 'zod';
import { access } from './homes.js';
import { lampId as lamp, queueAutomaticLampDeliveries } from './lamp-policy.js';
import { encoded, lampRecipientShape, point } from './lamp-recipient.js';
import { audit, digest, id, label, opaque, Problem, type Viewer } from './model.js';
import { reconcile, requireRecent } from './receipts.js';

const short = z.string().regex(/^(?!0{16}$)[0-9a-f]{16}$/);
const metadata = z.strictObject({
  id: lamp,
  kind: z.literal('lamp'),
  name: label,
  room: z.union([z.literal(''), label]),
  style: z.string().regex(/^[a-z0-9-]{1,32}$/),
});
const binding = z.strictObject({
  version: z.literal(1),
  homeId: opaque,
  deliveryId: opaque,
  invitationId: opaque,
  deviceId: lamp,
  installationId: opaque,
  phone: short,
  lampRequestId: short,
  keyId: opaque,
  keyGeneration: z.literal(1),
  expiresAt: z.string().max(32).nullable(),
});
const sealed = z.strictObject({
  version: z.literal(1),
  algorithm: z.literal('P256-HKDF-SHA256-A256GCM'),
  keyId: opaque,
  keyGeneration: z.literal(1),
  nonce: encoded(12, 12),
  ephemeralPublicKey: point,
  ciphertext: encoded(17, 3072),
});
const stale = () =>
  new Problem(
    409,
    'lamp-access-changed',
    'Refresh access before continuing. Check the lamp for pending removal.',
  );

export async function migrate(db: PoolClient, v: Viewer, home: string, body: unknown) {
  requireRecent(v);
  const { requestId, devices } = z
    .strictObject({ requestId: opaque, devices: z.array(metadata).min(1).max(32) })
    .parse(body);
  if (new Set(devices.map((d) => d.id)).size !== devices.length) throw stale();
  return reconcile(db, v, requestId, {
    fingerprint: digest(JSON.stringify(['lamps', home, devices])),
    ownerOnly: true,
    async run() {
      await access(db, v, home, true);
      for (const d of devices) {
        // Never silently overwrite a different label or room on another phone.
        await db.query('INSERT INTO home_lamps VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [
          home,
          d.id,
          d.name,
          d.room,
          d.style,
        ]);
        const match = await db.query(
          'SELECT 1 FROM home_lamps WHERE home_id=$1 AND device_id=$2 AND name=$3 AND room=$4 AND style=$5',
          [home, d.id, d.name, d.room, d.style],
        );
        if (!match.rowCount)
          throw new Problem(409, 'lamp-conflict', 'A lamp already has different labels in this Home.');
      }
      const size = await db.query('SELECT 1 FROM home_lamps WHERE home_id=$1 LIMIT 65', [home]);
      if (size.rows.length > 64) throw new Problem(409, 'lamp-limit', 'This Home already has 64 lamps.');
      await db.query('UPDATE homes SET revision=revision+1 WHERE id=$1', [home]);
      await audit(db, 'lamps.connected', v.account.id, home, requestId);
      await queueAutomaticLampDeliveries(db, home, v.account.id);
      return { homeId: home, outcome: 'applied', deviceIds: devices.map((d) => d.id) };
    },
  });
}

export async function register(db: PoolClient, v: Viewer, body: unknown) {
  const key = lampRecipientShape.parse(body);
  if (
    key.installationId !== v.installationId ||
    key.keyId !== digest(Buffer.from(key.publicKey, 'base64url')).toString('hex').slice(0, 32)
  )
    throw stale();
  const args = [v.installationId, key.keyId, key.publicKey];
  if (v.fresh) await db.query('INSERT INTO lamp_recipients VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', args);
  const same = await db.query(
    'SELECT 1 FROM lamp_recipients WHERE installation_id=$1 AND key_id=$2 AND public_key=$3',
    args,
  );
  if (!same.rowCount) {
    requireRecent(v);
    throw new Problem(409, 'key-conflict', 'This phone already has a different lamp access key.');
  }
  const homes = await db.query<{ id: string }>(
    `SELECT h.id FROM homes h JOIN active_access g ON g.home_id=h.id
     JOIN memberships m ON m.id=g.membership_id JOIN invitations i ON i.id=m.invitation_id AND i.home_id=m.home_id
     WHERE g.installation_id=$1 AND g.role='member' AND i.lamp_access_mode<>'legacy'
     ORDER BY h.id FOR UPDATE OF h`, [v.installationId],
  );
  for (const home of homes.rows) await queueAutomaticLampDeliveries(db, home.id, v.account.id, v.installationId);
  return { outcome: 'registered' };
}

// Listing work never starts a timed delivery or creates a durable offer.
export async function start(db: PoolClient, v: Viewer, home: string, body: unknown) {
  const { deviceId, installationId, requestId, mode } = z
    .strictObject({ deviceId: lamp, installationId: opaque, requestId: opaque, mode: z.literal('durable').optional() })
    .parse(body);
  const durable = mode === 'durable';
  return reconcile(db, v, requestId, {
    ownerOnly: true,
    fingerprint: digest(JSON.stringify([durable ? 'offer' : 'issue', home, deviceId, installationId])),
    async run() {
      await access(db, v, home, true);
      const deliveryId = id();
      const prior = await db.query(
        `SELECT phone FROM lamp_deliveries
        WHERE home_id=$1 AND device_id=$2 AND installation_id=$3 AND removed_at IS NOT NULL
        ORDER BY removed_at DESC LIMIT 1`,
        [home, deviceId, installationId],
      );
      const inserted = await db.query(
        `INSERT INTO lamp_deliveries(id,home_id,device_id,grant_id,installation_id,phone,request_id,revoke_id
          ${durable ? ',expires_at' : ''})
        SELECT $1,g.home_id,l.device_id,g.id,g.installation_id,$5,$6,$7${durable ? ',NULL' : ''}
        FROM active_access g
        JOIN home_lamps l ON l.home_id=g.home_id JOIN lamp_recipients k ON k.installation_id=g.installation_id
        JOIN memberships m ON m.id=g.membership_id
        JOIN member_lamp_scope s ON s.membership_id=m.id AND s.home_id=l.home_id AND s.device_id=l.device_id
        WHERE g.home_id=$2 AND l.device_id=$3 AND g.installation_id=$4 AND g.role='member'
          AND m.invitation_id IS NOT NULL AND s.mode='legacy' ON CONFLICT DO NOTHING`,
        [
          deliveryId,
          home,
          deviceId,
          installationId,
          prior.rows[0]?.phone ?? id().slice(0, 16),
          id().slice(0, 16),
          id().slice(0, 16),
        ],
      );
      if (!inserted.rowCount) throw stale();
      await audit(db, durable ? 'lamp.offer-created' : 'lamp.invitation', v.account.id, home, deliveryId);
      return { homeId: home, deliveryId };
    },
  });
}

async function rows(
  db: PoolClient,
  home: string,
  installation: string | null,
  delivery: string | null = null,
) {
  const result = await db.query(
    `SELECT d.id,d.device_id,d.installation_id,d.phone,d.request_id,d.revoke_id,
    d.expires_at,d.envelope,d.confirmed_at,d.automatic,m.invitation_id,k.key_id,k.public_key,
    (d.expires_at IS NULL AND d.accepted_at IS NULL) AS held,
    CASE WHEN g.revoked_at IS NOT NULL OR m.revoked_at IS NOT NULL OR s.membership_id IS NULL THEN 'access-revoked'
      WHEN d.cancelled_at IS NOT NULL THEN 'offer-canceled'
      WHEN d.confirmed_at IS NULL AND d.expires_at<=clock_timestamp() THEN 'setup-expired'
    END AS removal_reason
    FROM lamp_deliveries d JOIN home_grants g ON g.id=d.grant_id JOIN memberships m ON m.id=g.membership_id
    JOIN lamp_recipients k ON k.installation_id=d.installation_id
    LEFT JOIN member_lamp_scope s ON s.membership_id=m.id AND s.home_id=d.home_id AND s.device_id=d.device_id
    WHERE d.home_id=$1 AND d.removed_at IS NULL AND ($2::text IS NULL OR d.installation_id=$2)
      AND ($3::text IS NULL OR d.id=$3) ORDER BY d.id`,
    [home, installation, delivery],
  );
  return result.rows.map((d) => ({
    binding: binding.parse({
      version: 1,
      homeId: home,
      deliveryId: d.id,
      invitationId: d.invitation_id,
      deviceId: d.device_id,
      installationId: d.installation_id,
      phone: d.phone,
      lampRequestId: d.request_id,
      keyId: d.key_id,
      keyGeneration: 1,
      expiresAt: d.expires_at?.toISOString() ?? null,
    }),
    recipient: {
      installationId: d.installation_id,
      keyId: d.key_id,
      keyGeneration: 1,
      publicKey: d.public_key,
    },
    state: d.removal_reason ? 'remove' : d.confirmed_at ? 'verified' : d.envelope ? (d.held ? 'held' : 'sealed') : 'ready',
    removalReason: d.removal_reason,
    automatic: d.automatic,
    envelope: d.envelope,
    revokeId: d.revoke_id,
  }));
}

export async function list(db: PoolClient, v: Viewer, home: string, owner: boolean) {
  await access(db, v, home, owner);
  const entries = await rows(db, home, owner ? null : v.installationId);
  if (!owner)
    return {
      deliveries: entries
        .filter((d) => d.state === 'sealed')
        .map(({ binding, envelope }) => ({ binding, envelope })),
    };
  const keys = await db.query(
    `SELECT g.installation_id FROM active_access g JOIN lamp_recipients k
    ON k.installation_id=g.installation_id WHERE g.home_id=$1 AND g.role='member'`,
    [home],
  );
  return {
    readyPhones: keys.rows.map((r) => r.installation_id),
    deliveries: entries.map(({ binding, recipient, state, revokeId, removalReason, automatic }) => ({
      binding,
      state,
      ...(automatic ? { automatic: true } : {}),
      ...(state === 'ready' ? { recipient } : {}),
      ...(state === 'remove' ? { revokeId, removalReason } : {}),
    })),
  };
}

export async function offers(db: PoolClient, v: Viewer, home: string) {
  const { role } = await access(db, v, home, false);
  if (role !== 'member') throw stale();
  const { rows: offers } = await db.query(
    `SELECT d.id AS "deliveryId", d.device_id AS "deviceId", l.name AS "lampName",
      CASE WHEN d.accepted_at IS NULL THEN 'held' ELSE 'accepted' END AS state
     FROM lamp_deliveries d
     JOIN home_lamps l ON l.home_id=d.home_id AND l.device_id=d.device_id
     JOIN active_access g ON g.id=d.grant_id
     JOIN member_lamp_scope s ON s.membership_id=g.membership_id AND s.home_id=d.home_id AND s.device_id=d.device_id
     WHERE d.home_id=$1 AND d.installation_id=$2 AND g.account_id=$3 AND g.role='member'
       AND d.expires_at IS NULL AND d.envelope IS NOT NULL
       AND d.confirmed_at IS NULL AND d.cancelled_at IS NULL AND d.removed_at IS NULL
     ORDER BY d.id`,
    [home, v.installationId, v.account.id],
  );
  return { offers };
}

export async function decideOffer(
  db: PoolClient,
  v: Viewer,
  home: string,
  delivery: string,
  action: 'accept' | 'cancel',
  body: unknown,
) {
  const { requestId } = z.strictObject({ requestId: opaque }).parse(body);
  const accept = action === 'accept';
  return reconcile(db, v, requestId, {
    ownerOnly: !accept,
    fingerprint: digest(JSON.stringify(['offer-decision', action, home, delivery])),
    async run() {
      const { role } = await access(db, v, home, !accept);
      if (accept && role !== 'member') throw stale();

      // The Home lock fences access changes. The delivery lock serializes competing decisions.
      const { rows } = await db.query(
        `SELECT d.accepted_at, d.cancelled_at, d.removed_at, d.envelope IS NOT NULL AS prepared,
          (g.revoked_at IS NULL AND m.revoked_at IS NULL AND s.membership_id IS NOT NULL) AS active
         FROM lamp_deliveries d
         JOIN home_grants g ON g.id=d.grant_id
         JOIN memberships m ON m.id=g.membership_id
         LEFT JOIN member_lamp_scope s ON s.membership_id=m.id AND s.home_id=d.home_id AND s.device_id=d.device_id
         WHERE d.id=$1 AND d.home_id=$2 AND d.expires_at IS NULL
           AND ($3::text IS NULL OR (d.installation_id=$3 AND g.account_id=$4 AND m.role='member'))
         FOR UPDATE OF d`,
        [delivery, home, accept ? v.installationId : null, v.account.id],
      );
      const [offer] = rows;
      if (!offer) throw stale();
      if (accept) {
        if (!offer.active || offer.cancelled_at || offer.removed_at) throw stale();
        if (!offer.accepted_at) {
          if (!offer.prepared) throw stale();
          await db.query('UPDATE lamp_deliveries SET accepted_at=now() WHERE id=$1', [delivery]);
          await audit(db, 'lamp.offer-accepted', v.account.id, home, delivery);
        }
        return { homeId: home, outcome: 'accepted' };
      }
      if (!offer.cancelled_at) {
        if (!offer.active || offer.accepted_at || offer.removed_at) throw stale();
        await db.query('UPDATE lamp_deliveries SET cancelled_at=now(),envelope=NULL WHERE id=$1', [delivery]);
        await audit(db, 'lamp.offer-canceled', v.account.id, home, delivery);
      }
      return { homeId: home, outcome: 'canceled' };
    },
  });
}

export async function update(
  db: PoolClient,
  v: Viewer,
  home: string,
  delivery: string,
  action: string,
  body: unknown,
) {
  const owner = action !== 'confirm';
  await access(db, v, home, owner);
  const [row] = await rows(db, home, owner ? null : v.installationId, delivery);
  if (!row) throw stale();
  if (action === 'envelope') {
    const input = z.strictObject({ binding, envelope: sealed }).parse(body);
    if (
      row.state !== 'ready' ||
      JSON.stringify(row.binding) !== JSON.stringify(input.binding) ||
      input.envelope.keyId !== row.binding.keyId
    )
      throw stale();
    await db.query('UPDATE lamp_deliveries SET envelope=$2 WHERE id=$1', [delivery, input.envelope]);
  } else if (action === 'confirm') {
    z.strictObject({
      outcome: z.literal('verified'),
      lampBootSession: short,
      responseRequestId: short,
    }).parse(body);
    if (row.state !== 'sealed') throw stale();
    const result = await db.query(
      `UPDATE lamp_deliveries SET confirmed_at=now(),envelope=NULL
      WHERE id=$1 AND confirmed_at IS NULL AND cancelled_at IS NULL
        AND (accepted_at IS NOT NULL OR expires_at>clock_timestamp())`,
      [delivery],
    );
    if (!result.rowCount) throw stale();
  } else {
    const { requestId } = z.strictObject({ requestId: short }).parse(body);
    if (row.state !== 'remove' || requestId !== row.revokeId) throw stale();
    await db.query('UPDATE lamp_deliveries SET removed_at=now(),envelope=NULL WHERE id=$1', [delivery]);
    await queueAutomaticLampDeliveries(db, home, v.account.id, row.binding.installationId);
  }
  await audit(db, 'lamp.' + action, v.account.id, home, delivery);
  return { outcome: 'recorded' };
}
