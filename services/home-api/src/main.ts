import { Pool } from 'pg';
import { settings } from './config.js';
import { createServer } from './server.js';
import { smtpMailer } from './smtp.js';

const config = settings(process.env);
const pool = new Pool(config.database);
pool.on('error', () => console.error('Home database connection lost.'));
try {
  const api = await createServer(pool, config.key, config.smtp ? { mail: smtpMailer(config.smtp) } : {});
  if (!config.smtp) console.warn('Account email is disabled. No SMTP settings supplied.');
  try {
    await api.listen({ host: '127.0.0.1', port: config.port });
  } catch (error) {
    await api.close();
    throw error;
  }
  console.log('Home API listening on loopback port ' + config.port);
  const stop = async () => {
    await api.close();
    await pool.end();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch {
  console.error('Home API startup failed. Check database, migration history and port.');
  await pool.end();
  process.exitCode = 1;
}
