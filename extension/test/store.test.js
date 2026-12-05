import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createStore,
  bindStore,
  saveGraph as boundSaveGraph,
  flush as boundFlush,
  upsertPerson,
  applyRelation,
  isValidSlug,
  slugify,
  rotateBackups,
  MAX_BACKUPS,
  LOG_LINES,
} from '../core/store.js';
import { makeArea, graphWith } from './fakes.js';

const newStore = (initial, options) => {
  const area = makeArea(initial, options);
  return { area, store: createStore({ area }) };
};

/* --- graph persistence and the serial queue --- */

test('a missing graph loads as an empty one', async () => {
  const { store } = newStore();
  const graph = await store.loadGraph('acme');
  assert.deepEqual(graph.people, {});
});

test('saveGraph is synchronous for the caller: it queues, and flush() makes it land', async () => {
  const { store, area } = newStore();
  const returned = store.saveGraph('acme', graphWith(3));
  assert.ok(returned instanceof Promise);
  assert.equal(area.data.has('org:acme'), false, 'nothing is written before the queue runs');
  await store.flush();
  assert.equal(Object.keys(area.data.get('org:acme').people).length, 3);
  assert.ok(area.data.get('org:acme').generatedAt, 'generatedAt is stamped, like legacy');
});

test('saves to one key coalesce: one write in flight plus one pending, and the newest graph wins', async () => {
  // Without coalescing 50 saves queue 50 full-graph writes (O(n^2) bytes) and the
  // slow first one could even land after a later one.
  let sets = 0;
  const { store, area } = newStore({}, { delay: (n, op) => (op === 'set' ? (sets++ === 0 ? 30 : 1) : 0) });
  for (let i = 1; i <= 50; i += 1) store.saveGraph('acme', graphWith(i));
  await store.flush();
  assert.equal(Object.keys(area.data.get('org:acme').people).length, 50);
  assert.equal(area.calls.filter((c) => c.op === 'set').length, 2, 'one in flight, one pending');
});

test('flush() waits for the pending write behind the one in flight, and is idle afterwards', async () => {
  const { store, area } = newStore({}, { delay: (n, op) => (op === 'set' ? 20 : 0) });
  store.saveGraph('acme', graphWith(1));
  await new Promise((r) => setTimeout(r, 5)); // the first write is now in flight
  store.saveGraph('acme', graphWith(2));
  await store.flush();
  assert.equal(Object.keys(area.data.get('org:acme').people).length, 2);
  const before = area.calls.length;
  await store.flush();
  assert.equal(area.calls.length, before);
});

test('the graph is snapshotted when the write runs, so a mutated graph persists its latest state', async () => {
  const { store, area } = newStore({}, { delay: () => 5 });
  const graph = graphWith(1);
  store.saveGraph('acme', graph);
  graph.people.late = { displayName: 'Late', directReports: [] };
  await store.flush();
  assert.ok(area.data.get('org:acme').people.late);
});

test('a failing write does not block the writes behind it, and reports through onError', async () => {
  const errors = [];
  const area = makeArea();
  let first = true;
  const realSet = area.set;
  area.set = async (items) => {
    if (first) {
      first = false;
      throw new Error('quota');
    }
    return realSet(items);
  };
  const store = createStore({ area, onError: (e) => errors.push(e.message) });
  store.saveGraph('acme', graphWith(1));
  store.saveGraph('acme', graphWith(2));
  await store.flush();
  assert.deepEqual(errors, ['quota']);
  assert.equal(Object.keys(area.data.get('org:acme').people).length, 2);
});

test('the error handler can be replaced later (the router does it), and a failed write is retried by the next save', async () => {
  const area = makeArea();
  let failing = true;
  const realSet = area.set;
  area.set = async (items) => {
    if (failing) throw new Error('QUOTA_BYTES quota exceeded');
    return realSet(items);
  };
  const store = createStore({ area, onError: () => assert.fail('replaced handler must win') });
  const seen = [];
  store.setOnError((e) => seen.push(e.message));
  store.saveGraph('acme', graphWith(1));
  await store.flush();
  assert.deepEqual(seen, ['QUOTA_BYTES quota exceeded']);
  failing = false;
  store.saveGraph('acme', graphWith(2));
  await store.flush();
  assert.equal(Object.keys(area.data.get('org:acme').people).length, 2);
});

test('different keys do not wait for each other', async () => {
  const order = [];
  const area = makeArea({}, { delay: (n, op) => 0 });
  const realSet = area.set;
  area.set = async (items) => {
    const key = Object.keys(items)[0];
    if (key === 'org:slow') await new Promise((r) => setTimeout(r, 30));
    order.push(key);
    return realSet(items);
  };
  const store = createStore({ area });
  store.saveGraph('slow', graphWith(1));
  store.saveGraph('fast', graphWith(1));
  await store.flush();
  assert.deepEqual(order, ['org:fast', 'org:slow']);
});

test('a damaged stored value becomes an empty graph instead of a crash', async () => {
  const { store } = newStore({ 'org:acme': 'not a graph' });
  assert.deepEqual((await store.loadGraph('acme')).people, {});
});

test('the module-level saveGraph(graph) (what crawlDom calls) writes to the bound company', async () => {
  const { store, area } = newStore();
  bindStore(store, 'acme');
  boundSaveGraph(graphWith(2));
  await boundFlush();
  assert.equal(Object.keys(area.data.get('org:acme').people).length, 2);
});

test('upsertPerson keeps known fields and ignores empty ones; applyRelation links both ways', () => {
  const graph = { people: {} };
  upsertPerson(graph, { key: 'a', displayName: 'A', jobTitle: 'Boss' });
  upsertPerson(graph, { key: 'a', jobTitle: '', department: 'X' });
  upsertPerson(graph, { key: 'b', displayName: 'B' });
  applyRelation(graph, { managerKey: 'a', reportKey: 'b' });
  applyRelation(graph, { managerKey: 'a', reportKey: 'b' });
  assert.equal(graph.people.a.jobTitle, 'Boss');
  assert.equal(graph.people.a.department, 'X');
  assert.deepEqual(graph.people.a.directReports, ['b']);
  assert.equal(graph.people.b.managerKey, 'a');
});

/* --- backups: same rules as legacy store.js --- */

test('each backup is a new copy, not the same one overwritten', async () => {
  const { store } = newStore();
  store.saveGraph('acme', graphWith(5));
  const first = await store.backupGraph('acme');
  store.saveGraph('acme', graphWith(7));
  const second = await store.backupGraph('acme');
  assert.notEqual(first, second);
  assert.equal((await store.listBackups('acme')).length, 2);
});

test('there is nothing to copy when the graph does not exist yet', async () => {
  const { store } = newStore();
  assert.equal(await store.backupGraph('acme'), undefined);
});

test('two copies at the same instant do not become one', async () => {
  const { store } = newStore();
  store.saveGraph('acme', graphWith(4));
  const ids = [await store.backupGraph('acme'), await store.backupGraph('acme'), await store.backupGraph('acme')];
  assert.equal(new Set(ids).size, 3);
});

test('a backup includes saves queued just before it', async () => {
  const { store } = newStore({}, { delay: () => 3 });
  store.saveGraph('acme', graphWith(9));
  await store.backupGraph('acme');
  assert.equal((await store.listBackups('acme'))[0].people, 9);
});

test('resetting twice in a row does not take away the good copy', async () => {
  const { store } = newStore();
  store.saveGraph('acme', graphWith(23));
  await store.backupGraph('acme'); // first "start from scratch"
  store.saveGraph('acme', { people: {} });
  await store.backupGraph('acme'); // second, with the graph already empty
  const copies = await store.listBackups('acme');
  assert.equal(Math.max(...copies.map((c) => c.people)), 23);
});

test('the number of copies does not grow without limit', async () => {
  const { store } = newStore();
  for (let i = 1; i <= MAX_BACKUPS + 5; i += 1) {
    store.saveGraph('acme', graphWith(i));
    await store.backupGraph('acme');
  }
  assert.ok((await store.listBackups('acme')).length <= MAX_BACKUPS + 1);
});

test('the largest copy is never discarded by the rotation, however old it is', async () => {
  const { store } = newStore();
  store.saveGraph('acme', graphWith(58));
  await store.backupGraph('acme');
  for (let i = 0; i < MAX_BACKUPS + 4; i += 1) {
    store.saveGraph('acme', graphWith(0));
    await store.backupGraph('acme');
  }
  const copies = await store.listBackups('acme');
  assert.ok(copies.some((c) => c.people === 58), 'the copy with 58 people was rotated out');
  assert.equal(copies.length, MAX_BACKUPS + 1);
});

test('rotateBackups keeps the newest MAX_BACKUPS plus the largest; a tie keeps the newest', () => {
  const copy = (name, people) => ({ at: name, people });
  const newestFirst = Array.from({ length: 14 }, (_, i) => copy(`c${i}`, 5));
  assert.equal(rotateBackups(newestFirst).length, MAX_BACKUPS, 'all equal: the newest of them is already inside the window');
  newestFirst[12] = copy('big', 99);
  const kept = rotateBackups(newestFirst);
  assert.equal(kept.length, MAX_BACKUPS + 1);
  assert.ok(kept.some((c) => c.at === 'big'));
  assert.deepEqual(rotateBackups(newestFirst.slice(0, 3)), newestFirst.slice(0, 3));
});

/* --- companies: slug rules from legacy companies.js --- */

test('isValidSlug accepts what slugify makes and refuses everything else', () => {
  for (const ok of ['acme', 'acme-2', 'a1-b2-c3', slugify('Contoso Ltd.')]) assert.ok(isValidSlug(ok), ok);
  for (const bad of ['', '.', '..', 'Acme', 'acme/..', 'a b', '-a', 'a-', 'a--b', 'x'.repeat(49), null, undefined, 5]) {
    assert.ok(!isValidSlug(bad), String(bad));
  }
});

test('slugify strips accents and symbols, caps the length, and refuses a nameless name', () => {
  assert.equal(slugify('  Fábrica São João & Cia.  '), 'fabrica-sao-joao-cia');
  assert.equal(slugify('x'.repeat(100)).length, 40);
  assert.throws(() => slugify('...'), /at least one letter or digit/);
  assert.throws(() => slugify(''), /at least one letter or digit/);
});

test('createCompany stores {slug,name,createdAt}, and a repeated name gets -2, -3', async () => {
  const { store, area } = newStore();
  const a = await store.createCompany('Acme');
  const b = await store.createCompany('ACME');
  const c = await store.createCompany('acme!');
  assert.deepEqual([a.slug, b.slug, c.slug], ['acme', 'acme-2', 'acme-3']);
  assert.deepEqual(Object.keys(area.data.get('companies')[0]).sort(), ['createdAt', 'name', 'slug']);
  assert.equal(a.crawled, false);
  assert.equal(a.people, 0);
  assert.equal(a.hasLogo, false);
});

test('concurrent createCompany calls never claim the same slug', async () => {
  const { store } = newStore({}, { delay: () => 2 });
  const made = await Promise.all(Array.from({ length: 5 }, () => store.createCompany('Acme')));
  assert.equal(new Set(made.map((c) => c.slug)).size, 5);
});

test('listCompanies is alphabetical by display name', async () => {
  const { store } = newStore();
  for (const name of ['Zeta', 'alpha', 'Mid']) await store.createCompany(name);
  assert.deepEqual((await store.listCompanies()).map((c) => c.name), ['alpha', 'Mid', 'Zeta']);
});

test('rename changes only the label: the slug and the data keys stay', async () => {
  const { store, area } = newStore();
  await store.createCompany('Acme');
  store.saveGraph('acme', graphWith(2));
  const renamed = await store.renameCompany('acme', '  Acme Ltd.  ');
  assert.equal(renamed.slug, 'acme');
  assert.equal(renamed.name, 'Acme Ltd.');
  assert.ok(area.data.has('org:acme'));
  await assert.rejects(() => store.renameCompany('acme', '   '), /I need a name/);
  await assert.rejects(() => store.renameCompany('ghost', 'x'), /Unknown company/);
});

test('operations refuse an invalid slug before touching storage', async () => {
  const { store, area } = newStore();
  await assert.rejects(() => store.removeCompany('..'), /Invalid company name/);
  await assert.rejects(() => store.setActiveCompany(''), /Invalid company name/);
  await assert.rejects(() => store.loadGraph('a/b'), /Invalid company name/);
  assert.throws(() => store.saveGraph('A', graphWith(1)), /Invalid company name/);
  assert.equal(area.calls.length, 0);
});

test('company card: people and crawled come from the stored graph until a crawl is recorded', async () => {
  const { store } = newStore();
  await store.createCompany('Acme');
  store.saveGraph('acme', graphWith(4));
  await store.flush();
  let company = await store.readCompany('acme');
  assert.equal(company.people, 4);
  assert.equal(company.crawled, true, 'a stored graph counts as crawled');
  company = await store.recordCrawl('acme', { people: 4, when: '2026-12-04T10:00:00.000Z' });
  assert.equal(company.lastCrawl, '2026-12-04T10:00:00.000Z');
});

test('active company: chosen one wins, otherwise the first; fallback:false returns only a real choice', async () => {
  const { store } = newStore();
  assert.equal(await store.activeCompany(), undefined);
  await store.createCompany('Beta');
  await store.createCompany('Alpha');
  assert.equal(await store.activeCompany(), 'alpha', 'first by name');
  assert.equal(await store.activeCompany({ fallback: false }), undefined);
  await store.setActiveCompany('beta');
  assert.equal(await store.activeCompany(), 'beta');
  await assert.rejects(() => store.setActiveCompany('ghost'), /Unknown company/);
});

test('removeCompany wipes every key of the company and forgets it as active', async () => {
  const { store, area } = newStore();
  await store.createCompany('Acme');
  await store.createCompany('Other');
  await store.setActiveCompany('acme');
  store.saveGraph('acme', graphWith(3));
  store.saveGraph('other', graphWith(1));
  await store.backupGraph('acme');
  await store.setSelectors('acme', { teamsUrl: 'x' });
  store.appendLog('acme', 'a line');
  await store.flush();

  await store.removeCompany('acme');

  assert.deepEqual([...area.data.keys()].filter((k) => k.endsWith(':acme') || k === 'active-company'), []);
  assert.ok(area.data.has('org:other'), 'other companies are untouched');
  assert.deepEqual((await store.listCompanies()).map((c) => c.slug), ['other']);
});

/* --- selectors override --- */

test('selectors override: shallow merge, the company list replaces the base list', async () => {
  const { store } = newStore();
  await store.createCompany('Acme');
  const base = { teamsUrl: 'https://t/', orgTabTriggers: ['a', 'b'], loginSignals: ['x'] };
  assert.equal(await store.withCompanySelectors(base, 'acme'), base, 'no override: same object back');
  await store.setSelectors('acme', { orgTabTriggers: ['[role="tab"]:has-text("Organisation")'] });
  const merged = await store.withCompanySelectors(base, 'acme');
  assert.deepEqual(merged.orgTabTriggers, ['[role="tab"]:has-text("Organisation")'], 'replaced, not appended');
  assert.deepEqual(merged.loginSignals, ['x']);
  assert.equal(merged.teamsUrl, 'https://t/');
  assert.equal((await store.readCompany('acme')).hasSelectors, true);
  await store.setSelectors('acme', undefined);
  assert.equal((await store.readCompany('acme')).hasSelectors, false);
  assert.equal(await store.withCompanySelectors(base, undefined), base);
});

/* --- log ring buffer --- */

test('log keeps the last 5000 lines, in order', async () => {
  const { store } = newStore();
  assert.equal(LOG_LINES, 5000);
  for (let i = 0; i < 5200; i += 1) store.appendLog('acme', `line ${i}`);
  await store.flush();
  const lines = await store.readLog('acme');
  assert.equal(lines.length, 5000);
  assert.equal(lines[0], 'line 200');
  assert.equal(lines.at(-1), 'line 5199');
});

test('a burst of log lines costs far fewer writes than lines, and later bursts append', async () => {
  const { store, area } = newStore();
  for (let i = 0; i < 100; i += 1) store.appendLog('acme', `a${i}`);
  await store.flush();
  assert.ok(area.calls.filter((c) => c.keys[0] === 'log:acme').length < 10);
  store.appendLog('acme', 'later');
  await store.flush();
  const lines = await store.readLog('acme');
  assert.equal(lines.length, 101);
  assert.equal(lines.at(-1), 'later');
});
