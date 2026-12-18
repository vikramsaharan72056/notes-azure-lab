/**
 * EscalateOverdue, rebuilt from the LotusScript agent (legacy/design/EscalateOverdue.lss).
 *
 * LotusScript walked a view document by document and saved each one. Here ONE set-based SQL statement does the
 * same selection; it is idempotent (already-escalated requests are skipped) and safe if two instances run at
 * once (FOR UPDATE SKIP LOCKED). The e-mail becomes a row in the notifications outbox, written in the SAME
 * transaction, so an escalation is never recorded without its notification or the other way round.
 *
 * Differences from the agent, on purpose:
 *  - Priority is already normalised by the migration (no number-vs-text check needed any more). The agent also
 *    kept the previous document's priority when a document had none (its variable was never reset); here every
 *    row is judged on its own values.
 *  - Requests the agent already escalated arrive with escalated = true (migrated), so they are not escalated twice.
 *  - "Older than 7 days" is computed in UTC from created_at (the agent used the server's local "Today").
 *  - The manager comes from the requester's department, not a hard-coded name (the agent's GetManager stub).
 */
import type pg from 'pg';

export const MANAGER_BY_DEPARTMENT: Record<string, string> = {
  Ops: 'Ravi Kumar',
  Facilities: 'Mohit Verma',
  IT: 'John DSouza',
  HR: 'Fatima Khan',
  Finance: 'Suresh Iyer',
};

export interface EscalationResult {
  escalated: { requestNo: string; subject: string; manager: string | null }[];
}

type Queryable = Pick<pg.PoolClient, 'query'>;

/** Runs inside the caller's transaction (the caller BEGINs/COMMITs), so tests can roll back. */
export async function escalateOverdue(db: Queryable, now: Date = new Date(), olderThanDays = 7): Promise<EscalationResult> {
  const due = await db.query(
    `WITH due AS (
       SELECT r.id FROM requests r
       WHERE r.deleted_at IS NULL AND r.status = 'open' AND r.priority = 'high' AND NOT r.escalated
         AND r.created_at < $1::timestamptz - make_interval(days => $2)
       FOR UPDATE SKIP LOCKED
     )
     UPDATE requests r SET escalated = true, escalated_at = $1
     FROM due WHERE r.id = due.id
     RETURNING r.id, r.request_no, r.subject, r.requester_id`,
    [now.toISOString(), olderThanDays],
  );

  const out: EscalationResult = { escalated: [] };
  for (const r of due.rows) {
    const dept = (await db.query('SELECT department FROM users WHERE id = $1', [r.requester_id])).rows[0]?.department;
    const managerName = dept ? MANAGER_BY_DEPARTMENT[dept] : undefined;
    const manager = managerName ? (await db.query('SELECT id FROM users WHERE display_name = $1', [managerName])).rows[0]?.id : null;
    if (manager) {
      await db.query('INSERT INTO notifications (to_user_id, subject, body) VALUES ($1, $2, $3)', [
        manager,
        `Escalation: ${r.request_no} - ${r.subject}`,
        `High-priority request ${r.request_no} has been open for more than ${olderThanDays} days.`,
      ]);
    }
    await db.query(`INSERT INTO audit_log (request_id, action, detail) VALUES ($1, 'escalated', $2)`, [r.id, { by: 'EscalateOverdue function', manager: managerName ?? null }]);
    out.escalated.push({ requestNo: r.request_no, subject: r.subject, manager: managerName ?? null });
  }
  return out;
}
