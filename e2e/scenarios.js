/** Assertions shared by the DOM-mode and trusted-mode runs. */
import assert from 'node:assert/strict';
import { PEERS, PEOPLE as DEFAULT_PEOPLE, ME, SEED, displayName } from './teams-fixture/index.js';
import { CSV_COLUMNS, parseCsv } from './helpers.js';

const values = (graph) => Object.values(graph.people);
const byEmail = (graph, email) => values(graph).filter((p) => p.email === email);

export function assertWholeOrg(graph, PEOPLE = DEFAULT_PEOPLE) {
  // Every fixture person, found by e-mail, exactly once.
  for (const person of PEOPLE) {
    const found = byEmail(graph, person.email);
    assert.equal(found.length, 1, `${person.email} should be in the graph exactly once`);
    assert.equal(found[0].displayName, displayName(person));
    assert.equal(found[0].department, person.dept, `${person.email} department`);
    assert.equal(found[0].phone, person.phone, `${person.email} phone`);
    assert.equal(found[0].jobTitle, person.title, `${person.email} job title`);
  }
  assert.equal(values(graph).length, PEOPLE.length, 'no extra people (peers and the logged-in user stay out)');
  for (const other of [...PEERS, { email: ME }]) assert.equal(byEmail(graph, other.email).length, 0);
  assert.ok(!values(graph).some((p) => /Barros|Cardoso/.test(p.displayName)), 'Works with people stay out');

  // Manager links, resolved through keys to e-mails.
  for (const person of PEOPLE) {
    const node = byEmail(graph, person.email)[0];
    const manager = node.managerKey ? graph.people[node.managerKey] : undefined;
    assert.equal(manager?.email, person.manager ?? undefined, `${person.email} manager`);
    const reports = (node.directReports ?? []).map((k) => graph.people[k].email).sort();
    const expected = PEOPLE.filter((q) => q.manager === person.email).map((q) => q.email).sort();
    assert.deepEqual(reports, expected, `${person.email} direct reports`);
  }

  // The namesakes: two records, different e-mails, different managers, tagged.
  const aline = values(graph).filter((p) => p.displayName === 'Ferraz, Aline');
  assert.equal(aline.length, 2, 'two separate Ferraz, Aline records');
  assert.notEqual(aline[0].email, aline[1].email);
  assert.notEqual(aline[0].managerKey, aline[1].managerKey);
  for (const a of aline) assert.equal((a.homonimos ?? []).length, 1, 'tagged as namesake');
  assert.equal(graph.seed, SEED);
}

export function assertCsv(buffer, graph, PEOPLE = DEFAULT_PEOPLE) {
  assert.deepEqual([...buffer.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'CSV starts with a UTF-8 BOM');
  const rows = parseCsv(buffer).filter((r) => r.length > 1 || r[0] !== '');
  assert.deepEqual(rows[0], CSV_COLUMNS, 'header columns per the README CSV format');
  assert.equal(rows.length - 1, Object.keys(graph.people).length, 'one row per person');
  const email = CSV_COLUMNS.indexOf('email');
  assert.deepEqual(
    rows.slice(1).map((r) => r[email]).sort(),
    PEOPLE.map((p) => p.email).sort(),
  );
}
