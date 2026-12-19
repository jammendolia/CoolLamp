import type { PoolClient } from 'pg';
import { z } from 'zod';
import { id, label, email, audit, Problem, type Viewer } from './model.js';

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
    if ((await grant(db, home.id, account, installation)).rowCount)
      await changed(db, home.id, account, 'phone.granted', installation);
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
    i.recipient_name AS "recipientName",'member' AS role, i.expires_at AS "expiresAt"
    FROM invitations i JOIN homes h ON h.id=i.home_id JOIN accounts a ON a.id=i.inviter_id
    WHERE i.recipient_email=$3 AND i.consumed_at IS NULL AND i.cancelled_at IS NULL AND i.expires_at>now()) inv),'[]') AS pending`,
      [v.account.id, v.installationId, v.account.email],
    )
  ).rows[0];
  return {
    version: 1,
    account: { ...v.account, verified: true },
    installationId: v.installationId,
    sessions: sessions.rows,
    homes: directory.homes,
    pendingInvitations: directory.pending,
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
    await db.query<{ role: 'owner' | 'member' }>(
      'SELECT role FROM active_access WHERE home_id=$1 AND account_id=$2 AND installation_id=$3',
      [homeId, v.account.id, v.installationId],
    )
  ).rows[0];
  if (!home || !grant || (manage && grant.role !== 'owner'))
    throw new Problem(403, 'permission-denied', 'This Home does not allow this action.');
  return { home, role: grant.role };
}

export async function homeView(db: PoolClient, v: Viewer, homeId: string) {
  const { home, role } = await access(db, v, homeId, false);
  const owner = role === 'owner';
  const people = await db.query(
    `SELECT a.id,a.display_name AS "displayName",m.role,'active' AS status,
    (SELECT coalesce(json_agg(json_build_object('id',i.id,'displayName',i.display_name,
      'status',CASE WHEN g.revoked_at IS NULL THEN 'active' ELSE 'revoked' END,
      'isThisPhone',i.id=$2)),'[]')
     FROM home_grants g JOIN installations i ON i.id=g.installation_id
     WHERE g.membership_id=m.id AND ($3 OR i.id=$2)) AS phones
    FROM memberships m JOIN accounts a ON a.id=m.account_id
    WHERE m.home_id=$1 AND m.revoked_at IS NULL`,
    [homeId, v.installationId, owner],
  );
  const invitations = owner
    ? (
        await db.query(
          `SELECT id,recipient_name AS "displayName",left(recipient_email,1)||'…@'||split_part(recipient_email,'@',2) AS "recipientHint",'member' AS role,
    'issued' AS status,expires_at AS "expiresAt" FROM invitations
    WHERE home_id=$1 AND consumed_at IS NULL AND cancelled_at IS NULL AND expires_at>now()`,
          [homeId],
        )
      ).rows
    : [];
  return {
    version: 1,
    home,
    viewer: { accountId: v.account.id, installationId: v.installationId, role, canManagePeople: owner },
    people: people.rows,
    invitations,
    devices: [],
    groups: [],
  };
}

export async function invite(db: PoolClient, v: Viewer, homeId: string, body: unknown) {
  const data = z.strictObject({ recipientEmail: email, recipientName: label }).parse(body);
  await access(db, v, homeId, true);
  const exists = await db.query(
    `SELECT 1 FROM memberships m JOIN accounts a ON a.id=m.account_id
    WHERE m.home_id=$1 AND a.email=$2 AND m.revoked_at IS NULL`,
    [homeId, data.recipientEmail],
  );
  if (exists.rowCount) throw new Problem(409, 'already-member', 'This person already belongs to the Home.');
  await cancelOpen(db, homeId, data.recipientEmail);
  const invitation = (
    await db.query(
      `INSERT INTO invitations(id,home_id,inviter_id,recipient_email,recipient_name)
    VALUES ($1,$2,$3,$4,$5) RETURNING id,expires_at AS "expiresAt"`,
      [id(), homeId, v.account.id, data.recipientEmail, data.recipientName],
    )
  ).rows[0];
  await db.query('UPDATE homes SET revision=revision+1 WHERE id=$1', [homeId]);
  await audit(db, 'invitation.issued', v.account.id, homeId, invitation.id);
  return { version: 1, homeId, ...invitation, role: 'member', state: 'issued' };
}

function cancelOpen(db: PoolClient, homeId: string, address: string) {
  return db.query(
    `UPDATE invitations SET cancelled_at=now() WHERE home_id=$1 AND recipient_email=$2
    AND consumed_at IS NULL AND cancelled_at IS NULL`,
    [homeId, address],
  );
}

export async function cancel(db: PoolClient, v: Viewer, homeId: string, invitation: string) {
  await access(db, v, homeId, true);
  const result = await db.query(
    `UPDATE invitations SET cancelled_at=now() WHERE id=$1 AND home_id=$2 AND consumed_at IS NULL
      AND cancelled_at IS NULL AND expires_at>clock_timestamp()`,
    [invitation, homeId],
  );
  if (!result.rowCount)
    throw new Problem(409, 'invitation-closed', 'Refresh this Home to see the current invitation status.');
  await db.query('UPDATE homes SET revision=revision+1 WHERE id=$1', [homeId]);
  await audit(db, 'invitation.cancelled', v.account.id, homeId, invitation);
  return { version: 1, homeId, outcome: 'cancelled' };
}

export async function accept(db: PoolClient, v: Viewer, invitation: string) {
  const denied = new Problem(403, 'invalid-invitation', 'This invitation is unavailable.');
  const homeId = (
    await db.query<{ id: string }>(
      `SELECT h.id FROM invitations i JOIN homes h ON h.id=i.home_id
    WHERE i.id=$1 AND i.recipient_email=$2 FOR UPDATE OF h`,
      [invitation, v.account.email],
    )
  ).rows[0]?.id;
  if (!homeId) throw denied;
  const consumed = await db.query(
    `UPDATE invitations SET consumed_at=now() WHERE id=$1 AND consumed_at IS NULL
    AND cancelled_at IS NULL AND expires_at>clock_timestamp()`,
    [invitation],
  );
  if (!consumed.rowCount) throw denied;
  const membershipId = id();
  await db.query("INSERT INTO memberships(id,home_id,account_id,role) VALUES ($1,$2,$3,'member')", [
    membershipId,
    homeId,
    v.account.id,
  ]);
  await grant(db, homeId, v.account.id, v.installationId);
  await changed(db, homeId, v.account.id, 'invitation.accepted', membershipId);
  return { version: 1, homeId, membershipId, outcome: 'applied', targetPropagation: [] };
}

export async function revoke(
  db: PoolClient,
  v: Viewer,
  homeId: string,
  kind: 'installation' | 'person',
  target: string,
) {
  await access(db, v, homeId, true);
  if (kind === 'installation') {
    const removed = await db.query(
      `UPDATE home_grants SET revoked_at=now() WHERE home_id=$1
      AND installation_id=$2 AND revoked_at IS NULL`,
      [homeId, target],
    );
    if (!removed.rowCount) throw new Problem(404, 'installation-not-found', 'Phone unavailable.');
    if (!(await db.query("SELECT 1 FROM active_access WHERE home_id=$1 AND role='owner'", [homeId])).rowCount)
      throw new Problem(409, 'owner-phone-protected', 'Keep at least one owner phone.');
  } else {
    const member = await db.query(
      `UPDATE memberships SET revoked_at=now() WHERE home_id=$1 AND account_id=$2
      AND role='member' AND revoked_at IS NULL RETURNING id`,
      [homeId, target],
    );
    if (!member.rowCount) throw new Problem(404, 'member-not-found', 'Member unavailable.');
    await db.query('UPDATE home_grants SET revoked_at=now() WHERE membership_id=$1 AND revoked_at IS NULL', [
      member.rows[0].id,
    ]);
    await cancelOpen(
      db,
      homeId,
      (await db.query('SELECT email FROM accounts WHERE id=$1', [target])).rows[0].email,
    );
  }
  await changed(db, homeId, v.account.id, kind + '.revoked', target);
  return { version: 1, homeId, outcome: 'applied', targetPropagation: [] };
}
