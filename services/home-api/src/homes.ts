import type { PoolClient } from 'pg';
import { z } from 'zod';
import { id, label, email, audit, lockEmail, Problem, requireVerifiedEmail, type Viewer } from './model.js';
import { lampAccessProjection, lampAccessShape, queueAutomaticLampDeliveries, withoutLegacyLampAccess, type LampAccess } from './lamp-policy.js';

const homeFields =
  'id,name,revision,authorization_revision AS "authorizationRevision",created_at AS "createdAt"';
type Home = { id: string; name: string; revision: number; authorizationRevision: number; createdAt: Date };

async function changed(db: PoolClient, home: string, actor: string, event: string, target: string) {
  await db.query(
    `WITH updated AS (
    UPDATE homes SET revision=revision+1,authorization_revision=authorization_revision+1
    WHERE id=$1 RETURNING id,authorization_revision)
    INSERT INTO outbox(topic,home_id,revision) SELECT 'home-access',id,authorization_revision FROM updated`,
    [home],
  );
  await audit(db, event, actor, home, target);
}

async function grant(db: PoolClient, home: string, account: string, installation: string) {
  return db.query(
    `INSERT INTO home_grants(id,membership_id,home_id,account_id,installation_id)
    SELECT $1,id,home_id,account_id,$4 FROM memberships
    WHERE home_id=$2 AND account_id=$3 AND revoked_at IS NULL
    ON CONFLICT (membership_id,installation_id) DO NOTHING`,
    [id(), home, account, installation],
  );
}

export async function grantActiveHomes(db: PoolClient, account: string, installation: string) {
  // Serialize changes in a stable order, then recheck membership under the Home lock.
  const { rows } = await db.query<{ id: string }>(
    `SELECT h.id FROM homes h JOIN memberships m ON m.home_id=h.id
    WHERE m.account_id=$1 AND m.revoked_at IS NULL ORDER BY h.id FOR UPDATE OF h`,
    [account],
  );
  for (const home of rows) {
    if ((await grant(db, home.id, account, installation)).rowCount) {
      await changed(db, home.id, account, 'phone.granted', installation);
      await queueAutomaticLampDeliveries(db, home.id, account, installation);
    }
  }
}

export async function session(db: PoolClient, v: Viewer) {
  const sessions = await db.query(
    `SELECT s.public_id AS id,i.display_name AS "displayName",s.issued_at AS "issuedAt",
            s.last_seen AS "lastSeen",s.public_id=$2 AS current
     FROM sessions s JOIN installations i ON s.installation_id=i.id
     WHERE s.account_id=$1 AND s.revoked_at IS NULL AND s.expires_at>now()
       AND s.last_seen>now()-interval '7 days' ORDER BY s.issued_at DESC`,
    [v.account.id, v.sessionId],
  );
  // A single MVCC snapshot keeps Home membership and pending invitations consistent.
  const directory = (
    await db.query(
      `SELECT coalesce((SELECT json_agg(hs) FROM (SELECT h.id,h.name FROM homes h JOIN active_access g ON h.id=g.home_id
    WHERE g.account_id=$1 AND g.installation_id=$2 ORDER BY h.created_at,h.id) hs),'[]') AS homes,
    coalesce((SELECT json_agg(inv) FROM (SELECT i.id,i.home_id AS "homeId", h.name AS "homeName", a.display_name AS "inviterName",
    i.recipient_name AS "recipientName",'member' AS role, i.expires_at AS "expiresAt", ${lampAccessProjection} AS "lampAccess"
    FROM invitations i JOIN homes h ON h.id=i.home_id JOIN accounts a ON a.id=i.inviter_id
    WHERE i.recipient_email=$3 AND i.consumed_at IS NULL AND i.cancelled_at IS NULL AND i.expires_at IS NULL) inv),'[]') AS pending`,
      [v.account.id, v.installationId, v.account.emailVerified ? v.account.email : null],
    )
  ).rows[0];
  return {
    version: 1,
    features: { scopedLampInvitations: true, accountDeletion: true, inventoryRecovery: true },
    account: { ...v.account, verified: true },
    installationId: v.installationId,
    sessions: sessions.rows,
    homes: directory.homes,
    pendingInvitations: directory.pending.map(withoutLegacyLampAccess),
  };
}

export async function createHome(db: PoolClient, v: Viewer, body: unknown) {
  const { name } = z.strictObject({ name: label }).parse(body);
  const homeId = id();
  const home = (
    await db.query<Home>(`INSERT INTO homes(id,name) VALUES ($1,$2) RETURNING ${homeFields}`, [homeId, name])
  ).rows[0];
  await db.query("INSERT INTO memberships(id,home_id,account_id,role) VALUES ($1,$2,$3,'owner')", [
    id(),
    homeId,
    v.account.id,
  ]);
  await grant(db, homeId, v.account.id, v.installationId);
  await audit(db, 'home.created', v.account.id, homeId);
  return { version: 1, homeId, home };
}

export async function access(db: PoolClient, v: Viewer, homeId: string, manage: boolean) {
  const home = (
    await db.query<Home>(`SELECT ${homeFields} FROM homes WHERE id=$1 FOR ${manage ? 'UPDATE' : 'SHARE'}`, [
      homeId,
    ])
  ).rows[0];
  const grant = (
    await db.query<{ role: 'owner' | 'member'; lampAccess: LampAccess | null }>(
      `SELECT g.role,${lampAccessProjection} AS "lampAccess" FROM active_access g
       JOIN memberships m ON m.id=g.membership_id LEFT JOIN invitations i ON i.id=m.invitation_id AND i.home_id=m.home_id
       WHERE g.home_id=$1 AND g.account_id=$2 AND g.installation_id=$3`,
      [homeId, v.account.id, v.installationId],
    )
  ).rows[0];
  if (!home || !grant || (manage && grant.role !== 'owner'))
    throw new Problem(403, 'permission-denied', 'This Home does not allow this action.');
  return { home, role: grant.role, lampAccess: grant.lampAccess };
}

export async function homeView(db: PoolClient, v: Viewer, homeId: string) {
  const { home, role, lampAccess } = await access(db, v, homeId, false);
  const owner = role === 'owner';
  const people = await db.query(
    `SELECT a.id,a.display_name AS "displayName",m.role,'active' AS status,
    ${lampAccessProjection} AS "lampAccess",
    (SELECT coalesce(json_agg(json_build_object('id',i.id,'displayName',i.display_name,
      'status',CASE WHEN g.revoked_at IS NULL THEN 'active' ELSE 'revoked' END,
      'isThisPhone',i.id=$2)),'[]')
     FROM home_grants g JOIN installations i ON i.id=g.installation_id
     WHERE g.membership_id=m.id AND ($3 OR i.id=$2)) AS phones
    FROM memberships m JOIN accounts a ON a.id=m.account_id
    LEFT JOIN invitations i ON i.id=m.invitation_id AND i.home_id=m.home_id
    WHERE m.home_id=$1 AND m.revoked_at IS NULL`,
    [homeId, v.installationId, owner],
  );
  const invitations = owner
    ? (
        await db.query(
          `SELECT i.id,i.recipient_name AS "displayName",left(i.recipient_email,1)||'…@'||split_part(i.recipient_email,'@',2) AS "recipientHint",'member' AS role,
    'issued' AS status,i.expires_at AS "expiresAt",${lampAccessProjection} AS "lampAccess" FROM invitations i
    WHERE home_id=$1 AND consumed_at IS NULL AND cancelled_at IS NULL AND expires_at IS NULL`,
          [homeId],
        )
      ).rows
    : [];
  return {
    version: 1,
    home,
    viewer: { accountId: v.account.id, installationId: v.installationId, role, canManagePeople: owner,
      ...(lampAccess ? { lampAccess } : {}) },
    people: people.rows.map((entry) => {
      if (owner) return withoutLegacyLampAccess(entry);
      const { lampAccess: _access, ...fields } = entry;
      return fields;
    }),
    invitations: invitations.map(withoutLegacyLampAccess),
    devices: (
      await db.query(
        `SELECT l.device_id AS id, l.name,l.room,l.style,'lamp' AS kind,false AS online,
      d.phone AS "grantPhone" FROM home_lamps l LEFT JOIN (
        SELECT s.phone,s.device_id FROM lamp_deliveries s JOIN active_access g ON g.id=s.grant_id
        WHERE s.home_id=$1 AND s.installation_id=$2 AND s.confirmed_at IS NOT NULL AND s.removed_at IS NULL
      ) d ON d.device_id=l.device_id WHERE l.home_id=$1 AND ($3 OR EXISTS (
        SELECT 1 FROM active_access g JOIN member_lamp_scope s ON s.membership_id=g.membership_id
        WHERE g.installation_id=$2 AND g.home_id=l.home_id AND s.home_id=l.home_id AND s.device_id=l.device_id
      )) ORDER BY l.device_id`,
        [homeId, v.installationId, owner],
      )
    ).rows,
    groups: [],
  };
}

export async function invite(db: PoolClient, v: Viewer, homeId: string, body: unknown) {
  const data = z.strictObject({ recipientEmail: email, recipientName: label, lampAccess: lampAccessShape.optional() }).parse(body);
  await lockEmail(db, data.recipientEmail);
  await access(db, v, homeId, true);
  requireVerifiedEmail(v.account);
  if (data.lampAccess?.mode === 'selected') {
    const selected = await db.query('SELECT 1 FROM home_lamps WHERE home_id=$1 AND device_id=ANY($2::text[])',
      [homeId, data.lampAccess.deviceIds]);
    if (selected.rowCount !== data.lampAccess.deviceIds.length)
      throw new Problem(409, 'lamp-scope-changed', 'Refresh this Home and choose its connected lamps.');
  }
  const exists = await db.query(
    `SELECT 1 FROM memberships m JOIN accounts a ON a.id=m.account_id
    WHERE m.home_id=$1 AND a.email=$2 AND m.revoked_at IS NULL`,
    [homeId, data.recipientEmail],
  );
  if (exists.rowCount) throw new Problem(409, 'already-member', 'This person already belongs to the Home.');
  await cancelOpen(db, homeId, data.recipientEmail);
  const invitation = (
    await db.query(
      `INSERT INTO invitations(id,home_id,inviter_id,recipient_email,recipient_name,lamp_access_mode)
    VALUES ($1,$2,$3,$4,$5,$6) RETURNING id,expires_at AS "expiresAt"`,
      [id(), homeId, v.account.id, data.recipientEmail, data.recipientName, data.lampAccess?.mode ?? 'legacy'],
    )
  ).rows[0];
  if (data.lampAccess?.mode === 'selected') {
    await db.query(`INSERT INTO invitation_lamps(home_id,invitation_id,device_id)
      SELECT $1,$2,unnest($3::text[])`, [homeId, invitation.id, data.lampAccess.deviceIds]);
  }
  await db.query('UPDATE homes SET revision=revision+1 WHERE id=$1', [homeId]);
  await audit(db, 'invitation.issued', v.account.id, homeId, invitation.id);
  return { version: 1, homeId, ...invitation, role: 'member', state: 'issued',
    ...(data.lampAccess ? { lampAccess: data.lampAccess } : {}) };
}

function cancelOpen(db: PoolClient, homeId: string, address: string) {
  return db.query(
    `UPDATE invitations SET cancelled_at=now() WHERE home_id=$1 AND recipient_email=$2 AND expires_at IS NULL
    AND consumed_at IS NULL AND cancelled_at IS NULL`,
    [homeId, address],
  );
}

export async function cancel(db: PoolClient, v: Viewer, homeId: string, invitation: string) {
  await access(db, v, homeId, true);
  const result = await db.query(
    `UPDATE invitations SET cancelled_at=now() WHERE id=$1 AND home_id=$2 AND consumed_at IS NULL
      AND cancelled_at IS NULL AND expires_at IS NULL`,
    [invitation, homeId],
  );
  if (!result.rowCount)
    throw new Problem(409, 'invitation-closed', 'Refresh this Home to see the current invitation status.');
  await db.query('UPDATE homes SET revision=revision+1 WHERE id=$1', [homeId]);
  await audit(db, 'invitation.cancelled', v.account.id, homeId, invitation);
  return { version: 1, homeId, outcome: 'cancelled' };
}

export async function accept(db: PoolClient, v: Viewer, invitation: string) {
  requireVerifiedEmail(v.account);
  const denied = new Problem(403, 'invalid-invitation', 'This invitation is unavailable.');
  const pending = (
    await db.query<{ id: string; lampAccess: LampAccess | null }>(
      `SELECT h.id,${lampAccessProjection} AS "lampAccess" FROM invitations i JOIN homes h ON h.id=i.home_id
    WHERE i.id=$1 AND i.recipient_email=$2 FOR UPDATE OF h`,
      [invitation, v.account.email],
    )
  ).rows[0];
  if (!pending) throw denied;
  const { id: homeId, lampAccess } = pending;
  const consumed = await db.query(
    `UPDATE invitations SET consumed_at=now() WHERE id=$1 AND consumed_at IS NULL
    AND cancelled_at IS NULL AND expires_at IS NULL`,
    [invitation],
  );
  if (!consumed.rowCount) throw denied;
  const membershipId = id();
  await db.query(
    "INSERT INTO memberships(id,home_id,account_id,role,invitation_id) VALUES ($1,$2,$3,'member',$4)",
    [membershipId, homeId, v.account.id, invitation],
  );
  await grant(db, homeId, v.account.id, v.installationId);
  await changed(db, homeId, v.account.id, 'invitation.accepted', membershipId);
  await queueAutomaticLampDeliveries(db, homeId, v.account.id, v.installationId);
  return { version: 1, homeId, membershipId, outcome: 'applied', targetPropagation: [], ...(lampAccess ? { lampAccess } : {}) };
}

async function propagateRevocation(db: PoolClient, actor: string, homeId: string, kind: string, target: string) {
  const pending = await db.query(
    `UPDATE lamp_deliveries d SET envelope=NULL FROM home_grants g
    WHERE g.id=d.grant_id AND g.revoked_at IS NOT NULL AND d.home_id=$1 AND d.removed_at IS NULL
    RETURNING d.device_id AS "deviceId",'removal-pending' AS status`,
    [homeId],
  );
  await changed(db, homeId, actor, kind + '.revoked', target);
  return { version: 1, homeId, outcome: 'applied', targetPropagation: pending.rows };
}

export async function revokeMember(db: PoolClient, actor: string, homeId: string, target: string) {
  const member = await db.query(
    `UPDATE memberships SET revoked_at=now() WHERE home_id=$1 AND account_id=$2
    AND role='member' AND revoked_at IS NULL RETURNING id`,
    [homeId, target],
  );
  if (!member.rowCount) throw new Problem(404, 'member-not-found', 'Member unavailable.');
  await db.query('UPDATE home_grants SET revoked_at=now() WHERE membership_id=$1 AND revoked_at IS NULL', [
    member.rows[0].id,
  ]);
  await cancelOpen(db, homeId, (await db.query('SELECT email FROM accounts WHERE id=$1', [target])).rows[0].email);
  return propagateRevocation(db, actor, homeId, 'person', target);
}

export async function revoke(
  db: PoolClient,
  v: Viewer,
  homeId: string,
  kind: 'installation' | 'person',
  target: string,
) {
  await access(db, v, homeId, true);
  if (kind === 'person') return revokeMember(db, v.account.id, homeId, target);
  const removed = await db.query(
    `UPDATE home_grants SET revoked_at=now() WHERE home_id=$1
    AND installation_id=$2 AND revoked_at IS NULL`,
    [homeId, target],
  );
  if (!removed.rowCount) throw new Problem(404, 'installation-not-found', 'Phone unavailable.');
  if (!(await db.query("SELECT 1 FROM active_access WHERE home_id=$1 AND role='owner'", [homeId])).rowCount)
    throw new Problem(409, 'owner-phone-protected', 'Keep at least one owner phone.');
  return propagateRevocation(db, v.account.id, homeId, kind, target);
}
