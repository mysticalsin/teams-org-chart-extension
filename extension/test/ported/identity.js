// Copied from legacy/test/identity.test.js, retargeted at extension/core. Only import paths changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  keyOf,
  resolveIdentity,
  markNamesakes,
  reassignReport,
  toGraph,
} from '../../core/identity.js';

// Fictional names on purpose: no real colleague ever goes into a test.
const graph = (people = {}) => ({ people, homonimos: undefined });
const person = (extra = {}) => ({ directReports: [], ...extra });

test('the key ignores accents, case and repeated spaces', () => {
  assert.equal(keyOf('Assunção,  José'), 'assuncao, jose');
  assert.equal(keyOf('BRAGA, Helena'), keyOf('braga, helena'));
});

test('a new name gets the name key', () => {
  const g = graph();
  const r = resolveIdentity(g, { name: 'Braga, Helena', email: 'h@x.com' });
  assert.equal(r.key, 'braga, helena');
  assert.equal(r.collision, false);
});

test('same name and same e-mail is the same person', () => {
  const g = graph({ 'braga, helena': person({ email: 'h@x.com' }) });
  const r = resolveIdentity(g, { name: 'Braga, Helena', email: 'H@X.com' });
  assert.equal(r.key, 'braga, helena');
  assert.equal(r.collision, false);
});

// The bug that motivated this module: with no tie-breaker, the second person was
// dropped as a repeat and their team went to the first one's node.
test('same name and a different e-mail becomes two people', () => {
  const g = graph({ 'braga, helena': person({ email: 'helena.b@x.com' }) });
  const r = resolveIdentity(g, { name: 'Braga, Helena', email: 'helena.braga@x.com' });

  assert.equal(r.collision, true);
  assert.notEqual(r.key, 'braga, helena');
  assert.deepEqual(r.siblings, ['braga, helena']);
  // Whoever arrived first keeps the key: that is what keeps org.json from
  // piling up a copy of the same person on every crawl.
  assert.deepEqual(g.homonimos['braga, helena'], {
    'helena.b@x.com': 'braga, helena',
    'helena.braga@x.com': 'braga, helena#helena.braga@x.com',
  });
});

test('the key does not depend on the order in which people were found', () => {
  const first = graph({ 'braga, helena': person({ email: 'a@x.com' }) });
  resolveIdentity(first, { name: 'Braga, Helena', email: 'b@x.com' });

  // Next crawl: the registry came from org.json and the order flipped.
  const second = { people: {}, homonimos: first.homonimos };
  const b = resolveIdentity(second, { name: 'Braga, Helena', email: 'b@x.com' });
  const a = resolveIdentity(second, { name: 'Braga, Helena', email: 'a@x.com' });

  assert.equal(a.key, 'braga, helena');
  assert.equal(b.key, 'braga, helena#b@x.com');
  assert.equal(a.collision, false);
  assert.equal(b.collision, false);
});

test('a third person with the same name also gets a key of their own', () => {
  const g = graph({ 'braga, helena': person({ email: 'a@x.com' }) });
  resolveIdentity(g, { name: 'Braga, Helena', email: 'b@x.com' });
  const c = resolveIdentity(g, { name: 'Braga, Helena', email: 'c@x.com' });

  assert.equal(c.key, 'braga, helena#c@x.com');
  assert.equal(c.collision, true);
  assert.equal(c.siblings.length, 2);
});

test('an ambiguous name with no e-mail is declared uncertain, not guessed', () => {
  const g = graph({ 'braga, helena': person({ email: 'a@x.com' }) });
  resolveIdentity(g, { name: 'Braga, Helena', email: 'b@x.com' });

  const noEmail = resolveIdentity(g, { name: 'Braga, Helena', email: undefined });
  assert.equal(noEmail.ambiguous, true);
  assert.equal(noEmail.collision, false);
});

test('a common name with no e-mail does not become uncertain for nothing', () => {
  const r = resolveIdentity(graph(), { name: 'Duarte, Camila', email: undefined });
  assert.equal(r.ambiguous, false);
  assert.equal(r.key, 'duarte, camila');
});

test('marking namesakes points the two at each other', () => {
  const g = graph({ a: person(), b: person() });
  markNamesakes(g, 'a', ['b']);
  assert.deepEqual(g.people.a.homonimos, ['b']);
  assert.deepEqual(g.people.b.homonimos, ['a']);
});

test("the manager's edge moves to the right person", () => {
  const g = graph({
    boss: person({ directReports: ['braga, helena'] }),
    'braga, helena': person({ managerKey: 'boss' }),
    'braga, helena#b@x.com': person(),
  });

  reassignReport(g, {
    managerKey: 'boss',
    from: 'braga, helena',
    to: 'braga, helena#b@x.com',
    exclusive: true,
  });

  assert.deepEqual(g.people.boss.directReports, ['braga, helena#b@x.com']);
  assert.equal(g.people['braga, helena#b@x.com'].managerKey, 'boss');
  assert.equal(g.people['braga, helena'].managerKey, undefined);
});

// Two namesakes under the SAME manager: the old key belongs to the other entry
// in their list, so removing the edge would erase a real person.
test('with two namesakes in the same list, the old edge stays', () => {
  const g = graph({
    boss: person({ directReports: ['braga, helena'] }),
    'braga, helena': person({ managerKey: 'boss' }),
    'braga, helena#b@x.com': person(),
  });

  reassignReport(g, {
    managerKey: 'boss',
    from: 'braga, helena',
    to: 'braga, helena#b@x.com',
    exclusive: false,
  });

  assert.deepEqual(g.people.boss.directReports, ['braga, helena', 'braga, helena#b@x.com']);
  assert.equal(g.people['braga, helena'].managerKey, 'boss');
});

test("toGraph sends the direct reports to the focus's resolved key", () => {
  const reading = {
    focus: { name: 'Braga, Helena' },
    managers: [],
    directReports: [{ name: 'Duarte, Camila' }],
    peers: [],
  };

  const { people, relations } = toGraph(reading, { focusKey: 'braga, helena#b@x.com' });
  assert.ok(people.has('braga, helena#b@x.com'));
  assert.ok(!people.has('braga, helena'));
  assert.deepEqual(relations, [
    { managerKey: 'braga, helena#b@x.com', reportKey: 'duarte, camila' },
  ]);
});

test('without focusKey the old behavior still holds', () => {
  const { people } = toGraph({ focus: { name: 'Braga, Helena' } });
  assert.ok(people.has('braga, helena'));
});
