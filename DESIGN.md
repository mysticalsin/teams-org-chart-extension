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

`driver: 'dom' | 'trusted'`. **Trusted first** (changed 2026-12-05): when the debugger permission is
granted, the router attaches the debugger before the first click, so the crawl starts in `'trusted'`.
It starts in `'dom'` only when the permission is denied or the attach fails. Why: on the real tenant
synthetic clicks on the manager entries are ignored (the card does not switch), while trusted CDP input
works, and the "verified step fails, then escalate" rule below never fired for them.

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
  the debugger is attached. In DOM mode (permission granted only later, or a detach) clicks
  switch to trusted mode for the rest of the crawl the first time a **verified** step fails. "Verified" means that
  `crawlDom` already checks the outcome: `openProfileCard` (the org tab must appear), the
  descend click (`waitForFocusChange`), the climb's manager click (section 11) and the card check
  in `collectDetails` (a card showing somebody else, "the open card was X's, not Y's", escalates
  and reads once more). The only crawlDom change: on that failure, if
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

## 10. v1.1: parallel tabs (PARKED 2026-12-05, not shipped)

> **Decision: parked on branch `feat/parallel-tabs` (e136da0), not merged.** Built, then
> measured on the fake Teams with realistic latencies (2000 ms page load, 600 ms card switch,
> 30 people): 3 tabs lost 12 branches and collected 25/30 people in 134 s, and the
> scheduler's own cost model predicts at best about 1.0x the single-tab crawl. Cause: every
> parallel task starts with a Teams page load (the most expensive operation per v0.3.1's
> measurements), while the single-tab crawl moves by card clicks. The expected 2.5 to 3x
> rested on an assumption the measurement disproved. Shipping it would add risk on a real
> tenant (several tabs of one account, Conditional Access) for no gain. The real speed lever
> remains Microsoft Graph (`User.Read.All`, admin consent). Kept from that work on the main
> line: the offline e2e harness (no real DNS; extension-opened windows routed to the fake)
> and the realistic-latency fake Teams. The original plan follows, for the record.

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

**Top risks, only checkable on the live tenant:** Teams behavior with several tabs of the same
account; Conditional Access or throttling reacting to parallel automation (keep the adaptive
pace per tab and add a global pause on repeated failures); window occlusion rules on macOS.

**Tests:** unit tests for the queue (claiming, depth, cap, follow-up tasks, stop) with fake
workers; E2E on the fake Teams with N=3 asserting the same people/links as the N=1 run and fewer
wall-clock seconds.

## 11. Climb ("Start from")

"Levels" only counts down from the seed. A person with no reports maps nobody, and the managers above
the seed are recorded but never explored. `POST /api/crawl` therefore takes `startFrom`: `0` (default,
this person), `1`, `2`, `3` (levels up) or `"top"`; anything else is a 400.

- **How:** `climbFrom` (`extension/core/crawlDom.js`, rules in `extension/core/climb.js`) deep links to
  the seed, opens the card and the Organization tab, and climbs **hop by hop**: read the panel
  (Organization tab re-opened first), click the LAST managers item (the nearest manager; on the real
  tenant only that entry switched the card reliably, so there is no jump to the Nth item), verify by
  name that the card switched (escalating once if not), read the new card's own managers, repeat
  until N hops or nobody is above (`"top"`). A chain that ends before N hops stops there, with a
  log note. A failed hop fails naming its number. The last card's e-mail is read when possible.
- **Startup:** the deep link, the chat header, the card and the person in focus are one unit,
  retried up to three times (2 s, 4 s, 6 s, each retry logged), in the climb and in `crawlOrgDom`'s own open.
- **Then:** the router runs the existing `crawlOrgDom` with `seedEmail` = the climbed e-mail and the
  chosen depth. The descent is not forked. Every manager seen on the way up goes into the graph, and
  `graph.seed` is where the crawl began.
- **Failure is loud:** if the card never switches or no e-mail can be confirmed, the crawl ends with
  `climb failed at step "<step>"`. It never falls back to a smaller crawl.
- **Zero-reports warning:** `startFrom 0`, a seed that was read and has no direct reports: a `warning`
  event points to Start from the top.
- DOM only: the Teams network JSON carries no hierarchy (553 responses checked on the real tenant).

## 9. Compliance (from v0.3.1 README, still true)

This collects colleagues' personal data. Before running "No limit" across a whole company or
a client tenant: align with IT/Security/Privacy (GDPR) and the client's terms. Conditional
Access may flag automation. Microsoft Graph (`User.Read.All`) remains the supported production
path; this tool proves the value and supports that request.
