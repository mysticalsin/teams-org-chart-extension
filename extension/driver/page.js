/**
 * A Playwright-shaped `page` on top of chrome.scripting / chrome.tabs / chrome.debugger.
 *
 * The crawler (crawlDom.js and friends) was written against Playwright and only
 * uses a small slice of its API. This module implements exactly that slice with
 * the same semantics (auto-wait, timeouts, errors that the crawler's existing
 * try/catch and `.catch(() => {})` already handle), so the crawler needs no
 * rewrite. Every Locator operation is one executeScript round trip into
 * engine.js, which holds all the DOM logic.
 *
 * Implemented surface (nothing more):
 *   page.evaluate, waitForTimeout, waitForFunction, locator, getByLabel, goto,
 *   url, isClosed, origin, keyboard.press, keyboard.type
 *   Locator: first, nth, last, filter({hasText, visible}), count, isVisible,
 *            click, hover, waitFor, getAttribute, textContent,
 *            scrollIntoViewIfNeeded, elementHandle (+ handle.selector, handle.dispose)
 *
 * Hybrid input driver (DESIGN section 4): clicks start as synthetic DOM events.
 * Once chrome.debugger is attached ("trusted" mode) clicks, hovers and keys go
 * through the Chrome DevTools Protocol, the same input path Playwright uses.
 */
import { engine } from './engine.js';

const POLL_MS = 150; // Playwright retries actionability checks on a similar cadence
const DEFAULT_TIMEOUT = 30_000; // Playwright's default
const TEAMS_PATTERNS = ['https://teams.microsoft.com/*', 'https://teams.cloud.microsoft/*'];

// Injected into the page (self-contained): stamps the document that is about to be replaced...
function markDocument() {
  window.__tocGotoMark = true;
}
// ...and tells whether the answering document is a new one (no stamp) and how far it has loaded.
function probeDocument() {
  return { isNew: window.__tocGotoMark !== true, readyState: document.readyState };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}

const timeoutOf = (opts) => {
  const t = opts?.timeout ?? DEFAULT_TIMEOUT;
  return t === 0 ? Infinity : t; // 0 means "no timeout" in Playwright
};

const timeoutMessage = (what, ms, waitingFor) =>
  `${what}: Timeout ${ms}ms exceeded.\nCall log:\n  - ${waitingFor}`;

// A closed tab will never answer, so polling it until the timeout is pointless.
// The same goes for mistakes in the request itself: a malformed selector or an
// unknown engine op fails identically on every retry, so it is reported at once.
// `err.fatal` marks errors raised by the driver (a click that was already half sent).
const isFatal = (err) =>
  err?.fatal === true ||
  /No tab with id|tab was closed|is not a valid selector|SyntaxError|engine: unknown op/i.test(
    `${err?.name ?? ''} ${err?.message ?? ''}`,
  );

// RegExp does not survive structured clone, so it travels as source + flags.
const ser = (v) => (v instanceof RegExp ? { source: v.source, flags: v.flags } : v);
const show = (v) => (v instanceof RegExp ? String(v) : JSON.stringify(v));

// ---- keys -------------------------------------------------------------------

const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const NAMED_KEYS = {
  Escape: { code: 'Escape', vk: 27 },
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Tab: { code: 'Tab', vk: 9 },
  Backspace: { code: 'Backspace', vk: 8 },
  Delete: { code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
  PageUp: { code: 'PageUp', vk: 33 },
  PageDown: { code: 'PageDown', vk: 34 },
};

/** 'Alt+ControlOrMeta+E' -> { key, code, vk, text, mods: ['Alt','Meta'] } */
function parseKeys(keys, isMac) {
  // The last '+' separates the key, unless the key itself is '+' ("Control++").
  const cut = keys.length > 1 ? keys.lastIndexOf('+', keys.length - 2) : -1;
  const names = cut < 0 ? [] : keys.slice(0, cut).split('+');
  const main = keys.slice(cut + 1);

  const mods = names.map((m) => {
    const name = m === 'ControlOrMeta' ? (isMac ? 'Meta' : 'Control') : m;
    if (!(name in MODIFIER_BITS)) throw new Error(`Unknown key: "${m}"`);
    return name;
  });

  let def;
  if (NAMED_KEYS[main]) def = { key: NAMED_KEYS[main].key ?? main, ...NAMED_KEYS[main] };
  else if (main.length === 1 && /[a-z]/i.test(main)) {
    def = { key: main, code: `Key${main.toUpperCase()}`, vk: main.toUpperCase().charCodeAt(0), text: main };
  } else if (main.length === 1 && /[0-9]/.test(main)) {
    def = { key: main, code: `Digit${main}`, vk: main.charCodeAt(0), text: main };
  } else throw new Error(`Unknown key: "${main}"`);
  return { ...def, mods };
}

const bitmask = (mods) => mods.reduce((n, m) => n | MODIFIER_BITS[m], 0);

// ---- page -------------------------------------------------------------------

export function createPage(tabId, { chromeApi = globalThis.chrome, log = () => {}, platform } = {}) {
  const platformName =
    platform ?? globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform ?? '';
  const isMac = /mac/i.test(platformName);

  // Driver state (see "Hybrid input driver" above).
  let mode = 'dom';
  let trustedAvailable = false;
  let escalationFailed = false;
  let attached = false;
  let handleSeq = 0;

  /** One executeScript round trip. Rejections and result.error both throw. */
  async function exec(func, args) {
    const results = await chromeApi.scripting.executeScript({ target: { tabId }, func, args });
    const first = results?.[0];
    if (!first) throw new Error('executeScript returned no result');
    if (first.error) throw new Error(first.error.message ?? String(first.error));
    return first.result;
  }
  const run = (op, payload) => exec(engine, [op, payload]);

  /**
   * Polls `attempt` until it returns { done: true, value }. Errors are retried
   * (the page may be mid-navigation) except the ones isFatal() names; on timeout the last
   * error, if any, is dropped in favor of a Playwright-style TimeoutError.
   */
  async function poll(what, waitingFor, opts, attempt) {
    const ms = timeoutOf(opts);
    const deadline = Date.now() + ms;
    // The first checks are close together: a card that updates in a few dozen
    // milliseconds should not wait out a full 150ms poll. The gap then grows
    // back to POLL_MS so a miss does not hammer the tab.
    let gap = 0;
    for (;;) {
      try {
        const r = await attempt();
        if (r.done) return r.value;
      } catch (err) {
        if (isFatal(err)) throw err;
      }
      if (Date.now() >= deadline) throw new TimeoutError(timeoutMessage(what, ms, waitingFor));
      gap = gap === 0 ? 12 : Math.min(POLL_MS, gap + 12);
      const left = deadline - Date.now();
      if (left <= 0) throw new TimeoutError(timeoutMessage(what, ms, waitingFor));
      await sleep(Math.min(gap, left));
    }
  }

  const cdp = (method, params) => chromeApi.debugger.sendCommand({ tabId }, method, params);

  // ---- hybrid driver --------------------------------------------------------

  const onDetach = (source) => {
    if (source?.tabId !== tabId) return;
    // The user pressed Cancel on the yellow bar (or closed DevTools): carry on with DOM clicks.
    attached = false;
    mode = 'dom';
    escalationFailed = true;
    chromeApi.debugger.onDetach.removeListener(onDetach);
    log('debugger detached (yellow bar cancelled?), continuing with DOM clicks');
  };

  const driver = {
    get mode() {
      return mode;
    },
    setTrustedAvailable(v) {
      trustedAvailable = !!v;
    },
    canEscalate: () => mode === 'dom' && trustedAvailable && !escalationFailed,
    async escalate() {
      try {
        await chromeApi.debugger.attach({ tabId }, '1.3');
      } catch (err) {
        // Attached already (a previous crawl, or us) is fine; anything else is not.
        if (!/already attached/i.test(String(err?.message))) {
          if (!escalationFailed) log(`could not attach the debugger: ${err?.message ?? err}`);
          escalationFailed = true;
          return false;
        }
      }
      attached = true;
      mode = 'trusted';
      chromeApi.debugger.onDetach.addListener(onDetach);
      return true;
    },
    async detach() {
      chromeApi.debugger.onDetach.removeListener(onDetach);
      if (attached) await chromeApi.debugger.detach({ tabId }).catch(() => {});
      attached = false;
      mode = 'dom';
    },
  };

  // ---- locators -------------------------------------------------------------

  const describe = (c) => {
    let s = c.label !== undefined
      ? `getByLabel(${show(c.label)}${c.exact ? ', { exact: true }' : ''})`
      : `locator(${JSON.stringify(c.selector).replace(/^"|"$/g, "'")})`;
    for (const f of c.filters ?? []) {
      const parts = [];
      if (f.hasText !== undefined) parts.push(`hasText: ${f.hasText.source ? `/${f.hasText.source}/${f.hasText.flags}` : show(f.hasText)}`);
      if (f.visible !== undefined) parts.push(`visible: ${f.visible}`);
      s += `.filter({ ${parts.join(', ')} })`;
    }
    if (c.index === 'first') s += '.first()';
    else if (c.index === 'last') s += '.last()';
    else if (typeof c.index === 'number') s += `.nth(${c.index})`;
    return s;
  };

  function makeLocator(chain) {
    const derive = (patch) => {
      // filter() after first()/nth() would change meaning in Playwright; crawlDom never does it.
      if (chain.index !== undefined && patch.filters) throw new Error('filter() after first()/nth()/last() is not supported');
      return makeLocator({ ...chain, ...patch });
    };
    const waitingFor = `waiting for ${describe(chain)}`;

    // Shared by click/hover: wait for a visible element, act once.
    const act = async (name, opts, action) => {
      await poll(`locator.${name}`, waitingFor, opts, async () => {
        const r = await action();
        return { done: r.found && r.visible };
      });
    };

    const trustedPoint = async () => {
      const p = await run('point', chain);
      return p;
    };

    return {
      first: () => derive({ index: 'first' }),
      last: () => derive({ index: 'last' }),
      nth: (i) => derive({ index: i }),
      filter: ({ hasText, visible } = {}) =>
        derive({
          filters: [
            ...(chain.filters ?? []),
            { ...(hasText !== undefined && { hasText: ser(hasText) }), ...(visible !== undefined && { visible }) },
          ],
        }),

      // No waiting, like Playwright: these answer "right now".
      count: () => run('count', chain),
      isVisible: () => run('isVisible', chain),

      async click(opts) {
        await act('click', opts, async () => {
          if (mode !== 'trusted') return run('click', chain);
          const p = await trustedPoint();
          if (!p.found || !p.visible) return p;
          await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
          await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1 });
          // The press went out. Retrying the whole click from here could click twice,
          // so a failed release is final (poll rethrows it at once).
          try {
            await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', buttons: 0, clickCount: 1 });
          } catch (err) {
            throw Object.assign(new Error(`click interrupted after mousePressed: ${err?.message ?? err}`), { fatal: true });
          }
          return p;
        });
      },

      /** Two quick clicks (the row of a person that opens on a double click). Trusted: real CDP clickCount 1 then 2. */
      async dblclick(opts) {
        await act('dblclick', opts, async () => {
          if (mode !== 'trusted') return run('dblclick', chain);
          const p = await trustedPoint();
          if (!p.found || !p.visible) return p;
          await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
          for (const clickCount of [1, 2]) {
            await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount });
            try {
              await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', buttons: 0, clickCount });
            } catch (err) {
              throw Object.assign(new Error(`double click interrupted after mousePressed: ${err?.message ?? err}`), { fatal: true });
            }
          }
          return p;
        });
      },

      /** Gives the element keyboard focus (the next key press goes to it). */
      async focus(opts) {
        await poll('locator.focus', waitingFor, opts, async () => ({ done: (await run('focus', chain)).found }));
      },

      async hover(opts) {
        await act('hover', opts, async () => {
          if (mode !== 'trusted') return run('hover', chain);
          const p = await trustedPoint();
          if (p.found && p.visible) await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
          return p;
        });
      },

      async waitFor({ state = 'visible', timeout } = {}) {
        await poll('locator.waitFor', `${waitingFor} to be ${state}`, { timeout }, async () => ({
          done: await run('state', { ...chain, state }),
        }));
      },

      // Like Playwright these wait for the element to be attached.
      getAttribute: (name, opts) =>
        poll('locator.getAttribute', waitingFor, opts, async () => {
          const r = await run('attr', { ...chain, name });
          return { done: r.found, value: r.value };
        }),
      textContent: (opts) =>
        poll('locator.textContent', waitingFor, opts, async () => {
          const r = await run('text', chain);
          return { done: r.found, value: r.value };
        }),
      async scrollIntoViewIfNeeded(opts) {
        await poll('locator.scrollIntoViewIfNeeded', waitingFor, opts, async () => ({
          done: (await run('scroll', chain)).found,
        }));
      },

      /** A handle that keeps pointing at this exact element (see waitForFunction). */
      async elementHandle(opts) {
        const id = `h${++handleSeq}`;
        await poll('locator.elementHandle', waitingFor, opts, async () => ({
          done: (await run('stash', { ...chain, id })).found,
        }));
        return { _handleId: id, selector: `[data-toc-handle="${id}"]`, dispose: () => run('handleFree', { id }).then(() => {}) };
      },
    };
  }

  // ---- keyboard -------------------------------------------------------------

  const keyboard = {
    async press(keys) {
      const k = parseKeys(keys, isMac);
      if (mode !== 'trusted') {
        const flags = { ctrl: k.mods.includes('Control'), alt: k.mods.includes('Alt'), shift: k.mods.includes('Shift'), meta: k.mods.includes('Meta') };
        await run('keyDom', { key: k.key, code: k.code, ...flags });
        return;
      }
      const MOD_KEY = { Alt: ['Alt', 'AltLeft', 18], Control: ['Control', 'ControlLeft', 17], Meta: ['Meta', 'MetaLeft', 91], Shift: ['Shift', 'ShiftLeft', 16] };
      const down = [];
      for (const m of k.mods) {
        down.push(m);
        const [key, code, vk] = MOD_KEY[m];
        await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, modifiers: bitmask(down) });
      }
      const modifiers = bitmask(k.mods);
      // Only plain typing produces text; with Ctrl/Alt/Meta held it is a shortcut.
      const text = k.text && !k.mods.some((m) => m !== 'Shift') ? k.text : undefined;
      const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, modifiers };
      await cdp('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text && { text }) });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      for (const m of [...k.mods].reverse()) {
        down.pop();
        const [key, code, vk] = MOD_KEY[m];
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers: bitmask(down) });
      }
    },

    async type(text, { delay = 0 } = {}) {
      // With a delay, one character at a time so search boxes see keystroke-like input.
      const chunks = delay > 0 ? [...text] : [text];
      for (const chunk of chunks) {
        if (mode === 'trusted') await cdp('Input.insertText', { text: chunk });
        else await run('typeDom', { text: chunk });
        if (delay > 0) await sleep(delay);
      }
    },
  };

  // ---- page -----------------------------------------------------------------

  const url = async () => (await chromeApi.tabs.get(tabId)).url;

  return {
    driver,
    keyboard,
    locator: (selector) => makeLocator({ selector }),
    getByLabel: (text, { exact = false } = {}) => makeLocator({ label: ser(text), exact }),
    url,
    origin: async () => new URL(await url()).origin,
    isClosed: () => chromeApi.tabs.get(tabId).then(() => false, () => true),
    waitForTimeout: sleep,

    async evaluate(fn, arg) {
      return exec(fn, arg === undefined ? [] : [arg]);
    },

    /** Polls `fn(arg)` in the page until truthy. Element handles are not accepted. */
    async waitForFunction(fn, arg, opts) {
      // Thrown before polling so it is never mistaken for a timeout.
      if (arg?._handleId) {
        throw new TypeError(
          'waitForFunction cannot receive an element handle in the extension (no eval under MV3 CSP); pass handle.selector and query it inside fn',
        );
      }
      const value = await poll('page.waitForFunction', `waiting for function ${fn.name || '(anonymous)'}`, opts, async () => {
        const v = await exec(fn, arg === undefined ? [] : [arg]);
        return { done: !!v, value: v };
      });
      // Playwright resolves a JSHandle and crawlDom calls handle.jsonValue().
      return { jsonValue: async () => value, dispose: async () => {} };
    },

    /**
     * Navigates the tab and waits like Playwright's waitUntil.
     *
     * 'load' (and only 'load'): Chrome reports 'loading' then 'complete'; we require
     * seeing the navigation start so a stale 'complete' from the previous page does
     * not end the wait early. Same-document navigations (hash change) may never
     * report 'loading', so after a short grace period an already-complete tab also counts.
     *
     * 'domcontentloaded' (the default): heavy Teams can take longer than the
     * crawler's timeout to reach 'complete', so it is enough that the navigation
     * started and the NEW document answers a probe with readyState !== 'loading'.
     * The old document is told apart by a mark stamped on it before navigating (a
     * new document does not have it), which is the stale-'complete' guard again.
     */
    async goto(target, opts = {}) {
      const ms = timeoutOf(opts);
      const GRACE_MS = 1000;
      const PROBE_MS = 100;
      const waitUntil = opts.waitUntil ?? 'domcontentloaded';
      let started = false;
      let finish;
      const done = new Promise((resolve) => (finish = resolve));

      const onUpdated = (id, info) => {
        if (id !== tabId) return;
        if (info.status === 'loading' || info.url) started = true;
        if (info.status === 'complete' && started) finish();
      };
      chromeApi.tabs.onUpdated.addListener(onUpdated);

      const t0 = Date.now();
      let timer;
      let watchdog;
      let probing = false;
      try {
        if (waitUntil !== 'load') await exec(markDocument, []).catch(() => {});
        const before = await url().catch(() => '');
        await chromeApi.tabs.update(tabId, { url: target });
        // Chrome does not navigate when the tab is already on this URL, so a
        // recovery deep link to the open chat would never rebuild the page.
        if (before && before === target && chromeApi.tabs.reload) {
          await chromeApi.tabs.reload(tabId).catch(() => {});
        }
        const timedOut = new Promise((_, reject) => {
          if (ms === Infinity) return;
          timer = setTimeout(
            () =>
              reject(
                new TimeoutError(
                  timeoutMessage('page.goto', ms, `navigating to ${JSON.stringify(target)}, waiting until "${waitUntil}"`),
                ),
              ),
            ms,
          );
        });
        // Fallback for navigations that never announce themselves; and, for
        // domcontentloaded, the probe of the new document.
        watchdog = setInterval(async () => {
          if (probing) return;
          probing = true;
          try {
            if (waitUntil !== 'load' && started) {
              const fresh = await exec(probeDocument, []).catch(() => undefined);
              if (fresh?.isNew && fresh.readyState !== 'loading') finish();
            }
            if (started || Date.now() - t0 < GRACE_MS) return;
            const tab = await chromeApi.tabs.get(tabId).catch(() => null);
            if (tab?.status === 'complete') finish();
          } finally {
            probing = false;
          }
        }, PROBE_MS);
        await Promise.race([done, timedOut]);
      } finally {
        clearTimeout(timer);
        clearInterval(watchdog);
        chromeApi.tabs.onUpdated.removeListener(onUpdated);
      }
      return null; // Playwright returns the Response; the crawler ignores it
    },
  };
}

/** The most recently used Teams tab (either host), or undefined. */
export async function findTeamsTab(chromeApi = globalThis.chrome) {
  const tabs = await chromeApi.tabs.query({ url: TEAMS_PATTERNS });
  return [...tabs].sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
}

/**
 * Waits until the Teams app has loaded and is signed in (port of legacy
 * browser.js waitForLogin). `onStep` replaces its console.log.
 */
export async function waitForLogin(page, config, { timeoutMs = 10 * 60_000, onStep = () => {} } = {}) {
  const deadline = Date.now() + timeoutMs;
  let announcedLoginForm = false;

  while (Date.now() < deadline) {
    for (const selector of config.loginSignals) {
      if (await page.locator(selector).first().isVisible().catch(() => false)) return true;
    }

    if (!announcedLoginForm) {
      for (const selector of config.loginFormSignals) {
        if (await page.locator(selector).first().isVisible().catch(() => false)) {
          onStep('   Login screen detected. Sign in with your account (including MFA).');
          announcedLoginForm = true;
          break;
        }
      }
    }

    // Capped by the deadline so a short timeout is not overshot by a full sleep.
    await page.waitForTimeout(Math.min(2000, Math.max(0, deadline - Date.now())));
  }

  return false;
}
