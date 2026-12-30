import { Pool } from 'pg';
import { schema } from './db.js';
import { databaseConfig } from './config.js';

const pool = new Pool(databaseConfig(process.env.DATABASE_URL));
try {
  await schema(pool, true);
  console.log('Home API schema is current.');
} catch {
  console.error('Migration failed. Check database connectivity, permissions and schema history.');
  process.exitCode = 1;
} finally {
  await pool.end();
}
