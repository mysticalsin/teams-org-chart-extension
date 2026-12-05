/**
 * v1.1 parallel tabs, DOM mode: the same fake Teams crawled with 1 tab and with 3 tabs
 * (one fresh browser each). The 3-tab run must find the same people, links and
 * namesakes, open two extra windows and close them again, and take less wall-clock time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCompany, events, exportCsv, launch, leftoverProcesses, lockHeld, openTabs, readOrg, startCrawl, waitFinal,
} from './helpers.js';
import { assertCsv, assertWholeOrg } from './scenarios.js';
import { LARGE_PEOPLE as PEOPLE, SEED } from './teams-fixture/index.js';

// A fake Teams with realistic costs (only this file uses them): a deep-link page load is the
// expensive operation, a profile switch is cheaper, a card tab cheaper still. And a 30-person,
// 4-level org, so the comparison is about the crawler's scheduling and not about window start-up.
const TEAMS = { org: 'large', delayMs: 150, loadMs: 2000, switchMs: 600, tabMs: 150 };

/** What a graph says about each person, with keys resolved to e-mails, so two runs can be compared. */
function shape(graph) {
  const email = (key) => (key ? graph.people[key]?.email : undefined);
  return Object.values(graph.people)
    .map((p) => ({
      email: p.email,
      name: p.displayName,
      title: p.jobTitle,
      department: p.department,
      phone: p.phone,
      manager: email(p.managerKey),
      reports: (p.directReports ?? []).map(email).sort(),
      namesakes: (p.homonimos ?? []).length,
    }))
    .sort((a, b) => String(a.email).localeCompare(String(b.email)));
}

async function crawlOnce(tabs, name) {
  const h = await launch({ grantDebugger: false, teams: TEAMS });
  try {
    const { app } = await openTabs(h);
    const teamsPages = [];
    const closed = new Set();
    h.context.on('page', (page) => {
      teamsPages.push(page);
      page.on('close', () => closed.add(page));
    });

    await createCompany(app, name);
    const startedAt = Date.now();
    await startCrawl(app, SEED, { tabs });
    const final = await waitFinal(app, 600_000);
    const ms = Date.now() - startedAt;
    assert.equal(final.type, 'done', JSON.stringify(final));
    assert.equal(final.lostBranches, 0, JSON.stringify(final));

    const graph = await readOrg(app);
    assertWholeOrg(graph, PEOPLE);
    assertCsv(await exportCsv(app), graph, PEOPLE);
    assert.equal(await lockHeld(app), false, 'lock released at the end');

    const all = await events(app);
    const log = all.filter((e) => e.type === 'step' || e.type === 'found' || e.type === 'visit');
    // The router's own notes about workers (dropped, retired, window hints): a failure must explain itself.
    const notes = all.filter((e) => e.type === 'log' && /dropped|retired|gave up|Not enough free screen|extra Teams window/.test(e.message ?? '')).map((e) => e.message);
    for (const note of notes) console.log(`[e2e parallel, ${tabs} tab(s)] ${note}`);

    // Windows opened during the crawl, and whether they are gone: poll, closing is asynchronous.
    const deadline = Date.now() + 10_000;
    while (teamsPages.some((p) => !closed.has(p)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
    const stillOpen = teamsPages.filter((p) => !closed.has(p));

    return { ms, final, graph, log, notes, opened: teamsPages.length, stillOpen: stillOpen.length };
  } finally {
    await h.close();
    assert.deepEqual(await leftoverProcesses(h.browserPid), [], 'no Chromium left behind');
  }
}

test('3 tabs: same org as 1 tab, extra windows opened and closed, and faster', { timeout: 900_000 }, async () => {
  const single = await crawlOnce(1, 'Parallel Baseline');
  assert.equal(single.opened, 0, 'a single-tab crawl opens no window');

  const parallel = await crawlOnce(3, 'Parallel Three');

  // Same people, links, namesakes.
  assert.equal(Object.keys(parallel.graph.people).length, PEOPLE.length);
  assert.deepEqual(shape(parallel.graph), shape(single.graph));
  assert.ok(parallel.final.visited >= PEOPLE.length, `visited ${parallel.final.visited}`);

  // Two extra windows (3 tabs = the user's Teams tab + 2), all closed at the end.
  const why = `router notes: ${parallel.notes.join(' | ') || '(none)'}`;
  assert.equal(parallel.opened, 2, `two extra windows were opened. ${why}`);
  assert.equal(parallel.stillOpen, 0, 'and both were closed again');

  // Every worker did something: labels say "tab 1:" .. "tab 3:" and the tabs line is there.
  const labelled = parallel.log.map((e) => e.message ?? e.label ?? '');
  for (const tab of [1, 2, 3]) {
    assert.ok(labelled.some((l) => l.startsWith(`tab ${tab}: `)), `no progress from tab ${tab}. ${why}`);
  }
  // The time: logged for the record, then asserted.
  console.log(`[e2e parallel] 1 tab: ${single.ms} ms, 3 tabs: ${parallel.ms} ms (x${(single.ms / parallel.ms).toFixed(2)})`);
  assert.ok(parallel.ms < single.ms, `3 tabs (${parallel.ms} ms) should beat 1 tab (${single.ms} ms). ${why}`);
});
