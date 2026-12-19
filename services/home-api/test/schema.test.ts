import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { cluster, freePort } from './postgres.js';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { settings } from '../src/config.js';
import { schema } from '../src/db.js';
import { deliverNext } from '../src/mail.js';
import { id } from '../src/model.js';

test('configuration fails closed even outside production', () => {
  const base = { DATABASE_URL: 'postgresql://test:fixture@localhost/home', NODE_ENV: 'production' };
  for (const key of ['', 'small', '00'.repeat(32), 'ab'.repeat(32)]) {
    assert.throws(() => settings({ ...base, COOLLAMP_AUTH_CHALLENGE_SECRET: key }));
  }
  const env = { ...base, COOLLAMP_AUTH_CHALLENGE_SECRET: randomBytes(32).toString('hex') };
  assert.throws(() => settings({ ...env, COOLLAMP_EXPOSE_DEVELOPMENT_CODES: 'true' }));
  assert.throws(() => settings({ ...env, DATABASE_URL: base.DATABASE_URL + '?sslmode=disable' }));
  assert.throws(() => settings({ ...env, PORT: '65536' }));
  assert.deepEqual(settings(env).database.ssl, { rejectUnauthorized: true });
});

test('upgrade retires pre-proof sessions while preserving the installation, Home and grant', async (t) => {
  const instance = await cluster();
  t.after(() => instance.close());
  const db = instance.pool;
  await db.query('CREATE TABLE schema_versions(name text PRIMARY KEY,checksum text NOT NULL)');
  for (const file of ['001_foundation.sql', '002_mail_dispatch.sql']) {
    const sql = (await readFile('migrations/' + file, 'utf8')).replaceAll('\r\n', '\n');
    await db.query(sql);
    await db.query('INSERT INTO schema_versions VALUES ($1,$2)', [
      file,
      createHash('sha256').update(sql).digest('hex'),
    ]);
  }
  const account = id(),
    phone = id(),
    home = id(),
    membership = id();
  await db.query("INSERT INTO accounts(id,email,display_name) VALUES ($1,'upgrade@example.org','Fixture')", [
    account,
  ]);
  await db.query("INSERT INTO installations VALUES ($1,$2,$3,1,$4,'Phone')", [
    phone,
    account,
    id(),
    id() + id(),
  ]);
  await db.query('INSERT INTO sessions(digest,installation_id,account_id) VALUES ($1,$2,$3)', [
    randomBytes(32),
    phone,
    account,
  ]);
  await db.query("INSERT INTO homes(id,name) VALUES ($1,'Existing')", [home]);
  await db.query("INSERT INTO memberships(id,home_id,account_id,role) VALUES ($1,$2,$3,'owner')", [
    membership,
    home,
    account,
  ]);
  await db.query('INSERT INTO home_grants VALUES ($1,$2,$3,$4,$5,NULL)', [
    id(),
    membership,
    home,
    account,
    phone,
  ]);
  await schema(db, true);
  await schema(db);
  assert.equal((await db.query('SELECT 1 FROM sessions WHERE revoked_at IS NULL')).rowCount, 0);
  assert.equal(
    (await db.query('SELECT 1 FROM installations WHERE id=$1 AND verified_at IS NULL', [phone])).rowCount,
    1,
  );
  assert.equal(
    (
      await db.query("SELECT 1 FROM active_access WHERE home_id=$1 AND installation_id=$2 AND role='owner'", [
        home,
        phone,
      ])
    ).rowCount,
    1,
  );
});

test('empty, concurrently migrated and drifted schema', async (t) => {
  const instance = await cluster();
  t.after(() => instance.close());
  const db = instance.pool;
  await assert.rejects(schema(db));
  await Promise.all([schema(db, true), schema(db, true)]);
  await schema(db);
  await t.test('concurrent workers lease a message once and discard expired work', async () => {
    const first = id(),
      expired = id(),
      key = randomBytes(32);
    await db.query(
      `INSERT INTO challenges(id,purpose,email,expires_at)
      VALUES ($1,'registration','first@example.org',now()+interval '10 minutes'),
             ($2,'registration','expired@example.org',now()-interval '1 minute')`,
      [first, expired],
    );
    await db.query("INSERT INTO outbox(topic,challenge_id) VALUES ('auth-mail',$1),('auth-mail',$2)", [
      first,
      expired,
    ]);
    const received: string[] = [];
    const transport = {
      async send(message: { challengeId: string }) {
        received.push(message.challengeId);
        await delay(100);
      },
    };
    await Promise.all(Array.from({ length: 4 }, () => deliverNext(db, key, transport)));
    assert.deepEqual(received, [first]);
    const { rows } = await db.query(`SELECT attempts,delivered_at IS NOT NULL AS delivered,
        discarded_at IS NOT NULL AS discarded FROM outbox ORDER BY id`);
    assert.deepEqual(rows, [
      { attempts: 1, delivered: true, discarded: false },
      { attempts: 1, delivered: false, discarded: true },
    ]);
  });
  const port = await freePort();
  const env = {
    NODE_ENV: 'production',
    PORT: String(port),
    DATABASE_URL: instance.url,
    COOLLAMP_AUTH_CHALLENGE_SECRET: randomBytes(32).toString('hex'),
  };
  execFileSync(process.execPath, ['dist/src/migrate.js'], { env, windowsHide: true });
  const child = spawn(process.execPath, ['dist/src/main.js'], { env, windowsHide: true, stdio: 'ignore' });
  const closed = once(child, 'close');
  try {
    let status;
    for (let i = 0; i < 60 && child.exitCode === null; i++) {
      const response = await fetch('http://127.0.0.1:' + port + '/health', {
        signal: AbortSignal.timeout(500),
      }).catch(() => undefined);
      if (response) {
        status = await response.json();
        break;
      }
      await delay(100);
    }
    assert.deepEqual(status, { status: 'ok' });
  } finally {
    child.kill();
    await closed;
  }
  await db.query("UPDATE schema_versions SET checksum='changed'");
  await assert.rejects(schema(db, true), /mismatch/);
});
