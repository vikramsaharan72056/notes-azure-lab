import pg from 'pg';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// From the environment only: locally .env.development, in Azure a Key Vault secret. Never from code.
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set (locally: run through the npm scripts)');
export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });

/** Apply the Phase 2 schema additions (idempotent). */
export async function migrateSchema() {
  const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'schema-phase2.sql'), 'utf8');
  await pool.query(sql);
}
