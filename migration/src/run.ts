/**
 * The migration job: EXTRACT (dxl.ts) -> TRANSFORM (transform.ts) -> LOAD (here).
 *
 *   npm run migrate        full load of legacy/export/coms-full.dxl
 *   npm run migrate:delta  cut-over delta: changed/new documents + deletions since the full export
 *
 * It is IDEMPOTENT: every row is keyed by the Notes UNID and upserted, so you can run it again and again
 * (you will, many times, during rehearsals) without creating duplicates.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import pg from 'pg';
import { BlobServiceClient } from '@azure/storage-blob';
import { config } from './config.js';
import { NotesDoc, readDxl, val } from './dxl.js';
import { Issue, isConflict, notesDateToIso, parentOf, principalOf, richTextToHtml, toRequest } from './transform.js';

const kind = (process.argv[2] || 'full') as 'full' | 'delta';
const sourceFile = join(config.exportDir, kind === 'full' ? 'coms-full.dxl' : 'coms-delta.dxl');

const db = new pg.Client({ connectionString: config.databaseUrl });
const blobs = BlobServiceClient.fromConnectionString(config.blobConnection).getContainerClient(config.container);

const stats: Record<string, number> = {};
const bump = (k: string, n = 1) => (stats[k] = (stats[k] || 0) + n);
let runId = 0;

async function issue(unid: string | null, i: Issue) {
  bump(`issues_${i.severity}`);
  await db.query('INSERT INTO migration_issues (run_id, notes_unid, severity, code, detail) VALUES ($1,$2,$3,$4,$5)', [runId, unid, i.severity, i.code, i.detail]);
}

// ---------- users, groups, roles (from names.nsf) ----------
const userIds = new Map<string, string>(); // Notes name -> user id
async function loadDirectory() {
  const names = JSON.parse(readFileSync(join(config.exportDir, 'names.json'), 'utf8'));
  for (const p of names.people) {
    const r = await db.query(
      `INSERT INTO users (notes_name, display_name, email, department) VALUES ($1,$2,$3,$4)
       ON CONFLICT (notes_name) DO UPDATE SET email = EXCLUDED.email, department = EXCLUDED.department RETURNING id`,
      [p.notesName, p.notesName.match(/^CN=([^/]+)/)[1], p.email || null, p.ou],
    );
    userIds.set(p.notesName, r.rows[0].id);
    if (!p.email) await issue(null, { severity: 'warning', code: 'USER_WITHOUT_MAILBOX', detail: `${p.notesName} has no email: no Entra ID account, kept as a historic name only` });
  }
  const byCn = new Map([...userIds].map(([n, id]) => [n.match(/^CN=([^/]+)/)![1], id]));
  for (const [group, members] of Object.entries<string[]>(names.groups)) {
    for (const cn of members) await db.query('INSERT INTO user_groups VALUES ($1,$2) ON CONFLICT DO NOTHING', [group, byCn.get(cn)]);
  }
  for (const [role, holders] of Object.entries(config.aclRoles)) {
    for (const n of holders) await db.query('INSERT INTO user_roles VALUES ($1,$2) ON CONFLICT DO NOTHING', [role, userIds.get(n)]);
  }
}

/** Resolve a Notes name to a user id; unknown names are recorded, not invented. */
async function userId(notesName: string | null | undefined, unid: string, field: string): Promise<string | null> {
  if (!notesName) return null;
  const id = userIds.get(notesName);
  if (!id) await issue(unid, { severity: 'warning', code: 'UNKNOWN_USER', detail: `${field}: "${notesName}" is not in the directory` });
  return id ?? null;
}

// ---------- Request documents ----------
const requestIds = new Map<string, string>(); // UNID -> request id

async function loadRequest(doc: NotesDoc) {
  const { row, issues } = toRequest(doc);
  for (const i of issues) await issue(doc.unid, i);
  const requester = await userId(row.requester, doc.unid, 'Requester');
  const r = await db.query(
    `INSERT INTO requests (notes_unid, request_no, subject, request_type, priority, status, location, requester_id, target_date, body_html, restricted, created_at, modified_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (notes_unid) DO UPDATE SET request_no=EXCLUDED.request_no, subject=EXCLUDED.subject, request_type=EXCLUDED.request_type,
       priority=EXCLUDED.priority, status=EXCLUDED.status, location=EXCLUDED.location, requester_id=EXCLUDED.requester_id,
       target_date=EXCLUDED.target_date, body_html=EXCLUDED.body_html, restricted=EXCLUDED.restricted,
       modified_at=EXCLUDED.modified_at, deleted_at=NULL, migrated_at=now()
     RETURNING id`,
    [row.notes_unid, row.request_no, row.subject, row.request_type, row.priority, row.status, row.location, requester, row.target_date, row.body_html, row.readers.length > 0, row.created_at, row.modified_at],
  );
  const id: string = r.rows[0].id;
  requestIds.set(doc.unid, id);

  // Multi-value Assignees -> child table (replace the set on every run)
  await db.query('DELETE FROM request_assignees WHERE request_id = $1', [id]);
  for (const a of row.assignees) {
    const uid = await userId(a, doc.unid, 'Assignees');
    if (uid) await db.query('INSERT INTO request_assignees VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, uid]);
  }

  // Readers / Authors -> document_access
  await db.query('DELETE FROM document_access WHERE request_id = $1', [id]);
  for (const [list, access] of [[row.readers, 'read'], [row.authors, 'edit']] as const) {
    for (const p of list) {
      let principal: string | null = p.type === 'user' ? await userId(p.notesName, doc.unid, `${access === 'read' ? 'Readers' : 'Authors'}`) : p.name;
      if (!principal) continue;
      await db.query('INSERT INTO document_access VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [id, p.type, principal, access]);
    }
  }
  if (!row.readers.length) await issue(doc.unid, { severity: 'info', code: 'NO_READERS', detail: 'No Readers field: visible to everyone with access to the app' });

  // Attachments -> Blob Storage. Path = <unid>/<index>-<name>, so duplicate file names cannot overwrite each other.
  await db.query('DELETE FROM attachments WHERE request_id = $1', [id]);
  for (const [i, f] of doc.files.entries()) {
    const path = `${doc.unid}/${i + 1}-${f.name}`;
    const sha = createHash('sha256').update(f.data).digest('hex');
    if (f.data.length !== f.size) await issue(doc.unid, { severity: 'error', code: 'ATTACHMENT_SIZE', detail: `${f.name}: declared ${f.size} bytes, decoded ${f.data.length}` });
    if (f.data.length === 0) await issue(doc.unid, { severity: 'info', code: 'EMPTY_ATTACHMENT', detail: `${f.name} is empty in the source` });
    if (doc.files.filter((x) => x.name === f.name).length > 1) await issue(doc.unid, { severity: 'info', code: 'DUPLICATE_FILE_NAME', detail: `${f.name} appears more than once; kept both (${path})` });
    await blobs.getBlockBlobClient(path).uploadData(f.data, { metadata: { sha256: sha, notesunid: doc.unid } });
    await db.query('INSERT INTO attachments (request_id, file_name, blob_path, size_bytes, sha256) VALUES ($1,$2,$3,$4,$5)', [id, f.name, path, f.data.length, sha]);
    bump('attachments');
    bump('attachment_bytes', f.data.length);
  }
  bump('requests');
}

// ---------- Response documents ----------
async function parentId(doc: NotesDoc): Promise<string | null> {
  const ref = parentOf(doc);
  const known = ref && (requestIds.get(ref) || (await db.query('SELECT id FROM requests WHERE notes_unid = $1', [ref])).rows[0]?.id);
  if (!known) await issue(doc.unid, { severity: 'error', code: 'ORPHAN_RESPONSE', detail: `${doc.form} points to parent ${ref ?? '(none)'} which is not migrated` });
  return known || null;
}

async function loadComment(doc: NotesDoc) {
  const parent = await parentId(doc);
  if (!parent) return;
  await db.query(
    `INSERT INTO comments (notes_unid, request_id, author_id, body_html, created_at) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (notes_unid) DO UPDATE SET body_html = EXCLUDED.body_html`,
    [doc.unid, parent, await userId(val(doc, 'From'), doc.unid, 'From'), richTextToHtml(doc.items.get('Body')?.richXml), notesDateToIso(doc.created)],
  );
  bump('comments');
}

async function loadApproval(doc: NotesDoc) {
  const parent = await parentId(doc);
  if (!parent) return;
  const decision = (val(doc, 'Decision') || '').toLowerCase();
  if (!['approved', 'rejected'].includes(decision)) await issue(doc.unid, { severity: 'warning', code: 'BAD_DECISION', detail: `Decision "${val(doc, 'Decision')}"` });
  await db.query(
    `INSERT INTO approvals (notes_unid, request_id, approver_id, decision, cost, decided_at) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (notes_unid) DO UPDATE SET decision = EXCLUDED.decision, cost = EXCLUDED.cost`,
    [doc.unid, parent, await userId(val(doc, 'Approver'), doc.unid, 'Approver'), ['approved', 'rejected'].includes(decision) ? decision : null, Number(val(doc, 'Cost') || 0), notesDateToIso(doc.created)],
  );
  bump('approvals');
}

/** Doclinks pointed at Notes UNIDs; now that every request exists, point them at the new records. */
async function relinkDoclinks() {
  const rows = (await db.query(`SELECT id, notes_unid, body_html FROM requests WHERE body_html LIKE '%data-notes-unid=%'`)).rows;
  for (const r of rows) {
    let html: string = r.body_html;
    for (const [, target] of html.matchAll(/data-notes-unid="([0-9A-F]{32})" href="[^"]*"/g)) {
      // A doclink can point at a Request or at a response document (Comment/Approval) inside one.
      const hit = (
        await db.query(
          `SELECT '/requests/' || id AS href FROM requests WHERE notes_unid = $1
           UNION ALL SELECT '/requests/' || request_id || '#comment-' || id FROM comments WHERE notes_unid = $1
           UNION ALL SELECT '/requests/' || request_id || '#approval-' || id FROM approvals WHERE notes_unid = $1`,
          [target],
        )
      ).rows[0]?.href;
      if (hit) {
        html = html.replace(new RegExp(`data-notes-unid="${target}" href="[^"]*"`, 'g'), `data-notes-unid="${target}" href="${hit}"`);
        bump('doclinks_resolved');
      } else await issue(r.notes_unid, { severity: 'warning', code: 'BROKEN_DOCLINK', detail: `Link to ${target} has no migrated target` });
    }
    if (html !== r.body_html) await db.query('UPDATE requests SET body_html = $1 WHERE id = $2', [html, r.id]);
  }
}

async function main() {
  await db.connect();
  await db.query(readFileSync(join(config.root, 'migration', 'src', 'schema.sql'), 'utf8'));
  await blobs.createIfNotExists();
  runId = (await db.query('INSERT INTO migration_runs (kind, source_file) VALUES ($1,$2) RETURNING id', [kind, sourceFile])).rows[0].id;
  console.log(`Run #${runId} (${kind}) from ${sourceFile}`);

  await loadDirectory();

  // Parents before children: Requests first, then responses. Conflicts are parked, not merged.
  const docs = [...readDxl(sourceFile)];
  for (const doc of docs.filter((d) => d.form === 'Request')) {
    if (isConflict(doc)) {
      await db.query('INSERT INTO legacy_conflicts (notes_unid, original_unid, raw_item_names) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [doc.unid, parentOf(doc), [...doc.items.keys()]]);
      await issue(doc.unid, { severity: 'warning', code: 'SAVE_CONFLICT', detail: `Save conflict of ${parentOf(doc)}: parked in legacy_conflicts for a business owner to resolve` });
      bump('conflicts_parked');
      continue;
    }
    await loadRequest(doc);
  }
  for (const doc of docs.filter((d) => d.form === 'Comment')) await loadComment(doc);
  for (const doc of docs.filter((d) => d.form === 'Approval')) await loadApproval(doc);

  if (kind === 'delta') {
    const { deletedUnids } = JSON.parse(readFileSync(join(config.exportDir, 'coms-delta-deletions.json'), 'utf8'));
    const r = await db.query('UPDATE requests SET deleted_at = now() WHERE notes_unid = ANY($1) AND deleted_at IS NULL', [deletedUnids]);
    bump('soft_deleted', r.rowCount ?? 0);
  }
  await relinkDoclinks();

  await db.query('UPDATE migration_runs SET finished_at = now(), stats = $1 WHERE id = $2', [stats, runId]);
  console.table(stats);
  const top = await db.query('SELECT severity, code, count(*)::int AS n FROM migration_issues WHERE run_id = $1 GROUP BY 1,2 ORDER BY 1,3 DESC', [runId]);
  console.log('Issues found in this run:');
  console.table(top.rows);
  await db.end();
}

main().catch(async (e) => {
  console.error(e);
  await db.end().catch(() => undefined);
  process.exit(1);
});
