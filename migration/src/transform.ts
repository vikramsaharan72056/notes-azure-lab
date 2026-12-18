/**
 * TRANSFORM: pure functions that turn Notes values into clean IEFMS values.
 * No database or network here, so every rule can be unit-tested (see transform.test.ts).
 * Each function returns the value AND the issues it found; issues are stored, never silently dropped.
 */
import { NotesDoc, namesIn, val } from './dxl.js';

export type Severity = 'error' | 'warning' | 'info';
export interface Issue {
  severity: Severity;
  code: string;
  detail: string;
}

/** DXL "20140312T101500,00+0530" (or "+05") -> ISO 8601 UTC. */
export function notesDateToIso(dxl: string): string {
  const m = dxl.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:,(\d{2}))?([+-])(\d{2})(\d{2})?$/);
  if (!m) throw new Error(`Unrecognised Notes date-time: ${dxl}`);
  const [, y, mo, d, h, mi, s, cs, sign, oh, om] = m;
  const local = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s, Number(cs || 0) * 10);
  const offsetMin = (Number(oh) * 60 + Number(om || 0)) * (sign === '+' ? 1 : -1);
  return new Date(local - offsetMin * 60000).toISOString();
}

/** A date typed by users as text. COMS users are in India, so dd/mm/yyyy (NOT the US mm/dd/yyyy). */
export function typedDate(text: string | undefined): { value: string | null; issue?: Issue } {
  if (!text) return { value: null };
  const m = text.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return { value: null, issue: { severity: 'warning', code: 'BAD_TYPED_DATE', detail: `TargetDate "${text}" is not dd/mm/yyyy` } };
  const [, d, mo, y] = m.map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return { value: null, issue: { severity: 'warning', code: 'BAD_TYPED_DATE', detail: `TargetDate "${text}" is not a real date` } };
  }
  return { value: dt.toISOString().slice(0, 10) };
}

/** "CN=Ravi Kumar/OU=Ops/O=Acme" -> "Ravi Kumar" (the common name). Groups and roles pass through. */
export const commonName = (notesName: string) => notesName.match(/^CN=([^/]+)/)?.[1] ?? notesName;

export type Principal = { type: 'user'; notesName: string } | { type: 'group'; name: string } | { type: 'role'; name: string };
/** A Readers/Authors entry is a person (CN=...), a role ([Admin]) or otherwise a group (OpsTeam). */
export function principalOf(entry: string): Principal {
  if (/^\[.+\]$/.test(entry)) return { type: 'role', name: entry.slice(1, -1) };
  if (/^CN=/i.test(entry)) return { type: 'user', notesName: entry };
  return { type: 'group', name: entry };
}

const STATUS: Record<string, string> = { open: 'open', 'in progress': 'in_progress', 'on hold': 'on_hold', closed: 'closed' };
export function normaliseStatus(raw: string | undefined): { value: string; issue?: Issue } {
  const key = (raw || '').trim().toLowerCase();
  if (STATUS[key]) return { value: STATUS[key] };
  // OnSaveSetStatus agent: an empty status meant "Open"
  return { value: 'open', issue: { severity: 'warning', code: 'UNKNOWN_STATUS', detail: `Status "${raw ?? ''}" mapped to open` } };
}

/** Before 2016 Priority was a number (1 high .. 3 low); afterwards text in any case. */
export function normalisePriority(item: { kind: string; values: string[] } | undefined): { value: string | null; issue?: Issue } {
  if (!item) return { value: null, issue: { severity: 'info', code: 'NO_PRIORITY', detail: 'Priority missing' } };
  const v = item.values[0].trim().toLowerCase();
  if (item.kind === 'number') {
    const byNumber: Record<string, string> = { '1': 'high', '2': 'medium', '3': 'low' };
    if (byNumber[v]) return { value: byNumber[v] };
  } else if (['high', 'medium', 'low'].includes(v)) return { value: v };
  return { value: null, issue: { severity: 'warning', code: 'BAD_PRIORITY', detail: `Priority "${item.values[0]}" not recognised` } };
}

/**
 * Rich text (DXL) -> HTML. Paragraphs, bold/italic runs, tables and doclinks.
 * Doclinks become <a data-notes-unid="..."> and are re-pointed at the new record IDs once everything is loaded.
 * Text inside DXL is already XML-escaped, which is also valid HTML escaping, so it is copied as is.
 */
export function richTextToHtml(richXml: string | undefined): string {
  if (!richXml) return '';
  return richXml
    .replace(/<pardef\b[^>]*\/>/g, '')
    .replace(/<par\b[^>]*>/g, '<p>')
    .replace(/<\/par>/g, '</p>')
    .replace(/<run>\s*<font style='bold'\/>([\s\S]*?)<\/run>/g, '<strong>$1</strong>')
    .replace(/<run>\s*<font style='italic'\/>([\s\S]*?)<\/run>/g, '<em>$1</em>')
    .replace(/<run>([\s\S]*?)<\/run>/g, '$1')
    .replace(/<tablerow>/g, '<tr>')
    .replace(/<\/tablerow>/g, '</tr>')
    .replace(/<tablecell>/g, '<td>')
    .replace(/<\/tablecell>/g, '</td>')
    .replace(/<table\b[^>]*>/g, '<table>')
    .replace(/<doclink document='([0-9A-F]{32})'[^>]*description='([^']*)'\/>/g, '<a data-notes-unid="$1" href="#">$2</a>')
    .replace(/<font\b[^>]*\/>/g, '');
}

export interface RequestRow {
  notes_unid: string;
  request_no: string;
  subject: string;
  request_type: string | null;
  priority: string | null;
  status: string;
  location: string | null;
  requester: string | null; // Notes name, resolved to a user id at load time
  assignees: string[];
  target_date: string | null;
  body_html: string;
  readers: Principal[];
  authors: Principal[];
  /** The EscalateOverdue agent's flag. Carried over so the new Function does not escalate the same request again. */
  escalated: boolean;
  escalated_at: string | null;
  created_at: string;
  modified_at: string;
}

export function toRequest(doc: NotesDoc): { row: RequestRow; issues: Issue[] } {
  const issues: Issue[] = [];
  const note = (i?: Issue) => i && issues.push(i);

  let subject = val(doc, 'Subject');
  if (!subject) {
    subject = '(no subject in COMS)';
    note({ severity: 'error', code: 'MISSING_SUBJECT', detail: 'Required field Subject is empty in the source' });
  }
  const type = val(doc, 'RequestType') ?? val(doc, 'Category') ?? null;
  if (!doc.items.has('RequestType') && doc.items.has('Category')) note({ severity: 'info', code: 'LEGACY_FIELD', detail: 'Category used (pre-2016 schema)' });
  const status = normaliseStatus(val(doc, 'Status'));
  note(status.issue);
  const priority = normalisePriority(doc.items.get('Priority'));
  note(priority.issue);
  const target = typedDate(val(doc, 'TargetDate'));
  note(target.issue);
  // All Readers items together (Notes combines them); a Readers item with no names restricts nothing.
  const readers = namesIn(doc, 'readers');
  const emptyReaders = [...doc.items.values()].filter((i) => i.readers && !i.values.some((v) => v.trim()));
  for (const i of emptyReaders) note({ severity: 'info', code: 'EMPTY_READERS_FIELD', detail: `${i.name} is empty: it does not restrict the document` });
  const escalated = val(doc, 'Escalated') === '1';
  const escalatedOn = val(doc, 'EscalatedOn');

  return {
    row: {
      notes_unid: doc.unid,
      request_no: val(doc, 'RequestNo') || `COMS-UNKNOWN-${doc.unid.slice(0, 8)}`,
      subject,
      request_type: type,
      priority: priority.value,
      status: status.value,
      location: val(doc, 'Location') ?? null,
      requester: val(doc, 'Requester') ?? null,
      assignees: doc.items.get('Assignees')?.values ?? [],
      target_date: target.value,
      body_html: richTextToHtml(doc.items.get('Body')?.richXml),
      readers: readers.map(principalOf),
      authors: namesIn(doc, 'authors').map(principalOf),
      escalated,
      escalated_at: escalated && escalatedOn ? notesDateToIso(escalatedOn) : null,
      created_at: notesDateToIso(doc.created),
      modified_at: notesDateToIso(doc.modified),
    },
    issues,
  };
}

/** Save/replication conflicts carry a $Conflict item; they are parked for a person to resolve. */
export const isConflict = (doc: NotesDoc) => doc.items.has('$Conflict');
/** Response documents point at their parent with $REF. */
export const parentOf = (doc: NotesDoc) => val(doc, '$REF');
