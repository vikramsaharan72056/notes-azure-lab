/**
 * IEFMS API. Every data route runs the Notes security rules in SQL:
 *   can_read(user, request)  = Readers fields + ACL    -> 404 if false (never reveal that a hidden record exists)
 *   can_edit(user, request)  = Authors fields + ACL    -> 403 if false
 * The old Notes VIEWS become the list endpoint's ?view= parameter.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import { BlobServiceClient } from '@azure/storage-blob';
import client from 'prom-client';
import type pg from 'pg';
import { pool } from './db.js';
import { authMode, devToken, requireAuth } from './auth.js';

// From the environment only (locally .env.development; in Azure a Key Vault secret). No keys in code.
const blobConnection = process.env.AZURE_STORAGE_CONNECTION_STRING;
if (!blobConnection) throw new Error('AZURE_STORAGE_CONNECTION_STRING is not set (locally: run through the npm scripts)');
const container = BlobServiceClient.fromConnectionString(blobConnection).getContainerClient('coms-attachments');

// ---------- metrics for Prometheus (scraped in Phase 4) ----------
client.collectDefaultMetrics();
const httpDuration = new client.Histogram({ name: 'http_request_duration_seconds', help: 'HTTP request duration', labelNames: ['method', 'route', 'status'] });
const forbidden = new client.Counter({ name: 'iefms_access_denied_total', help: 'Requests refused by the security rules', labelNames: ['rule'] });

const STATUSES = ['open', 'in_progress', 'on_hold', 'closed'];
const VIEWS: Record<string, string> = {
  status: 'r.status, r.created_at DESC',          // "By Status"
  mine: 'r.created_at DESC',                       // "My Requests"
  escalations: "CASE r.priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, r.created_at", // "Open Escalations"
  number: 'r.request_no',                          // "By Request No"
};

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (h: Handler) => (req: Request, res: Response, next: NextFunction) => h(req, res).catch(next);

/** A change and its audit_log row are saved together or not at all. */
async function inTransaction<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

export function createApp() {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use((req, res, next) => {
    const end = httpDuration.startTimer({ method: req.method });
    res.on('finish', () => end({ route: req.route?.path ?? 'unmatched', status: res.statusCode }));
    next();
  });

  app.get('/health', wrap(async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true, auth: authMode });
  }));
  app.get('/metrics', wrap(async (_req, res) => {
    res.set('Content-Type', client.register.contentType).send(await client.register.metrics());
  }));

  // DEV ONLY sign-in. In Azure the React app gets the token from Entra ID (MSAL) and this route does not exist.
  if (authMode === 'dev') {
    app.get('/dev/users', wrap(async (_req, res) => {
      res.json((await pool.query(`SELECT display_name AS name, email, department FROM users WHERE email IS NOT NULL ORDER BY display_name`)).rows);
    }));
    app.post('/dev/token', wrap(async (req, res) => {
      const token = await devToken(String(req.body?.email || ''));
      if (!token) return res.status(404).json({ error: 'No such user (or user has no account)' });
      res.json({ token });
    }));
  }

  app.use('/api', requireAuth);

  app.get('/api/me', wrap(async (req, res) => {
    const level = (await pool.query('SELECT acl_level($1) AS level', [req.caller!.userId])).rows[0].level;
    res.json({ ...req.caller, aclLevel: level });
  }));

  // ----- lists (the old Notes views) -----
  app.get('/api/requests', wrap(async (req, res) => {
    const view = String(req.query.view || 'status');
    if (!VIEWS[view]) return res.status(400).json({ error: `view must be one of ${Object.keys(VIEWS).join(', ')}` });
    const params: unknown[] = [req.caller!.userId];
    const where = ['r.deleted_at IS NULL', 'can_read($1, r.id)'];
    if (view === 'mine') where.push('r.requester_id = $1');
    if (view === 'escalations') where.push("r.escalated AND r.status = 'open'");
    if (req.query.status) {
      params.push(String(req.query.status));
      where.push(`r.status = $${params.length}`);
    }
    if (req.query.q) {
      params.push(`%${String(req.query.q)}%`);
      where.push(`(r.subject ILIKE $${params.length} OR r.request_no ILIKE $${params.length})`);
    }
    const limit = Math.min(Math.max(Math.trunc(Number(req.query.limit)) || 50, 1), 200);
    const offset = Math.max(Math.trunc(Number(req.query.offset)) || 0, 0);
    const rows = (
      await pool.query(
        `SELECT r.id, r.request_no, r.subject, r.status, r.priority, r.request_type, r.location, r.created_at, r.escalated, r.restricted,
                u.display_name AS requester, count(*) OVER () AS total
         FROM requests r LEFT JOIN users u ON u.id = r.requester_id
         WHERE ${where.join(' AND ')}
         ORDER BY ${VIEWS[view]} LIMIT ${limit} OFFSET ${offset}`,
        params,
      )
    ).rows;
    res.json({ view, total: Number(rows[0]?.total || 0), items: rows.map(({ total, ...r }) => r) });
  }));

  // ----- one request -----
  app.get('/api/requests/:id', wrap(async (req, res) => {
    const uid = req.caller!.userId;
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/.test(id)) return res.status(404).json({ error: 'Not found' });
    const r = (
      await pool.query(
        `SELECT r.*, u.display_name AS requester, can_edit($1, r.id) AS can_edit
         FROM requests r LEFT JOIN users u ON u.id = r.requester_id WHERE r.id = $2 AND can_read($1, r.id)`,
        [uid, id],
      )
    ).rows[0];
    if (!r) {
      forbidden.inc({ rule: 'read' });
      return res.status(404).json({ error: 'Not found' });
    }
    const [assignees, comments, approvals, attachments] = await Promise.all([
      pool.query('SELECT u.display_name AS name, u.email FROM request_assignees a JOIN users u ON u.id = a.user_id WHERE a.request_id = $1', [id]),
      pool.query('SELECT c.id, c.body_html, c.created_at, u.display_name AS author FROM comments c LEFT JOIN users u ON u.id = c.author_id WHERE c.request_id = $1 ORDER BY c.created_at', [id]),
      pool.query('SELECT a.id, a.decision, a.cost, a.decided_at, u.display_name AS approver FROM approvals a LEFT JOIN users u ON u.id = a.approver_id WHERE a.request_id = $1 ORDER BY a.decided_at', [id]),
      pool.query('SELECT id, file_name, size_bytes FROM attachments WHERE request_id = $1 ORDER BY blob_path', [id]),
    ]);
    res.json({ ...r, assignees: assignees.rows, comments: comments.rows, approvals: approvals.rows, attachments: attachments.rows });
  }));

  // ----- attachment download (streamed from Blob Storage after the read check) -----
  app.get('/api/attachments/:id', wrap(async (req, res) => {
    const a = (
      await pool.query('SELECT a.file_name, a.blob_path FROM attachments a WHERE a.id::text = $2 AND can_read($1, a.request_id)', [req.caller!.userId, req.params.id])
    ).rows[0];
    if (!a) return res.status(404).json({ error: 'Not found' });
    const dl = await container.getBlobClient(a.blob_path).download();
    // ASCII fallback plus the UTF-8 form (RFC 6266 / 5987), so names with non-English characters survive.
    const ascii = a.file_name.replace(/[^\x20-\x7e]|["\\]/g, '_');
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(a.file_name)}`);
    res.setHeader('Content-Type', 'application/octet-stream');
    dl.readableStreamBody!.pipe(res);
  }));

  // ----- change status (needs edit rights: Authors field or Editor+) -----
  app.patch('/api/requests/:id', wrap(async (req, res) => {
    const uid = req.caller!.userId;
    const status = String(req.body?.status || '');
    if (!STATUSES.includes(status)) return res.status(400).json({ error: `status must be one of ${STATUSES.join(', ')}` });
    const access = (await pool.query('SELECT can_read($1, $2::uuid) AS r, can_edit($1, $2::uuid) AS e', [uid, req.params.id]).catch(() => ({ rows: [{ r: false, e: false }] }))).rows[0];
    if (!access.r) return res.status(404).json({ error: 'Not found' });
    if (!access.e) {
      forbidden.inc({ rule: 'edit' });
      return res.status(403).json({ error: 'You can read this request but not edit it (your ACL level or its Authors field does not allow it)' });
    }
    await inTransaction(async (c) => {
      // FOR UPDATE: two people changing the same request at once are applied one after the other, each audited.
      const before = (await c.query('SELECT status FROM requests WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      await c.query('UPDATE requests SET status = $1, modified_at = now(), escalated = CASE WHEN $1 = $3 THEN escalated ELSE false END WHERE id = $2', [status, req.params.id, 'open']);
      await c.query(`INSERT INTO audit_log (user_id, request_id, action, detail) VALUES ($1, $2, 'status', $3)`, [uid, req.params.id, { from: before.status, to: status }]);
    });
    res.json({ ok: true, status });
  }));

  // ----- add a comment (anyone who can read and is at least Author in the ACL) -----
  app.post('/api/requests/:id/comments', wrap(async (req, res) => {
    const uid = req.caller!.userId;
    const text = String(req.body?.text || '').trim();
    if (!text || text.length > 4000) return res.status(400).json({ error: 'Comment text is required (max 4000 characters)' });
    const ok = (await pool.query('SELECT can_read($1, $2::uuid) AND acl_level($1) >= 3 AS ok', [uid, req.params.id]).catch(() => ({ rows: [{ ok: false }] }))).rows[0].ok;
    if (!ok) return res.status(404).json({ error: 'Not found' });
    // Plain text from users is escaped before it is stored as HTML.
    const html = `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`;
    const comment = await inTransaction(async (c) => {
      const row = (await c.query('INSERT INTO comments (request_id, author_id, body_html, created_at) VALUES ($1,$2,$3, now()) RETURNING id, created_at', [req.params.id, uid, html])).rows[0];
      await c.query(`INSERT INTO audit_log (user_id, request_id, action) VALUES ($1, $2, 'comment')`, [uid, req.params.id]);
      return row;
    });
    res.status(201).json(comment);
  }));

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    res.status(500).json({ error: 'Internal error' });
  });
  return app;
}
