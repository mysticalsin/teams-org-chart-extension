import test from 'node:test';
import assert from 'node:assert/strict';
import { runParallelCrawl } from '../core/parallel.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A fake org: `tree` maps an e-mail to its reports. A report is an e-mail string, or
 * `{ name }` for somebody whose e-mail the panel could not read. The fake crawlTask
 * writes into the graph what crawlOrgDom would: the focus person, its reports and the
 * links, with the reports' e-mail filled in (a depth-1 task opens every report).
 */
function makeOrg(tree, { delay = 0, cost, failOn = new Set(), failures } = {}) {
  const graph = { people: {} };
  const calls = [];
  const person = (key, patch = {}) => (graph.people[key] = { key, directReports: [], ...graph.people[key], ...patch });
  const keyOf = (report) => (typeof report === 'string' ? report : `name:${report.name}`);

  const readOne = (email, depthLeft, out) => {
    const focus = person(email, { email, crawledAt: new Date().toISOString() });
    focus.directReports = [];
    let visited = 1;
    for (const report of tree[email] ?? []) {
      const key = keyOf(report);
      // Like crawlOrgDom at depth 1: the report is opened, so it carries an e-mail, a read
      // stamp and ITS OWN reports (as bare entries: their e-mail is not known yet).
      const child = person(key, typeof report === 'string' ? { email: report, crawledAt: new Date().toISOString() } : { displayName: report.name });
      if (typeof report === 'string') child.directReports = (tree[report] ?? []).filter((r) => typeof r === 'string').map((r) => (person(r), r));
      focus.directReports.push(key);
      visited += 1;
      // Plain v1 DFS below this person (used by the fallback, maxDepth > 1).
      if (depthLeft > 1 && typeof report === 'string') visited += readOne(report, depthLeft - 1, out).visited - 1;
    }
    return { visited };
  };

  const crawlTask = async (worker, opts) => {
    calls.push({ worker: worker.id, ...opts });
    if (delay) await sleep(delay);
    if (failOn.has(opts.seedEmail)) {
      failures?.push(opts.seedEmail);
      throw new Error(`boom ${opts.seedEmail}`);
    }
    const { visited } = readOne(opts.seedEmail, opts.maxDepth);
    // Cost model: one page load per task, one profile switch per person read.
    if (cost) await sleep(cost.load + cost.perPerson * visited);
    return { visited, limitReached: false };
  };
  return { graph, calls, crawlTask };
}

const workersOf = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, label: `tab ${i + 1}` }));
const run = (org, extra = {}) =>
  runParallelCrawl({
    graph: org.graph,
    seedEmail: 'a@x.com',
    maxDepth: 5,
    maxPeople: 100,
    workers: workersOf(3),
    crawlTask: org.crawlTask,
    ...extra,
  });

const TREE = {
  'a@x.com': ['b@x.com', 'c@x.com'],
  'b@x.com': ['d@x.com', 'e@x.com', 'f@x.com'],
  'c@x.com': ['g@x.com'],
  'e@x.com': ['h@x.com'],
};
const ALL = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((n) => `${n}@x.com`);

// Leaves (nobody reports to them) are read as somebody's report and never reopened as a task.
const NON_LEAVES = ['a', 'b', 'c', 'e'].map((n) => `${n}@x.com`);

test('the whole tree is covered once, each person with reports taken by exactly one task', { timeout: 10000 }, async () => {
  const org = makeOrg(TREE);
  const totals = await run(org);
  const seeds = org.calls.map((c) => c.seedEmail).sort();
  assert.deepEqual(seeds, NON_LEAVES, 'every manager is a task seed exactly once; leaves are not reopened');
  assert.ok(org.calls.every((c) => c.maxDepth === 1), 'normal tasks are depth 1');
  assert.deepEqual(Object.keys(org.graph.people).sort(), ALL);
  assert.equal(totals.tasks, 4);
  assert.equal(totals.fallbackBranches, 0);
  assert.equal(totals.limitReached, false);
  assert.equal(totals.visited, 8);
});

test('claimed dedupe: a person listed under two managers is taken once', { timeout: 10000 }, async () => {
  const org = makeOrg({
    'a@x.com': ['b@x.com', 'c@x.com'],
    'b@x.com': ['d@x.com'],
    'c@x.com': ['D@X.com'], // same person, other case
    'd@x.com': ['e@x.com'],
    'D@X.com': ['e@x.com'],
  });
  await run(org);
  const seeds = org.calls.map((c) => c.seedEmail);
  assert.equal(seeds.filter((e) => e.toLowerCase() === 'd@x.com').length, 1);
  assert.equal(new Set(seeds.map((e) => e.toLowerCase())).size, seeds.length);
});

test('a seed e-mail typed in capitals is normalized and never re-taken', { timeout: 10000 }, async () => {
  const org = makeOrg({ 'a@x.com': ['b@x.com'], 'b@x.com': ['A@x.com'], 'A@x.com': ['z@x.com'] });
  await run(org, { seedEmail: ' A@X.com ' });
  assert.deepEqual(org.calls.map((c) => c.seedEmail).sort(), ['a@x.com', 'b@x.com']);
});

test('depth limits: depth 1 reads only the seed, depth 2 the seed and its reports', { timeout: 10000 }, async () => {
  let org = makeOrg(TREE);
  await run(org, { maxDepth: 1 });
  assert.deepEqual(org.calls.map((c) => c.seedEmail), ['a@x.com']);

  org = makeOrg(TREE);
  await run(org, { maxDepth: 2 });
  assert.deepEqual(org.calls.map((c) => c.seedEmail).sort(), ['a@x.com', 'b@x.com', 'c@x.com']);

  org = makeOrg(TREE);
  await run(org, { maxDepth: 3 });
  assert.deepEqual(
    org.calls.map((c) => c.seedEmail).sort(),
    ['a@x.com', 'b@x.com', 'c@x.com', 'e@x.com'],
  );
  assert.ok(Object.keys(org.graph.people).includes('d@x.com'), 'the leaves are in the graph, read as reports');
});

test('unbounded depth (no limit) goes all the way down', { timeout: 10000 }, async () => {
  const org = makeOrg(TREE);
  const totals = await run(org, { maxDepth: Infinity });
  assert.deepEqual(org.calls.map((c) => c.seedEmail).sort(), NON_LEAVES);
  assert.deepEqual(Object.keys(org.graph.people).sort(), ALL);
  assert.equal(totals.limitReached, false);
});

test('reports without an e-mail: ONE fallback task per parent, plain DFS for that branch', { timeout: 10000 }, async () => {
  const org = makeOrg({
    'a@x.com': ['b@x.com', { name: 'Ghost, One' }, { name: 'Ghost, Two' }],
    'b@x.com': ['c@x.com'],
  });
  const messages = [];
  const totals = await run(org, { maxDepth: 4, onProgress: (e) => e.type === 'log' && messages.push(e.message) });

  const fallbacks = org.calls.filter((c) => c.maxDepth > 1);
  assert.equal(fallbacks.length, 1, 'two nameless reports, still one fallback for their parent');
  assert.deepEqual([fallbacks[0].seedEmail, fallbacks[0].maxDepth], ['a@x.com', 4]);
  assert.equal(totals.fallbackBranches, 1);
  assert.ok(messages.some((m) => /1 branch/.test(m) && /without a confirmed e-mail/.test(m)), messages.join('|'));
  // The normal path still ran for the reports that DO have an e-mail.
  assert.ok(org.calls.some((c) => c.seedEmail === 'b@x.com' && c.maxDepth === 1));
});

test('no fallback when the branch ends anyway (depthLeft 1) and none from the fallback itself', { timeout: 10000 }, async () => {
  const org = makeOrg({ 'a@x.com': [{ name: 'Ghost' }] });
  const totals = await run(org, { maxDepth: 1 });
  assert.equal(org.calls.length, 1);
  assert.equal(totals.fallbackBranches, 0);

  const org2 = makeOrg({ 'a@x.com': [{ name: 'Ghost' }] });
  const totals2 = await run(org2, { maxDepth: 3 });
  assert.equal(org2.calls.length, 2, 'seed + one fallback, and the fallback does not spawn another');
  assert.equal(totals2.fallbackBranches, 1);
});

test('the people cap stops the crawl and says so; nothing beyond it is started', { timeout: 10000 }, async () => {
  const org = makeOrg(TREE);
  const totals = await run(org, { maxPeople: 4, workers: workersOf(1) });
  assert.equal(totals.limitReached, true);
  assert.ok(org.calls.length < 8, `stopped early (${org.calls.length} tasks)`);
  assert.ok(totals.visited >= 4);
  assert.ok(totals.unexplored > 0, 'what was left in the queue is reported');
  // Every task got a budget that was a positive number, never above the cap + the focus.
  assert.ok(org.calls.every((c) => c.maxPeople >= 1 && c.maxPeople <= 5), JSON.stringify(org.calls.map((c) => c.maxPeople)));
});

test('a task that reports limitReached ends the crawl as capped', { timeout: 10000 }, async () => {
  const org = makeOrg(TREE);
  const inner = org.crawlTask;
  let n = 0;
  const totals = await run(org, {
    workers: workersOf(1),
    crawlTask: async (w, o) => ({ ...(await inner(w, o)), limitReached: ++n === 2 }),
  });
  assert.equal(totals.limitReached, true);
  assert.equal(org.calls.length, 2);
});

test('stop mid-way: shouldStop is checked between tasks and passed into the task', { timeout: 10000 }, async () => {
  const org = makeOrg(TREE, { delay: 5 });
  let stop = false;
  const passed = [];
  const inner = org.crawlTask;
  const totals = await run(org, {
    shouldStop: () => stop,
    crawlTask: async (w, o) => {
      if (org.calls.length === 2) stop = true;
      passed.push(o.shouldStop());
      return inner(w, o);
    },
  });
  assert.equal(totals.stopped, true);
  assert.ok(org.calls.length < 8, `${org.calls.length} tasks ran before the stop was honoured`);
  assert.ok(passed.every((v) => typeof v === 'boolean'));
  assert.equal(passed.at(-1), true, 'the running task sees the stop flag too');
});

test('a failing worker is retired after two failures in a row; the crawl goes on with the rest', { timeout: 10000 }, async () => {
  const org = makeOrg(TREE);
  const inner = org.crawlTask;
  const messages = [];
  const broken = new Set();
  const totals = await run(org, {
    workers: workersOf(2),
    onProgress: (e) => e.type === 'log' && messages.push(e.message),
    crawlTask: async (worker, opts) => {
      // tab 2 can never read anybody
      if (worker.id === 2) {
        broken.add(opts.seedEmail);
        throw new Error('tab died');
      }
      return inner(worker, opts);
    },
  });
  assert.equal(totals.workers.find((w) => w.id === 2).retired, true);
  assert.equal(totals.workers.find((w) => w.id === 1).retired, false);
  assert.ok(messages.some((m) => /tab 2/.test(m) && /2 failures in a row|retired/i.test(m)), messages.join('|'));
  // Whatever tab 2 dropped was retried and read by tab 1: still the whole tree.
  assert.deepEqual(Object.keys(org.graph.people).sort(), ALL);
  assert.equal(totals.failedTasks, 0, 'no task was lost');
  assert.ok(totals.errors.length >= 2);
});

test('one failing task is reported and does not kill the crawl', { timeout: 10000 }, async () => {
  const org = makeOrg(TREE, { failOn: new Set(['c@x.com']) });
  const messages = [];
  const totals = await run(org, { onProgress: (e) => e.type === 'log' && messages.push(e.message) });
  assert.equal(totals.failedTasks, 1, 'c is retried once, fails again and is dropped');
  assert.ok(messages.some((m) => /c@x\.com/.test(m) && /boom/.test(m)));
  assert.ok(Object.keys(org.graph.people).includes('b@x.com') && Object.keys(org.graph.people).includes('h@x.com'));
  assert.ok(totals.unexplored >= 1);
});

test('a task that returns an error summary counts as failed', { timeout: 10000 }, async () => {
  const org = makeOrg(TREE);
  const totals = await run(org, {
    workers: workersOf(1),
    crawlTask: async () => ({ error: 'the chat did not open' }),
  });
  assert.equal(totals.error, 'the chat did not open', 'a seed that never opens is the crawl error');
  assert.equal(totals.tasks, 0);
});

test('all workers retired: the rest of the queue is reported, not hung on', { timeout: 10000 }, async () => {
  const org = makeOrg(TREE);
  const inner = org.crawlTask;
  let n = 0;
  const totals = await run(org, {
    workers: workersOf(2),
    crawlTask: async (w, o) => {
      if (++n > 1) throw new Error('everything broke');
      return inner(w, o);
    },
  });
  assert.ok(totals.workers.every((w) => w.retired));
  assert.ok(totals.unexplored >= 1);
});

test('the queue drains correctly when the last task enqueues nothing', { timeout: 10000 }, async () => {
  const org = makeOrg({ 'a@x.com': ['b@x.com'], 'b@x.com': ['c@x.com'] }, { delay: 5 });
  const totals = await run(org, { workers: workersOf(4) });
  assert.deepEqual(org.calls.map((c) => c.seedEmail).sort(), ['a@x.com', 'b@x.com']);
  assert.equal(totals.tasks, 2);
  assert.ok(totals.workers.every((w) => !w.retired), 'idle workers leave cleanly');
});

test('a lone seed with no reports finishes with idle workers released', { timeout: 10000 }, async () => {
  const org = makeOrg({});
  const totals = await run(org, { workers: workersOf(3) });
  assert.equal(totals.tasks, 1);
});

/** root + 12 managers + 24 reports + 3 deeper = 40 people, 4 levels. */
function fortyTree() {
  const tree = { 'a@x.com': [] };
  for (let m = 1; m <= 12; m++) {
    const mgr = `m${m}@x.com`;
    tree['a@x.com'].push(mgr);
    tree[mgr] = [1, 2].map((r) => `m${m}r${r}@x.com`);
  }
  for (const m of [1, 5, 9]) tree[`m${m}r1@x.com`] = [`m${m}r1x@x.com`];
  return tree;
}
const ALL_FORTY = (() => {
  const t = fortyTree();
  return new Set(['a@x.com', ...Object.values(t).flat()]);
})();

test('phase switch: expand while queued + running is under 3 per worker, whole subtrees after', { timeout: 10000 }, async () => {
  // One worker: the threshold is 3. Seed has 3 reports: b is dequeued with 2 queued + itself = 3 -> subtree;
  // c and d then see 1+1 and 0+1 -> expand.
  const tree = {
    'a@x.com': ['b@x.com', 'c@x.com', 'd@x.com'],
    'b@x.com': ['b1@x.com'], 'c@x.com': ['c1@x.com'], 'd@x.com': ['d1@x.com'],
    'b1@x.com': ['b2@x.com'], 'c1@x.com': ['c2@x.com'], 'd1@x.com': ['d2@x.com'],
  };
  const org = makeOrg(tree);
  const totals = await run(org, { workers: workersOf(1), maxDepth: 4 });
  const depthOf = (email) => org.calls.find((c) => c.seedEmail === email)?.maxDepth;
  assert.equal(depthOf('a@x.com'), 1, 'the seed always expands');
  assert.equal(depthOf('b@x.com'), 3, 'frontier at the threshold: v1 DFS of the branch (depthLeft 3)');
  assert.equal(depthOf('c@x.com'), 1);
  assert.equal(depthOf('d@x.com'), 1);
  assert.equal(org.calls.find((c) => c.seedEmail === 'b1@x.com'), undefined, 'nothing below a subtree task is queued');
  assert.ok(org.calls.some((c) => c.seedEmail === 'c1@x.com'), 'expanded branches keep fanning out');
  assert.equal(totals.subtreeTasks, 1);
  assert.ok(Object.keys(org.graph.people).includes('b2@x.com'), 'the subtree task still covered its branch');
});

test('a narrow tree never reaches the threshold: every task stays depth 1', { timeout: 10000 }, async () => {
  const org = makeOrg({ 'a@x.com': ['b@x.com'], 'b@x.com': ['c@x.com'], 'c@x.com': ['d@x.com'] });
  const totals = await run(org, { workers: workersOf(2), maxDepth: 5 });
  assert.ok(org.calls.every((c) => c.maxDepth === 1));
  assert.equal(totals.subtreeTasks, 0);
  assert.equal(org.calls.length, 3, 'the last person is a leaf: read as a report, never reopened');
});

test('subtree tasks do not enqueue children; coverage equals the tree; far fewer page loads than people', { timeout: 10000 }, async () => {
  const org = makeOrg(fortyTree());
  const totals = await run(org, { workers: workersOf(4), maxDepth: 4, maxPeople: 1000 });
  assert.deepEqual(new Set(Object.keys(org.graph.people)), ALL_FORTY, 'every person is in the graph');
  assert.ok(totals.subtreeTasks >= 1, 'the frontier got wide enough for subtree tasks');
  const seeds = org.calls.map((c) => c.seedEmail);
  assert.equal(new Set(seeds).size, seeds.length, 'nobody is a seed twice');
  for (const c of org.calls.filter((x) => x.maxDepth > 1)) {
    const below = org.calls.filter((x) => x.seedEmail !== c.seedEmail && x.seedEmail.startsWith(c.seedEmail.replace('@x.com', '_')));
    assert.deepEqual(below.map((b) => b.seedEmail), [], `nothing under ${c.seedEmail} was queued`);
  }
  assert.ok(org.calls.length <= 40 / 2, `${org.calls.length} page loads for 40 people`);
  assert.equal(totals.visited, 40);
});

test('cost model (load L = 4 x switch S): 4 workers take well under the time of 1 worker, and v1 is the reference', { timeout: 10000 }, async () => {
  const cost = { load: 80, perPerson: 20 };
  const timed = async (workers) => {
    const org = makeOrg(fortyTree(), { cost });
    const t0 = Date.now();
    const totals = await run(org, { workers: workersOf(workers), maxDepth: 4, maxPeople: 1000 });
    assert.equal(Object.keys(org.graph.people).length, 40);
    return { ms: Date.now() - t0, totals };
  };
  const v1 = makeOrg(fortyTree(), { cost });
  const t0 = Date.now();
  await v1.crawlTask({ id: 1 }, { seedEmail: 'a@x.com', maxDepth: 4, maxPeople: 1000 });
  const v1Ms = Date.now() - t0;

  const one = await timed(1);
  const four = await timed(4);
  assert.ok(four.ms < one.ms * 0.6, `4 workers ${four.ms} ms vs 1 worker ${one.ms} ms`);
  assert.ok(four.totals.workers.filter((w) => w.tasks > 0).length >= 3, 'work was shared');
  assert.equal(four.totals.workers.reduce((n, w) => n + w.tasks, 0), four.totals.tasks);
  assert.ok(four.totals.queueWaitMs >= 0 && four.totals.workers.every((w) => w.busyMs >= 0));
  console.log(
    `[parallel cost model] v1 single DFS ${v1Ms} ms, hybrid x1 ${one.ms} ms, hybrid x4 ${four.ms} ms ` +
      `(x4 vs v1: ${(v1Ms / four.ms).toFixed(2)}), page loads x4: ${four.totals.tasks}`,
  );
});

test('progress: one visit event per finished task, with the tab label and the running count', { timeout: 10000 }, async () => {
  const org = makeOrg({ 'a@x.com': ['b@x.com'], 'b@x.com': ['c@x.com'] });
  const events = [];
  await run(org, { workers: workersOf(1), onProgress: (e) => events.push(e) });
  const visits = events.filter((e) => e.type === 'visit');
  assert.equal(visits.length, 2);
  assert.match(visits[0].label, /^tab 1: /);
  assert.deepEqual([visits[0].depth, visits[1].depth], [0, 1]);
  assert.equal(visits[1].maxPeople, 100);
  assert.ok(visits[1].visited >= visits[0].visited);
});

test('totals add up what each task summary reported', { timeout: 10000 }, async () => {
  const org = makeOrg({ 'a@x.com': ['b@x.com'] });
  const totals = await run(org, {
    workers: workersOf(1),
    crawlTask: async (w, o) => {
      org.graph.people[o.seedEmail] = { key: o.seedEmail, email: o.seedEmail, directReports: o.seedEmail === 'a@x.com' ? ['b@x.com'] : [] };
      org.graph.people['b@x.com'] ??= { key: 'b@x.com', email: 'b@x.com', directReports: [] };
      return {
        visited: 1,
        namesakes: 1,
        skipped: 2,
        recovered: 1,
        lostBranches: 1,
        unverifiedNamesakes: 3,
        truncated: ['t1'],
        switches: { ok: 2, msOk: 100, timedOut: 1, msTimedOut: 50 },
        timing: { details: 10, lists: 1, photos: 2, navigation: 3, recovery: 4, start: 5 },
        uselessTriggers: [{ selector: 's', attempts: 3 }],
      };
    },
  });
  assert.equal(totals.namesakes, 2);
  assert.equal(totals.skipped, 4);
  assert.equal(totals.recovered, 2);
  assert.equal(totals.lostBranches, 2);
  assert.equal(totals.unverifiedNamesakes, 6);
  assert.deepEqual(totals.truncated, ['t1']);
  assert.deepEqual(totals.switches, { ok: 4, msOk: 200, timedOut: 2, msTimedOut: 100 });
  assert.equal(totals.timing.details, 20);
  assert.equal(totals.uselessTriggers.length, 2);
});
