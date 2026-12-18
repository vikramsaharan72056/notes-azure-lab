/**
 * Integration tests: the Notes security model, enforced by the API, against the migrated database.
 * Needs the lab infra running and the migration loaded (npm run infra:up && npm run migrate).
 * Run: npm test
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createApp } from './app.js';
import { migrateSchema, pool } from './db.js';
import { devToken } from './auth.js';

let server: Server;
let base = '';
const tokens: Record<string, string> = {};
const call = (who: string | null, path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}) } });
const one = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];

before(async () => {
  await migrateSchema();
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  for (const [k, email] of Object.entries({ fatima: 'fatima.khan@acme.example', john: 'john.dsouza@acme.example', priya: 'priya.nair@acme.example', ravi: 'ravi.kumar@acme.example', meera: 'meera.joshi@acme.example' })) {
    tokens[k] = (await devToken(email))!;
  }
});
after(async () => {
  server.close();
  await pool.end();
});

const uid = (name: string) => one('SELECT id FROM users WHERE display_name = $1', [name]).then((r) => r.id);

test('no token -> 401', async () => {
  assert.equal((await call(null, '/api/requests')).status, 401);
});

test('Readers field: an outsider gets 404 (not 403) for a restricted request', async () => {
  const fatima = await uid('Fatima Khan');
  const r = await one(`SELECT id FROM requests r WHERE restricted AND deleted_at IS NULL AND NOT can_read($1, r.id) LIMIT 1`, [fatima]);
  assert.ok(r, 'fixture: a restricted request Fatima cannot read');
  assert.equal((await call('fatima', `/api/requests/${r.id}`)).status, 404);
  // ...and it never appears in her lists
  const list = await (await call('fatima', '/api/requests?limit=200')).json();
  assert.ok(!list.items.some((i: { id: string }) => i.id === r.id));
});

test('[Admin] role (ACL Manager) reads and edits it', async () => {
  const fatima = await uid('Fatima Khan');
  const r = await one(`SELECT id FROM requests r WHERE restricted AND deleted_at IS NULL AND NOT can_read($1, r.id) LIMIT 1`, [fatima]);
  const body = await (await call('john', `/api/requests/${r.id}`)).json();
  assert.equal(body.can_edit, true);
});

test('Authors field: FacilitiesTeam (ACL Author) can read via group but not edit when not an author', async () => {
  const priya = await uid('Priya Nair');
  const r = await one(`SELECT id FROM requests r WHERE deleted_at IS NULL AND can_read($1, r.id) AND NOT can_edit($1, r.id) LIMIT 1`, [priya]);
  assert.ok(r, 'fixture: a request Priya reads but cannot edit');
  const res = await call('priya', `/api/requests/${r.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'closed' }) });
  assert.equal(res.status, 403);
});

test('Authors field: a named author can change the status; the change is audited', async () => {
  const priya = await uid('Priya Nair');
  const r = await one(`SELECT id, status FROM requests r WHERE deleted_at IS NULL AND can_edit($1, r.id) LIMIT 1`, [priya]);
  const res = await call('priya', `/api/requests/${r.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'in_progress' }) });
  assert.equal(res.status, 200);
  const audit = await one(`SELECT detail FROM audit_log WHERE request_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT 1`, [r.id, priya]);
  assert.equal(audit.detail.to, 'in_progress');
  await pool.query('UPDATE requests SET status = $1 WHERE id = $2', [r.status, r.id]); // put it back
});

test('OpsTeam (ACL Editor) edits any request it can read', async () => {
  const ravi = await uid('Ravi Kumar');
  const r = await one(`SELECT id FROM requests r WHERE deleted_at IS NULL AND can_read($1, r.id) AND NOT EXISTS (SELECT 1 FROM document_access a WHERE a.request_id = r.id AND a.access = 'edit' AND a.principal = $1::text) LIMIT 1`, [ravi]);
  assert.equal((await (await call('ravi', `/api/requests/${r.id}`)).json()).can_edit, true);
});

test("ACL: a person's own entry wins over their group (Meera: OpsTeam is Editor, her own entry is Reader)", async () => {
  const me = await (await call('meera', '/api/me')).json();
  assert.equal(me.aclLevel, 2);
  const meera = await uid('Meera Joshi');
  // Even a request whose Authors field names her: a Reader cannot edit in Notes, so not here either.
  const r = await one(`SELECT r.id FROM requests r JOIN document_access a ON a.request_id = r.id AND a.access = 'edit' AND a.principal = $1::text WHERE r.deleted_at IS NULL LIMIT 1`, [meera]);
  assert.ok(r, 'fixture: a request whose Authors field names Meera');
  assert.equal((await call('meera', `/api/requests/${r.id}`)).status, 200);
  assert.equal((await call('meera', `/api/requests/${r.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'closed' }) })).status, 403);
});

test('odd paging values are clamped, not passed to SQL', async () => {
  assert.equal((await call('john', '/api/requests?limit=-5&offset=-1')).status, 200);
  assert.equal((await call('john', '/api/requests?limit=abc')).status, 200);
});

test('"My Requests" view returns only the caller\'s requests', async () => {
  const list = await (await call('priya', '/api/requests?view=mine&limit=200')).json();
  assert.ok(list.items.length > 0);
  assert.ok(list.items.every((i: { requester: string }) => i.requester === 'Priya Nair'));
});

test('comments are stored as escaped HTML', async () => {
  const fatima = await uid('Fatima Khan');
  const r = await one(`SELECT id FROM requests r WHERE deleted_at IS NULL AND can_read($1, r.id) LIMIT 1`, [fatima]);
  const res = await call('fatima', `/api/requests/${r.id}/comments`, { method: 'POST', body: JSON.stringify({ text: '<script>alert(1)</script> done' }) });
  assert.equal(res.status, 201);
  const c = await one('SELECT body_html FROM comments WHERE id = $1', [(await res.json()).id]);
  assert.equal(c.body_html, '<p>&lt;script&gt;alert(1)&lt;/script&gt; done</p>');
  await pool.query('DELETE FROM comments WHERE id IN (SELECT id FROM comments WHERE notes_unid IS NULL AND body_html LIKE $1)', ['%alert(1)%']);
});
