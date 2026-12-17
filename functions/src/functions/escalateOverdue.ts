/**
 * Azure Functions (Node.js v4 programming model): the triggers for EscalateOverdue.
 *
 *  - Timer trigger: the agent's "daily at 06:00" schedule. NCRONTAB has SIX fields (seconds first).
 *    Function apps run in UTC unless configured otherwise, so 06:00 IST = 00:30 UTC.
 *  - HTTP trigger: run it on demand (protected by a function key in Azure; open locally).
 */
import { app, type InvocationContext, type Timer, type HttpRequest } from '@azure/functions';
import pg from 'pg';
import { escalateOverdue } from '../escalate.js';

// One pool per function app instance (reused across invocations; never create it inside the handler).
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });

async function run(context: InvocationContext) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await escalateOverdue(client);
    await client.query('COMMIT');
    context.log(`EscalateOverdue: ${result.escalated.length} request(s) escalated`);
    for (const e of result.escalated) context.log(`  ${e.requestNo} -> ${e.manager ?? 'no manager found'}`);
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    context.error('EscalateOverdue failed', err);
    throw err; // the Functions host records the failure (and retries per the retry policy)
  } finally {
    client.release();
  }
}

app.timer('escalateOverdueTimer', {
  schedule: '0 30 0 * * *',
  handler: async (timer: Timer, context: InvocationContext) => {
    if (timer.isPastDue) context.warn('Timer is running late (the app was down at the scheduled time)');
    await run(context);
  },
});

app.http('escalateOverdueNow', {
  methods: ['POST'],
  authLevel: 'function',
  handler: async (_req: HttpRequest, context: InvocationContext) => ({ jsonBody: await run(context) }),
});
