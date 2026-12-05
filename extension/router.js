/**
 * The extension's replacement for legacy/src/server.js: the same routes, the same
 * validation and the same JSON shapes, answered in-process instead of over HTTP.
 * api-shim.js routes the UI's fetch('/api/...') and EventSource('/api/progress')
 * here, so app.js does not know the server is gone.
 *
 * Everything the router touches is injected (chrome API, store, driver, crawler)
 * so the tests run in Node with small fakes. createDefaultRouter() wires the real
 * modules; it imports them lazily so this file loads even where chrome.* is absent.
 *
 * What is NOT ported from server.js, and why:
 *  - Host/Origin/Content-Type checks (refusal()): they defended a localhost HTTP
 *    port against other websites. An extension page is not reachable by websites.
 *  - Chrome profile switching (openBrowser/closeBrowser): there is one browser,
 *    the user's own, and a company is only a data namespace (DESIGN section 5).
 *  - resolveSeed / name search, logo capture, window placement.
 */
import { formatProgress, resolveScope } from './core/crawler-core.js';
import { normalizeEmail } from './core/extract.js';
import { toCsv } from './core/csv.js';
import { bindStore } from './core/store.js';
import { runParallelCrawl } from './core/parallel.js';

/** Bodies larger than this are refused: nothing the screen sends comes close. */
const MAX_BODY = 1_000_000;

/* Crawl lock (DESIGN section 2): one crawl at a time across the side panel and
   any full-view tab, kept in chrome.storage.session. */
export const LOCK_KEY = 'crawl-lock';
export const LOCK_REFRESH_MS = 5000;
export const LOCK_STALE_MS = 30_000;
/** A Stop pressed in a view that does not own the lock (see /api/stop). */
export const STOP_KEY = 'stop-request';

/** Parallel tabs (DESIGN section 10): how many Teams tabs may crawl at once. */
export const MAX_TABS = 4;
/** An extra Teams window gets this long to show a signed-in Teams before it is dropped. */
export const WORKER_LOGIN_MS = 60_000;

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };
const reply = (status, body) => ({ status, headers: { ...JSON_HEADERS }, body: JSON.stringify(body) });

/**
 * Reads a JSON object from the request body text.
 * Resolves `{ body }` or `{ error, status }`; same messages as server.js readBody.
 */
export function parseBody(raw) {
  const text = raw ?? '';
  if (text.length > MAX_BODY) return { status: 413, error: 'request body too large' };
  let body;
  try {
    body = JSON.parse(text || '{}');
  } catch {
    return { status: 400, error: 'the request body is not valid JSON' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, error: 'the request body must be a JSON object' };
  }
  return { body };
}

/**
 * Splits the screen into `count` equal cells (one column for one window, two columns
 * from two on) so that the worker windows sit side by side and none covers another:
 * Chrome throttles a tab that is hidden behind another window.
 * @param {number} count
 * @param {{ availWidth: number, availHeight: number, availLeft?: number, availTop?: number }} screen
 * @returns {{ left: number, top: number, width: number, height: number }[]}
 */
export function tileWindows(count, screen) {
  const cols = count <= 1 ? 1 : 2;
  const rows = Math.ceil(count / cols);
  const width = Math.floor(screen.availWidth / cols);
  const height = Math.floor(screen.availHeight / rows);
  return Array.from({ length: count }, (_, i) => ({
    left: (screen.availLeft ?? 0) + (i % cols) * width,
    top: (screen.availTop ?? 0) + Math.floor(i / cols) * height,
    width,
    height,
  }));
}

/** Below this much free screen beside the host window, the workers use the whole screen instead. */
const MIN_FREE_PX = 480;

/**
 * Where the worker windows may go: the larger free side next to the windows we know
 * (the one hosting the panel, the one with the user's Teams tab), so they never cover
 * the panel and its Stop button. `screen.avail*` is only a hint (it is wrong in headless,
 * in a side panel and across monitors), which is why it is never trusted alone: the
 * window creation retries without bounds if Chrome refuses them (createWorkerWindow).
 * Under MIN_FREE_PX of free width, or with no known bounds, the whole screen is used.
 * @param {{ availWidth: number, availHeight: number, availLeft?: number, availTop?: number }} screen
 * @param {{ left?: number, top?: number, width?: number, height?: number }[]} windows
 * @returns {{ area: object, beside: boolean }}
 */
export function freeArea(screen, windows) {
  const whole = { area: { availLeft: screen.availLeft ?? 0, availTop: screen.availTop ?? 0, availWidth: screen.availWidth, availHeight: screen.availHeight }, beside: false };
  const known = windows.filter((w) => Number.isFinite(w?.left) && Number.isFinite(w?.width));
  if (!known.length) return whole;
  const L = whole.area.availLeft;
  const R = L + screen.availWidth;
  const usedLeft = Math.min(...known.map((w) => w.left));
  const usedRight = Math.max(...known.map((w) => w.left + w.width));
  const leftFree = usedLeft - L;
  const rightFree = R - usedRight;
  if (Math.max(leftFree, rightFree) < MIN_FREE_PX) return whole;
  return rightFree >= leftFree
    ? { area: { ...whole.area, availLeft: usedRight, availWidth: rightFree }, beside: true }
    : { area: { ...whole.area, availLeft: L, availWidth: leftFree }, beside: true };
}

/**
 * chrome.windows.create for a worker: unfocused, on the Teams URL, in `cell`. Chrome
 * refuses bounds it thinks are off-screen ("Bounds must be at least 50% within visible
 * screen space"), so that error alone is retried: width/height only, then no bounds.
 */
export async function createWorkerWindow(chromeApi, url, cell) {
  const attempts = [{ url, focused: false, ...cell }, { url, focused: false, width: cell.width, height: cell.height }, { url, focused: false }];
  let last;
  for (const props of attempts) {
    try {
      return await chromeApi.windows.create(props);
    } catch (error) {
      last = error;
      if (!/bounds/i.test(String(error?.message))) throw error;
    }
  }
  throw last;
}

/** Prefixes what a worker reports with its tab, so the log says who did what. */
function tagEvent(event, label) {
  if (event.type === 'step') return { ...event, message: `${label}: ${String(event.message).trimStart()}` };
  if ((event.type === 'visit' || event.type === 'found') && event.label !== undefined) {
    return { ...event, label: `${label}: ${event.label}` };
  }
  return event;
}

/**
 * @param {object} deps
 * @param {object} deps.chromeApi          chrome (storage.session, tabs, windows, permissions)
 * @param {object} deps.store              createStore() instance
 * @param {() => Promise<object>} deps.loadBaseConfig   config/selectors.json
 * @param {Function} deps.createPage       driver/page.js
 * @param {Function} deps.findTeamsTab     driver/page.js
 * @param {Function} deps.waitForLogin     driver/page.js
 * @param {Function} deps.crawlOrgDom      core/crawlDom.js
 * @param {string}  [deps.platform]
 * @param {() => string} [deps.newId]
 * @param {() => number} [deps.now]
 * @param {() => object} [deps.getScreen]    screen.avail* of the app page, for tiling worker windows
 * @param {Function} [deps.setIntervalFn]    heartbeat timer; replaceable for tests
 * @param {Function} [deps.clearIntervalFn]
 */
export function createRouter(deps) {
  const {
    chromeApi,
    store,
    loadBaseConfig,
    createPage,
    findTeamsTab,
    waitForLogin,
    crawlOrgDom,
    platform = 'unknown',
    newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    now = () => Date.now(),
    getScreen = () => globalThis.screen ?? { availWidth: 1280, availHeight: 800 },
    setIntervalFn = (fn, ms) => setInterval(fn, ms),
    clearIntervalFn = (timer) => clearInterval(timer),
  } = deps;

  const ownerId = newId();
  const session = chromeApi.storage.session;

  const state = {
    running: false,
    stop: false,
    graph: { people: {} },
    // Kept so a view that connects in the middle of a crawl sees what already
    // happened, instead of an empty screen.
    log: [],
    clients: new Set(),
    company: undefined,
    permission: undefined,
    crawl: undefined,
  };

  /* --- progress events --- */

  function broadcast(event, { persist = true } = {}) {
    state.log.push(event);

    // Also to the persistent log: the panel can be closed and the ring buffer
    // is what is left to understand what happened afterwards.
    const line = formatProgress(event);
    if (persist && line && state.company) store.appendLog(state.company, line.replace(/\s+$/, ''));

    for (const client of state.clients) client(event);
  }

  /* A failed write (quota, disk) would otherwise only reach the console, and the
     crawl would go on as if everything were saved. It is shown as a warning (red,
     the crawl keeps going), and not written to the persistent log: that write
     would be the one failing. Repeats (one per person) are shown once. */
  let lastStoreError;
  store.setOnError?.((error) => {
    const message = `Warning: could not save to this browser's storage (${error?.message ?? error}). What is on screen may not survive closing the panel.`;
    if (message === lastStoreError) return;
    lastStoreError = message;
    broadcast({ type: 'warning', message }, { persist: false });
  });

  /** Subscribes to progress events. Replays what already happened first, like the SSE route. */
  function subscribe(listener) {
    for (const event of state.log) listener(event);
    state.clients.add(listener);
    return () => state.clients.delete(listener);
  }

  /* --- crawl lock --- */

  const readLock = async () => (await session.get(LOCK_KEY))?.[LOCK_KEY];
  const isStale = (lock) => now() - (lock.heartbeatAt ?? lock.startedAt ?? 0) > LOCK_STALE_MS;

  /** True when another owner holds a lock that is still being refreshed. */
  async function lockedByOther() {
    const lock = await readLock();
    return Boolean(lock) && lock.ownerId !== ownerId && !isStale(lock);
  }

  /** Takes the lock unless a live one belongs to someone else. A stale lock is taken over. */
  async function acquireLock(tabId = null) {
    if (await lockedByOther()) return false;
    await session.set({ [LOCK_KEY]: { ownerId, tabId, startedAt: now(), heartbeatAt: now() } });
    // get-then-set is not atomic: another view may have written in between. The
    // last writer wins, so read back and only claim the lock if it is still ours.
    return (await readLock())?.ownerId === ownerId;
  }

  /** The Teams tab is only known after the lock is taken (the lock comes first, so two clicks cannot both open tabs). */
  async function setLockTab(tabId) {
    const lock = await readLock();
    if (lock?.ownerId === ownerId) await session.set({ [LOCK_KEY]: { ...lock, tabId } });
  }

  async function releaseLock() {
    // Only ever removes our own lock: a stale one taken over meanwhile is not ours.
    const lock = await readLock();
    if (lock?.ownerId === ownerId) await session.remove(LOCK_KEY);
  }

  /**
   * Keeps the lock fresh; if someone took it over meanwhile, this crawl stops.
   * Also where a Stop pressed in another view is noticed (STOP_KEY).
   * Started the moment the lock is taken: everything before the crawl proper
   * (opening Teams, the permission, waiting for the login) can take minutes, far
   * more than LOCK_STALE_MS.
   */
  function startHeartbeat() {
    const startedAt = now();
    const timer = setIntervalFn(async () => {
      const lock = await readLock().catch(() => undefined);
      if (lock && lock.ownerId !== ownerId) {
        state.stop = true;
        return;
      }
      if (lock) await session.set({ [LOCK_KEY]: { ...lock, heartbeatAt: now() } }).catch(() => {});

      const request = (await session.get(STOP_KEY).catch(() => undefined))?.[STOP_KEY];
      if (request && request.ownerId === ownerId) {
        // A request from before this crawl started belongs to an earlier one.
        if ((request.at ?? 0) >= startedAt) state.stop = true;
        await session.remove(STOP_KEY).catch(() => {});
      }
    }, LOCK_REFRESH_MS);
    return () => clearIntervalFn(timer);
  }

  /* --- permissions --- */

  /**
   * Asks for the optional `debugger` permission. chrome.permissions.request only
   * works inside a user gesture, so the shim calls this synchronously from the
   * click that sends POST /api/crawl, before anything is awaited. The result is
   * kept and read when the crawl starts.
   */
  function preflightPermission() {
    try {
      state.permission = Promise.resolve(chromeApi.permissions.request({ permissions: ['debugger'] })).then(
        (granted) => Boolean(granted),
        () => false,
      );
    } catch {
      state.permission = Promise.resolve(false);
    }
    return state.permission;
  }

  /* --- Teams tab --- */

  async function ensureTeamsTab(teamsUrl) {
    const existing = await findTeamsTab(chromeApi);
    if (existing) return { tab: existing, opened: false };
    const tab = await chromeApi.tabs.create({ url: teamsUrl, active: true });
    return { tab, opened: true };
  }

  /** Focuses the Teams tab, or opens one. Replaces openBeside (no second Chrome any more). */
  async function showTeams() {
    try {
      const { teamsUrl } = await loadBaseConfig();
      const { tab, opened } = await ensureTeamsTab(teamsUrl);
      if (!opened) {
        await chromeApi.tabs.update(tab.id, { active: true });
        if (tab.windowId !== undefined) await chromeApi.windows?.update?.(tab.windowId, { focused: true });
      }
    } catch (error) {
      broadcast({ type: 'log', message: `Could not open Teams yet: ${error.message}` });
    }
  }

  /* --- active company --- */

  async function currentSlug() {
    return store.activeCompany();
  }

  /** The company a request names, or an error to answer with. */
  async function knownCompany(body) {
    if (typeof body.slug !== 'string' || body.slug === '') return { status: 400, error: 'company missing' };
    const company = (await store.listCompanies()).find((c) => c.slug === body.slug);
    if (!company) return { status: 404, error: 'unknown company' };
    return { company };
  }

  /** Switching company: the graph and the step log on screen belong to another client now. */
  async function switchCompany(slug) {
    await store.setActiveCompany(slug);
    state.company = slug;
    state.graph = await store.loadGraph(slug);
    state.log = [];
    const company = await store.readCompany(slug);
    broadcast({ type: 'company', company });
    broadcast({ type: 'graph' });
    return company;
  }

  /* --- parallel tabs (DESIGN section 10) --- */

  /**
   * The workers for a parallel crawl: the Teams tab we already have, plus one small
   * unfocused window per extra tab. A window that fails to open or never shows a
   * signed-in Teams is dropped (one log line) and the crawl goes on with the rest.
   * Everything opened is pushed to `extras` at once, so the crawl's finally closes it
   * whatever happens next, and the port tells the service worker, which does the same
   * if the panel is closed.
   */
  async function openWorkers({ tabs, tab, page, config, trusted, extras, port, ownerId }) {
    const first = { id: 1, label: 'tab 1', page, tabId: tab.id };
    const tell = () => {
      try {
        port?.postMessage({
          tabIds: [first.tabId, ...extras.map((e) => e.tabId)],
          windowIds: extras.map((e) => e.windowId),
          ownerId,
        });
      } catch {
        // the port is gone: the page is closing anyway
      }
    };
    if (trusted) await Promise.resolve(page.driver?.focusEmulation?.()).catch(() => {});
    tell();

    // Windows we know the bounds of: the one hosting this page and the one with the Teams tab.
    const known = [];
    for (const get of [() => chromeApi.windows?.getCurrent?.(), () => (tab.windowId !== undefined ? chromeApi.windows?.get?.(tab.windowId) : undefined)]) {
      try {
        const w = await get();
        if (w) known.push(w);
      } catch {
        // bounds are a hint only
      }
    }
    const { area, beside } = freeArea(getScreen(), known);
    const cells = tileWindows(tabs - 1, area);
    if (!beside) {
      broadcast({
        type: 'log',
        message:
          `Not enough free screen beside your Chrome window (about ${MIN_FREE_PX} px): the extra Teams windows are placed over the screen ` +
          'and may cover other windows, including this panel. Press Stop here from the toolbar if you cannot reach it.',
      });
    }
    broadcast({
      type: 'log',
      message: `Opening ${tabs - 1} extra Teams window(s) for parallel crawling. Leave them uncovered while the crawl runs.`,
    });

    /** What the tab looked like when we gave up, so a drop explains itself. */
    const describeTab = async (extra) => {
      const parts = [];
      try {
        const t = await chromeApi.tabs.get(extra.tabId);
        parts.push(`tab status ${t.status}, url ${t.url ?? 'unknown'}`);
      } catch (error) {
        parts.push(`tab unreadable: ${error.message}`);
      }
      try {
        const p = await Promise.race([
          extra.page.evaluate(() => ({ ready: document.readyState, visible: document.visibilityState, body: document.body?.children.length ?? 0, bar: Boolean(document.querySelector('[data-tid="app-bar"]')) })),
          new Promise((resolve) => setTimeout(() => resolve(undefined), 3000)),
        ]);
        if (p) parts.push(`page ${p.ready}, ${p.visible}, ${p.body} body children, app bar ${p.bar ? 'present' : 'absent'}`);
      } catch (error) {
        parts.push(`page unreadable: ${error.message}`);
      }
      return parts.join('; ');
    };

    const drop = async (extra, reason) => {
      broadcast({ type: 'log', message: `${extra.label} dropped: ${reason}. The crawl goes on with the other tabs.` });
      const at = extras.indexOf(extra);
      if (at >= 0) extras.splice(at, 1);
      await Promise.resolve(extra.page?.driver?.detach?.()).catch(() => {});
      await Promise.resolve(chromeApi.windows?.remove?.(extra.windowId)).catch(() => {});
      tell();
    };

    const started = await Promise.all(
      cells.map(async (cell, i) => {
        const label = `tab ${i + 2}`;
        let win;
        try {
          win = await createWorkerWindow(chromeApi, config.teamsUrl, cell);
        } catch (error) {
          broadcast({ type: 'log', message: `${label} dropped: could not open a window (${error.message}). The crawl goes on with the other tabs.` });
          return undefined;
        }
        const extra = { id: i + 2, label, windowId: win.id, tabId: win.tabs?.[0]?.id };
        // Pushed before anything can fail: finally closes whatever is in here.
        extras.push(extra);
        try {
          extra.tabId ??= (await chromeApi.tabs.query({ windowId: win.id }))?.[0]?.id;
          extra.page = createPage(extra.tabId, {
            chromeApi,
            platform,
            log: (message) => broadcast({ type: 'step', message: `${label}: ${message}` }),
          });
          extra.page.driver?.setTrustedAvailable?.(trusted);
          if (trusted) await Promise.resolve(extra.page.driver?.focusEmulation?.()).catch(() => {});
          tell();
          const ready = await waitForLogin(extra.page, config, { timeoutMs: WORKER_LOGIN_MS, onStep: () => {} });
          if (!ready) {
            await drop(extra, `Teams never became ready in its window within 60 s (${await describeTab(extra)})`);
            return undefined;
          }
        } catch (error) {
          await drop(extra, `it never became ready (${error.message})`);
          return undefined;
        }
        return { id: extra.id, label, page: extra.page, tabId: extra.tabId, windowId: extra.windowId };
      }),
    );
    return [first, ...started.filter(Boolean).sort((a, b) => a.id - b.id)];
  }

  /** The crawl with several workers: the scheduler decides who reads whom, crawlOrgDom reads one person at a time. */
  function crawlParallel({ workers, config, seedEmail, scope, full }) {
    const crawlStartedAt = Date.now();
    return runParallelCrawl({
      graph: state.graph,
      seedEmail,
      maxDepth: scope.maxDepth,
      maxPeople: scope.maxPeople,
      workers,
      shouldStop: () => state.stop,
      onProgress: broadcast,
      crawlTask: (worker, task) =>
        crawlOrgDom({
          page: worker.page,
          config,
          graph: state.graph,
          seedEmail: task.seedEmail,
          maxDepth: task.maxDepth,
          maxPeople: task.maxPeople,
          // Only the seed reads its managers: the same as the single-tab crawl does.
          full: Boolean(full) && task.isSeed,
          shouldStop: task.shouldStop,
          // One start time for every task: a name another worker already read in
          // this crawl must be reopened (namesake check), not skipped as old.
          crawlStartedAt,
          onProgress: (event) => broadcast(tagEvent(event, worker.label)),
        }),
    });
  }

  /* --- the crawl --- */

  async function runCrawl({ seedEmail, scope, fresh, full, slug, stopHeartbeat, tabs = 1 }) {
    let page;
    let port;
    // Parallel tabs: the extra windows we opened ({ windowId, tabId, page }), so finally can close them.
    const extras = [];
    try {
      // Re-read on every crawl, so a selectors override takes effect with no reload.
      const config = await store.withCompanySelectors(await loadBaseConfig(), slug);
      bindStore(store, slug);
      state.graph = await store.loadGraph(slug);

      if (fresh) {
        // The only place that deletes the whole org chart. A copy first, because
        // on the other side of the click there may be hours of crawling.
        const copy = await store.backupGraph(slug);
        state.graph = { people: {} };
        store.saveGraph(slug, state.graph);
        broadcast({ type: 'graph' });
        if (copy) {
          broadcast({
            type: 'log',
            message:
              `Previous graph saved as backup ${copy} in this browser's storage. ` +
              'The 10 most recent copies and the largest one are kept -- none overwrites another.',
          });
        }
      }

      broadcast({ type: 'log', message: 'Looking for the Teams tab...' });
      const { tab, opened } = await ensureTeamsTab(config.teamsUrl);
      await setLockTab(tab.id);
      // The service worker outlives this page: if the panel is closed mid-crawl
      // it detaches the debugger (the yellow bar) and frees the lock for us.
      try {
        port = chromeApi.runtime.connect?.({ name: 'crawl' });
        port?.postMessage({ tabId: tab.id, ownerId });
      } catch {
        port = undefined;
      }
      page = createPage(tab.id, {
        chromeApi,
        platform,
        log: (message) => broadcast({ type: 'step', message: tabs > 1 ? `tab 1: ${message}` : message }),
      });

      // The permission prompt was raised by the click that started the crawl.
      const trusted = await (state.permission ?? Promise.resolve(false));
      state.permission = undefined;
      page.driver?.setTrustedAvailable?.(trusted);
      if (!trusted) {
        broadcast({
          type: 'log',
          message: 'Debugger permission not granted: clicks stay synthetic (DOM-only). If Teams ignores them, run again and allow it.',
        });
      }

      broadcast({ type: 'log', message: 'Checking the Teams session...' });
      // A tab we just opened is already on Teams; one the user had open is left
      // alone (reloading it would cost seconds and could drop an unsent draft).
      if (!opened && !/^https:\/\/teams\.(microsoft|cloud\.microsoft)\//.test(tab.url ?? '')) {
        await page.goto(config.teamsUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
      }

      const loggedIn = await waitForLogin(page, config, {
        timeoutMs: 5 * 60_000,
        onStep: (message) => broadcast({ type: 'log', message }),
      });
      if (!loggedIn) {
        broadcast({ type: 'log', message: 'Login not confirmed by the known selectors; going ahead anyway.' });
      }

      state.graph.seed = seedEmail;

      if (scope.unlimited) {
        broadcast({
          type: 'log',
          message:
            `No level limit: I will keep going down while there are direct reports, up to ${scope.maxPeople} people. ` +
            'In a large area this takes hours — you can press "Stop" at any time, and what was already collected stays saved.',
        });
      }

      // Reads the rendered HTML. Network capture is no good for the hierarchy:
      // 123 responses observed, zero recognizable relations.
      const crawlSingle = () =>
        crawlOrgDom({
          page,
          config,
          graph: state.graph,
          seedEmail,
          maxDepth: scope.maxDepth,
          maxPeople: scope.maxPeople,
          full: Boolean(full),
          shouldStop: () => state.stop,
          onProgress: broadcast,
        });

      // tabs = 1 is today's path, untouched. More tabs only add workers; if the extra
      // windows all fail, the crawl is that same single call, with the full depth.
      let summary;
      if (tabs > 1) {
        const workers = await openWorkers({ tabs, tab, page, config, trusted, extras, port, ownerId });
        summary =
          workers.length > 1
            ? await crawlParallel({ workers, config, seedEmail, scope, full })
            : await crawlSingle();
      } else {
        summary = await crawlSingle();
      }

      if (summary.error) {
        broadcast({ type: 'error', message: summary.error });
        return;
      }
      for (const warning of summary.truncated ?? []) {
        broadcast({ type: 'log', message: `The UI truncated a list: "${warning}"` });
      }

      // Parallel crawls: what the scheduler could not run is said on screen, never silently.
      if (summary.unexplored) {
        broadcast({
          type: 'log',
          message:
            `${summary.unexplored} branch(es) were left unexplored: a tab failed on them twice or the crawl ended first. ` +
            'Running again starting from one of those people completes what was missing.',
        });
      }

      // An incomplete org chart that presents itself as complete is worse than
      // none, so both reasons for stopping early are shown on screen.
      if (summary.limitReached) {
        broadcast({
          type: 'log',
          message: `I stopped at ${summary.visited} people: that is this crawl's safety cap. The org chart below is incomplete.`,
        });
      }
      if (summary.recovered) {
        broadcast({
          type: 'log',
          message: `Teams lost the "Voltar ao perfil anterior" button ${summary.recovered} time(s); each time the crawl reopened the profile it was on and carried on.`,
        });
      }
      if (summary.lostBranches) {
        broadcast({
          type: 'log',
          message:
            `${summary.lostBranches} branch(es) were left unexplored: Teams lost the "Voltar ao perfil anterior" button and reopening the profile by e-mail or by the path from the starting person failed too. ` +
            'Running again starting from one of those people completes what was missing.',
        });
      }
      if (summary.namesakes) {
        broadcast({
          type: 'log',
          message:
            `${summary.namesakes} person(s) had the same name as someone else and were told apart by e-mail. ` +
            'They show up with the "namesake" tag — they are different people, not repeated rows.',
        });
      }
      if (summary.unverifiedNamesakes) {
        broadcast({
          type: 'log',
          message:
            `${summary.unverifiedNamesakes} repeated name(s) went unchecked: they exceeded this crawl's limit of reopenings. ` +
            'If two of them are different people, one team may have ended up hanging under the other.',
        });
      }
      if (summary.skipped) {
        broadcast({
          type: 'log',
          message:
            `${summary.skipped} person(s) in the list could not be opened: Teams removed the button from the screen before the click. ` +
            'Running again usually picks up whoever was missed.',
        });
      }
      for (const dead of summary.uselessTriggers ?? []) {
        broadcast({
          type: 'log',
          message:
            `The trigger ${dead.selector} was tried ${dead.attempts} times and never opened a profile. ` +
            'Removing it from profileCardTriggers in the company\'s selectors override saves that time on every crawl.',
        });
      }

      // A wait that timed out and a wait that was merely slow call for opposite remedies.
      if (summary.switches && (summary.switches.ok || summary.switches.timedOut)) {
        const t = summary.switches;
        const average = (ms, n) => (n ? `${(ms / n / 1000).toFixed(1)}s each` : '-');
        broadcast({
          type: 'log',
          message:
            `Profile switches: ${t.ok} succeeded (${average(t.msOk, t.ok)}), ` +
            `${t.timedOut} hit the timeout (${average(t.msTimedOut, t.timedOut)}).`,
        });
      }

      // Where the time went: without this, "it takes too long" has nowhere to start.
      if (summary.timing) {
        const s = (ms) => `${Math.round(ms / 1000)}s`;
        const t = summary.timing;
        broadcast({
          type: 'log',
          message:
            `Time: ${s(t.total)} in total — ${s(t.start)} opening Teams, ` +
            `${s(t.details)} reading profile tabs, ${s(t.navigation)} switching profiles, ` +
            `${s(t.recovery)} resuming when Teams lost the "back" button, ` +
            `${s(t.lists)} opening collapsed lists, ${s(t.photos)} downloading photos.`,
        });
      }

      if (summary.workers) {
        const s = (ms) => `${Math.round(ms / 1000)}s`;
        broadcast({
          type: 'log',
          message:
            `Tabs: ${summary.workers.map((w) => `${w.label} ${w.tasks} people, ${s(w.busyMs)} busy`).join('; ')}. ` +
            `Waiting for work (queue wait): ${s(summary.queueWaitMs)} added up over the tabs. ` +
            'The breakdown above adds up the time of every tab, so it can exceed the total.',
        });
      }

      // The company card shows "how many people" without opening the whole
      // graph, so the count is saved here, at the end of the crawl.
      await store.recordCrawl(slug, { people: Object.keys(state.graph.people ?? {}).length });

      broadcast({ type: 'done', total: Object.keys(state.graph.people ?? {}).length, ...summary });
    } catch (error) {
      broadcast({ type: 'error', message: error.message });
    } finally {
      stopHeartbeat();
      // Whatever happened, the last person saved must be on disk before the
      // crawl is reported as over, and the yellow debugger bar must go away.
      await store.flush().catch(() => {});
      await Promise.resolve(page?.driver?.detach?.()).catch(() => {});
      // Parallel tabs: every worker's debugger off and every window we opened closed.
      // (The user's own Teams tab is never in `extras`.)
      for (const extra of extras) {
        await Promise.resolve(extra.page?.driver?.detach?.()).catch(() => {});
        await Promise.resolve(chromeApi.windows?.remove?.(extra.windowId)).catch(() => {});
      }
      await releaseLock().catch(() => {});
      try {
        port?.disconnect();
      } catch {
        // already gone
      }
      state.running = false;
      state.stop = false;
    }
  }

  /* --- routing --- */

  /**
   * Answers one request.
   * @param {{ method?: string, path: string, body?: string, permission?: Promise<boolean> }} request
   *   `path` may carry a query string; `permission` is the promise of the shim's chrome.permissions.request
   * @returns {Promise<{ status: number, headers: object, body: string }>}
   */
  async function handle({ method = 'GET', path, body: rawBody, permission }) {
    let pathname;
    try {
      ({ pathname } = new URL(path, 'http://extension.invalid'));
    } catch {
      return reply(400, { error: 'bad request' });
    }

    if (method === 'GET' && pathname === '/api/org') {
      // While crawling, memory is the freshest copy; otherwise read what the
      // other view (side panel or full tab) may have saved.
      if (state.running) return reply(200, state.graph);
      const slug = await currentSlug();
      return reply(200, slug ? await store.loadGraph(slug) : { people: {} });
    }

    if (method === 'GET' && pathname === '/api/companies') {
      return reply(200, { companies: await store.listCompanies(), active: (await currentSlug()) ?? null });
    }

    // Logo capture is not part of v1 (DESIGN section 3): always "no logo", and
    // the UI falls back to initials. The slug check mirrors the legacy route.
    const logo = pathname.match(/^\/api\/companies\/([^/]+)\/logo$/);
    if (method === 'GET' && logo) {
      try {
        decodeURIComponent(logo[1]);
      } catch {
        return reply(400, { error: 'bad company name' });
      }
      return reply(404, { error: 'no logo' });
    }

    if (method === 'POST' && pathname.startsWith('/api/companies/')) {
      if (state.running || (await lockedByOther())) {
        return reply(409, { error: 'a crawl is in progress; stop it before touching the companies' });
      }

      const read = parseBody(rawBody);
      if (read.error) return reply(read.status, { error: read.error });
      const { body } = read;
      const action = pathname.slice('/api/companies/'.length);

      try {
        if (action === 'new') {
          const company = await store.createCompany(String(body.name ?? ''));
          await switchCompany(company.slug);
          return reply(200, { company: await store.readCompany(company.slug) });
        }

        if (action === 'active' || action === 'rename' || action === 'remove') {
          const known = await knownCompany(body);
          if (known.error) return reply(known.status, { error: known.error });
          const { slug } = known.company;

          if (action === 'active') return reply(200, { company: await switchCompany(slug) });

          if (action === 'rename') {
            return reply(200, { company: await store.renameCompany(slug, String(body.name ?? '')) });
          }

          // Deletes the data, with no trash. Requires explicit confirmation so a
          // stray click does not take hours of crawling with it.
          if (body.confirm !== true) return reply(400, { error: 'confirmation missing' });
          await store.removeCompany(slug);
          /* The screen still needs a company to show, so it gets the first one
             left -- but only in memory; choosing one in the UI is what persists it. */
          state.company = await store.activeCompany();
          state.graph = state.company ? await store.loadGraph(state.company) : { people: {} };
          state.log = [];
          return reply(200, { removed: known.company.name, active: state.company ?? null });
        }
      } catch (error) {
        return reply(400, { error: error.message });
      }
    }

    // The CSV comes from the same generator as the legacy route (core/csv.js).
    // The body is text; the shim wraps it in a Blob.
    if (method === 'GET' && pathname === '/api/csv') {
      const slug = await currentSlug();
      const graph = state.running ? state.graph : slug ? await store.loadGraph(slug) : { people: {} };
      if (Object.keys(graph.people ?? {}).length === 0) return reply(409, { error: 'no people collected yet' });
      // With several clients, "org-chart.csv" twice in Downloads is how client data gets mixed up.
      const fileName = slug ? `org-chart-${slug}.csv` : 'org-chart.csv';
      return {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${fileName}"`,
        },
        body: toCsv(graph),
      };
    }

    if (method === 'POST' && pathname === '/api/crawl') {
      if (state.running || (await lockedByOther())) {
        return reply(409, { error: 'a crawl is already in progress' });
      }

      const read = parseBody(rawBody);
      if (read.error) return reply(read.status, { error: read.error });
      const { body } = read;
      const typed = String(body.seed ?? '').trim();
      if (!typed) return reply(400, { error: "enter the starting person's e-mail" });
      // Name search is not ported (needs network capture): the crawl enters
      // through the e-mail deep link, so anything else is refused up front.
      const seedEmail = normalizeEmail(typed);
      if (!seedEmail) {
        return reply(400, { error: 'the extension starts from an e-mail address: enter the full e-mail, not a name' });
      }
      // Without a company there is nowhere to store it.
      const slug = await currentSlug();
      if (!slug) return reply(409, { error: 'choose or create a company before crawling' });

      // Parallel tabs: absent = 1 (API compatibility). The screen always sends its setting.
      let tabs = 1;
      if (body.tabs !== undefined) {
        if (!Number.isInteger(body.tabs) || body.tabs < 1 || body.tabs > MAX_TABS) {
          return reply(400, { error: `tabs must be a whole number from 1 to ${MAX_TABS}` });
        }
        tabs = body.tabs;
      }

      const scope = resolveScope(body.depth);

      state.running = true;
      if (!(await acquireLock().catch(() => false))) {
        state.running = false;
        return reply(409, { error: 'a crawl is already in progress' });
      }
      // From here until runCrawl's finally the lock is ours and must be kept fresh.
      const stopHeartbeat = startHeartbeat();
      if (permission) {
        state.permission = Promise.resolve(permission).then(
          (granted) => Boolean(granted),
          () => false,
        );
      }
      state.stop = false;
      state.log = [];
      state.company = slug;

      // Answered first, run after: progress reaches the screen through subscribe().
      const started = runCrawl({
        seedEmail,
        scope,
        full: Boolean(body.full),
        fresh: Boolean(body.fresh),
        slug,
        stopHeartbeat,
        tabs,
      });
      state.crawl = started;
      return reply(200, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/browser') {
      // While a crawl runs, the Teams tab is the crawl's: nothing else moves it.
      if (state.running) return reply(409, { error: 'a crawl is already in progress' });
      const read = parseBody(rawBody);
      if (read.error) return reply(read.status, { error: read.error });
      if (!(await currentSlug())) return reply(409, { error: 'choose or create a company first' });
      showTeams();
      return reply(200, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/stop') {
      // The crawl may belong to another view (side panel vs. full tab). Its flag
      // is not reachable from here, so the request goes through storage and the
      // owner's heartbeat picks it up within LOCK_REFRESH_MS.
      const lock = await readLock().catch(() => undefined);
      if (lock && lock.ownerId !== ownerId && !isStale(lock)) {
        await session.set({ [STOP_KEY]: { ownerId: lock.ownerId, at: now() } }).catch(() => {});
      } else {
        state.stop = true;
      }
      return reply(200, { ok: true });
    }

    return reply(404, { error: 'unknown route' });
  }

  /** Called when the page goes away mid-crawl: closing the panel stops the crawl (DESIGN section 2). */
  function shutdown() {
    state.stop = true;
    // Best effort: the page is going away and this may not finish. The graph is
    // saved after every person, so at most the last person's data is at risk.
    Promise.resolve(store.flush()).catch(() => {});
    return releaseLock().catch(() => {});
  }

  /** Resolves when the running crawl (if any) has fully finished. For tests. */
  const settled = () => state.crawl ?? Promise.resolve();

  return { handle, subscribe, preflightPermission, shutdown, state, ownerId, settled, readLock };
}

/** The router with the real modules. Loaded lazily by api-shim.js, in the extension page. */
export async function createDefaultRouter() {
  const [{ createStore }, page, { crawlOrgDom }] = await Promise.all([
    import('./core/store.js'),
    import('./driver/page.js'),
    import('./core/crawlDom.js'),
  ]);
  const chromeApi = globalThis.chrome;
  const store = createStore({ area: chromeApi.storage.local });
  return createRouter({
    chromeApi,
    store,
    loadBaseConfig: async () => (await fetch(chromeApi.runtime.getURL('config/selectors.json'))).json(),
    createPage: page.createPage,
    findTeamsTab: page.findTeamsTab,
    waitForLogin: page.waitForLogin,
    crawlOrgDom,
    platform: globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform ?? 'unknown',
  });
}
