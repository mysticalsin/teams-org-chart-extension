import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOrgGraph, capturedReportCounts, reconcileCaptures, syntheticOrg } from '../core/orgGraph.js';
import { toWorkbookBytes, WORKBOOK_COLUMNS } from '../core/xlsx.js';
import { toCheatSheet } from '../core/cheatsheet.js';
import { readZip } from '../../scripts/zip.js';

test('a 1,200 person fixture keeps every reporting link and leaves gaps empty', () => {
  const graph = syntheticOrg(1200);
  const org = buildOrgGraph(graph);
  assert.equal(org.stats.people, 1200);
  assert.equal(org.stats.cycles, 0);
  assert.equal(org.stats.hierarchyCompleteness, 1);
  assert.equal(org.issues.filter((issue) => issue.type === 'report_count_mismatch').length, 0);

  const counts = capturedReportCounts(org);
  for (const [id, person] of Object.entries(org.people)) {
    const expected = person.directReportIds.filter((child) => org.people[child]).length;
    assert.equal(counts[id], expected, id);
  }

  const root = org.people['p0@contoso.test'];
  assert.equal(root.businessPhone, null);
  assert.equal(root.office, null);
  assert.ok(root.missingFields.includes('phone'));
  assert.ok(root.missingFields.includes('location'));
  assert.equal(root.fullName, 'Person 0, Test');

  const child = org.people['p1@contoso.test'];
  assert.equal(child.managerId, 'p0@contoso.test');
  assert.equal(child.businessPhone, '+55 11 5550-0001');
  assert.equal(child.office, 'Recife');
  assert.equal(counts['p0@contoso.test'], 4);

  const again = buildOrgGraph(graph);
  assert.deepEqual(Object.keys(again.people).sort(), Object.keys(org.people).sort());
  assert.equal(again.people['p1@contoso.test'].id, child.id);
});

test('the same name with two e-mails stays two people; one e-mail is not stored twice', () => {
  const org = buildOrgGraph({
    people: {
      'ada.one@contoso.test': { key: 'ada.one@contoso.test', displayName: 'Tester, Ada', email: 'ada.one@contoso.test', directReports: [] },
      'ada.two@contoso.test': { key: 'ada.two@contoso.test', displayName: 'Tester, Ada', email: 'ada.two@contoso.test', directReports: [] },
      'copy@contoso.test': { key: 'copy@contoso.test', displayName: 'Tester, Ada', email: 'ada.one@contoso.test', phone: '+1 555', directReports: [] },
    },
  });
  assert.equal(Object.keys(org.people).length, 2);
  assert.ok(org.issues.some((issue) => issue.type === 'duplicate_email'));
  assert.equal(org.people['ada.one@contoso.test'].businessPhone, '+1 555');
});

test('a cycle is flagged and a missing phone is not invented', () => {
  const org = buildOrgGraph({
    people: {
      a: { key: 'a', displayName: 'A Test', managerKey: 'b', directReports: ['b'] },
      b: { key: 'b', displayName: 'B Test', managerKey: 'a', directReports: ['a'] },
    },
  });
  assert.ok(org.issues.some((issue) => issue.type === 'cycle'));
  assert.equal(org.people.a.businessPhone, null);
  assert.equal(org.people.a.office, null);
  assert.ok(org.evidence.some((row) => row.personId === 'a' && row.field === 'phone' && row.verificationStatus === 'missing' && row.value == null));
});

test('a second capture fills a blank and does not overwrite a different phone', () => {
  const first = { people: { 'a@contoso.test': { key: 'a@contoso.test', displayName: 'A Test', email: 'a@contoso.test', phone: '+1 111', directReports: [] } } };
  const second = { people: { 'other-key': { key: 'other-key', displayName: 'A Test', email: 'a@contoso.test', phone: '+1 222', officeLocation: 'Recife', directReports: [] } } };
  const merged = reconcileCaptures(first, second);
  assert.equal(merged.people['a@contoso.test'].phone, '+1 111');
  assert.equal(merged.people['a@contoso.test'].officeLocation, 'Recife');
  assert.equal(merged.people['other-key'], undefined);
  assert.ok(merged.issues.some((issue) => issue.type === 'conflict' && issue.field === 'businessPhone'));
});

test('the organigram and the workbook follow the same manager, and a missing phone stays blank', () => {
  const graph = {
    people: {
      a: {
        key: 'a', displayName: 'A Test', email: 'a@contoso.test', directReports: ['b'],
        jobTitle: 'Lead', department: 'Office', officeLocation: 'Sao Paulo', phone: '+1 111',
      },
      b: { key: 'b', displayName: 'B Test', email: 'b@contoso.test', managerKey: 'c', directReports: [], jobTitle: 'Engineer' },
      c: { key: 'c', displayName: 'C Test', email: 'c@contoso.test', directReports: ['b'], jobTitle: 'Lead', department: 'Office' },
    },
  };
  const html = toCheatSheet(graph, { title: 'Contoso' });
  const raw = html.slice(html.indexOf('id="org-data">') + 'id="org-data">'.length);
  const data = JSON.parse(raw.slice(0, raw.indexOf('</script>')));
  const byId = Object.fromEntries(data.people.map((person) => [person.id, person]));
  assert.deepEqual(byId.a.reports, []);
  assert.deepEqual(byId.c.reports, ['b']);
  assert.equal(byId.b.managerId, 'c');
  assert.equal(byId.b.phone, null);
  assert.equal(byId.b.location, null);
  const files = readZip(Buffer.from(toWorkbookBytes(graph)));
  const rel = files.find((file) => file.name === 'xl/worksheets/sheet2.xml').content.toString('utf8');
  assert.match(rel, /b@contoso\.test/);
  assert.match(rel, /c@contoso\.test/);
  const peopleSheet = files.find((file) => file.name === 'xl/worksheets/sheet1.xml').content.toString('utf8');
  assert.match(peopleSheet, /B Test/);
  assert.doesNotMatch(peopleSheet, /undefined/);
});

test('excel export has people and relationships, with blank cells where data is missing', () => {
  const graph = syntheticOrg(50);
  const bytes = toWorkbookBytes(graph);
  const files = readZip(Buffer.from(bytes));
  const names = files.map((file) => file.name).sort();
  assert.ok(names.includes('xl/worksheets/sheet1.xml'));
  assert.ok(names.includes('xl/worksheets/sheet2.xml'));
  const people = files.find((file) => file.name === 'xl/worksheets/sheet1.xml').content.toString('utf8');
  const links = files.find((file) => file.name === 'xl/worksheets/sheet2.xml').content.toString('utf8');
  assert.match(people, /<t>name<\/t>/);
  for (const column of ['email', 'phone', 'location', 'job_title', 'department', 'manager_email']) {
    assert.ok(WORKBOOK_COLUMNS.people.includes(column), column);
    assert.match(people, new RegExp(`<t>${column}</t>`));
  }
  assert.match(people, /p1@contoso\.test/);
  assert.match(people, /\+55 11 5550-0001/);
  assert.doesNotMatch(people, /\+55 11 5550-0000/);
  assert.match(links, /direct_manager/);
  assert.match(links, /p1@contoso\.test/);
  assert.equal((links.match(/direct_manager/g) || []).length, 49);
});

test('cheat sheet html carries the organigram fields and no invented phone', () => {
  const graph = syntheticOrg(30);
  const html = toCheatSheet(graph, { title: 'Contoso' });
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /data-view="map"/);
  assert.match(html, /Contoso/);
  assert.match(html, /p29@contoso\.test/);
  assert.match(html, /Sao Paulo|Recife/);
  assert.doesNotMatch(html, /\+55 11 5550-0000/);
  assert.doesNotMatch(html, /l['’]or[eé]al/i);
  const again = toCheatSheet(graph, { title: 'Contoso' });
  assert.equal(again, html);
});

test('a later clock does not change the workbook or the organigram', () => {
  const graph = syntheticOrg(20);
  for (const person of Object.values(graph.people)) person.crawledAt = '2020-01-01T00:00:00.000Z';
  const html = toCheatSheet(graph, { title: 'Contoso' });
  const workbook = Buffer.from(toWorkbookBytes(graph)).toString('base64');
  for (const person of Object.values(graph.people)) person.crawledAt = '2030-06-01T15:04:05.000Z';
  assert.equal(toCheatSheet(graph, { title: 'Contoso' }), html);
  assert.equal(Buffer.from(toWorkbookBytes(graph)).toString('base64'), workbook);
  assert.doesNotMatch(html, /2020-01-01|2030-06-01/);
  assert.doesNotMatch(Buffer.from(workbook, 'base64').toString('utf8'), /2020-01-01|2030-06-01/);
});
