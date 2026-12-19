import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export async function transact<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  let broken = false;
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch {
      broken = true;
    }
    throw error;
  } finally {
    db.release(broken);
  }
}

export async function schema(pool: Pool, apply = false) {
  const dir = new URL('../../migrations/', import.meta.url);
  const names = (await readdir(dir)).filter((n) => /^\d{3}_[a-z_]+\.sql$/.test(n)).sort();
  if (!names.length) throw Error('Missing migrations.');
  await transact(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(41171001)');
    if (apply)
      await db.query('CREATE TABLE IF NOT EXISTS schema_versions(name text PRIMARY KEY, checksum text NOT NULL)');
    const { rows } = await db.query<{ name: string; checksum: string }>(
      'SELECT * FROM schema_versions ORDER BY name',
    );
    if (rows.length > names.length) throw Error('Database is newer than this server.');
    for (const [i, name] of names.entries()) {
      const sql = (await readFile(new URL(name, dir), 'utf8')).replaceAll('\r\n', '\n');
      const checksum = createHash('sha256').update(sql).digest('hex');
      if (rows[i]) {
        if (rows[i].name !== name || rows[i].checksum !== checksum) throw Error('Migration history mismatch.');
      } else {
        if (!apply) throw Error('Database migration required.');
        await db.query(sql);
        await db.query('INSERT INTO schema_versions VALUES ($1,$2)', [name, checksum]);
      }
    }
  });
}
