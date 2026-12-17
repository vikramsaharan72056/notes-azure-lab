// Unit tests for the transform rules. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalisePriority, normaliseStatus, notesDateToIso, principalOf, richTextToHtml, typedDate } from './transform.js';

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
