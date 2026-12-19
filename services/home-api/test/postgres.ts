import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { databaseConfig } from '../src/config.js';

export async function freePort() {
  const socket = createServer();
  await new Promise<void>((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', ok));
  const address = socket.address();
  await new Promise<void>((ok) => socket.close(() => ok()));
  if (!address || typeof address === 'string') throw Error('No test port.');
  return address.port;
}

// Always start an isolated cluster. Never use an existing DATABASE_URL or PGDATA.
export async function cluster() {
  const port = await freePort();
  const root = mkdtempSync(resolve('.pg-test-'));
  const data = join(root, 'data');
  const file = join(root, 'bootstrap');
  const secret = randomBytes(32).toString('hex');
  const url = 'postgresql://fixture:' + secret + '@127.0.0.1:' + port + '/postgres';
  const run = (bin: string, args: string[]) =>
    execFileSync(bin, ['-D', data, ...args], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit'],
      timeout: 30000,
    });
  let running = false;
  function cleanup() {
    if (running) run('pg_ctl', ['stop', '-m', 'fast', '-w']);
    if (root.startsWith(resolve('.pg-test-'))) rmSync(root, { recursive: true, maxRetries: 3 });
  }
  try {
    writeFileSync(file, secret + '\n', { mode: 0o600 });
    run('initdb', ['-A', 'scram-sha-256', '-U', 'fixture', '--pwfile=' + file, '--no-locale', '-E', 'UTF8']);
    unlinkSync(file);
    run('pg_ctl', ['start', '-l', join(root, 'postgres.log'), '-o', '-h 127.0.0.1 -p ' + port, '-w']);
    running = true;
    const pool = new Pool(databaseConfig(url));
    return {
      pool,
      url,
      async close() {
        await pool.end();
        cleanup();
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
