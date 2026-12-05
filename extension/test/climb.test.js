/**
 * The climb (DESIGN section 11): target selection, the "Start from" validation,
 * the zero-reports condition and the card-mismatch escalation. The router side
 * (messages, order, trusted-first) is in router.test.js; the whole climb against a
 * jsdom Teams is at the bottom of this file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickClimbTarget, resolveStartFrom, hasNoReportsToCrawl, NO_REPORTS_WARNING } from '../core/climb.js';
import { collectVerified } from '../core/crawlDom.js';

const chain = (n) => Array.from({ length: n }, (_, i) => ({ name: `Boss ${i + 1}` })); // top-down

test('climb target: "top" is the first item of the top-down managers list', { timeout: 10000 }, () => {
  assert.deepEqual(pickClimbTarget(chain(4), 'top'), { index: 0 });
  assert.deepEqual(pickClimbTarget(chain(1), 'top'), { index: 0 });
});

test('climb target: N levels up is the item N from the end', { timeout: 10000 }, () => {
  assert.deepEqual(pickClimbTarget(chain(4), 1), { index: 3 }, 'one up = the direct manager, last in the list');
  assert.deepEqual(pickClimbTarget(chain(4), 2), { index: 2 });
  assert.deepEqual(pickClimbTarget(chain(4), 3), { index: 1 });
  assert.deepEqual(pickClimbTarget(chain(3), 3), { index: 0 }, 'exactly the chain length is the top, no note');
});

test('climb target: a chain shorter than N lands on the top, with a step note', { timeout: 10000 }, () => {
  const picked = pickClimbTarget(chain(2), 3);
  assert.equal(picked.index, 0);
  assert.match(picked.note, /only 2 manager\(s\)/);
  assert.match(picked.note, /top/);
});

test('climb target: nobody above (or a bad level) is index -1 with a reason', { timeout: 10000 }, () => {
  assert.equal(pickClimbTarget([], 'top').index, -1);
  assert.match(pickClimbTarget([], 2).note, /already the top/);
  assert.equal(pickClimbTarget(undefined, 1).index, -1);
  assert.equal(pickClimbTarget(chain(2), 0).index, -1);
});

test('resolveStartFrom accepts 0..3 and "top" (numeric text too), defaults to 0, refuses the rest', { timeout: 10000 }, () => {
  for (const v of [undefined, null, '']) assert.deepEqual(resolveStartFrom(v), { value: 0 });
  for (const v of [0, 1, 2, 3, 'top']) assert.deepEqual(resolveStartFrom(v), { value: v });
  assert.deepEqual(resolveStartFrom('3'), { value: 3 });
  for (const v of [4, -1, 1.5, 'TOP', 'two', true, [], {}, '4']) {
    assert.match(resolveStartFrom(v).error, /startFrom/, JSON.stringify(v));
  }
});

test('zero-reports condition: only startFrom 0 + the seed read + no direct reports', { timeout: 10000 }, () => {
  const seedEmail = 'Leaf@Example.com';
  const person = (extra) => ({ people: { leaf: { email: 'leaf@example.com', crawledAt: 't', directReports: [], ...extra } } });
  assert.equal(hasNoReportsToCrawl({ startFrom: 0, graph: person(), seedEmail }), true);
  assert.equal(hasNoReportsToCrawl({ startFrom: 0, graph: person({ directReports: undefined }), seedEmail }), true);
  assert.equal(hasNoReportsToCrawl({ startFrom: 0, graph: person({ directReports: ['x'] }), seedEmail }), false);
  assert.equal(hasNoReportsToCrawl({ startFrom: 'top', graph: person(), seedEmail }), false);
  assert.equal(hasNoReportsToCrawl({ startFrom: 1, graph: person(), seedEmail }), false);
  assert.equal(hasNoReportsToCrawl({ startFrom: 0, graph: person({ crawledAt: undefined }), seedEmail }), false, 'seed never read (stopped early)');
  assert.equal(hasNoReportsToCrawl({ startFrom: 0, graph: { people: {} }, seedEmail }), false);
  assert.match(NO_REPORTS_WARNING, /^This person has no direct reports in Teams/);
});

/* --- a card that shows somebody else is a verified failure --- */

function collector(results) {
  const queue = [...results];
  const state = { collects: 0 };
  return { state, collect: async () => { state.collects += 1; return queue.shift(); } };
}

test('card mismatch in DOM mode: escalates and retries once, and keeps the data of the retry', { timeout: 10000 }, async () => {
  const wrong = { name: 'Seed, Sam', emails: ['sam@example.com'] };
  const right = { name: 'Boss, Bea', emails: ['bea@example.com'] };
  const { state, collect } = collector([wrong, right]);
  const steps = [];
  let escalations = 0;
  const details = await collectVerified({
    collect, expectedName: 'Boss, Bea', step: (m) => steps.push(m),
    escalate: async () => { escalations += 1; return true; },
  });
  assert.equal(details, right);
  assert.equal(state.collects, 2);
  assert.equal(escalations, 1);
  assert.ok(steps.some((s) => /the open card was Seed, Sam's, not Boss, Bea's/.test(s)));
});

test('card mismatch that persists after the retry: the data is ignored, retried only once', { timeout: 10000 }, async () => {
  const wrong = { name: 'Seed, Sam', emails: ['sam@example.com'] };
  const { state, collect } = collector([wrong, wrong, wrong]);
  const steps = [];
  const details = await collectVerified({
    collect, expectedName: 'Boss, Bea', step: (m) => steps.push(m), escalate: async () => true,
  });
  assert.equal(details, undefined);
  assert.equal(state.collects, 2, 'exactly one retry');
  assert.ok(steps.some((s) => /ignored that data/.test(s)));
});

test('card mismatch with no way to escalate (already trusted, or denied): no retry, data ignored as before', { timeout: 10000 }, async () => {
  const wrong = { name: 'Seed, Sam', emails: [] };
  const { state, collect } = collector([wrong, wrong]);
  const details = await collectVerified({
    collect, expectedName: 'Boss, Bea', step: () => {}, escalate: async () => false,
  });
  assert.equal(details, undefined);
  assert.equal(state.collects, 1);
});

test('a card that matches (or shows no name at all) is returned untouched, with no escalation', { timeout: 10000 }, async () => {
  for (const ok of [{ name: 'Boss, Bea', emails: [] }, { emails: [] }, undefined]) {
    let escalated = false;
    const { state, collect } = collector([ok]);
    const details = await collectVerified({
      collect, expectedName: 'Boss, Bea', step: () => {}, escalate: async () => { escalated = true; return true; },
    });
    assert.equal(details, ok);
    assert.equal(escalated, false);
    assert.equal(state.collects, 1);
  }
});

/* --- the whole climb against the fixture page, in jsdom --------------------
 * The e2e suite (real Chromium) is the proof of record; this runs the real driver,
 * readOrgPanel and climbFrom against the same fake Teams markup, so a wrong
 * selection or verification shows up in the offline gate too. */
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { climbFrom } from '../core/crawlDom.js';
import { createPage } from '../driver/page.js';
import { createStore, bindStore } from '../core/store.js';
import { makeArea } from './fakes.js';
import { PEOPLE, PEERS, ME } from '../../e2e/teams-fixture/org.js';

const PAGE_JS = readFileSync(new URL('../../e2e/teams-fixture/page.js', import.meta.url), 'utf8');
const CONFIG = JSON.parse(readFileSync(new URL('../config/selectors.json', import.meta.url), 'utf8'));
const LEAF = 'renata.coelho@contoso.com'; // Braga > Nunes > Pacheco > Coelho
const GLOBALS = ['document', 'window', 'Node', 'NodeFilter', 'getComputedStyle'];

async function withTeams(options, run) {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://teams.microsoft.com/v2/', runScripts: 'outside-only' });
  const w = dom.window;
  w.Element.prototype.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 20 });
  w.Element.prototype.scrollIntoView = () => {};
  w.__FIXTURE = { people: PEOPLE, peers: PEERS, me: ME, options: { delayMs: 0, ...options } };
  w.eval(PAGE_JS);
  const saved = {};
  for (const k of GLOBALS) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, {
      value: typeof w[k] === 'function' && k === 'getComputedStyle' ? w[k].bind(w) : w[k],
      configurable: true,
      writable: true,
    });
  }
  try {
    const chromeApi = {
      scripting: { executeScript: async ({ func, args = [] }) => [{ frameId: 0, result: await func(...args) }] },
      tabs: { get: async () => ({ id: 7, url: 'https://teams.microsoft.com/v2/', status: 'complete' }) },
    };
    const page = createPage(7, { chromeApi, platform: 'MacIntel' });
    // Same-document navigation: the fixture re-renders on hashchange.
    page.goto = async (url) => {
      w.location.hash = url.slice(url.indexOf('#'));
      await new Promise((r) => setTimeout(r, 20));
    };
    bindStore(createStore({ area: makeArea() }), 'acme');
    return await run(page);
  } finally {
    for (const k of GLOBALS) {
      if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
      else delete globalThis[k];
    }
    w.close();
  }
}

const climb = (page, levels, extra = {}) => {
  const steps = [];
  const graph = { people: {} };
  return climbFrom(page, CONFIG, {
    seedEmail: LEAF, levels, graph, switchTimeoutMs: 1500, onProgress: (e) => steps.push(e.message), ...extra,
  }).then((result) => ({ result, steps, graph }));
};

test('climb "top" from a leaf: lands on the CTO, reads the e-mail from the card, records the chain', { timeout: 60000 }, async () => {
  await withTeams({}, async (page) => {
    const { result, steps, graph } = await climb(page, 'top');
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.email, 'helena.braga@contoso.com');
    assert.equal(result.name, 'Braga, Helena');
    assert.deepEqual(result.chain, ['Braga, Helena', 'Nunes, Rafael', 'Pacheco, Diego']);
    for (const name of ['Braga, Helena', 'Nunes, Rafael', 'Pacheco, Diego', 'Coelho, Renata']) {
      assert.ok(Object.values(graph.people).some((p) => p.displayName === name), `${name} recorded in the graph`);
    }
    assert.ok(steps.some((s) => /climbing to Braga, Helena/.test(s)));
  });
});

test('climb N levels: 1 = the direct manager, 2 = the next one up; a chain shorter than N ends at the top with a note', { timeout: 60000 }, async () => {
  await withTeams({}, async (page) => {
    assert.equal((await climb(page, 1)).result.email, 'diego.pacheco@contoso.com');
  });
  await withTeams({}, async (page) => {
    assert.equal((await climb(page, 2)).result.email, 'rafael.nunes@contoso.com');
  });
  await withTeams({}, async (page) => {
    const { result, steps } = await climb(page, 3);
    assert.equal(result.email, 'helena.braga@contoso.com', '3 levels from a chain of 3 is the top');
    assert.ok(!steps.some((s) => /climbing to the top of it instead/.test(s)));
  });
});

test('climb from the top itself: nobody above, so the seed is the starting point', { timeout: 60000 }, async () => {
  await withTeams({}, async (page) => {
    const { result, steps } = await climb(page, 'top', { seedEmail: 'helena.braga@contoso.com' });
    assert.equal(result.email, 'helena.braga@contoso.com');
    assert.deepEqual(result.chain, []);
    assert.ok(steps.some((s) => /already the top/.test(s)));
  });
});

test('climb: managers that ignore synthetic clicks and no way to escalate fails naming the step', { timeout: 60000 }, async () => {
  await withTeams({ managersTrustedOnly: true }, async (page) => {
    const { result } = await climb(page, 'top');
    assert.match(result.error, /^climb failed at step "open the manager's card"/);
    assert.match(result.error, /Braga, Helena/);
    assert.equal(result.email, undefined);
  });
});

test('climb: a failed switch escalates exactly once, then reports the step (jsdom cannot make a click trusted)', { timeout: 60000 }, async () => {
  await withTeams({ managersTrustedOnly: true }, async (page) => {
    let escalations = 0;
    page.driver = { canEscalate: () => escalations === 0, escalate: async () => { escalations += 1; return true; } };
    const { result, steps } = await climb(page, 'top');
    assert.match(result.error, /climb failed at step "open the manager's card"/);
    assert.equal(escalations, 1);
    assert.equal(steps.filter((s) => /switching to trusted clicks/.test(s)).length, 1);
  });
});

test('climb: Stop before the first step returns { stopped }', { timeout: 60000 }, async () => {
  await withTeams({}, async (page) => {
    const { result } = await climb(page, 'top', { shouldStop: () => true });
    assert.deepEqual(result, { stopped: true });
  });
});

test('climb then the unchanged crawlOrgDom from the climbed e-mail maps the whole fixture org', { timeout: 120000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({}, async (page) => {
    const graph = { people: {} };
    const climbed = await climbFrom(page, CONFIG, { seedEmail: LEAF, levels: 'top', graph, switchTimeoutMs: 1500 });
    assert.equal(climbed.email, 'helena.braga@contoso.com');
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, seedEmail: climbed.email, maxDepth: Infinity, maxPeople: 1000, full: true,
    });
    assert.equal(summary.error, undefined);
    assert.equal(summary.visited, PEOPLE.length);
    assert.equal(summary.lostBranches, 0);
    const emails = Object.values(graph.people).map((p) => p.email).filter(Boolean).sort();
    assert.deepEqual(emails, PEOPLE.map((p) => p.email).sort());
  });
});
