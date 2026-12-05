import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createPage, findTeamsTab, waitForLogin } from '../driver/page.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GLOBALS = ['document', 'window', 'Node'];
const saved = {};
let dom;

/** Fake Chrome: executeScript runs the given func locally against the jsdom page. */
function fakeChrome({ url = 'https://teams.microsoft.com/v2/', attachError } = {}) {
  const calls = { scripts: [], cdp: [], attach: [], detach: [], updates: [] };
  const tab = { id: 7, url, status: 'complete' };
  const updated = new Set();
  const detachListeners = new Set();
  let attached = false;
  const chromeApi = {
    scripting: {
      async executeScript({ target, func, args = [] }) {
        assert.equal(target.tabId, 7);
        calls.scripts.push({ func, args });
        return [{ frameId: 0, result: await func(...args) }];
      },
    },
    tabs: {
      async update(tabId, props) {
        calls.updates.push([tabId, props]);
        Object.assign(tab, { url: props.url, status: 'loading' });
        chromeApi.tabs.onUpdated.fire(tabId, { status: 'loading' });
        return tab;
      },
      async get(tabId) {
        if (tabId !== 7) throw new Error(`No tab with id: ${tabId}.`);
        return { ...tab };
      },
      onUpdated: {
        addListener: (fn) => updated.add(fn),
        removeListener: (fn) => updated.delete(fn),
        fire: (id, info) => [...updated].forEach((fn) => fn(id, info, tab)),
      },
    },
    debugger: {
      async attach(target, version) {
        calls.attach.push([target, version]);
        if (attachError) throw new Error(attachError);
        attached = true;
      },
      async detach(target) {
        calls.detach.push(target);
        attached = false;
      },
      async sendCommand(target, method, params) {
        assert.ok(attached, 'sendCommand while not attached');
        calls.cdp.push([method, params]);
      },
      onDetach: {
        addListener: (fn) => detachListeners.add(fn),
        removeListener: (fn) => detachListeners.delete(fn),
      },
    },
  };
  return {
    chromeApi, calls, tab, detachListeners,
    finishLoading: () => { tab.status = 'complete'; chromeApi.tabs.onUpdated.fire(7, { status: 'complete' }); },
    userDetaches: () => [...detachListeners].forEach((fn) => fn({ tabId: 7 }, 'canceled_by_user')),
  };
}

beforeEach(() => {
  dom = new JSDOM(`<!doctype html><body>
    <button id="a" role="tab" aria-selected="false">Organização</button>
    <button id="hidden" data-hidden>nope</button>
    <div data-tid="app-bar">bar</div></body>`);
  const w = dom.window;
  w.Element.prototype.getBoundingClientRect = function () {
    return this.closest('[data-hidden]')
      ? { left: 0, top: 0, width: 0, height: 0 }
      : { left: 10, top: 20, width: 100, height: 20 };
  };
  w.Element.prototype.scrollIntoView = () => {};
  for (const k of GLOBALS) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true });
  }
});
afterEach(() => {
  for (const k of GLOBALS) {
    if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
    else delete globalThis[k];
  }
  dom.window.close();
});

const clicksOn = (id) => {
  const seen = [];
  dom.window.document.getElementById(id).addEventListener('click', () => seen.push('click'));
  return seen;
};

test('click auto-waits until the element appears, then clicks', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi, platform: 'MacIntel' });
  const doc = dom.window.document;
  setTimeout(() => {
    const b = doc.createElement('button');
    b.id = 'late';
    doc.body.append(b);
  }, 200);
  const started = Date.now();
  const target = page.locator('#late').first();
  const clicks = [];
  const wait = (async () => {
    await target.click({ timeout: 3000 });
  })();
  // the listener is attached once the element exists
  while (!doc.getElementById('late')) await sleep(20);
  doc.getElementById('late').addEventListener('click', () => clicks.push(1));
  await wait;
  assert.ok(Date.now() - started >= 150, 'should have polled at least once');
  assert.equal(clicks.length, 1);
});

test('click times out with a TimeoutError when the element stays hidden', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi, platform: 'MacIntel' });
  await assert.rejects(page.locator('#hidden').click({ timeout: 300 }), (e) => {
    assert.equal(e.name, 'TimeoutError');
    assert.match(e.message, /locator\.click: Timeout 300ms exceeded/);
    assert.match(e.message, /locator\('#hidden'\)/);
    return true;
  });
});

test('waitFor timeout throws TimeoutError; waitFor succeeds when the state holds', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  await assert.rejects(
    page.locator('#nope').first().waitFor({ state: 'visible', timeout: 300 }),
    (e) => e.name === 'TimeoutError' && /waiting for locator\('#nope'\)\.first\(\) to be visible/.test(e.message),
  );
  await page.locator('[role="tab"]').filter({ hasText: /organiza/i, visible: true }).first()
    .waitFor({ state: 'visible', timeout: 1000 });
  await page.locator('#nope').waitFor({ state: 'detached', timeout: 1000 });
  await page.locator('#hidden').waitFor({ state: 'hidden', timeout: 1000 });
});

test('evaluate passes the argument (or none) and returns the result', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  assert.equal(await page.evaluate((n) => n * 2, 21), 42);
  assert.equal(await page.evaluate(() => document.title === ''), true);
  assert.deepEqual(fc.calls.scripts.at(-1).args, []);
  assert.deepEqual(fc.calls.scripts.at(-2).args, [21]);
});

test('executeScript rejections and result.error surface as thrown errors', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  await assert.rejects(page.evaluate(() => { throw new Error('boom'); }), /boom/);
  fc.chromeApi.scripting.executeScript = async () => [{ error: { message: 'frame gone' } }];
  await assert.rejects(page.evaluate(() => 1), /frame gone/);
  fc.chromeApi.scripting.executeScript = async () => { throw new Error('No tab with id: 7.'); };
  // A closed tab is not retried until the timeout.
  const t0 = Date.now();
  await assert.rejects(page.locator('#a').click({ timeout: 5000 }), /No tab with id/);
  assert.ok(Date.now() - t0 < 1000);
});

test('count, isVisible, getAttribute, textContent, scrollIntoViewIfNeeded', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  const tab = page.locator('[role="tab"]').filter({ visible: true }).first();
  assert.equal(await page.locator('button').count(), 2);
  assert.equal(await tab.isVisible(), true);
  assert.equal(await page.locator('#hidden').isVisible(), false);
  assert.equal(await tab.getAttribute('aria-selected'), 'false');
  assert.equal(await tab.getAttribute('nope'), null);
  assert.equal(await tab.textContent(), 'Organização');
  await tab.scrollIntoViewIfNeeded({ timeout: 500 });
  await assert.rejects(page.locator('#zzz').getAttribute('x', { timeout: 200 }), (e) => e.name === 'TimeoutError');
  assert.equal(await page.getByLabel('x').count(), 0);
  assert.equal(await page.locator('button').nth(1).getAttribute('id'), 'hidden');
});

test('elementHandle exposes a selector usable inside waitForFunction', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  const handle = await page.locator('#a').first().elementHandle();
  assert.equal(handle.selector, '[data-toc-handle="h1"]');
  const flipped = (sel) => document.querySelector(sel)?.getAttribute('aria-selected') === 'true';
  setTimeout(() => dom.window.document.getElementById('a').setAttribute('aria-selected', 'true'), 200);
  await page.waitForFunction(flipped, handle.selector, { timeout: 2000 });
  dom.window.document.getElementById('a').setAttribute('aria-selected', 'false');
  await assert.rejects(page.waitForFunction(flipped, handle.selector, { timeout: 250 }), (e) => e.name === 'TimeoutError');
  await handle.dispose();
  assert.equal(dom.window.document.getElementById('a').hasAttribute('data-toc-handle'), false);
  assert.equal(await page.locator('#nope').first().elementHandle({ timeout: 200 }).catch(() => null), null);
});

test('waitForFunction rejects an element handle with a TypeError, before polling', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  const handle = await page.locator('#a').first().elementHandle();
  const before = fc.calls.scripts.length;
  await assert.rejects(page.waitForFunction(() => true, handle, { timeout: 5000 }), (e) => e instanceof TypeError && /handle\.selector/.test(e.message));
  assert.equal(fc.calls.scripts.length, before);
});

test('waitForFunction resolves a handle whose jsonValue is the truthy result', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  const handle = await page.waitForFunction(() => 'changed', undefined, { timeout: 500 });
  assert.equal(await handle.jsonValue(), 'changed');
  await handle.dispose();
});

test('the real waitForFunction-based waitForFocusChange returns true when the focus name changes', async () => {
  const { waitForFocusChange } = await import('../core/crawlDom.js');
  dom.window.document.body.innerHTML =
    '<section aria-label="Person in focus"><span role="img" aria-label="Nunes, Rafael"></span></section>';
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  setTimeout(() => {
    dom.window.document.querySelector('[role="img"]').setAttribute('aria-label', 'Tavares, Bruno');
  }, 100);
  assert.equal(await waitForFocusChange(page, 'Nunes, Rafael', 3000), true);
  // and still false when nothing changes
  assert.equal(await waitForFocusChange(page, 'Tavares, Bruno', 400), false);
});

test('driver sources contain no eval or new Function (MV3 CSP)', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const f of ['../driver/engine.js', '../driver/page.js']) {
    const src = await readFile(new URL(f, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /new Function/, f);
    assert.doesNotMatch(src, /\beval\(/, f);
  }
});

test('hybrid driver: dom mode clicks via synthetic events, escalate switches to CDP mouse events', async () => {
  const fc = fakeChrome();
  const logs = [];
  const page = createPage(7, { chromeApi: fc.chromeApi, log: (m) => logs.push(m) });
  assert.equal(page.driver.mode, 'dom');
  assert.equal(page.driver.canEscalate(), false); // permission not granted yet
  page.driver.setTrustedAvailable(true);
  assert.equal(page.driver.canEscalate(), true);

  const seen = clicksOn('a');
  await page.locator('#a').click({ timeout: 500 });
  assert.equal(seen.length, 1);
  assert.deepEqual(fc.calls.cdp, []);

  assert.equal(await page.driver.escalate(), true);
  assert.deepEqual(fc.calls.attach, [[{ tabId: 7 }, '1.3']]);
  assert.equal(page.driver.mode, 'trusted');
  assert.equal(page.driver.canEscalate(), false);

  await page.locator('#a').click({ timeout: 500 });
  assert.equal(seen.length, 1, 'trusted click must not also dispatch DOM events');
  assert.deepEqual(
    fc.calls.cdp.map(([m, p]) => [m, p.type, p.x, p.y, p.button, p.clickCount]),
    [
      ['Input.dispatchMouseEvent', 'mouseMoved', 60, 30, undefined, undefined],
      ['Input.dispatchMouseEvent', 'mousePressed', 60, 30, 'left', 1],
      ['Input.dispatchMouseEvent', 'mouseReleased', 60, 30, 'left', 1],
    ],
  );

  fc.calls.cdp.length = 0;
  await page.locator('#a').hover({ timeout: 500 });
  assert.deepEqual(fc.calls.cdp.map(([, p]) => p.type), ['mouseMoved']);

  await page.driver.detach();
  assert.deepEqual(fc.calls.detach, [{ tabId: 7 }]);
  assert.equal(fc.detachListeners.size, 0);
  assert.equal(page.driver.mode, 'dom');
});

test('escalate treats "already attached" as success and logs a failure once', async () => {
  const already = fakeChrome({ attachError: 'Another debugger is already attached to the tab with id: 7.' });
  const p1 = createPage(7, { chromeApi: already.chromeApi });
  p1.driver.setTrustedAvailable(true);
  assert.equal(await p1.driver.escalate(), true);
  assert.equal(p1.driver.mode, 'trusted');

  const denied = fakeChrome({ attachError: 'Cannot attach to this target.' });
  const logs = [];
  const p2 = createPage(7, { chromeApi: denied.chromeApi, log: (m) => logs.push(m) });
  p2.driver.setTrustedAvailable(true);
  assert.equal(await p2.driver.escalate(), false);
  assert.equal(await p2.driver.escalate(), false);
  assert.equal(p2.driver.mode, 'dom');
  assert.equal(p2.driver.canEscalate(), false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Cannot attach/);
});

test('onDetach (yellow bar cancelled) falls back to dom and stops escalation', async () => {
  const fc = fakeChrome();
  const logs = [];
  const page = createPage(7, { chromeApi: fc.chromeApi, log: (m) => logs.push(m) });
  page.driver.setTrustedAvailable(true);
  await page.driver.escalate();
  assert.equal(page.driver.mode, 'trusted');
  fc.userDetaches();
  assert.equal(page.driver.mode, 'dom');
  assert.equal(page.driver.canEscalate(), false);
  assert.match(logs.at(-1), /debugger detached \(yellow bar cancelled\?\).*continuing with DOM clicks/);
  const seen = clicksOn('a');
  await page.locator('#a').click({ timeout: 500 });
  assert.equal(seen.length, 1);
});

test('ControlOrMeta maps to Meta on macOS and Control elsewhere (trusted)', async () => {
  const run = async (platform, keys) => {
    const fc = fakeChrome();
    const page = createPage(7, { chromeApi: fc.chromeApi, platform });
    page.driver.setTrustedAvailable(true);
    await page.driver.escalate();
    await page.keyboard.press(keys);
    return fc.calls.cdp.map(([, p]) => p);
  };
  const mac = await run('MacIntel', 'ControlOrMeta+E');
  const win = await run('Win32', 'ControlOrMeta+E');
  // modifier down, key down, key up, modifier up
  assert.deepEqual(mac.map((p) => [p.type, p.key, p.modifiers]), [
    ['rawKeyDown', 'Meta', 4], ['rawKeyDown', 'E', 4], ['keyUp', 'E', 4], ['keyUp', 'Meta', 0],
  ]);
  assert.deepEqual(win.map((p) => [p.type, p.key, p.modifiers]), [
    ['rawKeyDown', 'Control', 2], ['rawKeyDown', 'E', 2], ['keyUp', 'E', 2], ['keyUp', 'Control', 0],
  ]);
  const e = mac[1];
  assert.equal(e.code, 'KeyE');
  assert.equal(e.windowsVirtualKeyCode, 69);
  const alt = await run('MacIntel', 'Alt+ControlOrMeta+E');
  assert.equal(alt.find((p) => p.key === 'E' && p.type === 'rawKeyDown').modifiers, 1 | 4);
});

test('keyboard.press in dom mode sends a synthetic event with the mapped modifiers', async () => {
  const fc = fakeChrome();
  const seen = [];
  dom.window.document.body.addEventListener('keydown', (e) => seen.push([e.key, e.metaKey, e.ctrlKey, e.altKey]));
  const mac = createPage(7, { chromeApi: fc.chromeApi, platform: 'MacIntel' });
  await mac.keyboard.press('Alt+ControlOrMeta+E');
  const win = createPage(7, { chromeApi: fc.chromeApi, platform: 'Win32' });
  await win.keyboard.press('ControlOrMeta+A');
  assert.deepEqual(seen, [['E', true, false, true], ['A', false, true, false]]);
  await assert.rejects(mac.keyboard.press('Bogus'), /Unknown key/);
});

test('trusted Enter/Escape carry the right codes; type uses Input.insertText', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  page.driver.setTrustedAvailable(true);
  await page.driver.escalate();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  const [esc, , ent] = fc.calls.cdp.map(([, p]) => p);
  assert.equal(esc.windowsVirtualKeyCode, 27);
  assert.equal(ent.windowsVirtualKeyCode, 13);
  assert.equal(ent.text, '\r');
  fc.calls.cdp.length = 0;
  await page.keyboard.type('ana');
  assert.deepEqual(fc.calls.cdp, [['Input.insertText', { text: 'ana' }]]);
});

test('keyboard.type in dom mode writes into the focused input', async () => {
  dom.window.document.body.innerHTML = '<input id="q">';
  dom.window.document.getElementById('q').focus();
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  await page.keyboard.type('ab', { delay: 5 });
  assert.equal(dom.window.document.getElementById('q').value, 'ab');
});

test('goto waits for status complete', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  let done = false;
  const nav = page.goto('https://teams.microsoft.com/_#/l/chat/0/0?users=a', { waitUntil: 'domcontentloaded', timeout: 2000 })
    .then(() => { done = true; });
  await sleep(100);
  assert.equal(done, false);
  assert.deepEqual(fc.calls.updates, [[7, { url: 'https://teams.microsoft.com/_#/l/chat/0/0?users=a' }]]);
  fc.finishLoading();
  await nav;
  assert.equal(done, true);
  assert.equal(fc.tab.url, 'https://teams.microsoft.com/_#/l/chat/0/0?users=a');
});

test('goto throws TimeoutError when the tab never completes, and cleans its listener', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  await assert.rejects(page.goto('https://x.test/', { timeout: 300 }), (e) => {
    assert.equal(e.name, 'TimeoutError');
    assert.match(e.message, /page\.goto: Timeout 300ms exceeded/);
    return true;
  });
  // a late event must not blow up
  fc.finishLoading();
});

test('url(), isClosed() and origin()', async () => {
  const fc = fakeChrome({ url: 'https://teams.cloud.microsoft/v2/?x=1' });
  const page = createPage(7, { chromeApi: fc.chromeApi });
  assert.equal(await page.url(), 'https://teams.cloud.microsoft/v2/?x=1');
  assert.equal(await page.origin(), 'https://teams.cloud.microsoft');
  assert.equal(await page.isClosed(), false);
  const gone = createPage(99, { chromeApi: fc.chromeApi });
  assert.equal(await gone.isClosed(), true);
});

test('findTeamsTab picks the most recently accessed Teams tab', async () => {
  let query;
  const chromeApi = {
    tabs: {
      async query(q) {
        query = q;
        return [
          { id: 1, lastAccessed: 100, url: 'https://teams.microsoft.com/v2/' },
          { id: 2, lastAccessed: 300, url: 'https://teams.cloud.microsoft/v2/' },
          { id: 3, lastAccessed: 200, url: 'https://teams.microsoft.com/v2/' },
        ];
      },
    },
  };
  assert.equal((await findTeamsTab(chromeApi)).id, 2);
  assert.deepEqual(query.url, ['https://teams.microsoft.com/*', 'https://teams.cloud.microsoft/*']);
  assert.equal(await findTeamsTab({ tabs: { query: async () => [] } }), undefined);
});

test('waitForLogin returns true when a login signal is visible', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  const config = { loginSignals: ['#nope', '[data-tid="app-bar"]'], loginFormSignals: ['input[type="password"]'] };
  assert.equal(await waitForLogin(page, config, { timeoutMs: 1000 }), true);
});

test('waitForLogin announces the login form once and returns false on timeout', async () => {
  dom.window.document.body.innerHTML = '<input type="password">';
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  const steps = [];
  const config = { loginSignals: ['[data-tid="app-bar"]'], loginFormSignals: ['input[type="password"]'] };
  const t0 = Date.now();
  assert.equal(await waitForLogin(page, config, { timeoutMs: 400, onStep: (m) => steps.push(m) }), false);
  assert.equal(steps.length, 1);
  assert.match(steps[0], /Login screen detected/);
  assert.ok(Date.now() - t0 < 1500, 'the last sleep is capped by the deadline');
});

/* --- goto honours waitUntil (review fix 5) --- */

const NEW_DOC = () => dom.window.eval('delete window.__tocGotoMark');

test('goto(domcontentloaded) resolves on the NEW document being parsed, without waiting for the load event', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  let done = false;
  const nav = page.goto('https://teams.microsoft.com/v2/', { waitUntil: 'domcontentloaded', timeout: 3000 }).then(() => { done = true; });
  await sleep(350);
  assert.equal(done, false, 'the old document still answers "complete": that is stale, not the new page');
  Object.defineProperty(dom.window.document, 'readyState', { value: 'loading', configurable: true });
  NEW_DOC();
  await sleep(350);
  assert.equal(done, false, 'the new document is still loading');
  Object.defineProperty(dom.window.document, 'readyState', { value: 'interactive', configurable: true });
  await nav;
  assert.equal(done, true);
  assert.equal(fc.tab.status, 'loading', 'the load event never came');
});

test('goto with no waitUntil behaves like domcontentloaded', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  const nav = page.goto('https://teams.microsoft.com/v2/', { timeout: 3000 });
  await sleep(150);
  NEW_DOC();
  await nav;
});

test('goto(load) still waits for the complete status, even if the new document is already interactive', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  let done = false;
  const nav = page.goto('https://teams.microsoft.com/v2/', { waitUntil: 'load', timeout: 3000 }).then(() => { done = true; });
  await sleep(150);
  NEW_DOC();
  await sleep(350);
  assert.equal(done, false);
  fc.finishLoading();
  await nav;
});

/* --- poll rethrows errors that cannot get better (review fix 8) --- */

test('an invalid selector fails at once instead of polling until the timeout', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  const t0 = Date.now();
  await assert.rejects(page.locator('a[').click({ timeout: 3000 }), /not a valid selector|SyntaxError/i);
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
});

test('an unknown engine op and a closed tab fail at once', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  const t0 = Date.now();
  await assert.rejects(
    page.waitForFunction(() => { throw new Error('engine: unknown op "zap"'); }, undefined, { timeout: 3000 }),
    /unknown op/,
  );
  await assert.rejects(
    page.waitForFunction(() => { throw new Error('No tab with id: 7.'); }, undefined, { timeout: 3000 }),
    /No tab with id/,
  );
  assert.ok(Date.now() - t0 < 1000);
});

test('an ordinary page error is still retried until the timeout', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  let calls = 0;
  await assert.rejects(
    page.waitForFunction(() => { calls += 1; throw new Error('Frame was removed'); }, undefined, { timeout: 400 }),
    (e) => e.name === 'TimeoutError',
  );
  assert.ok(calls > 1);
});

test('trusted click: once mousePressed went out it is never retried; a failed mouseReleased throws', async () => {
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi, platform: 'MacIntel' });
  page.driver.setTrustedAvailable(true);
  assert.equal(await page.driver.escalate(), true);
  const sent = [];
  fc.chromeApi.debugger.sendCommand = async (target, method, params) => {
    sent.push(params.type);
    if (params.type === 'mouseReleased') throw new Error('Debugger is not attached');
  };
  await assert.rejects(page.locator('#a').click({ timeout: 2000 }), /not attached/);
  assert.deepEqual(sent, ['mouseMoved', 'mousePressed', 'mouseReleased'], 'exactly one press');
});

test('focusEmulation: a no-op in DOM mode, sent once the debugger attaches, and never unless asked', { timeout: 10000 }, async () => {
  // Not asked (the single-tab crawl): attaching sends nothing extra.
  const plain = fakeChrome();
  const p0 = createPage(7, { chromeApi: plain.chromeApi });
  p0.driver.setTrustedAvailable(true);
  await p0.driver.escalate();
  assert.deepEqual(plain.calls.cdp, []);

  // Asked while still in DOM mode: nothing on the wire yet, no error.
  const fc = fakeChrome();
  const page = createPage(7, { chromeApi: fc.chromeApi });
  page.driver.setTrustedAvailable(true);
  await page.driver.focusEmulation();
  assert.deepEqual(fc.calls.cdp, []);
  assert.deepEqual(fc.calls.attach, []);

  // The attach that follows turns it on for this tab.
  await page.driver.escalate();
  assert.deepEqual(fc.calls.cdp, [['Emulation.setFocusEmulationEnabled', { enabled: true }]]);

  // Asked when already trusted: sent right away.
  const late = fakeChrome();
  const p2 = createPage(7, { chromeApi: late.chromeApi });
  p2.driver.setTrustedAvailable(true);
  await p2.driver.escalate();
  await p2.driver.focusEmulation();
  assert.deepEqual(late.calls.cdp, [['Emulation.setFocusEmulationEnabled', { enabled: true }]]);
});

test('focusEmulation: a CDP failure is swallowed (a tab that cannot do it still crawls)', { timeout: 10000 }, async () => {
  const fc = fakeChrome();
  fc.chromeApi.debugger.sendCommand = async () => {
    throw new Error('not allowed');
  };
  const page = createPage(7, { chromeApi: fc.chromeApi });
  page.driver.setTrustedAvailable(true);
  await page.driver.escalate();
  await page.driver.focusEmulation(); // must not throw
  assert.equal(page.driver.mode, 'trusted');
});
