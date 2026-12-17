import pg from 'pg';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// In Azure: the connection string comes from Key Vault via an app setting; never from code.
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://iefms:iefms_local_pw@127.0.0.1:5450/iefms',
  max: 10,
});

/** Apply the Phase 2 schema additions (idempotent). */
export async function migrateSchema() {
  const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'schema-phase2.sql'), 'utf8');
  await pool.query(sql);
}
