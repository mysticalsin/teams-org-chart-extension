import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readZip } from '../../scripts/zip.js';
import { createRouter, parseBody, LOCK_KEY, LOCK_STALE_MS } from '../router.js';
import { createStore } from '../core/store.js';
import { makeChrome, graphWith } from './fakes.js';

const CONFIG = JSON.parse(readFileSync(new URL('../config/selectors.json', import.meta.url), 'utf8'));

/**
 * A router wired to fakes. `crawl` replaces crawlOrgDom; by default it reports a
 * visit, saves nobody, and returns a small summary. The fake page records what
 * the router told its driver.
 */
function setup({ tabs = [], grantDebugger = true, crawl, loggedIn = true, clock, chrome: shared, waitForLogin, ownerPrefix = 'owner', climbFrom, escalates = false } = {}) {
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
  const driver = {
    trusted: undefined,
    detached: 0,
    setTrustedAvailable(v) { driver.trusted = v; },
    canEscalate: () => false,
    escalations: 0,
    async escalate() { driver.escalations += 1; return escalates; },
    async detach() { driver.detached += 1; },
  };
  const pages = [];
  const seen = { crawls: [], logins: 0 };
  let n = 0;
  const router = createRouter({
    chromeApi: chrome,
    store,
    loadBaseConfig: async () => structuredClone(CONFIG),
    createPage: (tabId, options) => {
      const page = { tabId, options, driver, url: () => 'https://teams.microsoft.com/v2/', goto: async () => {} };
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
    climbFrom,
    crawlOrgDom:
      crawl ??
      (async (args) => {
        seen.crawls.push(args);
        args.onProgress({ type: 'visit', visited: 1, maxPeople: args.maxPeople, depth: 0, label: args.seedEmail });
        return { total: 1, visited: 1, remaining: 0 };
      }),
    newId: () => `${ownerPrefix}-${(n += 1)}`,
    now: clock ?? (() => Date.now()),
    setIntervalFn,
    clearIntervalFn,
  });
  return { router, chrome, store, driver, pages, seen, timers, tick };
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

test('GET /api/cheatsheet and /api/xlsx: 409 when empty, otherwise the organigram and the workbook', async () => {
  const env = setup();
  await withCompany(env);
  assert.equal((await get(env.router, '/api/cheatsheet')).status, 409);
  assert.equal((await get(env.router, '/api/xlsx')).status, 409);

  env.store.saveGraph('acme', {
    people: {
      'a@x.com': {
        key: 'a@x.com', displayName: 'Ana Test', email: 'a@x.com', phone: '+55 11 5550-0101',
        officeLocation: 'Sao Paulo', jobTitle: 'Lead', department: 'Platform', company: 'Contoso',
        directReports: [],
      },
    },
  });
  await env.store.flush();

  const html = await get(env.router, '/api/cheatsheet');
  assert.equal(html.status, 200);
  assert.match(html.headers['Content-Type'], /^text\/html/);
  assert.match(html.body, /Ana Test/);
  assert.match(html.body, /a@x\.com/);
  assert.match(html.body, /\+55 11 5550-0101/);
  assert.match(html.body, /Sao Paulo/);
  assert.doesNotMatch(html.body, /l['’]or[eé]al/i);

  const book = await get(env.router, '/api/xlsx');
  assert.equal(book.status, 200);
  assert.equal(book.headers['X-Body-Encoding'], 'base64');
  const bytes = Buffer.from(book.body, 'base64');
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
  const files = readZip(bytes);
  const sheet = files.find((entry) => entry.name === 'xl/worksheets/sheet1.xml').content.toString('utf8');
  assert.match(sheet, /Ana Test/);
  assert.match(sheet, /a@x\.com/);
  assert.match(sheet, /Sao Paulo/);
  const links = files.find((entry) => entry.name === 'xl/worksheets/sheet2.xml').content.toString('utf8');
  assert.match(links, /relationship_type|direct_manager|person_email/);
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
  assert.equal(env.seen.crawls.length, 0);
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
// Waits for a condition instead of a fixed sleep: under heavy machine load the
// async chain (storage fakes, lock, heartbeat) can take longer than 15 ms.
async function until(check, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}

test('the lock heartbeat starts as soon as the lock is taken, not after login, and stops in the same finally', { timeout: 10000 }, async () => {
  let loginDone;
  const env = setup({ waitForLogin: () => new Promise((r) => (loginDone = () => r(true))) });
  await withCompany(env);
  await startCrawl(env);
  await until(() => env.timers.started >= 1 && typeof loginDone === 'function');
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
  // The crawl is waiting for the login: setLockTab (a read-modify-write of the same lock) is done, so
  // the tick below cannot be overwritten by it. A fixed number of microtask flushes was not enough under load.
  await until(() => typeof loginDone === 'function');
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

/* --- Start from: the climb (DESIGN section 11) --- */

const CLIMBED = { email: 'top.boss@example.com', name: 'Boss, Top', chain: ['Boss, Top', 'Mid, Manager'] };

function climbEnv(extra = {}) {
  const calls = [];
  const env = setup({
    climbFrom: async (page, config, options) => {
      calls.push({ page, config, options });
      options.onProgress({ type: 'step', message: 'read the managers' });
      return CLIMBED;
    },
    ...extra,
  });
  env.climbCalls = calls;
  return env;
}

test('startFrom is validated: 0, 1, 2, 3 and "top" pass (and "2" as text), anything else is a 400', { timeout: 10000 }, async () => {
  const env = climbEnv();
  await withCompany(env);
  for (const bad of [4, -1, 'middle', 1.5, true, [], {}]) {
    const res = await startCrawl(env, { startFrom: bad });
    assert.equal(res.status, 400, `startFrom ${JSON.stringify(bad)}`);
    assert.match(json(res).error, /startFrom/);
  }
  assert.equal(env.router.state.running, false, 'a refused crawl never takes the lock');
  for (const good of [undefined, 0, 1, 2, 3, 'top', '2']) {
    const res = await startCrawl(env, { startFrom: good });
    assert.equal(res.status, 200, `startFrom ${JSON.stringify(good)}`);
    await env.router.settled();
  }
});

test('startFrom 0 (the default) does not climb: the crawl starts at the typed person', { timeout: 10000 }, async () => {
  const env = climbEnv();
  await withCompany(env);
  await startCrawl(env);
  await env.router.settled();
  assert.equal(env.climbCalls.length, 0);
  assert.equal(env.seen.crawls[0].seedEmail, 'ana@example.com');
  assert.equal(env.router.state.graph.seed, 'ana@example.com');
});

test('startFrom "top": climbs first, then runs the SAME crawlOrgDom from the climbed e-mail with the chosen depth', { timeout: 10000 }, async () => {
  const env = climbEnv();
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { startFrom: 'top', depth: 'unlimited' });
  await env.router.settled();

  assert.equal(env.climbCalls.length, 1);
  const { options } = env.climbCalls[0];
  assert.equal(options.seedEmail, 'ana@example.com');
  assert.equal(options.levels, 'top');
  assert.equal(typeof options.shouldStop, 'function');
  assert.equal(options.graph, env.router.state.graph, 'managers seen on the way up go into the crawl graph');

  const crawl = env.seen.crawls[0];
  assert.equal(crawl.seedEmail, CLIMBED.email);
  assert.equal(crawl.maxDepth, Infinity);
  assert.equal(crawl.maxPeople, 1000);
  assert.equal(env.router.state.graph.seed, CLIMBED.email, 'the graph seed is where the crawl began');

  const messages = events.map((e) => e.message).filter(Boolean);
  const climbing = messages.findIndex((m) => /^climbing to the top of the manager chain/.test(m));
  const starting = messages.findIndex((m) => m === 'starting point: Boss, Top (found via the manager chain)');
  assert.ok(climbing >= 0 && starting > climbing, messages.join(' | '));
  assert.equal(events.at(-1).type, 'done');
});

test('startFrom 2 announces "climbing 2 level(s) above the seed"', { timeout: 10000 }, async () => {
  const env = climbEnv();
  await withCompany(env);
  const messages = [];
  env.router.subscribe((e) => e.message && messages.push(e.message));
  await startCrawl(env, { startFrom: 2 });
  await env.router.settled();
  assert.equal(env.climbCalls[0].options.levels, 2);
  assert.ok(messages.some((m) => /^climbing 2 level\(s\) above the seed/.test(m)), messages.join(' | '));
});

test('a climb that fails ends the crawl with its error: no silent partial, crawlOrgDom never runs', { timeout: 10000 }, async () => {
  const env = climbEnv({ climbFrom: async () => ({ error: 'climb failed at step "open the manager\'s card"' }) });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { startFrom: 'top' });
  await env.router.settled();
  assert.equal(env.seen.crawls.length, 0);
  assert.equal(events.at(-1).type, 'error');
  assert.match(events.at(-1).message, /climb failed at step/);
  assert.equal(env.driver.detached, 1, 'cleanup still runs');
  assert.equal(await env.router.readLock(), undefined);
});

test('Stop during the climb ends the crawl cleanly without crawling', { timeout: 10000 }, async () => {
  const env = climbEnv({ climbFrom: async () => ({ stopped: true }) });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { startFrom: 1 });
  await env.router.settled();
  assert.equal(env.seen.crawls.length, 0);
  assert.equal(events.at(-1).type, 'done');
  assert.equal(env.router.state.running, false);
});

test('trusted-first: with the debugger permission granted the driver escalates BEFORE the crawl starts', { timeout: 10000 }, async () => {
  const env = setup({ escalates: true, crawl: async (args) => {
    assert.equal(env.driver.escalations, 1, 'escalated before the first click');
    return { total: 1, visited: 1 };
  } });
  await withCompany(env);
  const messages = [];
  env.router.subscribe((e) => e.message && messages.push(e.message));
  env.router.preflightPermission();
  await startCrawl(env);
  await env.router.settled();
  assert.equal(env.driver.trusted, true);
  assert.equal(env.driver.escalations, 1);
  assert.ok(messages.some((m) => /trusted/i.test(m) && /debugger/i.test(m)), messages.join(' | '));
});

test('trusted-first: permission denied means no attach, DOM stays the fallback', { timeout: 10000 }, async () => {
  const env = setup({ grantDebugger: false, escalates: true });
  await withCompany(env);
  env.router.preflightPermission();
  await startCrawl(env);
  await env.router.settled();
  assert.equal(env.driver.trusted, false);
  assert.equal(env.driver.escalations, 0);
});

test('trusted-first: an attach that fails leaves the crawl running in DOM mode', { timeout: 10000 }, async () => {
  const env = setup({ escalates: false });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  env.router.preflightPermission();
  await startCrawl(env);
  await env.router.settled();
  assert.equal(env.driver.escalations, 1);
  assert.equal(events.at(-1).type, 'done');
  assert.ok(events.some((e) => /DOM/.test(e.message ?? '')), 'the log says it fell back to DOM clicks');
});

test('zero-reports warning: startFrom 0 and a seed with no direct reports emits a warning event', { timeout: 10000 }, async () => {
  const leaf = async (args) => {
    args.graph.people.leaf = { key: 'leaf', email: args.seedEmail, crawledAt: 'now', directReports: [] };
    return { total: 1, visited: 1 };
  };
  const env = setup({ crawl: leaf });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { startFrom: 0 });
  await env.router.settled();
  const warning = events.find((e) => e.type === 'warning');
  assert.match(warning.message, /no direct reports in Teams/);
  assert.match(warning.message, /top of the organization/);
  assert.ok(events.indexOf(warning) < events.findIndex((e) => e.type === 'done'), 'before done');

  // The same leaf crawled from the top is not a surprise: no warning.
  const env2 = climbEnv({ crawl: leaf });
  await withCompany(env2);
  const events2 = [];
  env2.router.subscribe((e) => events2.push(e));
  await startCrawl(env2, { startFrom: 'top' });
  await env2.router.settled();
  assert.ok(!events2.some((e) => e.type === 'warning'));
});

test('the crawl starts on the card the climb left open: startOnCurrentCard = the climbed name, even with no e-mail', { timeout: 10000 }, async () => {
  const env = climbEnv({ climbFrom: async () => ({ name: 'Boss, Top', email: undefined, emailReason: 'none visible', chain: [] }) });
  await withCompany(env);
  const events = [];
  env.router.subscribe((e) => events.push(e));
  await startCrawl(env, { startFrom: 'top' });
  await env.router.settled();
  const crawl = env.seen.crawls[0];
  assert.deepEqual(crawl.startOnCurrentCard, { name: 'Boss, Top' });
  assert.equal(crawl.seedEmail, undefined, 'never falls back to the typed seed e-mail');
  assert.ok(events.some((e) => e.message === 'starting point: Boss, Top (found via the manager chain)'));
  assert.equal(events.at(-1).type, 'done');
});

test('with an e-mail the climb confirmed, it is passed along for recovery', { timeout: 10000 }, async () => {
  const env = climbEnv();
  await withCompany(env);
  await startCrawl(env, { startFrom: 'top' });
  await env.router.settled();
  assert.deepEqual(env.seen.crawls[0].startOnCurrentCard, { name: CLIMBED.name });
  assert.equal(env.seen.crawls[0].seedEmail, CLIMBED.email);
});

test('startFrom 0 never sets startOnCurrentCard', { timeout: 10000 }, async () => {
  const env = climbEnv();
  await withCompany(env);
  await startCrawl(env);
  await env.router.settled();
  assert.equal(env.seen.crawls[0].startOnCurrentCard, undefined);
});
