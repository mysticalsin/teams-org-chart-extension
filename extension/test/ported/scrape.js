// Copied from legacy/test/scrape.test.js, retargeted at extension/core. Only import paths changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { toGraph } from '../../core/identity.js';

// Fictional people (same cast as examples/sample-people.csv). Real names never
// go into a test: the repository is public inside the organization and a
// fixture is as much personal data as a spreadsheet.
//
// The "Surname, Name" format is what Teams uses in the org chart's aria-label.
const reading = {
  focus: { name: 'Nunes, Rafael', jobTitle: 'Engineering Manager' },
  // The "Gerentes" section comes from the top of the hierarchy downwards.
  managers: [
    { name: 'Braga, Helena' },
    { name: 'Duarte, Camila' },
  ],
  directReports: [
    { name: 'Tavares, Bruno', jobTitle: 'Engineer' },
    { name: 'Menezes, Larissa' },
  ],
  peers: [{ name: 'Pacheco, Diego' }],
};

const hasRelation = (relations, manager, report) =>
  relations.some((r) => r.managerKey === manager && r.reportKey === report);

test('the direct manager is the last one in the managers list', () => {
  const { relations } = toGraph(reading);
  assert.ok(hasRelation(relations, 'duarte, camila', 'nunes, rafael'));
  assert.ok(
    !hasRelation(relations, 'braga, helena', 'nunes, rafael'),
    "the manager's manager must not become the direct manager",
  );
});

test('the chain above the direct manager is linked', () => {
  const { relations } = toGraph(reading);
  assert.ok(hasRelation(relations, 'braga, helena', 'duarte, camila'));
});

test('direct reports hang from the person in focus', () => {
  const { relations } = toGraph(reading);
  assert.ok(hasRelation(relations, 'nunes, rafael', 'tavares, bruno'));
  assert.ok(hasRelation(relations, 'nunes, rafael', 'menezes, larissa'));
});

// "Pessoas trabalhando com X" is not hierarchy: Teams builds that list by chat
// proximity. They used to enter the graph with no manager, become roots of the
// org chart and show up in the CSV as if they were part of the structure.
test('peers do not enter the graph', () => {
  const { people, relations } = toGraph(reading);
  assert.ok(!people.has('pacheco, diego'), 'a peer is not a person in the org chart');
  assert.ok(!relations.some((r) => r.reportKey === 'pacheco, diego'));
  assert.ok(!relations.some((r) => r.managerKey === 'pacheco, diego'));
});

test('dropping the peers does not affect focus, managers and direct reports', () => {
  const { people } = toGraph(reading);
  assert.deepEqual(
    [...people.keys()].sort(),
    ['braga, helena', 'duarte, camila', 'menezes, larissa', 'nunes, rafael', 'tavares, bruno'],
  );
});

test('the key ignores accents and case, the displayed name is preserved', () => {
  const { people } = toGraph({ focus: { name: 'Assunção, José' }, managers: [], directReports: [], peers: [] });
  const person = people.get('assuncao, jose');
  assert.ok(person, 'the key should be normalized');
  assert.equal(person.displayName, 'Assunção, José');
});

test("the direct report's job title is preserved when it exists", () => {
  const { people } = toGraph(reading);
  assert.equal(people.get('tavares, bruno').jobTitle, 'Engineer');
  assert.equal(people.get('menezes, larissa').jobTitle, undefined);
});

test('a panel with nobody in focus does not produce a loose relation', () => {
  const { people, relations } = toGraph({ managers: [{ name: 'A, B' }], directReports: [{ name: 'C, D' }], peers: [] });
  assert.equal(relations.length, 0);
  assert.equal(people.size, 2);
});

test('an empty reading does not break', () => {
  const { people, relations } = toGraph({});
  assert.equal(people.size, 0);
  assert.equal(relations.length, 0);
});

/* --- whose e-mail is this, and whose card is this ---
   The bug that motivated these tests: a real crawl came out with the e-mail of
   whoever ran it filling the "manager" column of dozens of CSV rows. Two doors
   were open: a single e-mail on screen was accepted without checking, and
   nobody verified that the open card was really the requested person's. */
import { pickEmail, isSamePerson } from '../../core/scrape.js';

test('a single e-mail on screen is not accepted just for being the only one', () => {
  // The real case: Teams leaves the logged-in user's address on the page.
  assert.equal(pickEmail('Nunes, Rafael', ['helena.braga@example.com']), undefined);
});

test('a single e-mail that matches the name is accepted', () => {
  assert.equal(pickEmail('Nunes, Rafael', ['rafael.nunes@example.com']), 'rafael.nunes@example.com');
});

test('among several e-mails, the one that best matches the name wins', () => {
  const chosen = pickEmail('Nunes, Rafael', [
    'helena.braga@example.com',
    'rafael.nunes@example.com',
    'rafael@example.com',
  ]);
  assert.equal(chosen, 'rafael.nunes@example.com');
});

test('a suffix in parentheses does not get in the way of the match', () => {
  assert.equal(
    pickEmail('Nunes, Rafael (Externo)', ['rafael.nunes@example.com']),
    'rafael.nunes@example.com',
  );
});

test('the same person written in both orders is recognized', () => {
  assert.ok(isSamePerson('Nunes, Rafael', 'Rafael Nunes'));
  assert.ok(isSamePerson('NUNES Rafael (External)', 'Rafael Nunes'));
  assert.ok(isSamePerson('Assunção, José', 'Jose Assuncao'));
});

// The case that forces the rule to be strict: two real people whose name only
// differs by the middle name. Accepting it would stick one's contact on the other.
test('an extra middle name means a different person', () => {
  assert.ok(!isSamePerson('Costa, Pablo', 'Costa, Antonio Pablo'));
  assert.ok(!isSamePerson('Nunes, Rafael', 'Braga, Helena'));
});

test('with no readable name on the card, there is nothing to judge', () => {
  assert.ok(isSamePerson('Nunes, Rafael', ''));
  assert.ok(isSamePerson('Nunes, Rafael', undefined));
});
