import test from 'node:test';
import assert from 'node:assert/strict';
import { makeArea } from './fakes.js';

/** Loads background.js against a fake chrome and returns what it registered. */
async function boot(initialSession = {}) {
  const listeners = { connect: [], startup: [], installed: [] };
  const detached = [];
  const removedWindows = [];
  const session = makeArea(initialSession);
  globalThis.chrome = {
    sidePanel: { setPanelBehavior: async () => {} },
    storage: { session },
    runtime: {
      onStartup: { addListener: (fn) => listeners.startup.push(fn) },
      onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
      onConnect: { addListener: (fn) => listeners.connect.push(fn) },
    },
    windows: {
      remove: async (id) => {
        removedWindows.push(id);
        if (id === 666) throw new Error('No window with id: 666.');
      },
    },
    debugger: {
      detach: async (target) => {
        detached.push(target);
        if (target.tabId === 99) throw new Error('Debugger is not attached to the tab with id: 99.');
      },
    },
  };
  await import(`../background.js?${Math.random()}`);
  return { listeners, detached, removedWindows, session };
}

function fakePort(name) {
  const port = { name, onMessage: { fns: [] }, onDisconnect: { fns: [] } };
  port.onMessage.addListener = (fn) => port.onMessage.fns.push(fn);
  port.onDisconnect.addListener = (fn) => port.onDisconnect.fns.push(fn);
  port.say = (m) => port.onMessage.fns.forEach((fn) => fn(m));
  port.close = () => port.onDisconnect.fns.forEach((fn) => fn(port));
  return port;
}

const tick = () => new Promise((r) => setTimeout(r, 10));

// The disconnect handler is an async chain (detach, storage get, remove): a fixed
// 10 ms was not always enough on a loaded machine. Wait for the outcome instead.
async function until(check, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await tick();
}

test('a closed crawl port detaches the debugger from the Teams tab and frees the lock it owns', { timeout: 10000 }, async () => {
  const env = await boot({ 'crawl-lock': { ownerId: 'A', tabId: 5, startedAt: 1, heartbeatAt: 1 } });
  const port = fakePort('crawl');
  env.listeners.connect[0](port);
  port.say({ tabId: 5, ownerId: 'A' });
  port.close();
  await until(() => !env.session.data.has('crawl-lock'));
  assert.deepEqual(env.detached, [{ tabId: 5 }]);
  assert.equal(env.session.data.has('crawl-lock'), false);
});

test('the lock of another owner is left alone, and a detach error is ignored', { timeout: 10000 }, async () => {
  const env = await boot({ 'crawl-lock': { ownerId: 'B', tabId: 99, startedAt: 1, heartbeatAt: 1 } });
  const port = fakePort('crawl');
  env.listeners.connect[0](port);
  port.say({ tabId: 99, ownerId: 'A' });
  port.close();
  await tick();
  assert.deepEqual(env.detached, [{ tabId: 99 }], 'detach was tried and its failure swallowed');
  assert.equal(env.session.data.get('crawl-lock').ownerId, 'B');
});

test('ports with another name, or a port that never said a tab, do nothing', { timeout: 10000 }, async () => {
  const env = await boot({ 'crawl-lock': { ownerId: 'A', tabId: 5 } });
  const other = fakePort('something-else');
  env.listeners.connect[0](other);
  other.close();
  const silent = fakePort('crawl');
  env.listeners.connect[0](silent);
  silent.close();
  await tick();
  assert.deepEqual(env.detached, []);
  assert.equal(env.session.data.has('crawl-lock'), true);
});

test('the manifest does not ask for the "tabs" permission: host_permissions already cover the Teams tabs we query', { timeout: 10000 }, async () => {
  const { readFileSync } = await import('node:fs');
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.ok(!manifest.permissions.includes('tabs'));
  assert.ok(manifest.host_permissions.includes('https://teams.microsoft.com/*'));
  assert.ok(manifest.host_permissions.includes('https://teams.cloud.microsoft/*'));
});

test('parallel tabs: a closed port detaches EVERY worker tab, and the latest list wins', { timeout: 10000 }, async () => {
  const env = await boot({ 'crawl-lock': { ownerId: 'A', tabId: 5, startedAt: 1, heartbeatAt: 1 } });
  const port = fakePort('crawl');
  env.listeners.connect[0](port);
  port.say({ tabIds: [5], ownerId: 'A' });
  port.say({ tabIds: [5, 6, 99, 8], ownerId: 'A' }); // 99 throws on detach: the others still go
  port.close();
  await until(() => !env.session.data.has('crawl-lock'));
  assert.deepEqual(env.detached, [{ tabId: 5 }, { tabId: 6 }, { tabId: 99 }, { tabId: 8 }]);
  assert.equal(env.session.data.has('crawl-lock'), false);
});

test('parallel tabs: windows the crawl opened are closed with the panel, a failure is ignored', { timeout: 10000 }, async () => {
  const env = await boot({ 'crawl-lock': { ownerId: 'A', tabId: 5 } });
  const port = fakePort('crawl');
  env.listeners.connect[0](port);
  port.say({ tabIds: [5, 6, 7], windowIds: [666, 31], ownerId: 'A' });
  port.close();
  await until(() => !env.session.data.has('crawl-lock'));
  assert.deepEqual(env.removedWindows, [666, 31]);
});

test('a message with tabId keeps working next to tabIds (single-tab crawl)', { timeout: 10000 }, async () => {
  const env = await boot({ 'crawl-lock': { ownerId: 'A', tabId: 5 } });
  const port = fakePort('crawl');
  env.listeners.connect[0](port);
  port.say({ tabId: 5, ownerId: 'A' });
  port.close();
  await until(() => !env.session.data.has('crawl-lock'));
  assert.deepEqual(env.detached, [{ tabId: 5 }]);
  assert.deepEqual(env.removedWindows, []);
});
