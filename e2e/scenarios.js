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
    assert.equal(found[0].officeLocation, person.office, `${person.email} location`);
    assert.equal(found[0].company, person.company, `${person.email} company`);
    assert.equal(found[0].jobTitle, person.title, `${person.email} job title`);
    const extras = Object.values(found[0].campos ?? {});
    assert.ok(extras.includes(person.mobile), `${person.email} mobile stays on the profile`);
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
  const office = CSV_COLUMNS.indexOf('office');
  const company = CSV_COLUMNS.indexOf('company');
  const extra = CSV_COLUMNS.indexOf('extra_fields');
  for (const person of PEOPLE) {
    const row = rows.find((r) => r[email] === person.email);
    assert.equal(row[office], person.office, `${person.email} location column`);
    assert.equal(row[company], person.company, `${person.email} company column`);
    assert.ok(row[extra].includes(person.mobile), `${person.email} extra phone`);
  }
}

/**
 * Field coverage on the REAL card layout (options.realCardLayout): every fixture person has
 * the e-mail and phone (the "Mobile" row) of their own card, the labelled extras, and nobody
 * carries the signed-in user's decoy address anywhere.
 */
export function assertFieldCoverage(graph, PEOPLE = DEFAULT_PEOPLE) {
  for (const person of PEOPLE) {
    const node = values(graph).find((p) => p.email === person.email);
    assert.ok(node, `${person.email} mapped with its e-mail`);
    assert.equal(node.phone, person.phone, `${person.email} phone`);
    assert.equal(node.phoneLabel, 'Mobile', `${person.email} phone type`);
    assert.equal(node.jobTitle, person.title, `${person.email} job title`);
    assert.equal(node.campos?.Company, 'Contoso', `${person.email} company`);
    assert.equal(node.campos?.['Current time'], '11:42 AM', `${person.email} local time`);
    const boss = PEOPLE.find((q) => q.email === person.manager);
    assert.equal(node.campos?.Manager, boss ? displayName(boss) : undefined, `${person.email} manager as shown`);
  }
  for (const node of values(graph)) {
    assert.ok(!JSON.stringify(node).includes(ME), `${node.displayName} carries the signed-in user's address`);
  }
}
