// Unit tests for the transform rules. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalisePriority, normaliseStatus, notesDateToIso, principalOf, richTextToHtml, toRequest, typedDate } from './transform.js';
import type { NotesDoc, NotesItem } from './dxl.js';

/** A Request document with the given items (only what a test needs). */
const requestDoc = (...items: NotesItem[]): NotesDoc => ({
  unid: 'ABCDEF0123456789ABCDEF0123456789',
  form: 'Request',
  created: '20190102T090000,00+0530',
  modified: '20190102T090000,00+0530',
  items: new Map([{ name: 'Subject', kind: 'text', values: ['AC not cooling'] } as NotesItem, ...items].map((i) => [i.name, i])),
  files: [],
});

test('several Readers fields are combined, as Notes does', () => {
  const { row } = toRequest(
    requestDoc(
      { name: 'DocReaders', kind: 'textlist', values: ['CN=Ravi Kumar/OU=Ops/O=Acme', 'OpsTeam'], readers: true },
      { name: 'FinanceReaders', kind: 'textlist', values: ['CN=Suresh Iyer/OU=Finance/O=Acme', 'OpsTeam'], readers: true },
    ),
  );
  assert.deepEqual(row.readers.map((p) => (p.type === 'user' ? p.notesName : p.name)).sort(), ['CN=Ravi Kumar/OU=Ops/O=Acme', 'CN=Suresh Iyer/OU=Finance/O=Acme', 'OpsTeam']);
});

test('an empty Readers field restricts nothing (and is reported)', () => {
  const { row, issues } = toRequest(requestDoc({ name: 'DocReaders', kind: 'text', values: [''], readers: true }));
  assert.equal(row.readers.length, 0);
  assert.ok(issues.some((i) => i.code === 'EMPTY_READERS_FIELD'));
});

test("the agent's Escalated flag is carried over, so the Function will not escalate again", () => {
  const { row } = toRequest(
    requestDoc({ name: 'Escalated', kind: 'text', values: ['1'] }, { name: 'EscalatedOn', kind: 'datetime', values: ['20190110T060000,00+0530'] }),
  );
  assert.equal(row.escalated, true);
  assert.equal(row.escalated_at, '2019-01-10T00:30:00.000Z');
  assert.equal(toRequest(requestDoc()).row.escalated, false);
});

test('Notes date-time with +0530 becomes UTC', () => {
  assert.equal(notesDateToIso('20140312T101500,00+0530'), '2014-03-12T04:45:00.000Z');
  assert.equal(notesDateToIso('20110707T093000,00-04'), '2011-07-07T13:30:00.000Z');
});

test('typed dates are dd/mm/yyyy, impossible dates are flagged', () => {
  assert.equal(typedDate('03/04/2019').value, '2019-04-03'); // 3 April, not 4 March
  assert.equal(typedDate('31/02/2019').issue?.code, 'BAD_TYPED_DATE');
  assert.equal(typedDate(undefined).value, null);
});

test('status in any case maps to one code', () => {
  for (const s of ['Open', 'OPEN', 'open']) assert.equal(normaliseStatus(s).value, 'open');
  assert.equal(normaliseStatus('In Progress').value, 'in_progress');
  assert.equal(normaliseStatus('Pending vendor').issue?.code, 'UNKNOWN_STATUS');
});

test('old numeric and new text priorities agree', () => {
  assert.equal(normalisePriority({ kind: 'number', values: ['1'] }).value, 'high');
  assert.equal(normalisePriority({ kind: 'text', values: ['high'] }).value, 'high');
  assert.equal(normalisePriority({ kind: 'text', values: ['Urgent'] }).issue?.code, 'BAD_PRIORITY');
});

test('Readers entries: person, group, role', () => {
  assert.deepEqual(principalOf('CN=Ravi Kumar/OU=Ops/O=Acme'), { type: 'user', notesName: 'CN=Ravi Kumar/OU=Ops/O=Acme' });
  assert.deepEqual(principalOf('OpsTeam'), { type: 'group', name: 'OpsTeam' });
  assert.deepEqual(principalOf('[Admin]'), { type: 'role', name: 'Admin' });
});

test('rich text to HTML keeps bold, tables and doclinks', () => {
  const html = richTextToHtml(
    "<pardef id='1'/><par def='1'><run><font style='bold'/>Issue:</run> AC &amp; lights.</par><table><tablerow><tablecell><par>Filter</par></tablecell></tablerow></table><par><doclink document='ABCDEF0123456789ABCDEF0123456789' database='X' description='Earlier request'/></par>",
  );
  assert.match(html, /<p><strong>Issue:<\/strong> AC &amp; lights.<\/p>/);
  assert.match(html, /<table><tr><td><p>Filter<\/p><\/td><\/tr><\/table>/);
  assert.match(html, /<a data-notes-unid="ABCDEF0123456789ABCDEF0123456789" href="#">Earlier request<\/a>/);
});
