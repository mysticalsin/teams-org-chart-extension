import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRouter, parseBody, tileWindows, freeArea, createWorkerWindow, LOCK_KEY, LOCK_STALE_MS } from '../router.js';
import { createStore } from '../core/store.js';
import { makeChrome, graphWith } from './fakes.js';

const CONFIG = JSON.parse(readFileSync(new URL('../config/selectors.json', import.meta.url), 'utf8'));

/**
 * A router wired to fakes. `crawl` replaces crawlOrgDom; by default it reports a
 * visit, saves nobody, and returns a small summary. The fake page records what
 * the router told its driver.
 */
function setup({ tabs = [], grantDebugger = true, crawl, loggedIn = true, clock, chrome: shared, waitForLogin, ownerPrefix = 'owner', screen } = {}) {
  const chrome = shared ?? makeChrome({ tabs, grantDebugger });
  // Fake interval: the test fires the heartbeat by hand instead of waiting 5 s.
  const timers = { active: new Set(), started: 0 };
  const setIntervalFn = (fn) => {
    const timer = { fn };
    timers.active.add(timer);
    timers.started += 1;
    return timer;
  };
  const clearIntervalFn = (timer) => timers.active.delete(timer);
  const tick = async () => {
    for (const t of [...timers.active]) await t.fn();
  };
  const store = createStore({ area: chrome.storage.local });
  const makeDriver = () => {
    const d = {
      trusted: undefined,
      detached: 0,
      focusEmulations: 0,
      setTrustedAvailable(v) { d.trusted = v; },
      canEscalate: () => false,
      escalate: async () => false,
      async focusEmulation() { d.focusEmulations += 1; },
      async detach() { d.detached += 1; },
    };
    return d;
  };
  const driver = makeDriver();
  const drivers = [];
  const pages = [];
  const seen = { crawls: [], logins: 0 };
  let n = 0;
  const router = createRouter({
    chromeApi: chrome,
    store,
    loadBaseConfig: async () => structuredClone(CONFIG),
    createPage: (tabId, options) => {
      const pageDriver = pages.length === 0 ? driver : makeDriver();
      drivers.push(pageDriver);
      const page = { tabId, options, driver: pageDriver, url: () => 'https://teams.microsoft.com/v2/', goto: async () => {} };
      pages.push(page);
      return page;
    },
    findTeamsTab: async (api) => (await api.tabs.query({})).find((t) => /teams\./.test(t.url ?? '')),
    waitForLogin:
      waitForLogin ??
      (async () => {
        seen.logins += 1;
        return loggedIn;
      }),
    crawlOrgDom:
      crawl ??
      (async (args) => {
        seen.crawls.push(args);
        args.onProgress({ type: 'visit', visited: 1, maxPeople: args.maxPeople, depth: 0, label: args.seedEmail });
        return { total: 1, visited: 1, remaining: 0 };
      }),
    newId: () => `${ownerPrefix}-${(n += 1)}`,
    getScreen: () => screen ?? { availWidth: 1200, availHeight: 800, availLeft: 0, availTop: 0 },
    now: clock ?? (() => Date.now()),
    setIntervalFn,
    clearIntervalFn,
  });
  return { router, chrome, store, driver, drivers, pages, seen, timers, tick };
}

const get = (router, path) => router.handle({ method: 'GET', path });
const post = (router, path, body) =>
  router.handle({ method: 'POST', path, body: typeof body === 'string' ? body : JSON.stringify(body ?? {}) });
const json = (res) => JSON.parse(res.body);

async function withCompany(env, name = 'Acme') {
  const res = await post(env.router, '/api/companies/new', { name });
  assert.equal(res.status, 200, res.body);
  return json(res).company;
}

/* --- response shapes, derived from legacy/src/server.js --- */

test('GET /api/org: an empty graph is { people: {} }, a stored one comes back as it is', async () => {
  const env = setup();
  let res = await get(env.router, '/api/org');
  assert.equal(res.status, 200);
  assert.match(res.headers['Content-Type'], /^application\/json/);
  assert.deepEqual(json(res), { people: {} });

  await withCompany(env);
  env.store.saveGraph('acme', graphWith(2));
  await env.store.flush();
  res = await get(env.router, '/api/org');
  assert.equal(Object.keys(json(res).people).length, 2);
});

test('GET /api/companies: { companies, active } with active null when there is none', async () => {
  const env = setup();
  assert.deepEqual(json(await get(env.router, '/api/companies')), { companies: [], active: null });
  await withCompany(env);
  const body = json(await get(env.router, '/api/companies'));
  assert.equal(body.active, 'acme');
  // lastCrawl is undefined until a crawl ran, so it vanishes from the JSON, as in server.js.
  assert.deepEqual(
    Object.keys(body.companies[0]).sort(),
    ['crawled', 'createdAt', 'hasLogo', 'hasSelectors', 'name', 'people', 'slug'],
  );
});

test('POST /api/companies/new answers { company } and makes it active', async () => {
  const env = setup();
  const res = await post(env.router, '/api/companies/new', { name: 'Acme Ltd.' });
  assert.equal(res.status, 200);
  const { company } = json(res);
  assert.equal(company.slug, 'acme-ltd');
  assert.equal(company.name, 'Acme Ltd.');
  assert.equal(await env.store.activeCompany({ fallback: false }), 'acme-ltd');
});

test('company actions: validation errors have the legacy status and message', async () => {
  const env = setup();
  const acme = await withCompany(env);
  const err = async (action, body) => {
    const res = await post(env.router, `/api/companies/${action}`, body);
    return [res.status, json(res).error];
  };
  assert.deepEqual(await err('new', { name: '!!!' }), [400, 'I need a name with at least one letter or digit.']);
  assert.deepEqual(await err('active', {}), [400, 'company missing']);
  assert.deepEqual(await err('active', { slug: '' }), [400, 'company missing']);
  assert.deepEqual(await err('active', { slug: 'nobody' }), [404, 'unknown company']);
  assert.deepEqual(await err('rename', { slug: acme.slug, name: ' ' }), [400, 'I need a name.']);
  assert.deepEqual(await err('remove', { slug: acme.slug }), [400, 'confirmation missing']);
  assert.deepEqual(await err('remove', { slug: acme.slug, confirm: 'yes' }), [400, 'confirmation missing']);
});

test('remove only accepts the slug of a listed company (legacy server.test.js)', async () => {
  const env = setup();
  const acme = await withCompany(env, 'Acme');
  await withCompany(env, 'Beta');
  for (const body of [
    { confirm: true },
    { confirm: true, slug: '' },
    { confirm: true, slug: '.' },
    { confirm: true, slug: '..' },
    { confirm: true, slug: `${acme.slug}/..` },
    { confirm: true, slug: ['acme'] },
    { confirm: true, slug: 'nobody' },
  ]) {
    const res = await post(env.router, '/api/companies/remove', body);
    assert.ok(res.status >= 400 && res.status < 500, `${JSON.stringify(body)} -> ${res.status}`);
  }
  assert.equal((await env.store.listCompanies()).length, 2);
});

test('rename answers { company }; remove answers { removed, active } and does not persist the guess', async () => {
  const env = setup();
  const acme = await withCompany(env, 'Acme');
  const beta = await withCompany(env, 'Beta');
  const renamed = json(await post(env.router, '/api/companies/rename', { slug: acme.slug, name: 'Acme 2' }));
  assert.equal(renamed.company.name, 'Acme 2');

  const removed = await post(env.router, '/api/companies/remove', { slug: beta.slug, confirm: true });
  assert.equal(removed.status, 200);
  assert.deepEqual(json(removed), { removed: 'Beta', active: 'acme' }, 'the screen still gets a company to show');
  assert.equal(await env.store.activeCompany({ fallback: false }), undefined, 'the guess is not stored as the user choice');

  assert.equal((await post(env.router, '/api/companies/active', { slug: 'acme' })).status, 200);
  assert.equal(await env.store.activeCompany({ fallback: false }), 'acme');
});

test('bodies: invalid JSON, non-objects and oversize have the legacy answers', async () => {
  const env = setup();
  assert.deepEqual(parseBody('{'), { status: 400, error: 'the request body is not valid JSON' });
  assert.deepEqual(parseBody('[1]'), { status: 400, error: 'the request body must be a JSON object' });
  assert.deepEqual(parseBody('null'), { status: 400, error: 'the request body must be a JSON object' });
  assert.deepEqual(parseBody(''), { body: {} });
  assert.equal(parseBody('x'.repeat(1_000_001)).status, 413);
  const res = await post(env.router, '/api/companies/new', '{');
  assert.deepEqual([res.status, json(res).error], [400, 'the request body is not valid JSON']);
});

test('logo: always 404 { error: "no logo" } in v1; an undecodable slug is 400', async () => {
  const env = setup();
  const acme = await withCompany(env);
  const res = await get(env.router, `/api/companies/${acme.slug}/logo`);
  assert.deepEqual([res.status, json(res)], [404, { error: 'no logo' }]);
  const bad = await get(env.router, '/api/companies/%E0%A4%A/logo');
  assert.deepEqual([bad.status, json(bad)], [400, { error: 'bad company name' }]);
});

test('GET /api/csv: 409 when empty; otherwise ; separated with BOM and a per-company file name', async () => {
  const env = setup();
  await withCompany(env);
  let res = await get(env.router, '/api/csv');
  assert.deepEqual([res.status, json(res)], [409, { error: 'no people collected yet' }]);

  env.store.saveGraph('acme', {
    people: { 'a@x.com': { key: 'a@x.com', displayName: 'Ana', email: 'a@x.com', directReports: [] } },
  });
  await env.store.flush();
  res = await get(env.router, '/api/csv');
  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Type'], 'text/csv; charset=utf-8');
  assert.equal(res.headers['Content-Disposition'], 'attachment; filename="org-chart-acme.csv"');
  assert.ok(res.body.startsWith('﻿name;email;key;'));
  assert.match(res.body, /\r\nAna;a@x\.com;a@x\.com;/);
});

test('unknown routes: 404 { error: "unknown route" }', async () => {
  const env = setup();
  const res = await get(env.router, '/api/nope');
  assert.deepEqual([res.status, json(res)], [404, { error: 'unknown route' }]);
  assert.equal((await post(env.router, '/api/org', {})).status, 404);
});

test('POST /api/stop answers { ok: true } and sets the flag', async () => {
  const env = setup();
  const res = await post(env.router, '/api/stop', {});
  assert.deepEqual([res.status, json(res)], [200, { ok: true }]);
  assert.equal(env.router.state.stop, true);
});

test('POST /api/browser: needs a company; focuses an existing Teams tab or opens one', async () => {
  const env = setup({ tabs: [{ id: 7, windowId: 3, url: 'https://teams.microsoft.com/v2/' }] });
  let res = await post(env.router, '/api/browser', {});
  assert.deepEqual([res.status, json(res)], [409, { error: 'choose or create a company first' }]);
  await withCompany(env);
  res = await post(env.router, '/api/browser', {});
  assert.deepEqual([res.status, json(res)], [200, { ok: true }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(env.chrome.updated, [{ id: 7, props: { active: true } }]);
  assert.deepEqual(env.chrome.focusedWindows, [{ id: 3, props: { focused: true } }]);

  const none = setup();
  await withCompany(none);
  await post(none.router, '/api/browser', {});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(none.chrome.created[0].url, CONFIG.teamsUrl);
});

/* --- progress stream --- */

test('subscribe replays what already happened, then pushes new events; unsubscribe stops it', async () => {
  const env = setup();
  const acme = await withCompany(env);
  const got = [];
  const off = env.router.subscribe((e) => got.push(e.type));
  // Creating the company broadcast 'company' and 'graph' before anyone listened.
  assert.deepEqual(got, ['company', 'graph']);
  await post(env.router, '/api/companies/rename', { slug: acme.slug, name: 'B' });
  off();
  await post(env.router, '/api/companies/active', { slug: acme.slug });
  assert.deepEqual(got, ['company', 'graph']);
});

/* --- crawl --- */

const startCrawl = (env, body = {}) =>
  post(env.router, '/api/crawl', { seed: 'ana@example.com', depth: 2, full: true, ...body });

test('POST /api/crawl validation: empty seed, a name instead of an e-mail, no company', async () => {
  const env = setup();
  let res = await startCrawl(env, { seed: '  ' });
  assert.equal(res.status, 400);
  res = await startCrawl(env);
  assert.deepEqual([res.status, json(res)], [409, { error: 'choose or create a company before crawling' }]);
  await withCompany(env);
  res = await startCrawl(env, { seed: 'Ana Souza' });
  assert.equal(res.status, 400);
  assert.match(json(res).error, /e-mail/);
  assert.equal(env.router.state.running, false, 'a refused crawl never takes the lock');
  assert.equal(await env.router.readLock(), undefined);
});

test('a crawl answers { ok: true } at once, runs the crawler with the legacy arguments, and finishes with done', async () => {
  const env = setup();
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  env.router.preflightPermission();

  const res = await startCrawl(env, { depth: 'unlimited', seed: 'Ana@Example.com ' });
  assert.deepEqual([res.status, json(res)], [200, { ok: true }]);
  assert.equal(env.router.state.running, true);
  const lock = await env.router.readLock();
  assert.equal(lock.ownerId, 'owner-1');

  await env.router.settled();

  const call = env.seen.crawls[0];
  assert.equal(call.seedEmail, 'ana@example.com', 'the seed is normalised like resolveSeed did');
  assert.equal(call.maxDepth, Infinity);
  assert.equal(call.maxPeople, 1000);
  assert.equal(call.full, true);
  assert.equal(typeof call.shouldStop, 'function');
  assert.equal(call.config.personDeepLink, '{origin}/_#/l/chat/0/0?users={email}');

  assert.deepEqual(env.chrome.permissionRequests, [{ permissions: ['debugger'] }]);
  assert.equal(env.driver.trusted, true);
  assert.equal(env.driver.detached, 1, 'the debugger is detached at the end');
  assert.equal(await env.router.readLock(), undefined, 'the lock is released');
  assert.equal(env.router.state.running, false);

  const types = events.map((e) => e.type);
  assert.ok(types.includes('visit'));
  assert.equal(types.at(-1), 'done');
  assert.equal(events.at(-1).total, 1);
  assert.ok(events.some((e) => e.type === 'log' && /No level limit/.test(e.message)));
  assert.ok(events.some((e) => e.type === 'log' && /Checking the Teams session/.test(e.message)));
  assert.equal(env.seen.logins, 1);
  assert.equal(env.chrome.created.length, 1, 'no Teams tab was open, so one was opened');
  assert.equal(env.pages[0].tabId, 100);

  const company = (await env.store.listCompanies())[0];
  assert.equal(company.crawled, true);
  assert.ok(company.lastCrawl);
});

test('an existing Teams tab is reused and not reloaded; the permission result reaches the driver', async () => {
  const env = setup({ tabs: [{ id: 5, windowId: 1, url: 'https://teams.cloud.microsoft/v2/' }], grantDebugger: false });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  env.router.preflightPermission();
  await startCrawl(env);
  await env.router.settled();
  assert.equal(env.chrome.created.length, 0);
  assert.equal(env.pages[0].tabId, 5);
  assert.equal(env.driver.trusted, false);
  assert.ok(events.some((e) => e.type === 'log' && /Debugger permission not granted/.test(e.message)));
});

test('a crawl error from crawlOrgDom becomes an error event and still cleans up', async () => {
  const env = setup({ crawl: async () => ({ error: 'the chat did not open' }) });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env);
  await env.router.settled();
  assert.deepEqual(events.at(-1), { type: 'error', message: 'the chat did not open' });
  assert.equal(env.driver.detached, 1);
  assert.equal(await env.router.readLock(), undefined);
  assert.equal(env.router.state.running, false);
});

test('a thrown error is reported as an error event, with the same cleanup', async () => {
  const env = setup({ crawl: async () => { throw new Error('boom'); } });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env);
  await env.router.settled();
  assert.deepEqual(events.at(-1), { type: 'error', message: 'boom' });
  assert.equal(env.driver.detached, 1);
  assert.equal(await env.router.readLock(), undefined);
});

test('summary warnings are broadcast as the legacy messages', async () => {
  const env = setup({
    crawl: async () => ({
      total: 5, visited: 5, remaining: 0, limitReached: true, recovered: 2, skipped: 1,
      switches: { ok: 3, timedOut: 1, msOk: 3000, msTimedOut: 12000 },
    }),
  });
  await withCompany(env);
  const messages = [];
  env.router.subscribe((e) => e.message && messages.push(e.message));
  await startCrawl(env);
  await env.router.settled();
  assert.ok(messages.some((m) => m.startsWith("I stopped at 5 people: that is this crawl's safety cap.")));
  assert.ok(messages.some((m) => m.includes('Teams lost the "Voltar ao perfil anterior" button 2 time(s)')));
  assert.ok(messages.some((m) => m.startsWith('1 person(s) in the list could not be opened')));
  assert.ok(messages.some((m) => m === 'Profile switches: 3 succeeded (1.0s each), 1 hit the timeout (12.0s each).'));
});

test('while a crawl runs: a second crawl, company changes and /api/browser answer 409; stop reaches shouldStop', async () => {
  let release;
  const held = new Promise((r) => (release = r));
  let stopSeen;
  const env = setup({
    crawl: async (args) => {
      await held;
      stopSeen = args.shouldStop();
      return { total: 1 };
    },
  });
  await withCompany(env);
  await startCrawl(env);

  const again = await startCrawl(env);
  assert.deepEqual([again.status, json(again)], [409, { error: 'a crawl is already in progress' }]);
  const touching = await post(env.router, '/api/companies/new', { name: 'Other' });
  assert.deepEqual([touching.status, json(touching).error], [409, 'a crawl is in progress; stop it before touching the companies']);
  assert.equal((await post(env.router, '/api/browser', {})).status, 409);
  // GET /api/org answers from memory while crawling.
  assert.equal((await get(env.router, '/api/org')).status, 200);

  await post(env.router, '/api/stop', {});
  release();
  await env.router.settled();
  assert.equal(stopSeen, true);
  assert.equal(env.router.state.stop, false, 'the flag is reset when the crawl ends');
});

test('crawl lock: a live lock of another owner refuses with 409', async () => {
  const env = setup();
  await withCompany(env);
  await env.chrome.storage.session.set({
    [LOCK_KEY]: { ownerId: 'someone-else', tabId: 1, startedAt: Date.now(), heartbeatAt: Date.now() },
  });
  const res = await startCrawl(env);
  assert.deepEqual([res.status, json(res)], [409, { error: 'a crawl is already in progress' }]);
  assert.equal((await env.router.readLock()).ownerId, 'someone-else', 'the other lock is untouched');
});

test('crawl lock: a stale lock (no heartbeat for 30 s) is taken over', async () => {
  let t = 1_000_000;
  const env = setup({ clock: () => t });
  await withCompany(env);
  await env.chrome.storage.session.set({
    [LOCK_KEY]: { ownerId: 'dead-panel', tabId: 1, startedAt: t - 60_000, heartbeatAt: t - LOCK_STALE_MS - 1 },
  });
  const res = await startCrawl(env);
  assert.equal(res.status, 200);
  await env.router.settled();
  assert.equal(env.seen.crawls.length, 1);
});

test('crawl lock: releasing never removes a lock that belongs to someone else', async () => {
  let release;
  const held = new Promise((r) => (release = r));
  const env = setup({ crawl: async () => (await held, { total: 1 }) });
  await withCompany(env);
  await startCrawl(env);
  // Another panel took the lock over while this crawl was running.
  await env.chrome.storage.session.set({
    [LOCK_KEY]: { ownerId: 'usurper', tabId: 2, startedAt: Date.now(), heartbeatAt: Date.now() },
  });
  release();
  await env.router.settled();
  assert.equal((await env.router.readLock()).ownerId, 'usurper');
});

test('"start from scratch" backs the graph up first, empties it, and says where the copy is', async () => {
  const env = setup();
  await withCompany(env);
  env.store.saveGraph('acme', graphWith(23));
  await env.store.flush();
  const messages = [];
  env.router.subscribe((e) => e.message && messages.push(e.message));

  await startCrawl(env, { fresh: true });
  await env.router.settled();

  const backups = await env.store.listBackups('acme');
  assert.equal(backups.length, 1);
  assert.equal(backups[0].people, 23);
  assert.ok(messages.some((m) => m.startsWith(`Previous graph saved as backup ${backups[0].at}`)));
  assert.equal(Object.keys(env.seen.crawls[0].graph.people).length, 0, 'the crawl started from an empty graph');
});

test('without "fresh" the existing graph is kept and the seed is recorded on it', async () => {
  const env = setup();
  await withCompany(env);
  env.store.saveGraph('acme', graphWith(3));
  await env.store.flush();
  await startCrawl(env);
  await env.router.settled();
  const graph = env.seen.crawls[0].graph;
  assert.equal(Object.keys(graph.people).length, 3);
  assert.equal(graph.seed, 'ana@example.com');
  assert.equal(await env.store.listBackups('acme').then((b) => b.length), 0);
});

test('the company selectors override reaches the crawler config (shallow merge)', async () => {
  const env = setup();
  await withCompany(env);
  await env.store.setSelectors('acme', { orgTabTriggers: ['[role="tab"]:has-text("Organisation")'] });
  await startCrawl(env);
  await env.router.settled();
  const { config } = env.seen.crawls[0];
  assert.deepEqual(config.orgTabTriggers, ['[role="tab"]:has-text("Organisation")']);
  assert.ok(config.profileCardTriggers.length > 1);
});

test('progress is also written to the company log ring buffer', async () => {
  const env = setup();
  await withCompany(env);
  await startCrawl(env);
  await env.router.settled();
  const lines = await env.store.readLog('acme');
  assert.ok(lines.some((l) => /level 0: ana@example\.com/.test(l)));
  assert.ok(lines.some((l) => /^Done: 1 people in the graph/.test(l)));
});

test('shutdown (panel closed) stops the crawl and releases the lock', async () => {
  let release;
  const held = new Promise((r) => (release = r));
  const env = setup({ crawl: async () => (await held, { total: 1 }) });
  await withCompany(env);
  await startCrawl(env);
  await env.router.shutdown();
  assert.equal(env.router.state.stop, true);
  assert.equal(await env.router.readLock(), undefined);
  release();
  await env.router.settled();
});

test('preflightPermission asks for the optional debugger permission once per call and survives a rejection', async () => {
  const env = setup();
  assert.equal(await env.router.preflightPermission(), true);
  env.chrome.permissions.request = () => Promise.reject(new Error('blocked by policy'));
  assert.equal(await env.router.preflightPermission(), false);
  env.chrome.permissions.request = () => { throw new Error('sync throw'); };
  assert.equal(await env.router.preflightPermission(), false);
});

/* --- review fixes: lock, stop, port, store errors --- */

const flushMicrotasks = () => new Promise((r) => setTimeout(r, 15));

test('the lock heartbeat starts as soon as the lock is taken, not after login, and stops in the same finally', { timeout: 10000 }, async () => {
  let loginDone;
  const env = setup({ waitForLogin: () => new Promise((r) => (loginDone = () => r(true))) });
  await withCompany(env);
  await startCrawl(env);
  await flushMicrotasks();
  assert.equal(env.timers.started, 1, 'heartbeat running while still waiting for the login');
  assert.equal(env.timers.active.size, 1);
  loginDone();
  await env.router.settled();
  assert.equal(env.timers.active.size, 0, 'stopped when the crawl ended');
});

test('the heartbeat is stopped when the crawl fails before the login too', { timeout: 10000 }, async () => {
  const env = setup({ waitForLogin: async () => { throw new Error('tab gone'); } });
  await withCompany(env);
  await startCrawl(env);
  await env.router.settled();
  assert.equal(env.timers.started, 1);
  assert.equal(env.timers.active.size, 0);
});

test('a heartbeat tick keeps the lock fresh while the crawl is still opening Teams', { timeout: 10000 }, async () => {
  let t = 1_000_000;
  let loginDone;
  const env = setup({ clock: () => t, waitForLogin: () => new Promise((r) => (loginDone = () => r(true))) });
  await withCompany(env);
  await startCrawl(env);
  await flushMicrotasks();
  t += LOCK_STALE_MS - 1000;
  await env.tick();
  t += LOCK_STALE_MS - 1000; // 58 s after the start: stale without the refresh above
  const second = setup({ clock: () => t, chrome: env.chrome, ownerPrefix: 'view2' });
  const res = await startCrawl(second);
  assert.equal(res.status, 409, 'the second view cannot steal the lock');
  loginDone();
  await env.router.settled();
});

test('acquireLock re-reads after writing and treats a lost race as locked-by-other (409)', { timeout: 10000 }, async () => {
  const env = setup();
  await withCompany(env);
  const session = env.chrome.storage.session;
  const realSet = session.set.bind(session);
  session.set = async (items) => {
    await realSet(items);
    // A second view wrote between our get and our set, and landed after us.
    await realSet({ [LOCK_KEY]: { ownerId: 'rival', tabId: null, startedAt: Date.now(), heartbeatAt: Date.now() } });
  };
  const res = await startCrawl(env);
  assert.deepEqual([res.status, json(res)], [409, { error: 'a crawl is already in progress' }]);
  assert.equal(env.router.state.running, false);
  assert.equal(env.seen.crawls.length, 0);
  assert.equal((await env.router.readLock()).ownerId, 'rival');
});

test('Stop from a view that does not own the lock leaves a stop-request that the owner heartbeat honours', { timeout: 10000 }, async () => {
  let t = 1_000_000;
  const shared = makeChrome();
  let stopSeen = false;
  const owner = setup({
    chrome: shared,
    clock: () => t,
    ownerPrefix: 'A',
    crawl: async (args) => {
      for (let i = 0; i < 400 && !args.shouldStop(); i += 1) await new Promise((r) => setTimeout(r, 5));
      stopSeen = true;
      return { total: 1 };
    },
  });
  const other = setup({ chrome: shared, clock: () => t, ownerPrefix: 'B' });
  await withCompany(owner);
  await startCrawl(owner);
  await flushMicrotasks();

  t += 10;
  const res = await post(other.router, '/api/stop', {});
  assert.deepEqual([res.status, json(res)], [200, { ok: true }], 'same response shape as before');
  const request = (await shared.storage.session.get('stop-request'))['stop-request'];
  assert.deepEqual(request, { ownerId: 'A-1', at: t });
  assert.equal(owner.router.state.stop, false, 'nothing happens until the owner looks');

  await owner.tick();
  await owner.router.settled();
  assert.equal(stopSeen, true);
  assert.equal((await shared.storage.session.get('stop-request'))['stop-request'], undefined, 'the key is cleared');
});

test('a stop-request left from before this crawl started, or aimed at another owner, is ignored', { timeout: 10000 }, async () => {
  let t = 1_000_000;
  let release;
  const held = new Promise((r) => (release = r));
  let stopped;
  const env = setup({ clock: () => t, crawl: async (args) => { await held; stopped = args.shouldStop(); return { total: 1 }; } });
  await withCompany(env);
  await env.chrome.storage.session.set({ 'stop-request': { ownerId: 'owner-1', at: t - 5000 } });
  await startCrawl(env);
  await flushMicrotasks();
  await env.tick();
  await env.chrome.storage.session.set({ 'stop-request': { ownerId: 'someone-else', at: t + 5 } });
  t += 10;
  await env.tick();
  release();
  await env.router.settled();
  assert.equal(stopped, false);
});

test('Stop on the owner itself still stops at once', { timeout: 10000 }, async () => {
  const env = setup({ crawl: async (args) => { for (let i = 0; i < 400 && !args.shouldStop(); i += 1) await new Promise((r) => setTimeout(r, 5)); return { total: 1 }; } });
  await withCompany(env);
  await startCrawl(env);
  await flushMicrotasks();
  await post(env.router, '/api/stop', {});
  await env.router.settled();
  assert.equal((await env.chrome.storage.session.get('stop-request'))['stop-request'], undefined);
});

test('the crawl opens a "crawl" port to the service worker with the Teams tab and its owner, and closes it at the end', { timeout: 10000 }, async () => {
  const env = setup({ tabs: [{ id: 5, windowId: 1, url: 'https://teams.microsoft.com/v2/' }] });
  await withCompany(env);
  await startCrawl(env);
  await env.router.settled();
  assert.equal(env.chrome.ports.length, 1);
  const [port] = env.chrome.ports;
  assert.equal(port.name, 'crawl');
  assert.deepEqual(port.messages, [{ tabId: 5, ownerId: 'owner-1' }]);
  assert.equal(port.disconnected, true);
});

test('a store write error is shown on screen as a warning event, not only logged', { timeout: 10000 }, async () => {
  const env = setup();
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  const realSet = env.chrome.storage.local.set;
  env.chrome.storage.local.set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  env.store.saveGraph('acme', graphWith(2));
  await env.store.flush();
  env.chrome.storage.local.set = realSet;
  const warn = events.find((e) => e.type === 'warning' && /QUOTA_BYTES/.test(e.message));
  assert.ok(warn, JSON.stringify(events));
  assert.match(warn.message, /could not save/i);
});

test('shutdown also flushes pending store writes on a best-effort basis', { timeout: 10000 }, async () => {
  const env = setup();
  await withCompany(env);
  let flushed = 0;
  const realFlush = env.store.flush;
  env.store.flush = () => { flushed += 1; return realFlush(); };
  await env.router.shutdown();
  assert.equal(flushed, 1);
});

test('POST /api/crawl takes the permission promise handed over by the shim', { timeout: 10000 }, async () => {
  const env = setup({ grantDebugger: false });
  await withCompany(env);
  await env.router.handle({ method: 'POST', path: '/api/crawl', body: '{"seed":"ana@example.com","depth":1}', permission: Promise.resolve(true) });
  await env.router.settled();
  assert.equal(env.driver.trusted, true);
  assert.deepEqual(env.chrome.permissionRequests, [], 'the router did not ask a second time');
});

/* --- v1.1 parallel tabs --- */

/** A crawlOrgDom stand-in that writes people into the graph, like the real one: the focus and its reports. */
function treeCrawl(tree, { seen, delay = 0 } = {}) {
  return async (args) => {
    seen?.push({ ...args, graph: undefined });
    args.onProgress({ type: 'step', message: `   reading ${args.seedEmail}` });
    args.onProgress({ type: 'found', label: args.seedEmail, people: 1, reports: 0 });
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const focus = (args.graph.people[args.seedEmail] ??= { key: args.seedEmail, email: args.seedEmail, directReports: [] });
    focus.directReports = [];
    for (const child of tree[args.seedEmail] ?? []) {
      args.graph.people[child] ??= { key: child, email: child, directReports: [] };
      focus.directReports.push(child);
    }
    return { visited: 1 + focus.directReports.length, limitReached: false };
  };
}

const TREE = {
  'ana@example.com': ['b@example.com', 'c@example.com'],
  'b@example.com': ['d@example.com'],
};
const TEAMS_TAB = [{ id: 5, windowId: 3, url: 'https://teams.microsoft.com/v2/' }];

test('tileWindows: the cells stay inside the screen and never overlap', { timeout: 10000 }, () => {
  const screen = { availWidth: 1440, availHeight: 900, availLeft: 0, availTop: 25 };
  for (const count of [1, 2, 3]) {
    const cells = tileWindows(count, screen);
    assert.equal(cells.length, count);
    for (const c of cells) {
      assert.ok(c.left >= 0 && c.top >= 25 && c.left + c.width <= 1440 && c.top + c.height <= 925, JSON.stringify(c));
      assert.ok(c.width > 0 && c.height > 0);
    }
    for (let i = 0; i < cells.length; i++) {
      for (let j = i + 1; j < cells.length; j++) {
        const a = cells[i];
        const b = cells[j];
        const apart = a.left + a.width <= b.left || b.left + b.width <= a.left || a.top + a.height <= b.top || b.top + b.height <= a.top;
        assert.ok(apart, `${JSON.stringify(a)} overlaps ${JSON.stringify(b)}`);
      }
    }
  }
});

test('tabs: absent means 1; anything but a whole number from 1 to 4 is refused with a 400', { timeout: 10000 }, async () => {
  const env = setup({ tabs: TEAMS_TAB });
  await withCompany(env);
  for (const tabs of [0, 5, -1, 2.5, '3', 'many', null, [2], true]) {
    const res = await startCrawl(env, { tabs });
    assert.equal(res.status, 400, `tabs=${JSON.stringify(tabs)}`);
    assert.match(json(res).error, /tabs/);
  }
  assert.equal(env.router.state.running, false, 'a refused request never takes the lock');
  assert.equal(await env.router.readLock(), undefined);

  assert.equal((await startCrawl(env)).status, 200);
  await env.router.settled();
  assert.equal(env.chrome.windowsCreated.length, 0, 'no tabs value = the single-tab crawl');
});

test('tabs = 1: crawlOrgDom is called exactly once with the full depth, no windows, the v1 port message', { timeout: 10000 }, async () => {
  for (const [depth, expected] of [[3, 3], ['unlimited', Infinity]]) {
    const env = setup({ tabs: TEAMS_TAB });
    await withCompany(env);
    const res = await startCrawl(env, { depth, tabs: 1 });
    assert.equal(res.status, 200);
    await env.router.settled();
    assert.equal(env.seen.crawls.length, 1);
    assert.equal(env.seen.crawls[0].maxDepth, expected);
    assert.equal(env.seen.crawls[0].full, true);
    assert.equal(env.seen.crawls[0].seedEmail, 'ana@example.com');
    assert.equal(env.pages.length, 1);
    assert.equal(env.drivers[0].focusEmulations, 0, 'the single-tab path asks the driver for nothing new');
    assert.deepEqual(env.chrome.windowsCreated, []);
    assert.deepEqual(env.chrome.ports[0].messages, [{ tabId: 5, ownerId: 'owner-1' }]);
    assert.ok(!env.router.state.log.some((e) => /tab \d/.test(e.message ?? '')), 'no "tab N:" prefixes');
  }
});

test('tabs = 3: two extra unfocused windows, tiled, each with its own page; all closed at the end', { timeout: 10000 }, async () => {
  const seen = [];
  const env = setup({ tabs: TEAMS_TAB, crawl: treeCrawl(TREE, { seen, delay: 5 }) });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  env.router.preflightPermission();
  await startCrawl(env, { depth: 3, tabs: 3 });
  await env.router.settled();

  // Windows: created unfocused, on the Teams URL, inside the screen, no overlap, no permission needed.
  assert.equal(env.chrome.windowsCreated.length, 2);
  for (const w of env.chrome.windowsCreated) {
    assert.equal(w.focused, false);
    assert.match(w.url, /^https:\/\/teams\.microsoft\.com\//);
    assert.ok(w.left >= 0 && w.top >= 0 && w.left + w.width <= 1200 && w.top + w.height <= 800);
  }
  assert.deepEqual(env.chrome.windowsRemoved.sort(), env.chrome.windowsCreated.map((w) => w.id).sort(), 'every window we opened is closed');
  assert.ok(!env.chrome.windowsRemoved.includes(3), "the user's own window is never closed");
  assert.ok(!env.chrome.tabs || !env.chrome.updated.some((u) => u.props.url), 'the original tab was not navigated');

  // Pages: one per worker, on the right tabs, each driver configured and detached.
  assert.deepEqual(env.pages.map((p) => p.tabId), [5, ...env.chrome.windowsCreated.map((w) => w.tabId)]);
  assert.equal(new Set(env.drivers).size, 3);
  for (const d of env.drivers) {
    assert.equal(d.trusted, true, 'the same debugger permission result goes to every worker');
    assert.equal(d.focusEmulations, 1);
    assert.equal(d.detached >= 1, true);
  }
  assert.equal(env.seen.logins, 3, 'every worker waited for its login');

  // The port reports every tab (and the windows), so a closed panel detaches them all.
  const [port] = env.chrome.ports;
  const last = port.messages.at(-1);
  assert.deepEqual(last.tabIds, [5, ...env.chrome.windowsCreated.map((w) => w.tabId)]);
  assert.deepEqual(last.windowIds, env.chrome.windowsCreated.map((w) => w.id));
  assert.equal(last.ownerId, 'owner-1');
  assert.equal(port.disconnected, true);

  // Depth-1 tasks over the whole tree, once each; labels carry the tab.
  assert.ok(seen.every((c) => c.maxDepth === 1));
  assert.deepEqual(seen.map((c) => c.seedEmail).sort(), ['ana@example.com', 'b@example.com', 'c@example.com', 'd@example.com']);
  assert.equal(seen.filter((c) => c.full).length, 1, 'managers are read once, for the seed');
  const steps = events.filter((e) => e.type === 'step');
  assert.ok(steps.length >= 4 && steps.every((e) => /^tab [123]: /.test(e.message)), steps.map((s) => s.message).join('|'));
  assert.ok(events.filter((e) => e.type === 'found').every((e) => /^tab [123]: /.test(e.label)));
  assert.ok(events.filter((e) => e.type === 'visit').every((e) => /^tab [123]: /.test(e.label)));

  const done = events.find((e) => e.type === 'done');
  assert.ok(done, JSON.stringify(events.slice(-3)));
  assert.equal(done.total, 4);
  assert.equal(done.visited, 4);
  assert.ok(events.some((e) => e.type === 'log' && /Tabs:/.test(e.message) && /queue wait|waiting for work/i.test(e.message)));
  assert.equal(await env.router.readLock(), undefined, 'lock released');
});

test('tabs = 2 in DOM mode (debugger denied): no focus emulation, otherwise the same', { timeout: 10000 }, async () => {
  const env = setup({ tabs: TEAMS_TAB, grantDebugger: false, crawl: treeCrawl(TREE) });
  await withCompany(env);
  env.router.preflightPermission();
  await startCrawl(env, { depth: 2, tabs: 2 });
  await env.router.settled();
  assert.equal(env.chrome.windowsCreated.length, 1);
  assert.ok(env.drivers.every((d) => d.focusEmulations === 0 && d.trusted === false));
  assert.equal(env.chrome.windowsRemoved.length, 1);
});

test('a worker that never becomes ready is dropped with one log line and its window closed; the crawl goes on', { timeout: 10000 }, async () => {
  const waits = [];
  const env = setup({
    tabs: TEAMS_TAB,
    crawl: treeCrawl(TREE),
    waitForLogin: async (page, config, opts) => {
      waits.push([page.tabId, opts.timeoutMs]);
      return page.tabId !== 201; // the second extra window (tab 201) never gets there
    },
  });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { depth: 3, tabs: 3 });
  await env.router.settled();

  assert.equal(env.chrome.windowsCreated.length, 2);
  assert.ok(waits.filter(([id]) => id !== 5).every(([, ms]) => ms === 60_000), 'extra workers wait at most 60 s');
  assert.equal(waits.find(([id]) => id === 5)[1], 5 * 60_000, 'the first tab keeps its long wait');
  const dropped = events.filter((e) => e.type === 'log' && /dropped|gave up|never became ready/i.test(e.message ?? ''));
  assert.equal(dropped.length, 1, JSON.stringify(dropped));
  assert.match(dropped[0].message, /tab 3/);
  assert.equal(env.chrome.windowsRemoved.length, 2, 'dropped window and the working one are both closed');
  assert.equal(env.drivers[2].detached >= 1, true, 'the dropped worker is detached too');
  assert.ok(events.some((e) => e.type === 'done'));
  assert.deepEqual(
    env.chrome.ports[0].messages.at(-1).tabIds,
    [5, 200],
    'the port no longer lists the dropped tab',
  );
});

test('every extra worker dropped: the crawl runs alone, exactly like a single tab (one full-depth call)', { timeout: 10000 }, async () => {
  const env = setup({ tabs: TEAMS_TAB, waitForLogin: async (page) => page.tabId === 5 });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { depth: 'unlimited', tabs: 4 });
  await env.router.settled();
  assert.equal(env.seen.crawls.length, 1);
  assert.equal(env.seen.crawls[0].maxDepth, Infinity);
  assert.equal(env.chrome.windowsRemoved.length, 3);
  assert.equal(events.filter((e) => e.type === 'log' && /dropped|never became ready/i.test(e.message)).length, 3);
  assert.ok(events.some((e) => e.type === 'done'));
});

test('a window that cannot be created is a dropped worker, not a failed crawl', { timeout: 10000 }, async () => {
  const env = setup({ tabs: TEAMS_TAB, crawl: treeCrawl(TREE) });
  env.chrome.windows.create = async () => {
    throw new Error('no window for you');
  };
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { depth: 2, tabs: 2 });
  await env.router.settled();
  assert.ok(events.some((e) => e.type === 'log' && /no window for you/.test(e.message)));
  assert.ok(events.some((e) => e.type === 'done'));
  assert.ok(!events.some((e) => e.type === 'error'));
});

test('windows are closed and drivers detached even when the crawl throws', { timeout: 10000 }, async () => {
  const env = setup({
    tabs: TEAMS_TAB,
    crawl: async () => {
      throw new Error('crawler blew up');
    },
  });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { depth: 2, tabs: 3 });
  await env.router.settled();
  // A throwing task is a failed task for the scheduler; the end result is an error event or a done with nothing read.
  assert.equal(env.chrome.windowsRemoved.length, 2);
  assert.ok(env.drivers.every((d) => d.detached >= 1));
  assert.equal(await env.router.readLock(), undefined);
  assert.equal(env.router.state.running, false);
  assert.ok(events.some((e) => e.type === 'error'), JSON.stringify(events.slice(-4)));
});

test('Stop during a parallel crawl ends it cleanly and still closes every window', { timeout: 10000 }, async () => {
  let env;
  let calls = 0;
  const inner = treeCrawl(TREE, { delay: 5 });
  env = setup({
    tabs: TEAMS_TAB,
    crawl: async (args) => {
      calls += 1;
      if (calls === 2) await post(env.router, '/api/stop', {});
      return inner(args);
    },
  });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { depth: 5, tabs: 3 });
  await env.router.settled();
  assert.ok(calls < 4, `${calls} tasks ran`);
  assert.equal(env.chrome.windowsRemoved.length, 2);
  assert.equal(env.router.state.running, false);
  assert.equal(env.router.state.stop, false, 'the flag is reset for the next crawl');
  assert.ok(events.some((e) => e.type === 'done'));
});

test('the people cap in a parallel crawl is reported with the same words as v1', { timeout: 10000 }, async () => {
  const wide = { 'ana@example.com': Array.from({ length: 305 }, (_, i) => `p${i}@example.com`) };
  const env = setup({ tabs: TEAMS_TAB, crawl: treeCrawl(wide) });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { depth: 3, tabs: 2 });
  await env.router.settled();
  const line = events.find((e) => /safety cap/.test(e.message ?? ''));
  assert.ok(line, JSON.stringify(events.slice(-5)));
  assert.match(line.message, /^I stopped at \d+ people: that is this crawl's safety cap\. The org chart below is incomplete\.$/);
});

/* --- worker window geometry (lead's e2e finding) --- */

const SCREEN = { availWidth: 1600, availHeight: 900, availLeft: 0, availTop: 0 };

test('freeArea: the workers go in the larger free side beside the host window', { timeout: 10000 }, () => {
  // Host window on the left 900 px: the free side is the right 700 px.
  let r = freeArea(SCREEN, [{ left: 0, top: 0, width: 900, height: 900 }]);
  assert.deepEqual([r.beside, r.area.availLeft, r.area.availWidth, r.area.availHeight], [true, 900, 700, 900]);
  // Host window on the right: free side on the left.
  r = freeArea(SCREEN, [{ left: 800, top: 0, width: 800, height: 900 }]);
  assert.deepEqual([r.beside, r.area.availLeft, r.area.availWidth], [true, 0, 800]);
  // Several windows: their union is avoided.
  r = freeArea(SCREEN, [{ left: 0, top: 0, width: 600, height: 900 }, { left: 500, top: 0, width: 400, height: 900 }]);
  assert.deepEqual([r.area.availLeft, r.area.availWidth], [900, 700]);
});

test('freeArea: under 480 px free, or no bounds known, the whole screen is used and beside is false', { timeout: 10000 }, () => {
  let r = freeArea(SCREEN, [{ left: 0, top: 0, width: 1300, height: 900 }]);
  assert.equal(r.beside, false);
  assert.deepEqual([r.area.availLeft, r.area.availWidth], [0, 1600]);
  r = freeArea(SCREEN, []);
  assert.equal(r.beside, false);
  r = freeArea(SCREEN, [{ left: undefined, width: undefined }]);
  assert.equal(r.beside, false);
});

test('freeArea: a host window wider than the reported screen cannot push cells outside it', { timeout: 10000 }, () => {
  const r = freeArea({ availWidth: 800, availHeight: 600 }, [{ left: 0, top: 0, width: 1000, height: 600 }]);
  assert.equal(r.beside, false);
  for (const c of tileWindows(3, r.area)) assert.ok(c.left + c.width <= 800 && c.top + c.height <= 600);
});

test('createWorkerWindow: a bounds error is retried with width/height only, then with no bounds', { timeout: 10000 }, async () => {
  const calls = [];
  const chromeApi = {
    windows: {
      async create(props) {
        calls.push(props);
        if ('left' in props || 'top' in props) throw new Error('Invalid value for bounds. Bounds must be at least 50% within visible screen space.');
        if ('width' in props) throw new Error('Invalid value for bounds. Bounds must be at least 50% within visible screen space.');
        return { id: 9, tabs: [] };
      },
    },
  };
  const win = await createWorkerWindow(chromeApi, 'https://t/', { left: 5000, top: 0, width: 600, height: 400 });
  assert.equal(win.id, 9);
  assert.deepEqual(calls, [
    { url: 'https://t/', focused: false, left: 5000, top: 0, width: 600, height: 400 },
    { url: 'https://t/', focused: false, width: 600, height: 400 },
    { url: 'https://t/', focused: false },
  ]);
});

test('createWorkerWindow: another error is not retried', { timeout: 10000 }, async () => {
  let n = 0;
  const chromeApi = { windows: { create: async () => { n += 1; throw new Error('no windows allowed'); } } };
  await assert.rejects(createWorkerWindow(chromeApi, 'u', { left: 0, top: 0, width: 1, height: 1 }), /no windows allowed/);
  assert.equal(n, 1);
});

test('workers are tiled beside the window that hosts the panel and the Teams tab, and a bounds error is retried', { timeout: 10000 }, async () => {
  const env = setup({ tabs: TEAMS_TAB, crawl: treeCrawl(TREE), screen: SCREEN });
  env.chrome.windows.getCurrent = async () => ({ id: 3, left: 0, top: 0, width: 900, height: 900 });
  env.chrome.windows.get = async () => ({ id: 3, left: 0, top: 0, width: 900, height: 900 });
  const realCreate = env.chrome.windows.create;
  let first = true;
  env.chrome.windows.create = async (props) => {
    if (first) {
      first = false;
      throw new Error('Invalid value for bounds. Bounds must be at least 50% within visible screen space.');
    }
    return realCreate(props);
  };
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { depth: 3, tabs: 3 });
  await env.router.settled();
  assert.equal(env.chrome.windowsCreated.length, 2, 'both workers got a window');
  const withBounds = env.chrome.windowsCreated.filter((w) => 'left' in w);
  assert.ok(withBounds.every((w) => w.left >= 900), JSON.stringify(withBounds));
  assert.ok(!events.some((e) => /dropped/.test(e.message ?? '')));
});

test('a worker that is dropped explains why: tab state and page state go in the log line', { timeout: 10000 }, async () => {
  const env = setup({ tabs: TEAMS_TAB, crawl: treeCrawl(TREE), waitForLogin: async (page) => page.tabId === 5 });
  env.chrome.tabs.get = async (id) => ({ id, status: 'loading', url: 'about:blank' });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { depth: 3, tabs: 2 });
  await env.router.settled();
  const line = events.find((e) => /dropped/.test(e.message ?? ''));
  assert.match(line.message, /status loading/);
  assert.match(line.message, /about:blank/);
});
