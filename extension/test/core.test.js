/**
 * Tests for extension/core.
 *
 * 1. The legacy tests that apply to the copied modules (scrape, identity, csv,
 *    extract, scope, match, pacing) live in ./ported/, unchanged except for
 *    import paths, and are loaded here so they run as part of this file.
 * 2. The two things DESIGN changed in crawlDom.js: the {origin} deep link and
 *    the hybrid click escalation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import './ported/scrape.js';
import './ported/identity.js';
import './ported/csv.js';
import './ported/extract.js';
import './ported/scope.js';
import './ported/match.js';
import './ported/pacing.js';
import { crawlOrgDom, climbFrom } from '../core/crawlDom.js';
import { formatProgress } from '../core/crawler-core.js';
import { createStore, bindStore } from '../core/store.js';
import { makeArea } from './fakes.js';

const CHAT_MARKERS = /chat-title|participant-/;
const TRIGGER = '[data-tid="chat-title-avatar"]';

/**
 * A page that behaves like the Teams header just enough for crawlOrgDom to try
 * to open the profile card, and stops the crawl as soon as it succeeds.
 *
 * A DOM (synthetic) click on the trigger does nothing; a trusted one opens the
 * card. That is the failure the escalation exists for. The waits resolve
 * instantly, so the 12 s card wait costs nothing here.
 */
function fakeTeams({ origin = 'https://teams.cloud.microsoft', driver } = {}) {
  const page = {
    gotos: [],
    clicks: [],
    originCalls: 0,
    chatOpen: false,
    cardOpen: false,
    driver,
    async origin() {
      page.originCalls += 1;
      return origin;
    },
    async goto(url) {
      page.gotos.push(url);
      page.chatOpen = true;
    },
    async waitForTimeout() {},
    async evaluate() {
      return [];
    },
    keyboard: { press: async () => {} },
    getByLabel: () => locator('back'),
    locator: (selector) => locator(selector),
  };

  function locator(selector) {
    const isTab = selector === '[role="tab"]';
    const loc = {
      first: () => loc,
      nth: () => loc,
      filter: () => loc,
      async count() {
        return isTab && page.cardOpen ? 1 : 0;
      },
      async getAttribute() {
        return 'true';
      },
      async isVisible() {
        if (isTab) return page.cardOpen;
        if (CHAT_MARKERS.test(selector)) return page.chatOpen;
        return selector === TRIGGER;
      },
      async waitFor() {
        if (!(await loc.isVisible())) throw new Error('timeout');
      },
      async hover() {},
      async click() {
        const mode = page.driver?.mode ?? 'dom';
        page.clicks.push({ selector, mode });
        if (selector === TRIGGER && mode === 'trusted') page.cardOpen = true;
      },
    };
    return loc;
  }
  return page;
}

/** A driver like driver/page.js exposes: starts in DOM mode and can escalate once. */
function fakeDriver({ escalates = true, available = true } = {}) {
  const driver = {
    mode: 'dom',
    escalations: 0,
    canEscalate: () => available && driver.mode === 'dom',
    async escalate() {
      driver.escalations += 1;
      if (!escalates) return false;
      driver.mode = 'trusted';
      return true;
    },
  };
  return driver;
}

const config = (personDeepLink) => ({
  personDeepLink,
  profileCardTriggers: [TRIGGER],
  profileCardHovers: [],
  profileMenuTriggers: [],
});

async function crawl(page, personDeepLink = '{origin}/_#/l/chat/0/0?users={email}') {
  const steps = [];
  // crawlOrgDom saves through the module-level store, as the router binds it.
  bindStore(createStore({ area: makeArea() }), 'acme');
  const summary = await crawlOrgDom({
    page,
    config: config(personDeepLink),
    graph: { people: {} },
    seedEmail: 'ana.souza@example.com',
    maxDepth: 1,
    // The card opening is all these tests look at: stop before reading the org panel.
    shouldStop: () => page.cardOpen,
    startupBackoffMs: [1, 1, 1], // the fake waits are instant anyway
    onProgress: (event) => event.type === 'step' && steps.push(event.message),
  });
  return { summary, steps };
}

/* --- {origin} deep link --- */

test('the deep link takes its origin from the Teams tab (teams.cloud.microsoft)', async () => {
  const page = fakeTeams({ origin: 'https://teams.cloud.microsoft', driver: fakeDriver() });
  await crawl(page);
  assert.equal(page.gotos[0], 'https://teams.cloud.microsoft/_#/l/chat/0/0?users=ana.souza%40example.com');
});

test('the same template on teams.microsoft.com gives the original v0.3.1 link', async () => {
  const page = fakeTeams({ origin: 'https://teams.microsoft.com', driver: fakeDriver() });
  await crawl(page);
  assert.equal(page.gotos[0], 'https://teams.microsoft.com/_#/l/chat/0/0?users=ana.souza%40example.com');
});

test('a template without {origin} (an old company override) keeps working and never asks for the origin', async () => {
  const page = fakeTeams({ driver: fakeDriver() });
  await crawl(page, 'https://teams.microsoft.com/_#/l/chat/0/0?users={email}');
  assert.equal(page.gotos[0], 'https://teams.microsoft.com/_#/l/chat/0/0?users=ana.souza%40example.com');
  assert.equal(page.originCalls, 0);
});

test('the shipped selectors.json uses the {origin} template', async () => {
  const { readFileSync } = await import('node:fs');
  const shipped = JSON.parse(readFileSync(new URL('../config/selectors.json', import.meta.url), 'utf8'));
  assert.equal(shipped.personDeepLink, '{origin}/_#/l/chat/0/0?users={email}');
  assert.equal(shipped.teamsUrl, 'https://teams.microsoft.com/v2/');
  assert.ok(shipped.orgTabTriggers.includes('[role="tab"]:has-text("Organization")'));
});

/* --- hybrid escalation (DESIGN section 4) --- */

test('a card that does not open with DOM clicks is retried once with trusted clicks', async () => {
  const driver = fakeDriver();
  const page = fakeTeams({ driver });
  const { summary, steps } = await crawl(page);

  assert.equal(summary.error, undefined, 'the crawl got past the card');
  assert.equal(driver.escalations, 1);
  assert.deepEqual(page.clicks.map((c) => c.mode), ['dom', 'trusted'], 'one DOM attempt, then one trusted attempt');
  assert.ok(steps.includes('switching to trusted clicks (chrome.debugger)'));
  // The failed DOM attempt is reported before the switch, the success after it.
  assert.ok(
    steps.indexOf(`click on ${TRIGGER} did not open the card, trying the next one`) <
      steps.indexOf('switching to trusted clicks (chrome.debugger)'),
  );
  assert.ok(steps.some((s) => s.startsWith('profile card opened and confirmed')));
});

test('when DOM clicks already work there is no escalation', async () => {
  const driver = fakeDriver();
  const page = fakeTeams({ driver });
  // This page's DOM clicks work.
  const real = page.locator;
  page.locator = (selector) => {
    const loc = real(selector);
    if (selector === TRIGGER) loc.click = async () => { page.clicks.push({ selector, mode: 'dom' }); page.cardOpen = true; };
    return loc;
  };
  const { summary, steps } = await crawl(page);
  assert.equal(summary.error, undefined);
  assert.equal(driver.escalations, 0);
  assert.ok(!steps.includes('switching to trusted clicks (chrome.debugger)'));
});

test('without an escalation path (debugger not granted) the failure is reported as before', async () => {
  const driver = fakeDriver({ available: false });
  const page = fakeTeams({ driver });
  const { summary, steps } = await crawl(page);
  assert.match(summary.error, /could not open the profile card/);
  assert.equal(driver.escalations, 0);
  assert.equal(page.clicks.length, 4, 'the first try plus three startup retries, none of them escalating');
  assert.ok(steps.some((s) => /retry 3 of 3 in/.test(s)));
  assert.ok(!steps.includes('switching to trusted clicks (chrome.debugger)'));
});

test('a page with no driver object at all (plain Playwright page) behaves exactly like v0.3.1', async () => {
  const page = fakeTeams({ driver: undefined });
  const { summary } = await crawl(page);
  assert.match(summary.error, /could not open the profile card/);
  assert.equal(page.clicks.length, 4, 'the first try plus three startup retries');
});

test('escalate() that fails (attach refused) does not retry, and does not loop', async () => {
  const driver = fakeDriver({ escalates: false });
  const page = fakeTeams({ driver });
  const { summary } = await crawl(page);
  assert.match(summary.error, /could not open the profile card/);
  assert.equal(driver.escalations, 4, 'one failed escalation per startup attempt (the real driver remembers a refusal)');
  assert.equal(page.clicks.length, 4, 'no second click inside an attempt after a failed escalation');
});

test('if trusted clicks fail too, it gives up after exactly one retry', async () => {
  const driver = fakeDriver();
  const page = fakeTeams({ driver });
  const real = page.locator;
  page.locator = (selector) => {
    const loc = real(selector);
    if (selector === TRIGGER) loc.click = async () => { page.clicks.push({ selector, mode: page.driver.mode }); };
    return loc;
  };
  const { summary } = await crawl(page);
  assert.match(summary.error, /could not open the profile card/);
  assert.equal(driver.escalations, 1);
  assert.deepEqual(page.clicks.map((c) => c.mode), ['dom', 'trusted', 'trusted', 'trusted', 'trusted'], 'one escalation, then trusted through the startup retries');
});

test('climb startup: a card that never opens is retried three times (each logged), then fails naming the step', { timeout: 10000 }, async () => {
  const page = fakeTeams({ driver: undefined });
  const steps = [];
  bindStore(createStore({ area: makeArea() }), 'acme');
  const result = await climbFrom(page, config('{origin}/_#/l/chat/0/0?users={email}'), {
    seedEmail: 'ana.souza@example.com', levels: 1, graph: { people: {} }, startupBackoffMs: [1, 2, 3],
    onProgress: (e) => e.type === 'step' && steps.push(e.message),
  });
  assert.match(result.error, /^climb failed at step "open the starting person's card"/);
  assert.equal(page.gotos.length, 4, 'the first try plus three retries of the deep link');
  assert.deepEqual(
    steps.filter((s) => /retry \d of 3/.test(s)).map((s) => s.match(/retry \d of 3/)[0]),
    ['retry 1 of 3', 'retry 2 of 3', 'retry 3 of 3'],
  );
});

/* --- helpers that the router depends on --- */

test('formatProgress shows the escalation step like any other step', () => {
  assert.equal(formatProgress({ type: 'step', message: 'switching to trusted clicks (chrome.debugger)' }), '   . switching to trusted clicks (chrome.debugger)');
});

test('crawler-core no longer ships the network-capture seed resolver', async () => {
  const core = await import('../core/crawler-core.js');
  assert.equal(core.resolveSeed, undefined);
  assert.equal(typeof core.resolveScope, 'function');
  assert.equal(typeof core.scoreMatch, 'function');
});
