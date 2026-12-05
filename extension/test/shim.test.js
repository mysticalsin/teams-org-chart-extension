import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const SHIM = readFileSync(new URL('../api-shim.js', import.meta.url), 'utf8');
// Objects built inside the jsdom window have that realm's prototypes; JSON makes them comparable.
const plain = (value) => JSON.parse(JSON.stringify(value));
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/**
 * Runs api-shim.js in a jsdom window, the way the page does, with a stub router.
 * jsdom has no fetch/Response/Blob/EventSource, so Node's are lent to the window
 * (the shim only needs them to exist), and `realFetch`/`RealEventSource` record
 * what the shim lets through to the network.
 */
function boot({ loader, router = makeRouter(), grant = true } = {}) {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://panel.test/app.html', runScripts: 'outside-only' });
  const { window } = dom;
  const passed = { fetch: [], eventSource: [] };
  window.Response = globalThis.Response;
  window.Blob = globalThis.Blob;
  window.fetch = async (...args) => {
    passed.fetch.push(args);
    return new globalThis.Response('real', { status: 200 });
  };
  window.EventSource = function RealEventSource(url) {
    passed.eventSource.push(url);
    this.url = url;
  };
  window.permissionRequests = [];
  window.chrome = {
    permissions: {
      request(request) {
        window.permissionRequests.push(request);
        return Promise.resolve(grant);
      },
    },
  };
  window.__routerLoader = loader ?? (() => Promise.resolve(router));
  window.eval(SHIM);
  return { window, router, passed };
}

function makeRouter(overrides = {}) {
  const router = {
    requests: [],
    preflights: 0,
    subscribers: new Set(),
    log: [{ type: 'log', message: 'earlier' }],
    result: { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: '{"ok":true}' },
    async handle(request) {
      router.requests.push(request);
      return router.result;
    },
    preflightPermission() {
      router.preflights += 1;
    },
    subscribe(listener) {
      router.log.forEach(listener);
      router.subscribers.add(listener);
      return () => router.subscribers.delete(listener);
    },
    shutdown() {
      router.shutdownCalled = true;
    },
    emit(event) {
      router.subscribers.forEach((s) => s(event));
    },
    ...overrides,
  };
  return router;
}

test('fetch("/api/...") is answered by the router with a real Response', async () => {
  const { window, router, passed } = boot();
  router.result = { status: 409, headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: '{"error":"no people collected yet"}' };
  const res = await window.fetch('/api/csv?x=1');
  assert.ok(res instanceof globalThis.Response);
  assert.equal(res.status, 409);
  assert.equal(res.ok, false);
  assert.deepEqual(await res.json(), { error: 'no people collected yet' });
  assert.deepEqual(plain(router.requests), [{ method: 'GET', path: '/api/csv?x=1' }]);
  assert.equal(passed.fetch.length, 0, 'nothing went to the network');
});

test('method and string body reach the router; the method is upper-cased', async () => {
  const { window, router } = boot();
  await window.fetch('/api/companies/new', { method: 'post', headers: { 'Content-Type': 'application/json' }, body: '{"name":"Acme"}' });
  assert.deepEqual(plain(router.requests[0]), { method: 'POST', path: '/api/companies/new', body: '{"name":"Acme"}' });
});

test('everything that is not /api/ goes to the original fetch, untouched', async () => {
  const { window, router, passed } = boot();
  const init = { method: 'GET' };
  const res = await window.fetch('/icons/icon-16.png', init);
  assert.equal(await res.text(), 'real');
  await window.fetch('https://other.example/api/org');
  await window.fetch('/apiary');
  assert.equal(passed.fetch.length, 3);
  assert.deepEqual(passed.fetch[0], ['/icons/icon-16.png', init]);
  assert.equal(router.requests.length, 0, 'a foreign host with an /api/ path is not ours');
});

test('the CSV leaves as a Blob with the right type and download headers', async () => {
  const { window, router } = boot();
  router.result = {
    status: 200,
    headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="org-chart-acme.csv"' },
    body: '﻿name;email\r\nAna;a@x.com\r\n',
  };
  const res = await window.fetch('/api/csv');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="org-chart-acme.csv"');
  const blob = await res.blob();
  assert.ok(blob instanceof globalThis.Blob);
  assert.match(blob.type, /^text\/csv/);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], 'the BOM survives');
  // app.js reads it with r.text(), which (like with the real server) drops the BOM.
  const again = await window.fetch('/api/csv');
  assert.equal((await again.text()).slice(0, 4), 'name');
});

test('POST /api/crawl asks for the permission itself, synchronously in the click, even before the router has loaded', { timeout: 10000 }, async () => {
  let ready;
  const router = makeRouter();
  const { window } = boot({ router, loader: () => new Promise((resolve) => (ready = () => resolve(router))) });
  const pending = window.fetch('/api/crawl', { method: 'POST', body: '{"seed":"a@x.com"}' });
  assert.deepEqual(plain(window.permissionRequests), [{ permissions: ['debugger'] }], 'asked in the same tick as fetch()');
  assert.equal(router.requests.length, 0, 'the router is not even loaded');
  ready();
  await pending;
  assert.equal(router.requests.length, 1);
  assert.equal(await router.requests[0].permission, true, 'the promise is handed to the router');

  await window.fetch('/api/crawl'); // a GET is not a crawl start
  await window.fetch('/api/stop', { method: 'POST', body: '{}' });
  assert.equal(window.permissionRequests.length, 1);
});

test('no permission prompt for a crawl request that is obviously invalid (no seed, or no "@")', { timeout: 10000 }, async () => {
  const { window, router } = boot();
  for (const body of ['{}', '{"seed":"Ana Silva"}', '{"seed":42}', 'not json', undefined]) {
    await window.fetch('/api/crawl', { method: 'POST', body });
  }
  assert.equal(window.permissionRequests.length, 0);
  assert.equal(router.requests.length, 5, 'the router still answers them (400)');
  assert.equal(router.requests[0].permission, undefined);
});

test('a rejected permission request reaches the router as a promise that resolves false-ish, never as an unhandled rejection', { timeout: 10000 }, async () => {
  const { window, router } = boot();
  window.chrome.permissions.request = () => Promise.reject(new Error('blocked'));
  await window.fetch('/api/crawl', { method: 'POST', body: '{"seed":"a@x.com"}' });
  assert.equal(await router.requests[0].permission, false);
});

test('requests made before the router has loaded wait for it, in order', async () => {
  let ready;
  const router = makeRouter();
  const { window } = boot({ loader: () => new Promise((resolve) => (ready = () => resolve(router))) });
  const first = window.fetch('/api/org');
  const second = window.fetch('/api/companies');
  await tick();
  assert.equal(router.requests.length, 0);
  ready();
  await Promise.all([first, second]);
  assert.deepEqual(router.requests.map((r) => r.path), ['/api/org', '/api/companies']);
});

test('if the router cannot load, fetch rejects (app.js shows it) instead of hanging', async () => {
  const { window } = boot({ loader: () => Promise.reject(new Error('import failed')) });
  await assert.rejects(() => window.fetch('/api/org'), /import failed/);
});

/* --- EventSource --- */

test('EventSource("/api/progress") replays the log and then delivers live events as "message"', async () => {
  const { window, router, passed } = boot();
  const source = new window.EventSource('/api/progress');
  const viaProperty = [];
  const viaListener = [];
  source.onmessage = (event) => viaProperty.push(JSON.parse(event.data));
  source.addEventListener('message', (event) => viaListener.push(JSON.parse(event.data)));
  assert.equal(source.readyState, 0);
  await tick();
  assert.equal(source.readyState, 1);
  assert.deepEqual(viaProperty, [{ type: 'log', message: 'earlier' }], 'what already happened is replayed');

  router.emit({ type: 'visit', visited: 1, maxPeople: 300, depth: 0, label: 'Ana' });
  assert.deepEqual(viaProperty.at(-1), { type: 'visit', visited: 1, maxPeople: 300, depth: 0, label: 'Ana' });
  assert.deepEqual(viaListener, viaProperty);
  assert.equal(passed.eventSource.length, 0, 'no real EventSource was opened');
});

test('close() stops delivery and unsubscribes from the router', async () => {
  const { window, router } = boot();
  const source = new window.EventSource('/api/progress');
  const got = [];
  source.onmessage = (event) => got.push(JSON.parse(event.data).type);
  await tick();
  source.close();
  assert.equal(source.readyState, 2);
  assert.equal(router.subscribers.size, 0);
  router.emit({ type: 'done' });
  assert.deepEqual(got, ['log']);
});

test('closing before the router loads never subscribes', async () => {
  let ready;
  const router = makeRouter();
  const { window } = boot({ loader: () => new Promise((resolve) => (ready = () => resolve(router))) });
  const source = new window.EventSource('/api/progress');
  await tick(); // the loader has been asked, the router has not arrived
  source.close();
  ready();
  await tick();
  assert.equal(router.subscribers.size, 0);
});

test('an EventSource for any other URL is the real one', () => {
  const { window, passed } = boot();
  const source = new window.EventSource('https://other.example/stream');
  assert.deepEqual(passed.eventSource, ['https://other.example/stream']);
  assert.equal(source.url, 'https://other.example/stream');
});

test('a router that cannot load fires "error" on the progress source', async () => {
  const { window } = boot({ loader: () => Promise.reject(new Error('nope')) });
  const source = new window.EventSource('/api/progress');
  let errored = false;
  source.onerror = () => (errored = true);
  await tick();
  assert.equal(errored, true);
  assert.equal(source.readyState, 2);
});

test('pagehide tells the router to shut the crawl down', { timeout: 10000 }, async () => {
  const { window, router } = boot();
  await tick();
  window.dispatchEvent(new window.Event('pagehide'));
  assert.equal(router.shutdownCalled, true);
});
