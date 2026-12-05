# Teams Org Chart: Chrome extension (v0.4.0) design

Status: approved scope (Tony, 2026-12-04). Hybrid click driver, English labels first
(Portuguese labels kept), full parity with v0.3.1, repo `~/Developer/teams-org-chart-extension`.

Baseline: `legacy/` is teams-org-chart v0.3.1, imported untouched. It stays the reference
and its 232 offline tests keep running. New code lives in `extension/`.

## 1. Core decision: port the `page`, not the crawler

v0.3.1 = Node server + Playwright driving Chrome. About 1,700 lines of hard-won crawl logic
(`crawlDom.js`, `scrape.js`, `identity.js`, `crawler-core.js`) talk to Chrome only through a
small part of Playwright's `page` API:

| Playwright call | Count | Extension equivalent |
| --- | --- | --- |
| `page.evaluate(fn, arg)` | 16 | `chrome.scripting.executeScript({ func: fn, args: [arg] })`. Works because every in-page function is already self-contained (written that way for Playwright) |
| `page.waitForTimeout(ms)` | 15 | `setTimeout` promise |
| `page.locator(sel)` / `getByLabel` + `.first() .nth() .filter() .count() .isVisible() .click() .hover() .waitFor()` | 16 | `Locator` class whose ops run an injected, self-contained **locator engine** (`engine.js`) that supports CSS plus Playwright's `:has-text("...")` |
| `page.goto(url)` | 9 | `chrome.tabs.update(tabId, { url })` + wait for `status: complete` + DOM ready probe |
| `page.keyboard.press/type` | 8 | trusted: `chrome.debugger` `Input.dispatchKeyEvent`; fallback: synthetic `KeyboardEvent` (and `dialog.close()` for Escape on an open native `<dialog>`) |
| `page.url() / isClosed()` | 3 | `chrome.tabs.get` |
| `page.on('response')` (capture.js) | 1 | **dropped in v1** (see §6) |

So `extension/driver/page.js` exports `createPage(tabId, { driver })` that implements
**exactly** that subset with the same semantics and timeouts. `crawlDom.js` and friends are
copied into `extension/core/` with only import paths and `store.js` persistence changed.
Smallest blast radius, and the crawl behavior that was tuned on a live tenant is kept.

## 2. Where the crawler runs

The crawler must survive Teams page loads: `page.goto` to the chat deep link and recovery
reloads restart the Teams document, which would kill a content script. So the crawler runs
in the **extension page** (`app.html`) and drives the Teams tab remotely. Each Playwright
call becomes one `executeScript` round trip (about 5 to 20 ms).

`app.html` is the v0.3.1 web interface (`legacy/src/view.js` markup + `public/app.js` +
`public/app.css`), served from the extension. It opens as the **side panel** and can also
open as a full tab ("Open full view"). Only one crawl can run at a time: a lock in
`chrome.storage.session` (`crawl-lock = { ownerId, tabId, startedAt }`, refreshed every 5 s,
treated as stale after 30 s).

Closing the side panel during a crawl stops it, like closing the black window did in v0.3.1.
Nothing is lost: the graph is saved after each person.

## 3. The local "server" becomes an in-process router

`app.js` talks to a small REST surface. Instead of rewriting the UI, `api-shim.js` (classic
script, loaded before `app.js`) overrides `window.fetch` for paths starting with `/api/` and
`window.EventSource` for `/api/progress`, and forwards both to `router.js` (ES module):

| Route | v0.3.1 source | Extension behavior |
| --- | --- | --- |
| `GET /api/org` | server.js | graph of the active company from storage |
| `GET /api/csv` | server.js + csv.js `toCsv` | same CSV (`;`, BOM); the response is a Blob |
| `GET/POST /api/companies[...]` | server.js + companies.js | data namespaces in storage (no Chrome profiles; see §5) |
| `POST /api/crawl` | server.js crawl handler | same validation and scope logic, then `crawlOrgDom({ page })` with the driver page |
| `POST /api/stop` | server.js | sets `shouldStop` |
| `GET /api/progress` (SSE) | server.js | in-process emitter → fake `EventSource` that fires `message` events with the same payloads |
| `POST /api/browser` | server.js | focus or open the Teams tab |
| `/api/companies/<slug>/logo` | logo.js | v1: 404, UI falls back to initials (logo capture dropped) |

The router ports the logic from `legacy/src/server.js` route by route. Response JSON shapes
stay **identical**, so `app.js` needs no logic changes.

## 4. Hybrid click driver

`driver: 'dom' | 'trusted'`, starting as `'dom'`.

- **DOM mode:** the engine scrolls the element into view and dispatches
  `pointerover, pointerenter, mouseover, pointerdown, mousedown, focus, pointerup, mouseup, click`
  at the element center (React listens to these; it does not check `isTrusted`). Hover =
  the over/enter/move events only.
- **Trusted mode:** `chrome.debugger.attach({ tabId }, '1.3')`, then the engine returns the
  element center in CSS pixels and the driver sends `Input.dispatchMouseEvent`
  (`mouseMoved`, `mousePressed`, `mouseReleased`) and `Input.dispatchKeyEvent`. This is the
  same input path Playwright uses.
- **Escalation:** `debugger` is an `optional_permissions` entry, requested once on the
  **Start** click (user gesture). If it is denied or blocked by policy, the crawl stays DOM-only
  and the progress log says so once. Keyboard shortcuts and hovers use trusted mode whenever
  the debugger is attached. Clicks start in DOM mode and switch to trusted mode for the rest of
  the crawl the first time a **verified** step fails in DOM mode. "Verified" means that
  `crawlDom` already checks the outcome: `openProfileCard` (the org tab must appear) and the
  descend click (`waitForFocusChange`). The only crawlDom change: on that failure, if
  `page.driver.canEscalate()`, call `await page.driver.escalate()` and retry the step once.
- Detach the debugger when the crawl ends (done, failed or stopped) and on `chrome.debugger.onDetach`
  (the user clicked Cancel on the yellow bar: carry on in DOM mode and log it).

## 5. Storage and companies

`chrome.storage.local` with `unlimitedStorage`. A graph with 1,000 people and 64×64 photos
is about 3 MB.

| Key | Content |
| --- | --- |
| `companies` | `[{ slug, name, createdAt }]` (same slug rules as `isValidSlug`) |
| `active-company` | slug |
| `org:<slug>` | graph `{ generatedAt, seed, people, homonimos }`, same shape as org.json |
| `backups:<slug>` | up to 10 `{ at, people: n, graph }`. The rotation keeps the copy with the most people (port `store.js` rules) |
| `selectors:<slug>` | optional shallow override of `config/selectors.json` |
| `log:<slug>` | ring buffer, last 5,000 lines (`app.log` equivalent) |

Writes go through a per-key serial queue (no interleaved read-modify-write). `saveGraph` keeps
its sync signature for crawlDom (fire and forget, queued). `flush()` is awaited at crawl end.

**Companies ≠ logins any more.** In v0.3.1 each company had its own Chrome profile. The
extension uses the Teams login of the current Chrome profile. A company is now only a data
namespace. The Start dialog shows the active company and the Teams account/tenant name read from
the page, so data does not get mixed between clients. To keep two clients' logins fully apart,
use two Chrome profiles (stated in the README).

## 6. What is dropped or changed in v1 (stated, not hidden)

- **Name search for the seed** (`resolveSeed` via network capture): dropped. The seed must be
  an e-mail, which `crawlOrgDom` already requires for the deep link.
- **Logo capture, window placement, Node shortcuts, bundle/clean/diagnostics CLIs**: not
  ported. "Delete company" in the UI wipes all of a company's keys. "Export JSON" downloads
  `org.json`.
- **Locale forcing:** Playwright forced `pt-BR`. The extension cannot do that, so Teams renders
  in the user's language. English patterns are already in `scrape.js`, `crawlDom.js` (back
  button) and `selectors.json` (tab, profile picture), plus new EN entries where only PT
  exists. **English has not been verified on a live tenant yet.** The calibration step in
  §8 is how we find out.
- **Teams host:** Teams web is served from both `teams.microsoft.com` and
  `teams.cloud.microsoft`. `personDeepLink` becomes `{origin}/_#/l/chat/0/0?users={email}`,
  where origin = the Teams tab's origin. The `teams.cloud.microsoft` deep link has not been
  verified on a live tenant.

## 7. Manifest (MV3)

```
permissions:          storage, unlimitedStorage, scripting, tabs, sidePanel
optional_permissions: debugger
host_permissions:     https://teams.microsoft.com/*, https://teams.cloud.microsoft/*
side_panel:           app.html
background:           service worker (action click opens the side panel; lock cleanup)
CSP:                  default MV3 (no inline script; app.js has no inline handlers, checked)
```

No remote code, no network calls of our own, no token or cookie access. The same guarantee as
v0.3.1: everything runs inside the user's own session and stays in local storage.

## 8. Verification gates

1. `legacy` tests: `node --test legacy/test/*.test.js` stays green (unchanged code).
2. `extension` unit tests (`node --test extension/test/*.test.js`): locator engine selector
   parsing (`:has-text`, comma lists, nth, filter), storage queue + backup rotation, router
   route shapes vs server.js, api-shim fetch/EventSource behavior, ported core modules (copies
   of the relevant legacy tests pointed at `extension/core`).
3. **E2E, offline:** Playwright's bundled Chromium loads the unpacked extension
   (`--load-extension`; branded Chrome 137+ ignores that flag). `context.route` serves a
   **fake Teams** (fixture HTML that reproduces the confirmed markup: native `<dialog>` card,
   `role=tab` "Organization", `section[aria-label="Direct reports"]`, "View profile of X"
   buttons, "Back to previous profile") on `https://teams.microsoft.com/**`. The test drives the
   side panel page (opened as a tab at `chrome-extension://<id>/app.html`), crawls a fictional
   3-level org (sample cast), and asserts people, links, CSV rows and Stop behavior. It runs in
   DOM mode and, separately, in trusted mode (debugger granted by the test).
4. Manual smoke on the real tenant (Tony): load unpacked, crawl depth 1 from himself, check
   the diagnostics. Only this step can confirm the English labels and the host.

## 10. v1.1: parallel tabs (approved 2026-12-04, builds after v1 passes its gates)

Goal: about 3× faster wall-clock with 3 to 4 Teams tabs crawling at once. No cloud, no admin consent.

**Model: a shared work queue of depth-1 tasks (BFS), not a split DFS.**

- A task is `{ email, depthLeft, managerKey, via? }`. A worker runs **unchanged**
  `crawlOrgDom({ page: workerPage, seedEmail: email, maxDepth: 1, full: true, ... })` on the
  shared in-memory graph: deep link to the person, read the org panel, open each direct report's
  profile (this is what yields their e-mail).
- When a task finishes, every direct report with a confirmed e-mail and `depthLeft > 1` is
  enqueued with `depthLeft - 1`. "No limit" = unbounded depthLeft, under the people cap.
- Why this shape: perfect load balancing (no worker stuck on a giant subtree while others idle)
  and zero change to the tuned crawl logic. Cost: each person is opened twice (as a report, then
  as a task seed). The second opening is cheaper because "profile already read" skips the tabs
  (legacy behavior). Expected net about 2.5 to 3× with N=4; to be measured, not assumed.
  `chunkDepth` (default 1) is a constant to tune later. Depth 2 halves the reopenings but
  balances worse.
- **Direct reports without a confirmed e-mail** cannot be deep-linked. They become a follow-up
  task `{ via: parentEmail, targetKey }`: open the parent, click down to the target (reuse
  crawlDom's anchor/recovery path). If that fails, count them as unexplored and **report it on
  screen**, never silently.
- **Shared state:** one graph, one store queue, one people cap counter, one `shouldStop`.
  JS is single-threaded, so graph mutations between awaits do not interleave mid-update. Dedupe:
  a `claimed` set keyed by email, so two workers never take the same person. Namesake recheck
  caps stay per task (the global total may exceed 40; reported).
- **Worker tabs:** N = 3 by default (setting, 1 to 4). Each worker gets its own **unfocused
  normal window, tiled so none is covered**. Background or occluded tabs get throttled by Chrome
  (timers, rendering, list virtualization), which would break visibility checks. With the
  debugger attached, also send `Emulation.setFocusEmulationEnabled { enabled: true }`. All
  worker windows close when the crawl ends.
- **Startup check per worker:** wait for `loginSignals`. If a second tab never becomes ready
  (Teams may refuse multiple tabs, or show "open in another tab"), drop it and carry on with the
  rest; worst case 1 tab = v1 behavior. Logged once.
- **Progress:** aggregate counts + one status line per worker ("tab 2: Braga, Helena").
  "Where the time went" adds queue wait.

**Implemented (v1.1 build, 2026-12-05).** `extension/core/parallel.js` (scheduler, pure),
`router.js` (`tabs` 1 to 4, default 1; `openWorkers`, `crawlParallel`, `tileWindows`),
`driver/page.js` (`driver.focusEmulation()`), `background.js` (`{ tabIds, windowIds }`),
`app.html`/`app.js` (Parallel tabs select, default 3, remembered in localStorage). `crawlOrgDom` is unchanged.
With `tabs = 1`, or when every extra window is dropped, the crawl is the same single `crawlOrgDom` call with the full depth.
**Scheduling policy (revised after the first E2E, which measured 3 tabs at 28 s against 17 s for 1 tab).**
The "every person is a depth-1 task" model above is the expand phase only. Each task starts with a deep-link
page load, the most expensive operation in real Teams, while the single-tab DFS moves with cheap card clicks, so
making every person a task buys parallelism with a page load per person. The built policy decides per task, when it
is dequeued, so it adapts as the queue grows and shrinks:

- **expand:** while queued + running (the task itself counted) is below 3 per active worker (`EXPAND_FACTOR`), the task
  runs `crawlOrgDom` with `maxDepth` 1 and its reports with an e-mail are queued. The top levels fan out.
- **subtree:** once the frontier is that wide, a task with `depthLeft > 1` runs `crawlOrgDom` with `maxDepth = depthLeft`,
  the full v1 DFS of its branch (one page load, then clicks). Its children are NOT queued: the branch is covered.
- **known leaves are not reopened:** a report read in this crawl with nobody reporting to them is never queued; a task
  would pay a page load to learn what the panel already said.
- Unchanged: one v1 fallback per parent for reports without an e-mail, claimed set, cap, stop, retry once, retire after
  two failures in a row. A wide task gets the remaining shared budget.
- The shared `crawlStartedAt` makes "already read" mean "read before this crawl started", so a person read by another
  task of this crawl is still opened for the namesake check.

Cost model in `parallel.test.js` (load 4 times a profile switch, 40 people): 4 workers take about 0.4 of the time of
1 worker on the same scheduler, but only about 1.0 times the single-tab v1 DFS. Real gains need bigger orgs or a larger
load-to-switch ratio; the E2E fake Teams uses 2000 ms loads, 600 ms switches, 150 ms tab clicks to check the real shape.

Deviations from the text above, all small:

- Task shape is `{ email | via, depthLeft }` (plus an internal level and attempt count), not `{ managerKey, targetKey }`.
  The follow-up for reports without an e-mail is ONE fallback per parent: `crawlOrgDom` from the parent with
  `maxDepth = depthLeft` (plain v1 DFS for that branch, coverage equals v1), not a click-down to each target. It
  also reopens the reports that had an e-mail and were queued as normal tasks (duplicate work, accepted). The count
  is shown on screen.
- A failed task is retried once on another worker; two failures in a row retire a worker; a task that fails twice is
  counted in "branches left unexplored" on screen. Not in the original text.
- The people cap is soft by up to one task per worker (a running task is never cut). It counts distinct people listed
  (focus plus reports), and the on-screen wording is v1's "I stopped at N people: that is this crawl's safety cap...".
- `full` (read the seed's managers) is passed to the seed task only, as in the single-tab crawl.
- `focusEmulation()` is a promise in DOM mode: the debugger attaches lazily, so `escalate()` sends
  `Emulation.setFocusEmulationEnabled` right after it attaches. A single-tab crawl never asks for it.
- The service worker also closes the extra windows when the panel disappears mid-crawl (`windowIds`).
- Not done: the "global pause on repeated failures". Per-tab adaptive pace is crawlOrgDom's own, unchanged.
- Extra windows are tiled in the larger free side beside the window that hosts the panel and the one with the Teams
  tab (`freeArea`, bounds from `chrome.windows`, `screen.avail*` only a hint). Under about 480 px free they use the whole
  screen and one hint is logged. A bounds error from `windows.create` is retried with width/height only, then with no
  bounds (`createWorkerWindow`). A dropped worker's log line includes the tab and page state at that moment.

**Top risks, only checkable on the live tenant:** Teams behavior with several tabs of the same
account; Conditional Access or throttling reacting to parallel automation (keep the adaptive
pace per tab and add a global pause on repeated failures); window occlusion rules on macOS.

**Tests:** unit tests for the queue (claiming, depth, cap, follow-up tasks, stop) with fake
workers; E2E on the fake Teams with N=3 asserting the same people/links as the N=1 run and fewer
wall-clock seconds.

## 9. Compliance (from v0.3.1 README, still true)

This collects colleagues' personal data. Before running "No limit" across a whole company or
a client tenant: align with IT/Security/Privacy (GDPR) and the client's terms. Conditional
Access may flag automation. Microsoft Graph (`User.Read.All`) remains the supported production
path; this tool proves the value and supports that request.
