/**
 * VALIDATE: prove the migration is complete and correct.
 *
 * It re-reads the SOURCE exports and compares them with the TARGET database and Blob Storage, and it does NOT reuse
 * the migration's transform code. Values that were copied are compared as they are. Values that were converted are
 * converted BACK and compared with the original text: a stored date is written as dd/mm/yyyy again and must equal
 * what the user typed in Notes; a stored status must spell the Notes status. So a bug in the transform is caught
 * here instead of being repeated here.
 *
 *   1. Counts                     nothing lost, nothing duplicated
 *   2. Every UNID present         the exact list of anything missing
 *   3. Field round trips          every field of every request, converted back to its Notes form
 *   4. Attachments                name, size and SHA-256 per file against the source, and the bytes read back from storage
 *   5. Security                   ACL levels, Readers/Authors entries, named readers can read, an outsider cannot
 *   6. Doclinks                   no link still pointing at Notes
 *   7. Agent state                every request the Notes agent escalated is still escalated
 *
 * The result is stored in validation_runs (the API's start gate) and written to docs/validation-report.md.
 * Exit code 1 if any check fails, so a pipeline can stop the cut-over on it.
 *
 *   npm run validate
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { BlobServiceClient } from '@azure/storage-blob';
import { config } from './config.js';
import { NotesDoc, readDxl, sha256 } from './dxl.js';

const db = new pg.Client({ connectionString: config.databaseUrl });
const blobs = BlobServiceClient.fromConnectionString(config.blobConnection).getContainerClient(config.container);
const lines: string[] = [];
let failures = 0;
const check = (ok: boolean, name: string, detail: string) => {
  if (!ok) failures++;
  lines.push(`| ${ok ? 'PASS' : '**FAIL**'} | ${name} | ${detail} |`);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`);
};

/** What the validation keeps of a source document: raw values, names and file hashes (not the file bytes). */
interface SourceDoc {
  unid: string;
  form: string;
  conflict: boolean;
  created: string;
  raw: Map<string, { kind: string; value: string }>;
  readers: string[];
  authors: string[];
  files: { name: string; size: number; sha: string }[];
}
const COMPARED = ['Subject', 'RequestNo', 'RequestType', 'Category', 'Status', 'Priority', 'Location', 'TargetDate', 'Escalated'];
// Written here on purpose, not imported from the migration: Notes combines all Readers (or Authors) items.
const names = (d: NotesDoc, kind: 'readers' | 'authors') => [...new Set([...d.items.values()].filter((i) => i[kind]).flatMap((i) => i.values.map((v) => v.trim())).filter(Boolean))];
const summarise = (d: NotesDoc): SourceDoc => ({
  unid: d.unid,
  form: d.form,
  conflict: d.items.has('$Conflict'),
  created: d.created,
  raw: new Map(COMPARED.filter((n) => d.items.has(n)).map((n) => [n, { kind: d.items.get(n)!.kind, value: d.items.get(n)!.values[0] ?? '' }])),
  readers: names(d, 'readers'),
  authors: names(d, 'authors'),
  files: d.files.map((f) => ({ name: f.name, size: f.data.length, sha: sha256(f.data) })),
});

// ---- converting target values BACK to their Notes form ----
const pad = (n: number) => String(n).padStart(2, '0');
/** 2019-04-03 -> 03/04/2019, the way users typed it */
const asTyped = (iso: string) => iso.split('-').reverse().join('/');
const typedNormalised = (t: string) => t.trim().replace(/^(\d{1,2})\/(\d{1,2})\//, (_m, d, m) => `${pad(+d)}/${pad(+m)}/`);
/** A stored instant written as a Notes date-time in the source's own UTC offset: 20140312T101500 */
function asNotesDateTime(at: Date, sourceText: string) {
  const m = sourceText.match(/([+-])(\d{2})(\d{2})?$/);
  const offsetMin = m ? (m[1] === '+' ? 1 : -1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : 0;
  const l = new Date(at.getTime() + offsetMin * 60000);
  return `${l.getUTCFullYear()}${pad(l.getUTCMonth() + 1)}${pad(l.getUTCDate())}T${pad(l.getUTCHours())}${pad(l.getUTCMinutes())}${pad(l.getUTCSeconds())}`;
}
const PRIORITY_BACK: Record<string, string[]> = { high: ['1', 'high'], medium: ['2', 'medium'], low: ['3', 'low'] };

async function main() {
  await db.connect();
  const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
  const deltaRan = (await q(`SELECT 1 FROM migration_runs WHERE kind = 'delta' AND finished_at IS NOT NULL`)).length > 0;

  // The expected final state of the source: full export, overlaid by the delta (latest version wins), minus deletions.
  const source = new Map<string, SourceDoc>();
  for await (const d of readDxl(join(config.exportDir, 'coms-full.dxl'))) source.set(d.unid, summarise(d));
  let deleted: string[] = [];
  if (deltaRan) {
    for await (const d of readDxl(join(config.exportDir, 'coms-delta.dxl'))) source.set(d.unid, summarise(d));
    deleted = JSON.parse(readFileSync(join(config.exportDir, 'coms-delta-deletions.json'), 'utf8')).deletedUnids;
  }
  const docs = [...source.values()];
  const requests = docs.filter((d) => d.form === 'Request' && !d.conflict);
  const liveRequests = requests.filter((d) => !deleted.includes(d.unid));
  const directory = JSON.parse(readFileSync(join(config.exportDir, 'names.json'), 'utf8'));
  const acl = JSON.parse(readFileSync(join(config.exportDir, 'coms-acl.json'), 'utf8'));

  // ---------- 1. Counts ----------
  const [{ n: tReq }] = await q('SELECT count(*)::int n FROM requests WHERE deleted_at IS NULL');
  const [{ n: tDel }] = await q('SELECT count(*)::int n FROM requests WHERE deleted_at IS NOT NULL');
  const [{ n: tCom }] = await q('SELECT count(*)::int n FROM comments WHERE notes_unid IS NOT NULL');
  const [{ n: tApp }] = await q('SELECT count(*)::int n FROM approvals');
  const [{ n: tCon }] = await q('SELECT count(*)::int n FROM legacy_conflicts');
  const sCom = docs.filter((d) => d.form === 'Comment').length;
  const sApp = docs.filter((d) => d.form === 'Approval').length;
  const conflicts = docs.filter((d) => d.conflict).length;
  check(tReq === liveRequests.length, 'Request count', `source ${liveRequests.length} live, target ${tReq}`);
  check(tDel === deleted.length, 'Deletions applied', `source ${deleted.length} deletion stubs, target ${tDel} soft-deleted`);
  check(tCom === sCom, 'Comment count', `source ${sCom}, target ${tCom} (comments written in IEFMS after go-live are not counted)`);
  check(tApp === sApp, 'Approval count', `source ${sApp}, target ${tApp}`);
  check(tCon === conflicts, 'Conflicts parked', `source ${conflicts}, target ${tCon}`);

  // ---------- 2. Every UNID present ----------
  const targetUnids = new Set((await q('SELECT notes_unid FROM requests UNION ALL SELECT notes_unid FROM comments UNION ALL SELECT notes_unid FROM approvals')).map((r) => r.notes_unid));
  const missing = docs.filter((d) => !d.conflict && !targetUnids.has(d.unid)).map((d) => `${d.form} ${d.unid}`);
  check(missing.length === 0, 'All documents migrated', missing.length ? `missing: ${missing.slice(0, 5).join(', ')}` : `${docs.filter((d) => !d.conflict).length} UNIDs found`);

  // ---------- 3. Field round trips ----------
  // Where the migration had to fall back (unknown status, unreadable date ...) it logged an issue; that issue is the
  // evidence that the fallback was deliberate.
  const logged = new Set((await q(`SELECT DISTINCT code || ':' || notes_unid AS k FROM migration_issues WHERE notes_unid IS NOT NULL`)).map((r) => r.k));
  const rows = new Map(
    (
      await q(`SELECT r.id, r.notes_unid, r.subject, r.status, r.priority, r.request_type, r.location, r.request_no, to_char(r.target_date,'YYYY-MM-DD') td,
                      r.restricted, r.escalated, r.created_at,
                      EXISTS (SELECT 1 FROM audit_log a WHERE a.request_id = r.id AND a.action = 'escalated') AS escalated_in_iefms
               FROM requests r`).catch(async () =>
        // audit_log is created by the API; before the API has ever started, nothing can have been escalated in IEFMS.
        q(`SELECT r.id, r.notes_unid, r.subject, r.status, r.priority, r.request_type, r.location, r.request_no, to_char(r.target_date,'YYYY-MM-DD') td,
                  r.restricted, r.escalated, r.created_at, false AS escalated_in_iefms FROM requests r`),
      )
    ).map((r) => [r.notes_unid, r]),
  );
  const wrong: Record<string, string[]> = {};
  const bad = (field: string, unid: string) => (wrong[field] ||= []).push(unid);
  for (const s of requests) {
    const t = rows.get(s.unid);
    if (!t) continue;
    const raw = (n: string) => s.raw.get(n)?.value;
    const subject = raw('Subject');
    if (subject ? t.subject !== subject : !t.subject.startsWith('(no subject')) bad('subject', s.unid);
    const no = raw('RequestNo');
    if (no ? t.request_no !== no : !t.request_no.startsWith('COMS-UNKNOWN-')) bad('request_no', s.unid);
    if ((t.request_type ?? undefined) !== (raw('RequestType') ?? raw('Category'))) bad('request_type', s.unid);
    if ((t.location ?? undefined) !== raw('Location')) bad('location', s.unid);
    const status = (raw('Status') ?? '').trim().toLowerCase().replace(/ /g, '_');
    if (t.status !== status && !(t.status === 'open' && logged.has(`UNKNOWN_STATUS:${s.unid}`))) bad('status', s.unid);
    const priority = (raw('Priority') ?? '').trim().toLowerCase();
    if (t.priority ? !PRIORITY_BACK[t.priority]?.includes(priority) : Object.values(PRIORITY_BACK).some((v) => v.includes(priority))) bad('priority', s.unid);
    const typed = raw('TargetDate');
    if (t.td ? !typed || asTyped(t.td) !== typedNormalised(typed) : typed && !logged.has(`BAD_TYPED_DATE:${s.unid}`)) bad('target_date', s.unid);
    if (t.restricted !== s.readers.length > 0) bad('restricted', s.unid);
    if (asNotesDateTime(t.created_at, s.created) !== s.created.slice(0, 15)) bad('created_at', s.unid);
    if (raw('Escalated') === '1' ? !t.escalated : t.escalated && !t.escalated_in_iefms) bad('escalated', s.unid);
  }
  const wrongCount = Object.values(wrong).reduce((n, v) => n + v.length, 0);
  check(
    wrongCount === 0,
    'Field round trips',
    wrongCount
      ? Object.entries(wrong).map(([f, u]) => `${f}: ${u.length} (e.g. ${u[0]})`).join('; ')
      : `${requests.length} requests x 10 fields match the Notes values (converted back, not re-converted)`,
  );

  // ---------- 4. Attachments ----------
  const att = await q(`SELECT r.notes_unid, a.file_name, a.blob_path, a.sha256, a.size_bytes FROM attachments a JOIN requests r ON r.id = a.request_id WHERE r.deleted_at IS NULL`);
  const key = (f: { name: string; size: number; sha: string }) => `${f.name}|${f.size}|${f.sha}`;
  const expected = liveRequests.flatMap((d) => d.files.map((f) => `${d.unid}|${key(f)}`)).sort();
  const actual = att.map((a) => `${a.notes_unid}|${key({ name: a.file_name, size: a.size_bytes, sha: a.sha256 })}`).sort();
  const sameFiles = expected.length === actual.length && expected.every((e, i) => e === actual[i]);
  const bytes = att.reduce((n, a) => n + a.size_bytes, 0);
  check(sameFiles, 'Attachments match the source', `source ${expected.length} files, target ${actual.length} (${bytes} B); name, size and SHA-256 compared per file`);
  let badBlobs = 0;
  for (const a of att) {
    const buf = await blobs.getBlockBlobClient(a.blob_path).downloadToBuffer().catch(() => null);
    if (!buf || buf.length !== a.size_bytes || sha256(buf) !== a.sha256) badBlobs++;
  }
  check(badBlobs === 0, 'Blob Storage returns the same bytes', `${att.length - badBlobs} of ${att.length} blobs downloaded and hashed`);

  // ---------- 5. Security ----------
  // ACL levels, computed here from the source ACL with the Notes rules: own entry > highest group > -Default-.
  const LEVELS: Record<string, number> = { 'No Access': 0, Depositor: 1, Reader: 2, Author: 3, Editor: 4, Designer: 5, Manager: 6 };
  const groupsOf = (cn: string) => Object.entries<string[]>(directory.groups).filter(([, m]) => m.includes(cn)).map(([g]) => g);
  const expectedLevel = (notesName: string) => {
    const own = acl.entries.find((e: { type: string; name: string }) => e.type === 'person' && e.name === notesName);
    if (own) return LEVELS[own.level];
    const cn = notesName.match(/^CN=([^/]+)/)![1];
    const viaGroups = acl.entries.filter((e: { type: string; name: string }) => e.type === 'group' && groupsOf(cn).includes(e.name)).map((e: { level: string }) => LEVELS[e.level]);
    if (viaGroups.length) return Math.max(...viaGroups);
    return LEVELS[acl.entries.find((e: { type: string }) => e.type === 'default').level];
  };
  const users = await q('SELECT id, notes_name, display_name, acl_level(id) AS level FROM users');
  const levelErrors = users.filter((u) => u.level !== expectedLevel(u.notes_name)).map((u) => `${u.display_name} ${u.level}/${expectedLevel(u.notes_name)}`);
  check(levelErrors.length === 0, 'ACL levels follow the Notes rules', levelErrors.length ? levelErrors.join(', ') : `${users.length} users, own entry > highest group > -Default- (e.g. Meera Joshi: OpsTeam is Editor, her own entry Reader wins)`);

  const sourceRestricted = liveRequests.filter((d) => d.readers.length > 0);
  const [{ n: tRestricted }] = await q('SELECT count(*)::int n FROM requests WHERE restricted AND deleted_at IS NULL');
  check(sourceRestricted.length === tRestricted, 'Readers-field documents still restricted', `source ${sourceRestricted.length}, target ${tRestricted} (empty Readers fields restrict nothing)`);

  // Every Readers and Authors name of the source is a row in document_access, and nothing else is.
  const idByName = new Map(users.map((u) => [u.notes_name, u.id]));
  const principal = (n: string) => (/^\[.+\]$/.test(n) ? `role:${n.slice(1, -1)}` : /^CN=/i.test(n) ? `user:${idByName.get(n) ?? 'unknown'}` : `group:${n}`);
  const access = await q(`SELECT r.notes_unid, a.principal_type || ':' || a.principal || ':' || a.access AS k FROM document_access a JOIN requests r ON r.id = a.request_id`);
  const accessBy = new Map<string, string[]>();
  for (const a of access) accessBy.set(a.notes_unid, [...(accessBy.get(a.notes_unid) || []), a.k]);
  const accessErrors = requests.filter((d) => {
    const want = [...d.readers.map((n) => `${principal(n)}:read`), ...d.authors.map((n) => `${principal(n)}:edit`)].sort();
    return want.join() !== (accessBy.get(d.unid) || []).sort().join();
  });
  check(accessErrors.length === 0, 'Readers and Authors entries match the source', accessErrors.length ? `${accessErrors.length} requests differ, e.g. ${accessErrors[0].unid}` : `${access.length} entries on ${requests.length} requests`);

  const canRead = async (userId: string, unid: string) =>
    ((await q('SELECT can_read($1, r.id) AS ok FROM requests r WHERE r.notes_unid = $2', [userId, unid]))[0]?.ok ?? false) as boolean;

  // Positive test: everyone named in a Readers field can open the document (if their ACL level lets them read at all).
  const notReadable = [];
  for (const d of sourceRestricted) {
    for (const n of d.readers.filter((x) => /^CN=/i.test(x))) {
      const u = users.find((x) => x.notes_name === n);
      if (!u || u.level < 2) continue;
      if (!(await canRead(u.id, d.unid))) notReadable.push(`${u.display_name} on ${d.unid}`);
    }
  }
  check(notReadable.length === 0, 'Named readers can read', notReadable.length ? `${notReadable.length} refused, e.g. ${notReadable[0]}` : `every person named in a Readers field can open the document`);

  // Negative test, decided from the SOURCE: Fatima Khan (HR) must not read a restricted document unless its Readers or
  // Authors fields name her, one of her groups or one of her roles.
  const fatima = users.find((u) => u.display_name === 'Fatima Khan');
  const rolesOf = (notesName: string) =>
    acl.entries.filter((e: { name: string }) => e.name === notesName || groupsOf('Fatima Khan').includes(e.name)).flatMap((e: { roles: string[] }) => e.roles);
  const grantsFatima = new Set([fatima.notes_name, ...groupsOf('Fatima Khan'), ...rolesOf(fatima.notes_name)]);
  const notHers = sourceRestricted.filter((d) => ![...d.readers, ...d.authors].some((n) => grantsFatima.has(n)));
  const leaks = [];
  for (const d of notHers) if (await canRead(fatima.id, d.unid)) leaks.push(d.unid);
  check(leaks.length === 0, 'Outsider cannot read restricted documents', leaks.length ? `${leaks.length} leaks, e.g. ${leaks[0]}` : `Fatima Khan (HR) is refused all ${notHers.length} restricted documents that do not name her`);

  const admins = acl.entries.filter((e: { roles: string[] }) => e.roles.includes('[Admin]')).map((e: { name: string }) => e.name);
  for (const a of admins) {
    const u = users.find((x) => x.notes_name === a);
    const [{ n }] = await q(`SELECT count(*)::int n FROM requests r WHERE r.restricted AND r.deleted_at IS NULL AND can_read($1, r.id)`, [u.id]);
    check(n === tRestricted, '[Admin] role reads every restricted document', `${u.display_name}: ${n} of ${tRestricted}`);
  }

  // ---------- 6. Doclinks ----------
  const [{ n: unresolved }] = await q(`SELECT count(*)::int n FROM requests WHERE body_html LIKE '%data-notes-unid=%href="#"%'`);
  check(unresolved === 0, 'Doclinks re-pointed', `${unresolved} requests still contain links to Notes`);

  // ---------- 7. Agent state ----------
  const escalatedInNotes = liveRequests.filter((d) => d.raw.get('Escalated')?.value === '1');
  const lost = escalatedInNotes.filter((d) => !rows.get(d.unid)?.escalated);
  check(lost.length === 0, 'Escalations carried over', `${escalatedInNotes.length - lost.length} of ${escalatedInNotes.length} requests escalated by the Notes agent are escalated in IEFMS (no second e-mail)`);

  const issues = await q('SELECT severity, code, count(*)::int n FROM migration_issues WHERE run_id = (SELECT max(id) FROM migration_runs) GROUP BY 1,2 ORDER BY 1,3 DESC');
  const report = [
    `# Validation report (${new Date().toISOString()})`,
    '',
    `Source: coms-full.dxl${deltaRan ? ' + coms-delta.dxl + deletions' : ''}, names.json, coms-acl.json. Target: PostgreSQL (iefms) + Blob container \`${config.container}\`.`,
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
  await db.query('INSERT INTO validation_runs (passed, failures, report) VALUES ($1, $2, $3)', [failures === 0, failures, report]);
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
