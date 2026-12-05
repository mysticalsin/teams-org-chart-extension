import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  maskUrl, maskSegment, shapeOf, inspectBody, redactLabel, ariaPattern, nameWordsOf, undouble,
  scrubDeep, assertClean, hash,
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
