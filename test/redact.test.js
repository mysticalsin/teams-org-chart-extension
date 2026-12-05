import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  maskUrl, maskSegment, shapeOf, inspectBody, redactLabel, ariaPattern, nameWordsOf, undouble,
  scrubDeep, assertClean, hash, declaredCount, classifyClickError,
} from '../scripts/lib/redact.js';

const GUID = '123e4567-e89b-12d3-a456-426614174000';

test('maskUrl masks guids, orgids, emails, long ids and drops the query', () => {
  const u = `https://x.teams.example.com/api/v1/users/8:orgid:${GUID}/p/${GUID}/jane.doe%40corp.com/${'a'.repeat(24)}1/org?x=jane@corp.com`;
  const m = maskUrl(u);
  assert.equal(m, 'x.teams.example.com/api/v1/users/«id»/p/«id»/«id»/«id»/org');
  assert.ok(!m.includes('?'));
});

test('maskSegment keeps ordinary words', () => {
  assert.equal(maskSegment('directReports'), 'directReports');
  assert.equal(maskSegment('v2'), 'v2');
});

test('shapeOf keeps keys and types, never values', () => {
  const body = { displayName: 'Jane Doe', n: 3, ok: true, nil: null, list: [{ a: 'x' }, { b: 1 }], [GUID]: { z: 'secret' } };
  const s = shapeOf(body);
  assert.equal(s.displayName, 'string');
  assert.equal(s.n, 'number');
  assert.equal(s.nil, 'null');
  assert.deepEqual(s.list, { $array: 2, $of: { a: 'string', b: 'number' } });
  assert.deepEqual(s['«id»'], { z: 'string' });
  const text = JSON.stringify(s);
  assert.ok(!text.includes('Jane') && !text.includes('secret') && !text.includes(GUID));
});

test('shapeOf stops at depth', () => {
  const deep = { a: { b: { c: { d: 1 } } } };
  assert.deepEqual(shapeOf(deep, 2), { a: { b: { $object: 1 } } });
});

test('inspectBody counts emails, persons and hierarchy key paths', () => {
  const body = {
    manager: { displayName: 'A', mail: 'a@b.com' },
    directReports: [{ displayName: 'B', userPrincipalName: 'b@b.com' }, { displayName: 'C' }],
    note: 'write to c@d.org or e@f.org',
  };
  const r = inspectBody(body);
  assert.equal(r.emails, 4);
  assert.equal(r.persons, 2);
  assert.deepEqual(r.hierarchyPaths.sort(), ['directReports', 'manager']);
});

test('redactLabel and ariaPattern mask names', () => {
  assert.equal(redactLabel('Select Jane Doe Smith'), 'Select «…» «…» «…»');
  const words = nameWordsOf(['Profile picture of Jane Doe', 'Ana-Maria']);
  assert.ok(words.includes('Jane') && words.includes('Ana-Maria'));
  assert.ok(!words.includes('picture'));
  assert.equal(ariaPattern('Jane Doe, manager', words), '«name» manager');
});

test('undouble halves doubled tab text', () => {
  assert.equal(undouble('ChatChat'), 'Chat');
  assert.equal(undouble('Notes'), 'Notes');
});

test('scrubDeep + assertClean remove and detect names, emails, guids', () => {
  const names = ['Jane Doe', 'Doe'];
  const dirty = { 'Jane Doe key': 'mail jane@corp.com id ' + GUID, list: ['hello DOE'] };
  const clean = scrubDeep(dirty, names);
  assert.doesNotThrow(() => assertClean(JSON.stringify(clean), names));
  assert.throws(() => assertClean(JSON.stringify(dirty), names), /privacy assertion/);
  assert.throws(() => assertClean('x jane@corp.com', []), /email/);
  assert.throws(() => assertClean(`x ${GUID}`, []), /GUID/);
});

test('hash is stable and hides the value', () => {
  assert.equal(hash('Jane'), hash('Jane'));
  assert.notEqual(hash('Jane'), hash('June'));
  assert.equal(hash(null), 'none');
  assert.ok(!hash('Jane').includes('Jane'));
});

/* --- card field map helpers (scripts/live-discover-fields.mjs) ------------------------------- */
import {
  classifyValue, fieldLabel, pathPattern, processEntries, diffTab, renderSummary, assertNoPhone, assertOutputsClean,
} from '../scripts/lib/redact.js';

test('classifyValue returns types, never values', () => {
  assert.equal(classifyValue('jane.doe@corp.com'), 'email');
  assert.equal(classifyValue('mailto:jane@corp.com'), 'email');
  assert.equal(classifyValue('tel:+5511999999999'), 'phone');
  assert.equal(classifyValue('+55 (11) 99999-9999'), 'phone');
  assert.equal(classifyValue('https://maps.example.com/x'), 'url');
  assert.equal(classifyValue('2020-03-15'), 'date');
  assert.equal(classifyValue('15 March 2020'), 'date');
  assert.equal(classifyValue('09:30'), 'time');
  assert.equal(classifyValue('Jane Doe'), 'name-like');
  assert.equal(classifyValue('Rua das Flores 12, floor three'), 'text(30 chars)');
  assert.equal(classifyValue(''), 'none');
  assert.equal(classifyValue('lead of Doe team', ['Doe']), 'name-like');
});

test('fieldLabel passes UI labels and masks names, long and value-shaped labels', () => {
  assert.equal(fieldLabel('Work phone:'), 'Work phone');
  assert.equal(fieldLabel('Business Phone'), 'Business Phone');
  assert.equal(fieldLabel('Jane Doe'), '«name-like»');
  assert.equal(fieldLabel('Contact Jane', ['Jane']), '«name-like»');
  assert.equal(fieldLabel('x'.repeat(41)), '«long»');
  assert.equal(fieldLabel('jane@corp.com'), '«masked»');
  assert.equal(fieldLabel('+55 11 99999 9999'), '«masked»');
});

test('pathPattern keeps tag, role and masked data-tid, at most 6 nodes', () => {
  const chain = Array.from({ length: 8 }, (_, i) => ({ t: 'DIV', r: i === 7 ? 'tabpanel' : null, d: i === 6 ? `8:orgid:${GUID}` : null }));
  const p = pathPattern(chain);
  assert.equal(p.split(' > ').length, 6);
  assert.ok(p.endsWith('div[tabpanel]') && p.includes('{«id»}') && !p.includes(GUID));
});

const RAW = [
  { source: 'link', label: 'Email Jane', value: '', href: 'mailto:jane.doe@corp.com', loc: 'href+text', path: [{ t: 'A' }], vis: null, where: 'dialog' },
  { source: 'dt/dd', label: 'Work phone', value: '+55 11 99999-9999', href: '', loc: 'text', path: [{ t: 'DD' }], vis: 'sr-only', where: 'pane' },
  { source: 'dt/dd', label: 'Work phone', value: '+55 11 99999-9999', href: '', loc: 'text', path: [{ t: 'DD' }], vis: 'sr-only', where: 'pane' },
  { source: 'button', label: 'Call Jane', value: '', href: '', loc: 'aria', path: [{ t: 'BUTTON' }], vis: null, where: 'dialog' },
  { source: 'row', label: 'Office', value: 'Montreal tower, floor 4', href: '', loc: 'text', path: [{ t: 'DIV' }], vis: null, where: 'dialog' },
];

test('processEntries dedupes, counts distinct values and leaks no value', () => {
  const r = processEntries(RAW, ['Jane']);
  assert.equal(r.entries.length, 4);
  assert.deepEqual(r.distinct, { email: 1, phone: 1 });
  assert.equal(r.actions.phone, 1);
  assert.equal(r.entries[0].scheme, 'mailto:');
  assert.equal(r.entries[0].label, '«name-like»');
  assert.equal(r.entries[1].visible, 'sr-only');
  assert.deepEqual(r.learnedNames, ['Jane']);
  const text = JSON.stringify({ ...r, learnedNames: undefined });
  assert.ok(!text.includes('jane.doe') && !text.includes('99999') && !text.includes('Montreal'));
  assert.doesNotThrow(() => assertOutputsClean({ r: text }, ['Jane'], 'seed.person@corp.com'));
});

test('diffTab and renderSummary say what the card shows versus what the reader found', () => {
  const p = processEntries(RAW, ['Jane']);
  const tab = { tab: 'Contact', entries: p.entries, card: p.distinct, actions: p.actions, reader: { emails: 0, phones: 0, fields: [{ label: 'Office', type: 'text(3 chars)' }] } };
  tab.diff = diffTab(tab);
  assert.ok(tab.diff.includes('card shows phone (text) in tab Contact; reader found 0 phones'));
  assert.ok(tab.diff.some((d) => d.startsWith('card shows email (mailto:)') && d.endsWith('reader found 0 emails')));
  assert.ok(tab.diff.some((d) => d.includes('labels on the card not in reader fields') && d.includes('Work phone')));
  const md = renderSummary({
    meta: { startedAt: '2026-12-05T00:00:00.000Z' },
    steps: [{ tag: 'open-card', ok: true }],
    people: [{ id: 'P1', role: 'seed', focusHash: 'abcd1234', tabs: [{ ...tab, selected: true, expanders: 1, scope: 'dialog', tids: ['contact-card'], reader: { ...tab.reader, scope: 'card' } }] }],
  });
  assert.ok(md.includes('## P1 (seed)') && md.includes('| Work phone | phone |'));
  assert.doesNotThrow(() => assertOutputsClean({ md }, ['Jane'], 'seed.person@corp.com'));
});

test('assertNoPhone and assertOutputsClean refuse dirty output', () => {
  assert.doesNotThrow(() => assertNoPhone('run 2026-12-05 hash 12345678 ms 345000'));
  assert.throws(() => assertNoPhone('call +55 11 99999-9999'), /phone/);
  assert.throws(() => assertOutputsClean({ a: 'x seed.person' }, [], 'seed.person@corp.com'), /name/);
  assert.throws(() => assertOutputsClean({ a: 'mail x@y.com' }, [], 'z@z.com'), /email/);
});

test('declaredCount reads the header count and classifyClickError names the failure class', () => {
  assert.equal(declaredCount('Direct reports (13)'), 13);
  assert.equal(declaredCount('Relat\u00f3rios diretos: 7'), 7);
  assert.equal(declaredCount('no count here', 'Reports (2)'), 2);
  assert.equal(declaredCount('Direct reports'), null);
  assert.equal(classifyClickError('Element is not attached to the DOM'), 'vanished');
  assert.equal(classifyClickError('<div> intercepts pointer events'), 'intercepted');
  assert.equal(classifyClickError('Timeout 3000ms exceeded.'), 'timeout');
  assert.equal(classifyClickError(''), 'none');
});
