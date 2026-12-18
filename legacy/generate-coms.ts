/**
 * Generates the LEGACY side of the lab: a DXL export of "COMS", a made-up Lotus Notes application
 * (Complaint & Operations Management System) used by facility teams since 2012.
 *
 * DXL is Domino's XML format. In a real project you get it with the DXL Exporter (Designer, the
 * `DXLExporter` class in LotusScript/Java, or a tool). The file this script writes has the same shape:
 *   <database> -> <document form="..."> -> <noteinfo unid="..."> + <item name="..."> values.
 *
 * It deliberately contains the problems real Notes data has, so the migration has something to solve:
 *   1. Schema drift: old documents use field "Category" and a numeric Priority; newer ones use
 *      "RequestType" and a text Priority ("High"). Status is written in mixed case.
 *   2. Multi-value fields (textlist): Assignees holds several Notes names.
 *   3. Notes names in canonical form: "CN=Ravi Kumar/OU=Ops/O=Acme" (must be mapped to real users/emails).
 *   4. Rich text: paragraphs, bold runs, tables and DOCLINKS (links to other documents by UNID).
 *   5. Attachments ($FILE items, base64) incl. a duplicate name and an empty file.
 *   6. Document-level security: Readers and Authors fields with users, groups and [Roles].
 *   7. Response hierarchy: Comment and Approval documents point to their parent with $REF.
 *   8. Notes date-times like 20140312T101500,00+0530 and a free-text date field typed by users (dd/mm/yyyy).
 *   9. Replication/save conflicts ($Conflict) and a few corrupt documents (missing Subject).
 *  10. State written by an agent (Escalated / EscalatedOn from EscalateOverdue) that the new system must respect.
 *  11. A second Readers field on some documents, and an EMPTY Readers field on others (it restricts nothing).
 *  12. The database ACL as its own export (coms-acl.json), including a person whose own entry is lower than
 *      their group's: in Notes the person's entry wins.
 *
 * It also writes a DELTA export (documents changed/added after the full export, plus deletions), which is
 * how you practise the cut-over: full load first, then a final delta while Notes is read-only.
 *
 * Run: npm run legacy:generate
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'export');
mkdirSync(out, { recursive: true });

// ---------- deterministic random (same data every run) ----------
let seed = 20261217;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = <T>(a: T[]): T => a[Math.floor(rnd() * a.length)];
const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
const unid = () => Array.from({ length: 32 }, () => '0123456789ABCDEF'[Math.floor(rnd() * 16)]).join('');
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&apos;');

// ---------- the Notes directory (names.nsf) ----------
export const people = [
  { cn: 'Ravi Kumar', ou: 'Ops', email: 'ravi.kumar@acme.example' },
  { cn: 'Anita Shah', ou: 'Ops', email: 'anita.shah@acme.example' },
  { cn: 'Mohit Verma', ou: 'Facilities', email: 'mohit.verma@acme.example' },
  { cn: 'Priya Nair', ou: 'Facilities', email: 'priya.nair@acme.example' },
  { cn: 'John DSouza', ou: 'IT', email: 'john.dsouza@acme.example' },
  { cn: 'Fatima Khan', ou: 'HR', email: 'fatima.khan@acme.example' },
  { cn: 'Suresh Iyer', ou: 'Finance', email: 'suresh.iyer@acme.example' },
  { cn: 'Meera Joshi', ou: 'Ops', email: 'meera.joshi@acme.example' },
  { cn: 'Old Admin', ou: 'IT', email: '' }, // left the company: no mailbox any more
];
const canon = (p: (typeof people)[number]) => `CN=${p.cn}/OU=${p.ou}/O=Acme`;
const groups = { OpsTeam: ['Ravi Kumar', 'Anita Shah', 'Meera Joshi'], FacilitiesTeam: ['Mohit Verma', 'Priya Nair'] };

// ---------- Notes date-time helpers ----------
const pad = (n: number, l = 2) => String(n).padStart(l, '0');
/** DXL datetime in IST, e.g. 20140312T101500,00+0530 */
const dxlDate = (d: Date) => {
  const ist = new Date(d.getTime() + 330 * 60000);
  return `${ist.getUTCFullYear()}${pad(ist.getUTCMonth() + 1)}${pad(ist.getUTCDate())}T${pad(ist.getUTCHours())}${pad(ist.getUTCMinutes())}${pad(ist.getUTCSeconds())},00+0530`;
};
const typedDate = (d: Date) => `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`; // dd/mm/yyyy, typed by users

// ---------- item writers ----------
const text = (name: string, v: string) => `<item name='${name}'><text>${esc(v)}</text></item>`;
const num = (name: string, v: number) => `<item name='${name}'><number>${v}</number></item>`;
const date = (name: string, d: Date) => `<item name='${name}'><datetime>${dxlDate(d)}</datetime></item>`;
const textlist = (name: string, vs: string[], flags = '') => `<item name='${name}'${flags}><textlist>${vs.map((v) => `<text>${esc(v)}</text>`).join('')}</textlist></item>`;
const file = (fname: string, bytes: Buffer) =>
  `<item name='$FILE'><object><file hosttype='msdos' compression='none' name='${esc(fname)}' size='${bytes.length}'><filedata>${bytes.toString('base64')}</filedata></file></object></item>`;

interface Doc {
  unid: string;
  form: 'Request' | 'Comment' | 'Approval';
  created: Date;
  modified: Date;
  xml: string;
}

const locations = ['Tower A - Floor 3', 'Tower B - Lobby', 'Warehouse 2', 'Cafeteria', 'Server Room', 'Parking P1', 'Tower A - Floor 7'];
const types = ['Electrical', 'Plumbing', 'HVAC', 'Housekeeping', 'IT Hardware', 'Security'];
const subjects = ['AC not cooling', 'Water leakage near pantry', 'Flickering lights', 'Broken chair', 'Door access card not working', 'Projector not starting', 'Washroom cleaning', 'UPS beeping', 'CCTV camera offline', 'Lift making noise'];
const statusVariants = ['Open', 'OPEN', 'open', 'In Progress', 'Closed', 'CLOSED', 'closed', 'On Hold'];

function richBody(subject: string, link?: { unid: string; title: string }) {
  const rows = int(0, 1)
    ? `<table><tablerow><tablecell><par><run><font style='bold'/>Item</run></par></tablecell><tablecell><par><run><font style='bold'/>Qty</run></par></tablecell></tablerow><tablerow><tablecell><par>Filter</par></tablecell><tablecell><par>${int(1, 4)}</par></tablecell></tablerow></table>`
    : '';
  const dl = link ? `<par>See also: <doclink document='${link.unid}' database='C1257F2A0036B1E4' description='${esc(link.title)}'/></par>` : '';
  return `<item name='Body'><richtext><pardef id='1'/><par def='1'><run><font style='bold'/>Issue:</run> ${esc(subject)}.</par><par def='1'>Reported by the floor team. Please attend at the earliest &amp; update this request.</par>${rows}${dl}</richtext></item>`;
}

// Every date is clamped to the export date: a document cannot change after it was exported.
function makeDocs(count: number, start: Date, end: Date, exported: Date) {
  const docs: Doc[] = [];
  const upTo = (t: number) => new Date(Math.min(t, exported.getTime()));
  const span = end.getTime() - start.getTime();
  for (let i = 0; i < count; i++) {
    const created = new Date(start.getTime() + rnd() * span);
    const modified = upTo(created.getTime() + int(0, 60) * 86400000);
    const id = unid();
    const requester = pick(people.slice(0, 8));
    const assignees = Array.from(new Set([pick(people), pick(people)])).map(canon);
    const old = created.getUTCFullYear() < 2016; // schema drift
    const subject = `${pick(subjects)} - ${pick(locations)}`;
    const items: string[] = [];
    if (i % 97 !== 13) items.push(text('Subject', subject)); // a few corrupt docs without Subject
    items.push(text('RequestNo', `COMS-${created.getUTCFullYear()}-${pad(i + 1, 5)}`));
    let high: boolean;
    if (old) {
      items.push(text('Category', pick(types)));
      const p = int(1, 3);
      items.push(num('Priority', p)); // 1 = high, 2 = medium, 3 = low
      high = p === 1;
    } else {
      items.push(text('RequestType', pick(types)));
      const p = pick(['High', 'Medium', 'Low', 'high']);
      items.push(text('Priority', p));
      high = p.toLowerCase() === 'high';
    }
    const status = pick(statusVariants);
    items.push(text('Status', status));
    if (rnd() > 0.1) items.push(text('Location', pick(locations)));
    items.push(text('Requester', canon(requester)));
    items.push(textlist('Assignees', assignees));
    items.push(text('TargetDate', typedDate(new Date(created.getTime() + int(2, 20) * 86400000))));
    // Security: readers = requester + team group + [Admin] role; authors = assignees + requester
    const team = pick(['OpsTeam', 'FacilitiesTeam']);
    const restricted = rnd() > 0.15;
    if (restricted) items.push(textlist('DocReaders', [canon(requester), team, '[Admin]'], " readers='true'"));
    // A second Readers field on some documents (Finance sees cost-related requests); Notes combines all Readers
    // fields. On some open documents the same field exists but is EMPTY, which restricts nothing.
    if (restricted && i % 20 === 7) items.push(textlist('FinanceReaders', [canon(people[6])], " readers='true'"));
    if (!restricted && i % 4 === 1) items.push(`<item name='FinanceReaders' readers='true'><text/></item>`);
    items.push(textlist('DocAuthors', [...assignees, canon(requester)], " authors='true'"));
    // What the EscalateOverdue agent (daily, 06:00 IST = 00:30 UTC) already did: open High requests are flagged
    // on the first run more than 7 days after they were created, if that run happened before the export.
    const dueAt = new Date(created.getTime() + 7 * 86400000);
    const agentRun = new Date(Date.UTC(dueAt.getUTCFullYear(), dueAt.getUTCMonth(), dueAt.getUTCDate(), 0, 30));
    if (agentRun <= dueAt) agentRun.setUTCDate(agentRun.getUTCDate() + 1);
    if (high && status.toLowerCase() === 'open' && agentRun <= exported) {
      items.push(text('Escalated', '1'));
      items.push(date('EscalatedOn', agentRun));
    }
    const link = docs.length && rnd() > 0.7 ? docs[int(0, docs.length - 1)] : undefined;
    items.push(richBody(subject, link ? { unid: link.unid, title: 'Earlier request' } : undefined));
    if (rnd() > 0.6) {
      const content = Buffer.from(`Site photo notes for ${subject}\nTaken ${typedDate(created)}\n`.repeat(int(1, 40)));
      items.push(file(`site-notes-${i + 1}.txt`, content));
      if (rnd() > 0.85) items.push(file(`site-notes-${i + 1}.txt`, Buffer.from('second file, same name'))); // duplicate name
      if (rnd() > 0.95) items.push(file(`empty-${i + 1}.csv`, Buffer.alloc(0))); // empty file
    }
    docs.push({ unid: id, form: 'Request', created, modified, xml: items.join('') });

    // Response documents (children)
    for (let c = 0; c < int(0, 3); c++) {
      const cDate = upTo(created.getTime() + int(1, 30) * 3600000 * 24);
      docs.push({
        unid: unid(),
        form: 'Comment',
        created: cDate,
        modified: cDate,
        xml: [`<item name='$REF'><text>${id}</text></item>`, text('From', canon(pick(people))), `<item name='Body'><richtext><par>${esc(pick(['Technician visited.', 'Spare part ordered.', 'Issue resolved, please verify.', 'Vendor will come tomorrow.']))}</par></richtext></item>`].join(''),
      });
    }
    if (rnd() > 0.7) {
      const aDate = upTo(created.getTime() + int(1, 10) * 86400000);
      docs.push({
        unid: unid(),
        form: 'Approval',
        created: aDate,
        modified: aDate,
        xml: [`<item name='$REF'><text>${id}</text></item>`, text('Approver', canon(pick(people))), text('Decision', pick(['Approved', 'Rejected', 'approved'])), num('Cost', int(500, 50000))].join(''),
      });
    }
  }
  return docs;
}

function wrap(docs: Doc[], title: string) {
  const body = docs
    .map((d) => {
      return `<document form='${d.form}'><noteinfo noteid='${parseInt(d.unid.slice(0, 6), 16).toString(16)}' unid='${d.unid}' sequence='${int(1, 9)}'><created><datetime>${dxlDate(d.created)}</datetime></created><modified><datetime>${dxlDate(d.modified)}</datetime></modified></noteinfo>${d.xml}</document>`;
    })
    .join('\n');
  return `<?xml version='1.0' encoding='utf-8'?>\n<!DOCTYPE database SYSTEM 'xmlschemas/domino_12_0.dtd'>\n<database xmlns='http://www.lotus.com/dxl' version='12.0' replicaid='C1257F2A0036B1E4' path='apps\\coms.nsf' title='${esc(title)}'>\n${body}\n</database>\n`;
}

// ---------- FULL export ----------
const full = makeDocs(180, new Date(Date.UTC(2012, 0, 1)), new Date(Date.UTC(2026, 10, 30)), new Date(Date.UTC(2026, 11, 14)));
// Two save conflicts: a copy of a Request marked $Conflict, pointing at the original with $REF
for (const original of full.filter((d) => d.form === 'Request').slice(5, 7)) {
  full.push({ ...original, unid: unid(), xml: `<item name='$Conflict'><text></text></item><item name='$REF'><text>${original.unid}</text></item>` + original.xml });
}
writeFileSync(join(out, 'coms-full.dxl'), wrap(full, 'COMS - Complaint & Operations Management'));

// ---------- DELTA export (after the full one: changed, new and deleted documents) ----------
const changed = full.filter((d) => d.form === 'Request').slice(10, 22).map((d) => ({ ...d, modified: new Date(Date.UTC(2026, 11, 15)), xml: d.xml.replace(/<item name='Status'><text>[^<]*<\/text><\/item>/, "<item name='Status'><text>Closed</text></item>") }));
const added = makeDocs(8, new Date(Date.UTC(2026, 11, 1)), new Date(Date.UTC(2026, 11, 16)), new Date(Date.UTC(2026, 11, 16)));
writeFileSync(join(out, 'coms-delta.dxl'), wrap([...changed, ...added], 'COMS - delta export'));
const deleted = full.filter((d) => d.form === 'Request').slice(30, 33).map((d) => d.unid);
writeFileSync(join(out, 'coms-delta-deletions.json'), JSON.stringify({ deletedUnids: deleted, note: 'Deletion stubs: documents deleted in Notes since the full export' }, null, 2));

// ---------- the directory export (names.nsf) and groups ----------
writeFileSync(join(out, 'names.json'), JSON.stringify({ people: people.map((p) => ({ notesName: canon(p), email: p.email, ou: p.ou })), groups }, null, 2));

// ---------- the database ACL (File > Application > Access Control in the Notes client) ----------
// Meera Joshi is in OpsTeam (Editor) but has her own entry at Reader: in Notes the person's own entry wins.
const acl = {
  database: 'apps\\coms.nsf',
  entries: [
    { name: '-Default-', type: 'default', level: 'Author', roles: [] },
    { name: 'Anonymous', type: 'person', level: 'No Access', roles: [] },
    { name: 'LocalDomainServers', type: 'serverGroup', level: 'Manager', roles: [] },
    { name: 'OpsTeam', type: 'group', level: 'Editor', roles: [] },
    { name: 'FacilitiesTeam', type: 'group', level: 'Author', roles: [] },
    { name: 'CN=John DSouza/OU=IT/O=Acme', type: 'person', level: 'Manager', roles: ['[Admin]'] },
    { name: 'CN=Meera Joshi/OU=Ops/O=Acme', type: 'person', level: 'Reader', roles: [] },
  ],
};
writeFileSync(join(out, 'coms-acl.json'), JSON.stringify(acl, null, 2));

const counts = full.reduce<Record<string, number>>((m, d) => ((m[d.form] = (m[d.form] || 0) + 1), m), {});
const sha = createHash('sha256').update(wrap(full, 'x')).digest('hex').slice(0, 12);
console.log(`Full export: ${full.length} documents ${JSON.stringify(counts)} (incl. 2 conflicts) -> legacy/export/coms-full.dxl [${sha}]`);
console.log(`Delta export: ${changed.length} changed + ${added.length} new docs, ${deleted.length} deletions -> legacy/export/coms-delta.dxl`);
