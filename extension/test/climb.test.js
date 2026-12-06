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

test('climb target: every hop is the LAST item of the managers list (the nearest manager)', { timeout: 10000 }, () => {
  assert.deepEqual(pickClimbTarget(chain(4), 'top'), { index: 3 });
  assert.deepEqual(pickClimbTarget(chain(4), 1), { index: 3 });
  assert.deepEqual(pickClimbTarget(chain(4), 3), { index: 3 }, 'never the item N from the end: that is not how it is clicked');
  assert.deepEqual(pickClimbTarget(chain(1), 'top'), { index: 0 });
});

test('climb target: stops when the wanted number of hops is done', { timeout: 10000 }, () => {
  assert.deepEqual(pickClimbTarget(chain(3), 2, 0), { index: 2 });
  assert.deepEqual(pickClimbTarget(chain(3), 2, 1), { index: 2 });
  assert.deepEqual(pickClimbTarget(chain(3), 2, 2), { index: -1 });
  assert.equal(pickClimbTarget(chain(3), 'top', 99).index, 2, "'top' only stops when nobody is above");
});

test('climb target: a chain that ends before N hops stops there, with a step note', { timeout: 10000 }, () => {
  const picked = pickClimbTarget([], 3, 2);
  assert.equal(picked.index, -1);
  assert.match(picked.note, /only 2 manager\(s\)/);
  assert.match(picked.note, /not 3/);
  assert.equal(pickClimbTarget([], 'top', 2).note, undefined, "'top' reaching the end is not a surprise");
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
import { tagReport } from '../core/scrape.js';
import { createPage } from '../driver/page.js';
import { createStore, bindStore } from '../core/store.js';
import { makeArea } from './fakes.js';
import { PEOPLE, PEERS, ME } from '../../e2e/teams-fixture/org.js';
import { WIDE_PEOPLE } from '../../e2e/teams-fixture/org-wide.js';

const PAGE_JS = readFileSync(new URL('../../e2e/teams-fixture/page.js', import.meta.url), 'utf8');
const CONFIG = JSON.parse(readFileSync(new URL('../config/selectors.json', import.meta.url), 'utf8'));
const LEAF = 'renata.coelho@contoso.com'; // Braga > Nunes > Pacheco > Coelho
const GLOBALS = ['document', 'window', 'Node', 'NodeFilter', 'getComputedStyle'];

async function withTeams(options, run) {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://teams.microsoft.com/v2/', runScripts: 'outside-only' });
  const w = dom.window;
  w.Element.prototype.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 20 });
  // Like Chromium for a virtualized list: scrolling an element into view moves the container, and the
  // scroll EVENT arrives a frame later, when the virtualizer redraws (new elements, tags lost).
  w.Element.prototype.scrollIntoView = function scrollIntoView() {
    const positioned = this.closest('[style*="top:"]');
    const box = this.closest('[style*="overflow-y"]');
    const top = parseInt((positioned?.getAttribute('style') ?? '').match(/top:\s*(\d+)/)?.[1] ?? '', 10);
    if (!box || Number.isNaN(top)) return;
    box.scrollTop = Math.max(0, top - Math.floor(box.clientHeight / 2) + 22);
    setTimeout(() => box.dispatchEvent(new w.Event('scroll')), 16);
  };
  w.__FIXTURE = structuredClone({ people: options.org === 'wide' ? WIDE_PEOPLE : PEOPLE, peers: PEERS, me: ME, options: { delayMs: 0, ...options } });
  w.eval(PAGE_JS);
  // Let the fixture finish booting (its app bar and its first chat render are timers): a
  // goto issued before that is raced by that first render, which redraws the chat and can wipe
  // a card that was already opened.
  for (let i = 0; i < 200 && !w.document.querySelector('[data-tid="app-bar"]'); i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 30));
  // Click telemetry, like the e2e harness's exposed __fx.
  const stats = {};
  w.__fx = (kind) => { stats[kind] = (stats[kind] ?? 0) + 1; };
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
      const hash = url.slice(url.indexOf('#'));
      // The same hash does not fire hashchange, so a recovery link to the chat
      // already open would leave the old card up and the next climb would wait it out.
      if (w.location.hash === hash) w.location.hash = '#/';
      w.location.hash = hash;
      await new Promise((r) => setTimeout(r, 20));
    };
    const store = createStore({ area: makeArea() });
    bindStore(store, 'acme');
    return await run(page, store, stats);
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
    seedEmail: LEAF, levels, graph, switchTimeoutMs: 1500, startupBackoffMs: [20, 20, 20], focusWaitMs: 1500, onProgress: (e) => steps.push(e.message), ...extra,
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
    assert.match(result.error, /hop 1: the card never switched to Pacheco, Diego/);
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


/* --- the descent does not depend on the climbed person's e-mail --- */

test('climb: a top person whose card has no e-mail is NOT an error; it returns the name, no e-mail, a reason, and saves the chain', { timeout: 60000 }, async () => {
  await withTeams({ hideEmailFor: ['helena.braga@contoso.com'] }, async (page) => {
    const { result, steps, graph } = await climb(page, 'top');
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.name, 'Braga, Helena');
    assert.equal(result.email, undefined);
    assert.equal(result.emailReason, 'none visible');
    assert.ok(steps.includes('   card e-mails seen: 0, rejected: 0 (reason: none visible)'));
    assert.equal(steps.filter((s) => /could not confirm .*e-mail/.test(s)).length, 1, 'one step line, no matter the retry');
    assert.ok(Object.values(graph.people).some((p) => p.displayName === 'Pacheco, Diego'), 'the chain is in the graph');
  });
});

test('climb: the chain read from the panel is saved to the store even when the climb then fails', { timeout: 60000 }, async () => {
  await withTeams({ managersTrustedOnly: true }, async (page, store) => {
    const { result, graph } = await climb(page, 'top');
    assert.match(result.error, /climb failed/);
    await store.flush();
    const stored = await store.loadGraph('acme');
    assert.ok(Object.keys(stored.people).length >= 4, `saved ${Object.keys(stored.people).length}`);
    assert.ok(Object.keys(graph.people).length >= 4);
  });
});

test('crawlOrgDom startOnCurrentCard: maps the whole org with no deep link and no root e-mail', { timeout: 60000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({ hideEmailFor: ['helena.braga@contoso.com'] }, async (page) => {
    const graph = { people: {} };
    const climbed = await climbFrom(page, CONFIG, { seedEmail: LEAF, levels: 'top', graph, switchTimeoutMs: 1500 });
    const gotos = [];
    const realGoto = page.goto;
    page.goto = async (url) => { gotos.push(url); return realGoto(url); };
    const steps = [];
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, startOnCurrentCard: { name: climbed.name }, seedEmail: climbed.email,
      maxDepth: Infinity, maxPeople: 1000, full: true, onProgress: (e) => e.type === 'step' && steps.push(e.message),
    });
    assert.equal(summary.error, undefined);
    assert.equal(summary.visited, PEOPLE.length);
    assert.equal(summary.lostBranches, 0);
    assert.ok(!gotos.some((u) => u.includes('renata')), 'never restarted from the typed seed');
    const top = Object.values(graph.people).find((p) => p.displayName === 'Braga, Helena');
    assert.equal(top.email, undefined, 'left empty');
    assert.equal(top.depth, 0, 'the root is the climbed person');
    assert.ok(steps.some((s) => /the e-mail on screen|card e-mails seen: 0, rejected: 0 \(reason: none visible\)/.test(s)));
    assert.equal(Object.values(graph.people).filter((p) => p.email).length, PEOPLE.length - 1);
  });
});

test('crawlOrgDom startOnCurrentCard: a card that is not the named person ends the crawl with an error, never a deep link', { timeout: 60000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({}, async (page) => {
    const graph = { people: {} };
    await climbFrom(page, CONFIG, { seedEmail: LEAF, levels: 1, graph, switchTimeoutMs: 1500 }); // card: Pacheco
    let gotos = 0;
    page.goto = async () => { gotos += 1; };
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, startOnCurrentCard: { name: 'Braga, Helena' }, seedEmail: LEAF, maxDepth: 2,
    });
    assert.match(summary.error, /not Braga, Helena's/);
    assert.equal(gotos, 0);
  });
});

test('crawlOrgDom startOnCurrentCard: with Back lost and no root e-mail, the root\'s branches are reported lost, never restarted from the typed seed', { timeout: 180000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({ hideEmailFor: ['helena.braga@contoso.com'] }, async (page) => {
    const graph = { people: {} };
    const climbed = await climbFrom(page, CONFIG, { seedEmail: LEAF, levels: 'top', graph, switchTimeoutMs: 1500 });
    // Teams "loses" the Back button: every time a card renders, it is gone.
    const strip = () => document.querySelectorAll('button[aria-label="Back to previous profile"]').forEach((b) => b.remove());
    const observer = new window.MutationObserver(strip);
    observer.observe(document.body, { childList: true, subtree: true });
    const gotos = [];
    const realGoto = page.goto;
    page.goto = async (url) => { gotos.push(url); return realGoto(url); };
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, startOnCurrentCard: { name: climbed.name }, seedEmail: climbed.email,
      maxDepth: Infinity, maxPeople: 1000, full: true,
    });
    observer.disconnect();
    assert.equal(summary.error, undefined);
    assert.ok(summary.lostBranches >= 1, `lostBranches ${summary.lostBranches}`);
    assert.ok(!gotos.some((u) => u.includes('renata')), 'never restarted from the typed seed');
    assert.ok(!gotos.some((u) => u.includes('helena')), 'the root has no e-mail to reopen it by');
  });
});


/* --- B: everything labelled on the real card is captured, per person --- */

test('the real card layout (Overview only: Email, Mobile, Company, Manager, local time, a decoy address) is read in full', { timeout: 60000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  const ME = 'me.crawler@contoso.com';
  await withTeams({ realCardLayout: true }, async (page) => {
    const graph = { people: {} };
    const climbed = await climbFrom(page, CONFIG, { seedEmail: LEAF, levels: 'top', graph, switchTimeoutMs: 1500 });
    assert.equal(climbed.email, 'helena.braga@contoso.com', 'the labelled Email, not the decoy');
    const steps = [];
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, startOnCurrentCard: { name: climbed.name }, seedEmail: climbed.email,
      ownEmails: [ME], maxDepth: 1, maxPeople: 50, full: true, onProgress: (e) => e.type === 'step' && steps.push(e.message),
    });
    assert.equal(summary.error, undefined);
    const byName = (n) => Object.values(graph.people).find((p) => p.displayName === n);

    const top = byName('Braga, Helena');
    assert.equal(top.email, 'helena.braga@contoso.com');
    assert.equal(top.phone, '+55 11 5550-0101');
    assert.equal(top.phoneLabel, 'Mobile', 'the phone type is the label');
    assert.equal(top.company, 'Contoso');
    assert.equal(top.campos['Current time'], '11:42 AM');
    assert.equal(top.campos.Manager, undefined, 'the CTO has no manager row');
    assert.equal(top.jobTitle, 'Chief Technology Officer');

    const rafael = byName('Nunes, Rafael');
    assert.equal(rafael.email, 'rafael.nunes@contoso.com');
    assert.equal(rafael.phone, '+55 11 5550-0102');
    assert.equal(rafael.campos.Manager, 'Braga, Helena', 'the manager as shown');
    assert.equal(rafael.company, 'Contoso');

    // Never mixing cards, never the decoy.
    for (const person of Object.values(graph.people)) {
      assert.notEqual(person.email, ME);
      assert.ok(!(person.outrosEmails ?? []).includes(ME), `${person.displayName} carries the decoy`);
      assert.ok(!JSON.stringify(person).includes(ME), JSON.stringify(person).slice(0, 900));
      if (person.crawledAt) {
        const fixture = PEOPLE.find((q) => `${q.last}, ${q.first}` === person.displayName);
        assert.equal(person.email, fixture.email, `${person.displayName} email`);
        assert.equal(person.phone, fixture.phone, `${person.displayName} phone`);
      }
    }
    assert.ok(
      steps.some((s) => /card e-mails seen: 2, rejected: 1 \(taken from the e-mail label\)/.test(s)),
      steps.filter((s) => /e-mail/.test(s)).join(' | '),
    );
  });
});

/* --- hop by hop (the nearest manager each time) and the startup retry --- */

test('climb hop by hop: with a Teams where ONLY the nearest manager can be clicked, "top" still arrives', { timeout: 60000 }, async () => {
  await withTeams({ nearestManagerOnly: true }, async (page) => {
    const { result, steps } = await climb(page, 'top');
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.email, 'helena.braga@contoso.com');
    assert.equal(result.hops, 3);
    assert.deepEqual(
      steps.filter((s) => /^hop /.test(s)),
      ['hop 1: climbing to Pacheco, Diego', 'hop 2: climbing to Nunes, Rafael', 'hop 3: climbing to Braga, Helena'],
    );
  });
});

test('climb hop by hop: N levels stops after N hops; a chain that ends earlier stops there with a note', { timeout: 60000 }, async () => {
  await withTeams({ nearestManagerOnly: true }, async (page) => {
    const { result, steps } = await climb(page, 2);
    assert.equal(result.email, 'rafael.nunes@contoso.com');
    assert.equal(result.hops, 2);
    assert.deepEqual(steps.filter((s) => /^hop /.test(s)), ['hop 1 of 2: climbing to Pacheco, Diego', 'hop 2 of 2: climbing to Nunes, Rafael']);
  });
  await withTeams({ nearestManagerOnly: true }, async (page) => {
    const { result, steps } = await climb(page, 3, { seedEmail: 'rafael.nunes@contoso.com' }); // only 1 manager above
    assert.equal(result.email, 'helena.braga@contoso.com');
    assert.equal(result.hops, 1);
    assert.ok(steps.some((s) => /only 1 manager\(s\) above, not 3/.test(s)), steps.join(' | '));
  });
});

test('startup: a card wiped by a late redraw of the chat is retried (deep link + card) and the climb still succeeds', { timeout: 60000 }, async () => {
  await withTeams({}, async (page) => {
    // Reproduces the race: the chat is re-rendered right after the first card opens, which closes it.
    let wiped = false;
    let seenCard = false;
    document.addEventListener('click', (event) => {
      if (!event.target.closest?.('[data-tid="chat-title-avatar"]') || seenCard) return;
      seenCard = true;
      window.dispatchEvent(new window.HashChangeEvent('hashchange'));
    });
    new window.MutationObserver(() => {
      if (seenCard && !document.querySelector('dialog[open]') && !wiped) wiped = true;
    }).observe(document.body, { childList: true, subtree: true });

    const { result, steps } = await climb(page, 1);
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.email, 'diego.pacheco@contoso.com');
    if (wiped) assert.ok(steps.some((s) => /climbing: retry 1 of 3/.test(s)), `wiped but no retry: ${steps.join(' | ')}`);
  });
});


/* --- the descent starts on the climbed card, whatever the name looks like --- */

const HELENA = 'helena.braga@contoso.com';
const ME_ADDRESS = 'me.crawler@contoso.com';

/** Climbs to the top and runs the unchanged descent (one level) on the card the climb left. */
async function climbThenCrawl(page, climbExtra = {}, crawlExtra = {}) {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  const graph = { people: {} };
  const steps = [];
  const climbed = await climbFrom(page, CONFIG, {
    seedEmail: LEAF, levels: 'top', graph, switchTimeoutMs: 4000, startupBackoffMs: [20, 20, 20], focusWaitMs: 1500,
    onProgress: (e) => steps.push(e.message), ...climbExtra,
  });
  assert.equal(climbed.error, undefined, JSON.stringify(climbed));
  const summary = await crawlOrgDom({
    page, config: CONFIG, graph, startOnCurrentCard: { name: climbed.name }, seedEmail: climbed.email, ownEmails: [ME_ADDRESS],
    maxDepth: 1, maxPeople: 50, full: true, onProgress: (e) => e.type === 'step' && steps.push(e.message), ...crawlExtra,
  });
  return { climbed, summary, graph, steps };
}

/** The starting person and each direct report were OPENED: crawledAt set, labelled fields read. */
function assertOpened(graph, startName, reportNames) {
  const find = (n) => Object.values(graph.people).find((p) => p.displayName === n);
  for (const name of [startName, ...reportNames]) {
    const node = find(name);
    assert.ok(node?.crawledAt, `${name} was opened (crawledAt)`);
    const fixture = PEOPLE.find((q) => `${q.last}, ${q.first}` === name) ?? {};
    if (fixture.email) assert.equal(node.email, fixture.email, `${name} email`);
    if (fixture.phone) assert.equal(node.phone, fixture.phone, `${name} phone`);
    assert.ok(!JSON.stringify(node).includes(ME_ADDRESS), `${name} carries the decoy`);
  }
}

test('accents, two surnames, a list that spells the name shorter than the card: the descent still runs and opens everybody', { timeout: 60000 }, async () => {
  const nameOverrides = {
    [HELENA]: { first: 'Helenê', last: 'Gonçalves Braga' },
    'rafael.nunes@contoso.com': { first: 'Cahê', last: 'Nunes-Lima de Souza' },
  };
  await withTeams({ realCardLayout: true, managerListShortNames: true, nameOverrides }, async (page) => {
    const { climbed, summary, graph } = await climbThenCrawl(page);
    assert.equal(climbed.name, 'Gonçalves Braga, Helenê', 'the name the CARD uses, not the list\'s shorter spelling');
    assert.equal(climbed.email, HELENA);
    assert.equal(summary.error, undefined);
    assert.ok(summary.visited >= 3, `visited ${summary.visited}`);
    assertOpened(graph, 'Gonçalves Braga, Helenê', ['Nunes-Lima de Souza, Cahê', 'Duarte, Camila']);
  });
});

test('a card that shows the WRONG person for a moment after the last hop settles within the window: the descent runs', { timeout: 60000 }, async () => {
  await withTeams({ realCardLayout: true, flickerFor: HELENA, flickerMs: 1200 }, async (page) => {
    const { climbed, summary, graph } = await climbThenCrawl(page, { settleWaitMs: 8000 });
    assert.equal(climbed.name, 'Braga, Helena');
    assert.equal(summary.error, undefined);
    assertOpened(graph, 'Braga, Helena', ['Nunes, Rafael', 'Duarte, Camila']);
  });
});

test('a card that stays wrong past the window: the LAST hop is repeated once, then the climb succeeds', { timeout: 60000 }, async () => {
  await withTeams({ realCardLayout: true, flickerFor: HELENA, flickerMs: 2000 }, async (page) => {
    const { climbed, summary, graph, steps } = await climbThenCrawl(page, { settleWaitMs: 500 });
    assert.ok(steps.some((s) => /repeating the last hop once/.test(s)), steps.filter((s) => /card|hop/.test(s)).join(' | '));
    assert.equal(climbed.name, 'Braga, Helena');
    assert.equal(summary.error, undefined);
    assertOpened(graph, 'Braga, Helena', ['Nunes, Rafael', 'Duarte, Camila']);
  });
});

test('startOnCurrentCard waits for a card that is still settling (and says nothing is wrong)', { timeout: 60000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({ realCardLayout: true, flickerFor: HELENA, flickerMs: 1000 }, async (page) => {
    const graph = { people: {} };
    await climbFrom(page, CONFIG, { seedEmail: LEAF, levels: 'top', graph, switchTimeoutMs: 4000, startupBackoffMs: [20, 20, 20], focusWaitMs: 1500, settleWaitMs: 10 })
      .catch(() => undefined);
    // Whatever the climb returned, the crawl itself polls: start it while the card may still flicker.
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, startOnCurrentCard: { name: 'Braga, Helena' }, seedEmail: HELENA, ownEmails: [ME_ADDRESS],
      maxDepth: 1, maxPeople: 50, full: true,
    });
    assert.equal(summary.error, undefined);
    assertOpened(graph, 'Braga, Helena', ['Nunes, Rafael']);
  });
});


/* --- a virtualized direct reports list: rows (and their buttons) exist only near the viewport --- */

test('virtualized list: a start card with 13 reports of which 4 are in the DOM at once enumerates AND opens all 13', { timeout: 60000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  const wide = WIDE_PEOPLE.slice(1);
  await withTeams({ org: 'wide', realCardLayout: true, virtualReports: { visible: 4 } }, async (page) => {
    // Sanity: the fixture really hides most rows.
    assert.ok(document.querySelectorAll('li').length < 13, 'nothing is rendered before the card opens');
    const graph = { people: {} };
    const steps = [];
    const climbed = await climbFrom(page, CONFIG, {
      seedEmail: wide.at(-1).email, levels: 'top', graph, switchTimeoutMs: 4000, startupBackoffMs: [20, 20, 20], focusWaitMs: 1500,
    });
    assert.equal(climbed.error, undefined, JSON.stringify(climbed));
    assert.equal(climbed.email, HELENA);
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, startOnCurrentCard: { name: climbed.name }, seedEmail: climbed.email, ownEmails: [ME_ADDRESS],
      maxDepth: 1, maxPeople: 50, full: true, onProgress: (e) => e.type === 'step' && steps.push(e.message),
    });
    assert.equal(summary.error, undefined);
    assert.equal(summary.skipped, 0, 'nothing "removed before the click": ' + steps.filter((s) => /vanished/.test(s)).join(' | '));
    assert.equal(summary.visited, 14, 'the start card plus all 13');
    assert.ok(steps.some((s) => /direct reports list scrolls: 13 found of 13 declared/.test(s)), steps.filter((s) => /scroll/.test(s)).join(' | '));
    for (const person of wide) {
      const node = Object.values(graph.people).find((p) => p.email === person.email);
      assert.ok(node?.crawledAt, `${person.email} opened`);
      assert.equal(node.phone, person.phone, `${person.email} phone`);
    }
    const top = Object.values(graph.people).find((p) => p.email === HELENA);
    assert.equal(top.directReports.length, 13);
  });
});

test('virtualized list: deeper levels too (a manager under the start card has the same list)', { timeout: 60000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({ org: 'wide', realCardLayout: true, virtualReports: { visible: 4 } }, async (page) => {
    const graph = { people: {} };
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, seedEmail: HELENA, ownEmails: [ME_ADDRESS], maxDepth: 2, maxPeople: 50, full: true,
    });
    assert.equal(summary.error, undefined);
    assert.equal(summary.skipped, 0);
    assert.equal(summary.visited, 14);
    assert.equal(Object.values(graph.people).filter((p) => p.crawledAt && p.email).length, 14);
  });
});


/* --- a direct report is opened by its ROW; the inner "View profile" button goes to the chat --- */

test('rows, not buttons: every report of the 13 is opened by its row and the "View profile" button is never clicked', { timeout: 60000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({ org: 'wide', realCardLayout: true }, async (page, _store, stats) => {
    const graph = { people: {} };
    const steps = [];
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, seedEmail: HELENA, ownEmails: [ME_ADDRESS], maxDepth: 1, maxPeople: 50, full: true,
      onProgress: (e) => e.type === 'step' && steps.push(e.message),
    });
    assert.equal(summary.error, undefined);
    assert.equal(summary.skipped, 0);
    assert.equal(summary.visited, 14);
    assert.equal(stats['button-chat'] ?? 0, 0, 'the inner button was never clicked (it opens the chat)');
    assert.ok(stats['view-synthetic'] >= 13, `rows were clicked (${stats['view-synthetic']})`);
    const opened = Object.values(graph.people).filter((p) => p.crawledAt);
    assert.equal(opened.length, 14, 'Opened == the people with reports plus the reports');
    for (const person of WIDE_PEOPLE) {
      const node = opened.find((p) => p.email === person.email);
      assert.ok(node, `${person.email} opened`);
      assert.equal(node.phone, person.phone);
    }
    assert.ok(!steps.some((s) => /did not switch the card/.test(s)), 'the row click worked first time');
  });
});

test('guard: clicking the inner "View profile" BUTTON (the old path) does NOT open the profile; it leaves the Organization tab for the chat', { timeout: 60000 }, async () => {
  await withTeams({ realCardLayout: true }, async (page, _store, stats) => {
    await climb(page, 'top'); // the card is on the CTO, whose reports have rows with a button each
    const before = await page.evaluate((arg) => {
      const section = [...document.querySelectorAll('section[aria-label]')].find((x) => /focus/i.test(x.getAttribute('aria-label')));
      return section.querySelector('[role="img"]').getAttribute('aria-label');
    }, null);
    const button = page.locator('section[aria-label] li button[aria-label="View profile of Nunes, Rafael"]').first();
    await button.click({ timeout: 3000 });
    await page.waitForTimeout(300);
    const after = await page.evaluate(() => ({
      tabs: [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent),
      focus: [...document.querySelectorAll('section[aria-label]')].find((x) => /focus/i.test(x.getAttribute('aria-label')))?.querySelector('[role="img"]')?.getAttribute('aria-label') ?? null,
    }));
    assert.equal(stats['button-chat'], 1);
    assert.deepEqual(after.tabs, ['Chat', 'Shared', 'Notes', 'Storyline'], 'the Organization tab is gone');
    assert.equal(after.focus, null, 'no person in focus: the profile did not open');
    assert.equal(before, 'Braga, Helena');
  });
});

for (const via of ['avatar', 'enter', 'dblclick']) {
  test(`fallback order: when only the ${via} opens a person, the crawl still opens everybody and learns it`, { timeout: 60000 }, async () => {
    const { crawlOrgDom } = await import('../core/crawlDom.js');
    await withTeams({ realCardLayout: true, rowOpenVia: via }, async (page, _store, stats) => {
      const graph = { people: {} };
      const steps = [];
      const summary = await crawlOrgDom({
        page, config: CONFIG, graph, seedEmail: HELENA, ownEmails: [ME_ADDRESS], maxDepth: 1, maxPeople: 50, full: true,
        focusCeilingMs: 600, onProgress: (e) => e.type === 'step' && steps.push(e.message),
      });
      assert.equal(summary.error, undefined);
      assert.equal(summary.skipped, 0);
      assert.equal(stats['button-chat'] ?? 0, 0, 'never the button');
      assertOpened(graph, 'Braga, Helena', ['Nunes, Rafael', 'Duarte, Camila']);
      // Only the first person pays for the ways that do not work: the winner goes first afterwards.
      const misses = steps.filter((s) => /^   row click did not switch/.test(s)).length;
      assert.equal(misses, 1, `row click failed ${misses} times: ${steps.filter((s) => /did not switch/.test(s)).join(' | ')}`);
    });
  });
}


/* --- tagReport: the row is found IN THE PAGE and tagged, not guessed by a selector --- */

/** Runs `fn` against a small hand-written DOM (no fixture), with the page globals tagReport needs. */
async function withHtml(html, fn) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { url: 'https://teams.microsoft.com/v2/' });
  const w = dom.window;
  w.Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 20 });
  w.Element.prototype.scrollIntoView = () => {};
  const saved = {};
  for (const k of ['document', 'window', 'getComputedStyle']) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: k === 'getComputedStyle' ? w[k].bind(w) : w[k], configurable: true, writable: true });
  }
  try {
    return await fn(w.document);
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
      else delete globalThis[k];
    }
    w.close();
  }
}
const avatar = (name) => `<span role="img" aria-label="${name}"></span>`;
const tagged = (doc) => [...doc.querySelectorAll('[data-toc-open="1"]')];

test('tagReport: the row is the nearest row-like ancestor of the avatar (a role=button container, not the <li>), tagged once', { timeout: 10000 }, async () => {
  const html = `<section aria-label="Direct reports"><ul>
    <li id="a"><div role="button" aria-label="View profile of A" id="boxA"><div><div>${avatar('A, Ann')}</div></div><button aria-label="View profile of A, Ann"></button></div></li>
    <li id="b"><div role="button" aria-label="View profile of B" id="boxB"><div><div>${avatar('B, Bob')}</div></div><button aria-label="View profile of B, Bob"></button></div></li>
  </ul></section>`;
  await withHtml(html, async (doc) => {
    const r = tagReport({ avatarLabel: 'B, Bob', index: 0 });
    assert.equal(r.found, true);
    assert.equal(r.tag, 'div');
    assert.equal(r.hasRole, true);
    assert.deepEqual(tagged(doc).map((e) => e.id), ['boxB'], 'the container, not the li and not the button');
    assert.equal(doc.querySelector('[data-toc-open-avatar="1"]').getAttribute('aria-label'), 'B, Bob');
    // Tagging another person MOVES the tag: never two at once.
    tagReport({ avatarLabel: 'A, Ann', index: 0 });
    assert.deepEqual(tagged(doc).map((e) => e.id), ['boxA']);
    assert.equal(doc.querySelectorAll('[data-toc-open-avatar="1"]').length, 1);
    assert.equal(tagReport({ action: 'alive' }).alive, true);
    tagReport({ action: 'clear' });
    assert.equal(doc.querySelectorAll('[data-toc-open],[data-toc-open-avatar]').length, 0, 'no tag leaks');
    assert.equal(tagReport({ action: 'alive' }).alive, false);
  });
});

test('tagReport: namesakes are told apart by the occurrence of the avatar label (index)', { timeout: 10000 }, async () => {
  const html = `<section aria-label="Direct reports"><ul>
    <li id="x1">${avatar('Ferraz, Aline')}</li><li id="y">${avatar('Other, Person')}</li><li id="x2">${avatar('Ferraz, Aline')}</li>
  </ul></section>`;
  await withHtml(html, async (doc) => {
    tagReport({ avatarLabel: 'Ferraz, Aline', index: 1 });
    assert.deepEqual(tagged(doc).map((e) => e.id), ['x2']);
    tagReport({ avatarLabel: 'Ferraz, Aline', index: 0 });
    assert.deepEqual(tagged(doc).map((e) => e.id), ['x1']);
    assert.equal(tagReport({ avatarLabel: 'Nobody, Here', index: 0 }).found, false);
  });
});

test('tagReport: a native <button> wrapping the avatar is never the row (it is "View profile", which opens the chat); no li and no role falls back to the structure', { timeout: 10000 }, async () => {
  const wrapped = `<section aria-label="Direct reports"><ul>
    <li id="r1"><button aria-label="View profile of A, Ann">${avatar('A, Ann')}</button></li>
    <li id="r2"><button aria-label="View profile of B, Bob">${avatar('B, Bob')}</button></li></ul></section>`;
  await withHtml(wrapped, async (doc) => {
    tagReport({ avatarLabel: 'A, Ann', index: 0 });
    assert.deepEqual(tagged(doc).map((e) => e.id), ['r1']);
  });
  const bare = `<section aria-label="Direct reports"><div>
    <div id="p1"><div><div>${avatar('A, Ann')}</div></div></div><div id="p2"><div><div>${avatar('B, Bob')}</div></div></div></div></section>`;
  await withHtml(bare, async (doc) => {
    tagReport({ avatarLabel: 'B, Bob', index: 0 });
    assert.deepEqual(tagged(doc).map((e) => e.id), ['p2'], 'the child of whatever holds all the avatars');
  });
});

test('the OLD selector assumption (a click on the <li> that has the avatar) opens nobody here; the tagged row does', { timeout: 60000 }, async () => {
  await withTeams({ realCardLayout: true }, async (page, _store, stats) => {
    await climb(page, 'top');
    const focus = () => page.evaluate(() => {
      const s = [...document.querySelectorAll('section[aria-label]')].find((x) => /focus/i.test(x.getAttribute('aria-label')));
      return s?.querySelector('[role="img"]')?.getAttribute('aria-label') ?? null;
    });
    assert.equal(await focus(), 'Braga, Helena');

    // The old way: a locator on the li that holds the avatar, a click dispatched on THAT element.
    await page.locator('section[aria-label] li:has([role="img"][aria-label="Nunes, Rafael"]):not(:has(li))').first().click({ timeout: 3000 });
    await page.waitForTimeout(300);
    assert.equal(await focus(), 'Braga, Helena', 'nothing opened: the handler is on the row container inside the li');
    assert.equal(stats['view-synthetic'] ?? 0, 0);

    // The new way: tag the row from the avatar, click the tag.
    const tag = await page.evaluate(tagReport, { avatarLabel: 'Nunes, Rafael', index: 0 });
    assert.equal(tag.found, true);
    await page.locator('[data-toc-open="1"]').first().click({ timeout: 3000 });
    await page.waitForFunction(() => /Rafael Nunes/.test(document.querySelector('dialog h1')?.textContent ?? ''), undefined, { timeout: 3000 });
    assert.equal(stats['view-synthetic'], 1);
    assert.equal(stats['button-chat'] ?? 0, 0);
  });
});

/* --- the contact fields are on the Profile tab, and "Back" mostly does not go back --- */

test('profile tab: Email and Mobile are read from the Profile tab (never the Organization tab), at every level', { timeout: 60000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({ realCardLayout: true, profileTab: true }, async (page) => {
    const graph = { people: {} };
    const climbed = await climbFrom(page, CONFIG, { seedEmail: LEAF, levels: 'top', graph, switchTimeoutMs: 4000, startupBackoffMs: [20, 20, 20], focusWaitMs: 1500 });
    assert.equal(climbed.error, undefined, JSON.stringify(climbed));
    assert.equal(climbed.email, HELENA, 'the climbed card\'s e-mail comes from its Profile tab');
    const steps = [];
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, startOnCurrentCard: { name: climbed.name }, seedEmail: climbed.email, ownEmails: [ME_ADDRESS],
      maxDepth: 2, maxPeople: 50, full: true, onProgress: (e) => e.type === 'step' && steps.push(e.message),
    });
    assert.equal(summary.error, undefined);
    assert.ok(steps.some((s) => /tab "Profile": \d+ fields, \d e-mails, 1 phones/.test(s)), steps.filter((s) => /tab "/.test(s)).slice(0, 4).join(' | '));
    assert.ok(!steps.some((s) => /tab "Organization"/.test(s)), 'the Organization tab is not read for fields');
    assertOpened(graph, 'Braga, Helena', ['Nunes, Rafael', 'Duarte, Camila', 'Tavares, Bruno', 'Menezes, Larissa']);
  });
});

test('back that rarely goes back: the parent is reopened by its e-mail, every sibling is opened, 0 lost branches', { timeout: 60000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({ org: 'wide', realCardLayout: true, profileTab: true, backWorksEvery: 4 }, async (page, _store, stats) => {
    const graph = { people: {} };
    const gotos = [];
    const realGoto = page.goto;
    page.goto = async (url) => { gotos.push(url); return realGoto(url); };
    const steps = [];
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, seedEmail: HELENA, ownEmails: [ME_ADDRESS], maxDepth: 1, maxPeople: 50, full: true,
      focusCeilingMs: 800, onProgress: (e) => e.type === 'step' && steps.push(e.message),
    });
    assert.equal(summary.error, undefined);
    assert.equal(summary.lostBranches, 0);
    assert.equal(summary.skipped, 0);
    assert.equal(summary.visited, 14);
    assert.ok(summary.recovered >= 6, `Back failed most of the time, so the crawl recovered (${summary.recovered})`);
    // The parent is the root here, so the first choice is the cheap reopen from its own chat; either way it is
    // reopened by who it is (chat of its e-mail), never by Back.
    assert.ok(steps.some((s) => /went back to the starting person without reloading Teams|back on Braga, Helena/.test(s)), steps.filter((s) => /back|reopen/i.test(s)).join(' | '));
    assert.ok(steps.some((s) => /"back" has not worked/.test(s)), 'it stops paying the Back wait once Back is known to fail');
    void gotos;
    assert.equal(stats['button-chat'] ?? 0, 0);
    for (const person of WIDE_PEOPLE) {
      const node = Object.values(graph.people).find((p) => p.email === person.email);
      assert.ok(node?.crawledAt, `${person.email} opened`);
      assert.equal(node.phone, person.phone, `${person.email} phone (from the Profile tab)`);
    }
  });
});

test('back that rarely goes back, and the start card has no e-mail: the climb is repeated to get back to it', { timeout: 180000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({ org: 'wide', realCardLayout: true, profileTab: true, backWorksEvery: 4, hideEmailFor: [HELENA] }, async (page) => {
    const graph = { people: {} };
    const seed = WIDE_PEOPLE.at(-1).email;
    const opts = { seedEmail: seed, levels: 'top', graph, switchTimeoutMs: 4000, startupBackoffMs: [20, 20, 20], focusWaitMs: 1500 };
    const climbed = await climbFrom(page, CONFIG, opts);
    assert.equal(climbed.error, undefined, JSON.stringify(climbed));
    assert.equal(climbed.email, undefined, 'the start card shows no e-mail');
    let reclimbs = 0;
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, startOnCurrentCard: { name: climbed.name }, ownEmails: [ME_ADDRESS],
      reopenRoot: async () => {
        reclimbs += 1;
        const again = await climbFrom(page, CONFIG, opts);
        return !again.error && !again.stopped;
      },
      maxDepth: 1, maxPeople: 50, full: true, focusCeilingMs: 800,
    });
    assert.equal(summary.error, undefined);
    assert.ok(reclimbs >= 1, 'the root was reached again by climbing');
    assert.equal(summary.lostBranches, 0);
    assert.equal(summary.skipped, 0);
    const opened = Object.values(graph.people).filter((p) => p.crawledAt);
    assert.equal(opened.length, 14);
  });
});

test('back that rarely goes back, deeper levels: a manager in the middle is reopened by ITS e-mail (read from its Profile tab)', { timeout: 180000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({ realCardLayout: true, profileTab: true, backWorksEvery: 4 }, async (page) => {
    const graph = { people: {} };
    const gotos = [];
    const realGoto = page.goto;
    page.goto = async (url) => { gotos.push(url); return realGoto(url); };
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, seedEmail: HELENA, ownEmails: [ME_ADDRESS], maxDepth: Infinity, maxPeople: 50, full: true,
      focusCeilingMs: 800,
    });
    assert.equal(summary.error, undefined);
    assert.equal(summary.lostBranches, 0);
    assert.equal(summary.skipped, 0);
    assert.equal(summary.visited, PEOPLE.length, 'everybody, across all levels');
    assert.ok(gotos.some((u) => u.includes('rafael.nunes')) || gotos.some((u) => u.includes('bruno.tavares')), 'a middle manager was reopened through its deep link');
    for (const person of PEOPLE) {
      const node = Object.values(graph.people).find((p) => p.email === person.email);
      assert.ok(node?.crawledAt, `${person.email} opened`);
      assert.equal(node.phone, person.phone);
    }
  });
});

/* --- the descent keeps knowing where it is --- */

/** Every opened person is the right one with the right fields, and the tree is the fixture's. */
function assertExactTree(graph, people, steps) {
  const byEmail = (email) => Object.values(graph.people).find((p) => p.email === email);
  for (const person of people) {
    const node = byEmail(person.email);
    assert.ok(node?.crawledAt, `${person.email} opened`);
    assert.equal(node.phone, person.phone, `${person.email} phone`);
    assert.equal(node.displayName, `${person.last}, ${person.first}`, `${person.email} name`);
    assert.ok(!JSON.stringify(node).includes(ME_ADDRESS), `${person.email} carries the decoy`);
    const manager = node.managerKey ? graph.people[node.managerKey] : undefined;
    const wanted = people.find((q) => q.email === person.manager);
    assert.equal(manager?.email, wanted?.email, `${person.email} manager (no wrong attribution)`);
  }
  assert.ok(!steps.some((s) => /ignored that data/.test(s)), `data was discarded: ${steps.filter((s) => /ignored that data/.test(s)).join(' | ')}`);
}

test('desync: Back lands on the grandparent now and then, some opens land on the chat, Back often does nothing: every person is still opened, exactly', { timeout: 180000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({ realCardLayout: true, profileTab: true, backWorksEvery: 2, backWrongEvery: 2, chatOpenEvery: 5 }, async (page, _store, stats) => {
    const graph = { people: {} };
    const steps = [];
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, seedEmail: HELENA, ownEmails: [ME_ADDRESS], maxDepth: Infinity, maxPeople: 50, full: true,
      focusCeilingMs: 800, onProgress: (e) => e.type === 'step' && steps.push(e.message),
    });
    assert.equal(summary.error, undefined);
    assert.equal(summary.lostBranches, 0, steps.filter((s) => /lost|could not get back/.test(s)).join(' | '));
    assert.equal(summary.skipped, 0, steps.filter((s) => /vanished|did not open/.test(s)).join(' | '));
    assert.equal(summary.visited, PEOPLE.length);
    assert.equal(stats['button-chat'] ?? 0, 0);
    assertExactTree(graph, PEOPLE, steps);
    // The desync really happened and was handled by going back to the right card.
    assert.ok(steps.some((s) => /not on .*'s card|going back to|did not land|reopening .* without|back on /.test(s)), 'the recovery was exercised: ' + steps.filter((s) => /back|reopen/i.test(s)).slice(0, 5).join(' | '));
  });
});

test('desync: the same for a wide start card (13 reports) with Back wrong half of the time', { timeout: 120000 }, async () => {
  const { crawlOrgDom } = await import('../core/crawlDom.js');
  await withTeams({ org: 'wide', realCardLayout: true, profileTab: true, backWorksEvery: 3, backWrongEvery: 2, chatOpenEvery: 6 }, async (page) => {
    const graph = { people: {} };
    const steps = [];
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, seedEmail: HELENA, ownEmails: [ME_ADDRESS], maxDepth: 1, maxPeople: 50, full: true,
      focusCeilingMs: 800, onProgress: (e) => e.type === 'step' && steps.push(e.message),
    });
    assert.equal(summary.error, undefined);
    assert.equal(summary.lostBranches, 0);
    assert.equal(summary.skipped, 0, steps.filter((s) => /vanished|did not open|landed elsewhere/.test(s)).join(' | '));
    assert.equal(summary.visited, WIDE_PEOPLE.length);
    assertExactTree(graph, WIDE_PEOPLE, steps);
  });
});
