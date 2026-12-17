// Run EscalateOverdue once without the Functions host (handy while developing). npm run escalate:once
import pg from 'pg';
import { escalateOverdue } from './escalate.js';

const db = new pg.Client({ connectionString: process.env.DATABASE_URL || 'postgres://iefms:iefms_local_pw@127.0.0.1:5450/iefms' });
await db.connect();
try {
  await db.query('BEGIN');
  const r = await escalateOverdue(db);
  await db.query('COMMIT');
  console.table(r.escalated);
} catch (e) {
  await db.query('ROLLBACK');
  throw e;
} finally {
  await db.end();
}
