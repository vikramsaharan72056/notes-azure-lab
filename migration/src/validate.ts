/**
 * VALIDATE: prove the migration is complete and correct, independently of the code that did it.
 * Re-reads the SOURCE export(s) and compares with the TARGET database and Blob Storage:
 *   1. Counts per form            (nothing lost, nothing duplicated)
 *   2. Every UNID present         (exact list of anything missing)
 *   3. Field-level checksums      (the values match what the transform rules say they should be)
 *   4. Attachments                (count, bytes and SHA-256 of every blob downloaded back from storage)
 *   5. Security                   (restricted docs keep their Readers; outsiders cannot read them)
 *   6. Doclinks                   (no link still pointing at Notes)
 * Writes docs/validation-report.md. Exit code 1 if any check fails: a pipeline can gate the cut-over on it.
 *
 *   npm run validate
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import pg from 'pg';
import { BlobServiceClient } from '@azure/storage-blob';
import { config } from './config.js';
import { NotesDoc, readDxl } from './dxl.js';
import { isConflict, toRequest } from './transform.js';

const db = new pg.Client({ connectionString: config.databaseUrl });
const blobs = BlobServiceClient.fromConnectionString(config.blobConnection).getContainerClient(config.container);
const lines: string[] = [];
let failures = 0;
const check = (ok: boolean, name: string, detail: string) => {
  if (!ok) failures++;
  lines.push(`| ${ok ? 'PASS' : '**FAIL**'} | ${name} | ${detail} |`);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`);
};
const md5 = (s: string) => createHash('md5').update(s).digest('hex');

async function main() {
  await db.connect();
  const deltaRan = (await db.query(`SELECT 1 FROM migration_runs WHERE kind = 'delta' AND finished_at IS NOT NULL`)).rowCount! > 0;

  // The expected final state of the source: full export, overlaid by the delta (latest version wins), minus deletions.
  const source = new Map<string, NotesDoc>();
  for (const d of readDxl(join(config.exportDir, 'coms-full.dxl'))) source.set(d.unid, d);
  let deleted: string[] = [];
  if (deltaRan) {
    for (const d of readDxl(join(config.exportDir, 'coms-delta.dxl'))) source.set(d.unid, d);
    deleted = JSON.parse(readFileSync(join(config.exportDir, 'coms-delta-deletions.json'), 'utf8')).deletedUnids;
  }
  const docs = [...source.values()];
  const requests = docs.filter((d) => d.form === 'Request' && !isConflict(d));
  const conflicts = docs.filter((d) => isConflict(d));
  const liveRequests = requests.filter((d) => !deleted.includes(d.unid));

  // 1. Counts
  const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
  const [{ n: tReq }] = await q('SELECT count(*)::int n FROM requests WHERE deleted_at IS NULL');
  const [{ n: tDel }] = await q('SELECT count(*)::int n FROM requests WHERE deleted_at IS NOT NULL');
  const [{ n: tCom }] = await q('SELECT count(*)::int n FROM comments');
  const [{ n: tApp }] = await q('SELECT count(*)::int n FROM approvals');
  const [{ n: tCon }] = await q('SELECT count(*)::int n FROM legacy_conflicts');
  const sCom = docs.filter((d) => d.form === 'Comment').length;
  const sApp = docs.filter((d) => d.form === 'Approval').length;
  check(tReq === liveRequests.length, 'Request count', `source ${liveRequests.length} live, target ${tReq}`);
  check(tDel === deleted.length, 'Deletions applied', `source ${deleted.length} deletion stubs, target ${tDel} soft-deleted`);
  check(tCom === sCom, 'Comment count', `source ${sCom}, target ${tCom}`);
  check(tApp === sApp, 'Approval count', `source ${sApp}, target ${tApp}`);
  check(tCon === conflicts.length, 'Conflicts parked', `source ${conflicts.length}, target ${tCon}`);

  // 2. Every UNID present
  const targetUnids = new Set((await q('SELECT notes_unid FROM requests UNION ALL SELECT notes_unid FROM comments UNION ALL SELECT notes_unid FROM approvals')).map((r) => r.notes_unid));
  const missing = docs.filter((d) => !isConflict(d) && !targetUnids.has(d.unid)).map((d) => `${d.form} ${d.unid}`);
  check(missing.length === 0, 'All documents migrated', missing.length ? `missing: ${missing.slice(0, 5).join(', ')}` : `${targetUnids.size} UNIDs found`);

  // 3. Field-level checksums: expected (transform of the source) vs actual (database)
  const rows = new Map((await q(`SELECT notes_unid, subject, status, priority, request_type, location, request_no, to_char(target_date,'YYYY-MM-DD') td, restricted FROM requests`)).map((r) => [r.notes_unid, r]));
  const mismatches: string[] = [];
  for (const d of requests) {
    const e = toRequest(d).row;
    const a = rows.get(d.unid);
    if (!a) continue;
    const exp = md5([e.subject, e.status, e.priority, e.request_type, e.location, e.request_no, e.target_date, e.readers.length > 0].join('|'));
    const act = md5([a.subject, a.status, a.priority, a.request_type, a.location, a.request_no, a.td, a.restricted].join('|'));
    if (exp !== act) mismatches.push(d.unid);
  }
  check(mismatches.length === 0, 'Field checksums', mismatches.length ? `${mismatches.length} requests differ, e.g. ${mismatches[0]}` : `${requests.length} requests match field by field`);

  // 4. Attachments: re-download every blob and hash it
  const expectedFiles = liveRequests.reduce((n, d) => n + d.files.length, 0);
  const expectedBytes = liveRequests.reduce((n, d) => n + d.files.reduce((m, f) => m + f.data.length, 0), 0);
  const att = await q('SELECT a.blob_path, a.sha256, a.size_bytes FROM attachments a JOIN requests r ON r.id = a.request_id WHERE r.deleted_at IS NULL');
  let badBlobs = 0;
  for (const a of att) {
    const buf = await blobs.getBlockBlobClient(a.blob_path).downloadToBuffer().catch(() => null);
    if (!buf || buf.length !== a.size_bytes || createHash('sha256').update(buf).digest('hex') !== a.sha256) badBlobs++;
  }
  const bytes = att.reduce((n, a) => n + a.size_bytes, 0);
  check(att.length === expectedFiles && bytes === expectedBytes, 'Attachment count and bytes', `source ${expectedFiles} files / ${expectedBytes} B, target ${att.length} / ${bytes} B`);
  check(badBlobs === 0, 'Attachment integrity (SHA-256 from Blob Storage)', `${att.length - badBlobs} of ${att.length} blobs verified`);

  // 5. Security
  const sourceRestricted = liveRequests.filter((d) => [...d.items.values()].some((i) => i.readers)).length;
  const [{ n: tRestricted }] = await q('SELECT count(*)::int n FROM requests WHERE restricted AND deleted_at IS NULL');
  check(sourceRestricted === tRestricted, 'Readers-field documents still restricted', `source ${sourceRestricted}, target ${tRestricted}`);
  const [{ n: noReaders }] = await q(`SELECT count(*)::int n FROM requests r WHERE r.restricted AND NOT EXISTS (SELECT 1 FROM document_access a WHERE a.request_id = r.id AND a.access = 'read')`);
  check(noReaders === 0, 'Restricted documents have reader entries', `${noReaders} restricted without any reader`);
  // Outsider test: Fatima (HR) is in no team and has no role; she must not read restricted docs she is not named on.
  const leaks = await q(`
    SELECT r.notes_unid FROM requests r, users u
    WHERE u.display_name = 'Fatima Khan' AND r.restricted AND can_read(u.id, r.id)
      AND NOT EXISTS (SELECT 1 FROM document_access a WHERE a.request_id = r.id AND a.principal = u.id::text)`);
  check(leaks.length === 0, 'Outsider cannot read restricted docs', leaks.length ? `${leaks.length} leaks, e.g. ${leaks[0].notes_unid}` : 'Fatima Khan (HR) sees none she is not named on');
  const [{ n: adminSees }] = await q(`SELECT count(*)::int n FROM requests r, users u WHERE u.display_name = 'John DSouza' AND r.restricted AND r.deleted_at IS NULL AND can_read(u.id, r.id)`);
  check(adminSees === tRestricted, '[Admin] role reads every restricted doc', `${adminSees} of ${tRestricted}`);

  // 6. Doclinks
  const [{ n: unresolved }] = await q(`SELECT count(*)::int n FROM requests WHERE body_html LIKE '%data-notes-unid=%href="#"%'`);
  check(unresolved === 0, 'Doclinks re-pointed', `${unresolved} requests still contain links to Notes`);

  const issues = await q('SELECT severity, code, count(*)::int n FROM migration_issues WHERE run_id = (SELECT max(id) FROM migration_runs) GROUP BY 1,2 ORDER BY 1,3 DESC');
  const report = [
    `# Validation report (${new Date().toISOString()})`,
    '',
    `Source: coms-full.dxl${deltaRan ? ' + coms-delta.dxl + deletions' : ''}. Target: PostgreSQL (iefms) + Blob container \`${config.container}\`.`,
    '',
    `**Result: ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}**`,
    '',
    '| Result | Check | Detail |',
    '|---|---|---|',
    ...lines,
    '',
    '## Issues logged by the latest run (data problems found in the SOURCE)',
    '',
    '| Severity | Code | Count |',
    '|---|---|---|',
    ...issues.map((i) => `| ${i.severity} | ${i.code} | ${i.n} |`),
    '',
  ].join('\n');
  writeFileSync(join(config.root, 'docs', 'validation-report.md'), report);
  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILED`} -> docs/validation-report.md`);
  await db.end();
  process.exit(failures ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await db.end().catch(() => undefined);
  process.exit(1);
});
