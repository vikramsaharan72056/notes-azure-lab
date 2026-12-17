// Tests run inside a transaction that is rolled back, so the database is left unchanged. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { escalateOverdue } from './escalate.js';

const url = process.env.DATABASE_URL || 'postgres://iefms:iefms_local_pw@127.0.0.1:5450/iefms';

test('escalates open high-priority requests older than 7 days, notifies the manager, and is idempotent', async () => {
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    await db.query('BEGIN');
    // Fixture: make one request clearly due.
    const r = (await db.query(`SELECT id FROM requests WHERE deleted_at IS NULL LIMIT 1`)).rows[0];
    await db.query(`UPDATE requests SET status = 'open', priority = 'high', escalated = false, created_at = now() - interval '30 days' WHERE id = $1`, [r.id]);
    const before = Number((await db.query('SELECT count(*) FROM notifications')).rows[0].count);

    const first = await escalateOverdue(db);
    assert.ok(first.escalated.length >= 1);
    const row = (await db.query('SELECT escalated, escalated_at FROM requests WHERE id = $1', [r.id])).rows[0];
    assert.equal(row.escalated, true);
    assert.ok(row.escalated_at);
    const after = Number((await db.query('SELECT count(*) FROM notifications')).rows[0].count);
    assert.equal(after - before, first.escalated.filter((e) => e.manager).length);

    // Second run the same day finds nothing new (the agent's Escalated <> "1" check).
    const second = await escalateOverdue(db);
    assert.equal(second.escalated.length, 0);
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});

test('does not escalate closed, low-priority or recent requests', async () => {
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query(`UPDATE requests SET escalated = false`);
    const ids = (await db.query(`SELECT id FROM requests WHERE deleted_at IS NULL LIMIT 3`)).rows.map((x) => x.id);
    await db.query(`UPDATE requests SET status = 'closed', priority = 'high', created_at = now() - interval '30 days' WHERE id = $1`, [ids[0]]);
    await db.query(`UPDATE requests SET status = 'open', priority = 'low', created_at = now() - interval '30 days' WHERE id = $1`, [ids[1]]);
    await db.query(`UPDATE requests SET status = 'open', priority = 'high', created_at = now() - interval '2 days' WHERE id = $1`, [ids[2]]);
    const res = await escalateOverdue(db);
    const escalatedIds = (await db.query(`SELECT id FROM requests WHERE escalated AND id = ANY($1)`, [ids])).rows;
    assert.equal(escalatedIds.length, 0, `none of the three should escalate (escalated ${res.escalated.length} others)`);
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});
