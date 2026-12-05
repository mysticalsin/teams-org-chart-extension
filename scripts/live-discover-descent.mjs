/**
 * LIVE DISCOVERY: why does opening a direct report's profile fail on the real Teams tenant?
 * Run by a person with a visible browser (needs the network); nothing here types a password.
 *
 *   node scripts/live-discover-descent.mjs <seed-email>
 *
 * Launches Playwright's Chromium WITHOUT the extension on the persistent signed-in profile
 * .session/live-profile, then:
 *   ready   wait for Teams (config loginSignals + app bar)
 *   climb   deep link to the seed, open the card + Organization tab, click the LAST managers item
 *           (nearest manager) twice, each verified by the focus-name hash
 *   control open R1 with today's locator (aria-label .nth(i)) on a fresh view, NO prior scroll
 *   study   direct-reports section: declared count, DOM rows/buttons, scroll containers, step-scroll
 *           to the bottom and back (virtualisation), then open R1 after the enumeration (key question)
 *   matrix  fresh skip-level view; R1..R3 x strategies a..g, state reset between attempts
 * and writes report.json and SUMMARY.md to .session/discovery-descent/<timestamp>/ (git-ignored).
 *
 * PRIVACY: only counts, hashes, element roles, masked error classes. People are R1..R3. A final
 * scrub plus an assertion refuse to write (exit 3) if a collected name, email or GUID survives.
 * Hard cap 6 minutes (watchdog finalises and exits); every step is try/caught and time-boxed.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  hash, maskUrl, maskIds, redactLabel, nameWordsOf, undouble, scrubDeep, scrubString, assertClean,
  declaredCount, classifyClickError,
} from './lib/redact.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const { chromium } = await import('playwright');
const { chromiumPath } = await import('../e2e/helpers.js');

const seed = process.argv[2];
if (!seed?.includes('@')) {
  console.error('usage: node scripts/live-discover-descent.mjs <seed-email>');
  process.exit(2);
}

const START = Date.now();
const HARD_MS = 345_000;
const left = () => START + HARD_MS - Date.now();
const say = (m) => console.log(`[descent ${new Date().toTimeString().slice(0, 8)}] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cfg = JSON.parse(readFileSync(resolve(ROOT, 'extension/config/selectors.json'), 'utf8'));
const L = cfg.labels;
const joinRx = (list) => list.map((x) => `(?:${x})`).join('|');
const ORG_RX = /organi[sz]a/i;
const VIEW_SRC = joinRx(L.viewProfile);
const VIEW_RX = new RegExp(VIEW_SRC, 'i');
const BACK_RX = new RegExp(`${joinRx(L.backButton)}|back|voltar|revenir|volver`, 'i');
const MGR_SRC = joinRx(L.sectionManagers);
const REPORTS_SRC = joinRx(L.sectionDirectReports);
const FOCUS_SRC = joinRx(L.sectionFocus);

// ---------------------------------------------------------------- state
const names = new Set([seed, seed.split('@')[0], ...seed.split('@')[0].split(/[._-]+/)].filter((x) => x.length >= 3));
const addNames = (labels) => {
  for (const w of nameWordsOf(labels.filter(Boolean))) if (w.length >= 3) names.add(w);
};
const nameList = () => [...names];
const report = {
  meta: { startedAt: new Date(START).toISOString(), seedHash: hash(seed), node: process.version },
  steps: [], ready: null, climb: null, control: null, study: null, matrix: [], fatal: null,
};
let finalized = false;
let skipHash = 'none';
let climbedLevels = 0;

const withTimeout = (p, ms, label = 'op') => {
  let t;
  return Promise.race([
    Promise.resolve(p).finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timeout after ${ms}ms: ${label}`)), ms); }),
  ]);
};
const errMsg = (e) => maskIds(String(e?.message ?? e).split('\n')[0]).slice(0, 160);

async function step(tag, fn, maxMs) {
  const rec = { tag, ok: false, ms: 0 };
  const t0 = Date.now();
  if (left() < 4000) rec.error = 'skipped: time budget exhausted';
  else {
    try { await withTimeout(fn(), Math.min(maxMs, left()), `step ${tag}`); rec.ok = true; } catch (e) { rec.error = errMsg(e); }
  }
  rec.ms = Date.now() - t0;
  report.steps.push(rec);
  say(`step ${tag}: ${rec.ok ? 'ok' : `FAILED (${rec.error})`} in ${rec.ms} ms`);
}

// ---------------------------------------------------------------- launch
const profile = resolve(ROOT, '.session/live-profile');
mkdirSync(profile, { recursive: true });
const context = await chromium.launchPersistentContext(profile, {
  executablePath: chromiumPath(),
  headless: false,
  viewport: null,
  args: ['--no-sandbox'],
});
const page = context.pages()[0] ?? (await context.newPage());

// ---------------------------------------------------------------- in-page functions (serialised)
const FOCUS_IN_PAGE = (arg) => {
  const list = Array.isArray(arg?.sectionFocus) ? arg.sectionFocus.filter((x) => typeof x === 'string' && x) : [];
  const FOCUS = new RegExp(list.length ? list.map((x) => '(?:' + x + ')').join('|') : 'foco|focus', 'i');
  const section = Array.from(document.querySelectorAll('section[aria-label]')).find((s) => {
    const r = s.getBoundingClientRect();
    return r.width > 2 && r.height > 2 && FOCUS.test(s.getAttribute('aria-label') || '');
  });
  const marker = section && section.querySelector('[role="img"][aria-label]');
  return marker ? marker.getAttribute('aria-label') : null;
};

const CANDIDATES_IN_PAGE = ({ selectors, loginForm }) => {
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  const some = (list) => list.some((sel) => { try { return Array.from(document.querySelectorAll(sel)).some(vis); } catch { return false; } });
  return { positive: some(selectors), loginFormVisible: some(loginForm), host: location.host };
};

// Tags the last (managers) or first item's li and its button, for trusted clicks.
const TAG_MANAGER_IN_PAGE = ({ rx, focusRx, viewRx }) => {
  document.querySelectorAll('[data-toc-probe]').forEach((e) => e.removeAttribute('data-toc-probe'));
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  const re = new RegExp(rx, 'i');
  const fre = new RegExp(focusRx, 'i');
  const vre = new RegExp(viewRx, 'i');
  for (const s of Array.from(document.querySelectorAll('section[aria-label]'))) {
    const label = s.getAttribute('aria-label') || '';
    if (!vis(s) || !re.test(label) || fre.test(label)) continue;
    const lis = Array.from(s.querySelectorAll('li')).filter(vis);
    if (!lis.length) continue;
    const li = lis[lis.length - 1];
    li.setAttribute('data-toc-probe', 'row');
    const btn = Array.from(li.querySelectorAll('button[aria-label],[role="button"][aria-label]')).find((b) => vre.test(b.getAttribute('aria-label') || ''))
      || li.querySelector('button[aria-label]');
    if (btn) btn.setAttribute('data-toc-probe', 'btn');
    return { found: true, count: lis.length, hasBtn: Boolean(btn) };
  }
  return { found: false, count: 0, hasBtn: false };
};

// Studies the direct-reports section; tags section, scroller, and (when idx >= 0) row/btn/img of the idx-th li.
const REPORTS_IN_PAGE = ({ rx, focusRx, viewRx, idx }) => {
  document.querySelectorAll('[data-toc-probe]').forEach((e) => e.removeAttribute('data-toc-probe'));
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  const re = new RegExp(rx, 'i');
  const fre = new RegExp(focusRx, 'i');
  const vre = new RegExp(viewRx, 'i');
  const sec = Array.from(document.querySelectorAll('section[aria-label]')).find((s) => {
    const label = s.getAttribute('aria-label') || '';
    return vis(s) && re.test(label) && !fre.test(label);
  });
  if (!sec) return { found: false };
  sec.setAttribute('data-toc-probe', 'sec');
  const lis = Array.from(sec.querySelectorAll('li'));
  const buttons = Array.from(sec.querySelectorAll('button[aria-label],[role="button"][aria-label]')).filter((b) => vre.test(b.getAttribute('aria-label') || ''));
  const first = lis[0] || sec;
  // overflow ancestors, nearest first
  const containers = [];
  let scroller = null;
  for (let el = first; el && el !== document.documentElement; el = el.parentElement) {
    const cs = getComputedStyle(el);
    if (!/(auto|scroll|overlay)/.test(cs.overflowY)) continue;
    const scrolls = el.scrollHeight > el.clientHeight + 2;
    containers.push({
      tag: el.tagName.toLowerCase(), role: el.getAttribute('role'), tid: el.getAttribute('data-tid'),
      overflowY: cs.overflowY, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: Math.round(el.scrollTop), scrolls,
      isSection: el === sec, containsSection: el.contains(sec),
    });
    if (scrolls && !scroller) scroller = el;
  }
  if (scroller) scroller.setAttribute('data-toc-probe', 'scroller');
  const se = document.scrollingElement;
  const clip = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: innerHeight, left: 0, right: innerWidth };
  const inView = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2 && r.bottom > Math.max(0, clip.top) && r.top < Math.min(innerHeight, clip.bottom);
  };
  let tagged = { row: false, btn: false, img: false };
  if (idx >= 0 && lis[idx]) {
    const li = lis[idx];
    li.setAttribute('data-toc-probe', 'row');
    tagged.row = true;
    const b = Array.from(li.querySelectorAll('button[aria-label],[role="button"][aria-label]')).find((x) => vre.test(x.getAttribute('aria-label') || ''));
    if (b) { b.setAttribute('data-toc-probe', 'btn'); tagged.btn = true; }
    const img = li.querySelector('[role="img"]');
    if (img) { img.setAttribute('data-toc-probe', 'img'); tagged.img = true; }
    const r = li.getBoundingClientRect();
    tagged.rowInView = inView(li);
    tagged.rowSized = r.width > 2 && r.height > 2;
  }
  const head = sec.querySelector('h1,h2,h3,h4,[role="heading"]');
  const sc = scroller ? scroller.getBoundingClientRect() : null;
  return {
    found: true,
    ariaLabel: sec.getAttribute('aria-label'),
    headText: head ? (head.textContent || '').trim() : null,
    rows: lis.length,
    rowsSized: lis.filter(vis).length,
    rowsInView: lis.filter(inView).length,
    buttons: buttons.length,
    buttonsInView: buttons.filter(inView).length,
    sigs: lis.map((li) => { const i = li.querySelector('[role="img"][aria-label]'); return i ? i.getAttribute('aria-label') : (li.textContent || '').slice(0, 60); }),
    containers,
    scroller: scroller
      ? {
        scrollTop: Math.round(scroller.scrollTop), scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight,
        cx: Math.round(Math.min(Math.max(sc.left + sc.width / 2, 0), innerWidth)),
        cy: Math.round((Math.max(sc.top, 0) + Math.min(sc.bottom, innerHeight)) / 2),
      }
      : null,
    pageScroll: se ? { scrollTop: Math.round(se.scrollTop), scrollHeight: se.scrollHeight, clientHeight: se.clientHeight } : null,
    tagged,
  };
};

const SET_SCROLL_IN_PAGE = ({ top }) => {
  const s = document.querySelector('[data-toc-probe="scroller"]');
  if (s) s.scrollTop = top;
  return s ? Math.round(s.scrollTop) : null;
};

const ROW_ALIVE_IN_PAGE = () => ({
  row: Boolean(document.querySelector('[data-toc-probe="row"]')?.isConnected),
  btn: Boolean(document.querySelector('[data-toc-probe="btn"]')?.isConnected),
});

const FOCUS_ROW_IN_PAGE = () => {
  const row = document.querySelector('[data-toc-probe="row"]');
  if (!row) return 'absent';
  row.focus();
  if (row.contains(document.activeElement)) return row === document.activeElement ? 'row' : 'inner';
  const inner = row.querySelector('button,[tabindex],a[href]');
  if (inner) { inner.focus(); return row.contains(document.activeElement) ? 'inner' : 'none'; }
  return 'none';
};

const TABS_IN_PAGE = () =>
  Array.from(document.querySelectorAll('[role="tab"]'))
    .filter((t) => { const r = t.getBoundingClientRect(); return r.width > 2 && r.height > 2; })
    .map((t) => ({ text: t.textContent || '', selected: t.getAttribute('aria-selected') === 'true' }));

// ---------------------------------------------------------------- page helpers
const focusRead = async () => {
  const raw = await withTimeout(page.evaluate(FOCUS_IN_PAGE, { sectionFocus: L.sectionFocus }), 3000, 'focus').catch(() => null);
  if (raw) addNames([raw]);
  return hash(raw);
};
async function pollFocusChange(base, ms = 4000) {
  const t0 = Date.now();
  let h = await focusRead();
  while (h === base && Date.now() - t0 < ms) { await sleep(250); h = await focusRead(); }
  return { changed: h !== base, hash: h, ms: Date.now() - t0 };
}
const tabsNow = () => withTimeout(page.evaluate(TABS_IN_PAGE), 3000, 'tabs').catch(() => []);
const orgTab = () => page.locator('[role="tab"]').filter({ hasText: ORG_RX, visible: true }).first();
const orgState = async () => {
  const tabs = await tabsNow();
  const org = tabs.find((t) => ORG_RX.test(t.text));
  return { visible: Boolean(org), selected: Boolean(org?.selected), tabs: tabs.map((t) => redactLabel(undouble(t.text), nameList())) };
};
async function openOrgTab() {
  if (!(await orgTab().isVisible().catch(() => false))) return false;
  await orgTab().click({ timeout: 4000 });
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    if ((await focusRead()) !== 'none') return true;
    await sleep(300);
  }
  return false;
}

// ---------------------------------------------------------------- readiness
const READY_LIST = [...new Set([...cfg.loginSignals, '[data-tid*="app-bar" i]'])];
async function waitReady(maxMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs && left() > 5000) {
    const r = await withTimeout(page.evaluate(CANDIDATES_IN_PAGE, { selectors: READY_LIST, loginForm: cfg.loginFormSignals }), 4000, 'ready').catch(() => null);
    if (r && r.positive && !r.loginFormVisible && !/login\.(microsoftonline|live|microsoft)\./i.test(r.host)) {
      await sleep(4000);
      return Date.now() - t0;
    }
    await sleep(1000);
  }
  return null;
}

// ---------------------------------------------------------------- climb
let origin = 'https://teams.microsoft.com';
async function openSeedCard() {
  await page.goto(`${origin}/_#/l/chat/0/0?users=${seed}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await waitReady(45_000);
  const t0 = Date.now();
  while (Date.now() - t0 < 30_000 && left() > 5000) {
    for (const sel of [...cfg.profileCardTriggers, ...(cfg.profileCardHovers ?? [])]) {
      const target = page.locator(sel).first();
      if (!(await target.isVisible().catch(() => false))) continue;
      await target.click({ timeout: 4000 }).catch(() => {});
      if (await orgTab().waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)) return sel === cfg.profileCardTriggers[0] ? 'participant' : 'other-trigger';
      await page.keyboard.press('Escape').catch(() => {});
    }
    await sleep(1000);
  }
  throw new Error('no profile-card trigger opened the card');
}

/** Climb `levels` managers up from the seed. Returns the focus-hash chain; sets skipHash. */
async function climb(levels) {
  const rec = { trigger: await openSeedCard(), hashes: [], levelsClimbed: 0, stops: null };
  if (!(await openOrgTab())) throw new Error('Organization tab did not show a focus person');
  let h = await focusRead();
  rec.hashes.push(h);
  for (let n = 0; n < levels; n++) {
    const t = await withTimeout(page.evaluate(TAG_MANAGER_IN_PAGE, { rx: MGR_SRC, focusRx: FOCUS_SRC, viewRx: VIEW_SRC }), 4000, 'tag mgr');
    if (!t.found) { rec.stops = `no managers item at level ${n}`; break; }
    await page.locator('[data-toc-probe="btn"]').first().click({ timeout: 4000 }).catch(async () => {
      await page.locator('[data-toc-probe="row"]').first().click({ timeout: 4000 });
    });
    let res = await pollFocusChange(h, 5000);
    if (res.changed && res.hash === 'none' && (await orgTab().isVisible().catch(() => false))) {
      await openOrgTab();
      res = { changed: true, hash: await focusRead() };
    }
    if (!res.changed || res.hash === 'none' || res.hash === h) { rec.stops = `focus did not change at level ${n}`; break; }
    h = res.hash;
    rec.hashes.push(h);
    rec.levelsClimbed += 1;
    await sleep(500);
  }
  skipHash = h;
  climbedLevels = rec.levelsClimbed;
  rec.skipHash = h;
  rec.distinct = new Set(rec.hashes).size === rec.hashes.length;
  return rec;
}

/** Back to a clean view of the skip-level's Organization tab. Cheapest route first, full climb last. */
async function ensureSkip() {
  const finish = async (how) => {
    await page.evaluate(REPORTS_IN_PAGE, { rx: REPORTS_SRC, focusRx: FOCUS_SRC, viewRx: VIEW_SRC, idx: -1 }).catch(() => {});
    await page.evaluate(SET_SCROLL_IN_PAGE, { top: 0 }).catch(() => {});
    await sleep(300);
    return how;
  };
  const org = await orgState();
  if (org.visible && !org.selected) await openOrgTab().catch(() => {});
  if ((await focusRead()) === skipHash) return finish('already');
  for (const scope of [page.locator('dialog, [role="dialog"]'), page]) {
    const back = scope.getByRole('button', { name: BACK_RX }).first();
    if (!(await back.isVisible().catch(() => false))) continue;
    await back.click({ timeout: 3000 }).catch(() => {});
    const t0 = Date.now();
    while (Date.now() - t0 < 4000) {
      if ((await focusRead()) === skipHash) return finish('back');
      await sleep(250);
    }
    const o = await orgState();
    if (o.visible && !o.selected) {
      await openOrgTab().catch(() => {});
      if ((await focusRead()) === skipHash) return finish('back+org-tab');
    }
  }
  if (left() > 45_000) {
    const c = await withTimeout(climb(2), 60_000, 'reclimb');
    if (c.skipHash === skipHash) return finish('re-climb');
  }
  throw new Error('could not return to the skip-level view');
}

// ---------------------------------------------------------------- attempts
const tagReport = (idx) =>
  withTimeout(page.evaluate(REPORTS_IN_PAGE, { rx: REPORTS_SRC, focusRx: FOCUS_SRC, viewRx: VIEW_SRC, idx }), 5000, 'reports');

const secButtons = () => page.locator('[data-toc-probe="sec"]').getByRole('button', { name: VIEW_RX });
const tagLoc = (kind) => page.locator(`[data-toc-probe="${kind}"]`).first();

const STRATEGIES = [
  { id: 'a-scrollIntoView-click-button', run: async () => { const b = tagLoc('btn'); await b.scrollIntoViewIfNeeded({ timeout: 3000 }); await b.click({ timeout: 3000 }); } },
  { id: 'b-click-row', run: () => tagLoc('row').click({ timeout: 3000 }) },
  { id: 'c-click-avatar', run: () => tagLoc('img').click({ timeout: 3000 }) },
  { id: 'd-hover-600-click-button', run: async () => { await tagLoc('row').hover({ timeout: 3000 }); await sleep(600); await tagLoc('btn').click({ timeout: 3000 }); } },
  { id: 'e-focus-row-enter', run: async (rec) => { rec.focusTarget = await page.evaluate(FOCUS_ROW_IN_PAGE); await page.keyboard.press('Enter'); } },
  { id: 'f-dblclick-row', run: () => tagLoc('row').dblclick({ timeout: 3000 }) },
  { id: 'g-aria-locator-nth-no-scroll', run: (rec, idx) => secButtons().nth(idx).click({ timeout: 3000 }) },
];

/** One open attempt on report `idx` using `run`; the caller decides what state it starts from. */
async function attempt(id, idx, run, label = `R${idx + 1}`) {
  const rec = { strategy: id, report: label, ok: false };
  const t = await tagReport(idx);
  rec.sectionFound = t.found;
  if (!t.found) { rec.skipped = 'direct-reports section not on screen'; return rec; }
  rec.rowsInDom = t.rows;
  rec.rowPresent = t.tagged.row;
  rec.buttonPresent = t.tagged.btn;
  rec.avatarPresent = t.tagged.img;
  rec.rowInView = t.tagged.rowInView ?? null;
  rec.scrollTopBefore = t.scroller?.scrollTop ?? null;
  rec.ariaLocatorMatches = await secButtons().count().catch(() => null);
  if (!t.tagged.row) { rec.skipped = 'row not in DOM at locate time'; return rec; }
  try {
    await run(rec, idx);
  } catch (e) {
    rec.errorClass = classifyClickError(e?.message);
    rec.error = errMsg(e);
  }
  const alive = await page.evaluate(ROW_ALIVE_IN_PAGE).catch(() => ({ row: false, btn: false }));
  rec.rowStillAttached = alive.row;
  rec.buttonStillAttached = alive.btn;
  rec.vanishedBeforeClick = rec.errorClass === 'vanished' || (!alive.row && !rec.error);
  const res = await pollFocusChange(skipHash, 4000);
  rec.focusChanged = res.changed;
  const org = await orgState();
  rec.leftOrgTab = res.hash === 'none' || !org.visible;
  if (res.changed) {
    rec.switched = res.hash !== 'none';
    rec.newFocusIsSkip = res.hash === skipHash;
    rec.post = { focusHash: res.hash, orgTabVisible: org.visible, orgTabSelected: org.selected, tabs: org.tabs };
    if (res.hash === 'none' && org.visible) {
      await openOrgTab().catch(() => {});
      const h2 = await focusRead();
      rec.post.afterOrgTabClick = { focusHash: h2, differsFromSkip: h2 !== 'none' && h2 !== skipHash };
      rec.switched = h2 !== 'none' && h2 !== skipHash;
    }
  } else {
    rec.switched = false;
  }
  rec.ok = Boolean(rec.switched);
  return rec;
}

// ---------------------------------------------------------------- study (virtualisation)
async function stepScroll(maxSteps = 30) {
  const log = [];
  const seen = new Set();
  let prevTop = -1;
  let stuck = 0;
  let info;
  for (let i = 0; i < maxSteps && left() > 20_000; i++) {
    info = await tagReport(-1);
    if (!info.found) { log.push({ step: i, note: 'section lost' }); break; }
    addNames(info.sigs.filter((s) => s));
    const sigHashes = info.sigs.map((s) => hash(s));
    const fresh = sigHashes.filter((h) => !seen.has(h)).length;
    sigHashes.forEach((h) => seen.add(h));
    const sc = info.scroller;
    log.push({
      step: i, scrollTop: sc?.scrollTop ?? info.pageScroll?.scrollTop ?? null, scrollHeight: sc?.scrollHeight ?? null, clientHeight: sc?.clientHeight ?? null,
      rows: info.rows, rowsInView: info.rowsInView, buttons: info.buttons, buttonsInView: info.buttonsInView, newDistinctRows: fresh,
    });
    if (!sc) break;
    const atBottom = sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2;
    stuck = sc.scrollTop === prevTop ? stuck + 1 : 0;
    if (atBottom || stuck >= 2) break;
    prevTop = sc.scrollTop;
    await page.mouse.move(sc.cx, sc.cy);
    await page.mouse.wheel(0, Math.max(120, Math.round(sc.clientHeight * 0.7)));
    await sleep(450);
  }
  return { log, distinctRowsSeen: seen.size, maxRowsAtOnce: Math.max(0, ...log.map((l) => l.rows ?? 0)) };
}

async function studyReports() {
  const rec = {};
  report.study = rec;
  const pre = await tagReport(-1);
  if (!pre.found) { rec.error = 'direct-reports section not found on the skip-level Organization tab'; return; }
  addNames(pre.sigs.filter((s) => s));
  rec.declaredCount = declaredCount(pre.ariaLabel, pre.headText);
  rec.headerPattern = redactLabel(pre.ariaLabel ?? pre.headText ?? '', nameList()).replace(/\d+/g, 'N');
  rec.before = {
    rowsInDom: pre.rows, rowsSized: pre.rowsSized, rowsInView: pre.rowsInView,
    viewProfileButtons: pre.buttons, viewProfileButtonsInView: pre.buttonsInView,
    scroller: pre.scroller ? { scrollTop: pre.scroller.scrollTop, scrollHeight: pre.scroller.scrollHeight, clientHeight: pre.scroller.clientHeight } : null,
    pageScroll: pre.pageScroll,
  };
  rec.overflowAncestors = pre.containers.map((c) => ({ ...c, tid: c.tid ? maskIds(c.tid) : null }));
  rec.scrollingContainer = pre.scroller ? 'found' : 'none of the ancestors scrolls (page or inner element may)';
  rec.hasMoreRowsThanButtons = pre.rows !== pre.buttons;

  // Step scroll down (the product's enumeration).
  const down = await stepScroll();
  rec.stepScroll = down;
  const bottom = await tagReport(0);
  rec.atBottom = {
    rowsInDom: bottom.rows, viewProfileButtons: bottom.buttons, buttonsInView: bottom.buttonsInView,
    scrollTop: bottom.scroller?.scrollTop ?? null, r1RowPresent: bottom.tagged?.row ?? false, r1ButtonPresent: bottom.tagged?.btn ?? false,
    r1RowInView: bottom.tagged?.rowInView ?? null,
  };
  rec.virtualised = down.distinctRowsSeen > down.maxRowsAtOnce || (rec.declaredCount != null && rec.declaredCount > down.maxRowsAtOnce);

  // KEY QUESTION, part 2: straight after the enumeration (still at the bottom), open R1 the way the product does.
  const g = STRATEGIES[6];
  report.study.openR1AfterEnumerationAtBottom = await attempt(`${g.id} (after step-scroll, at bottom)`, 0, g.run, 'R1');
  await ensureSkip().catch((e) => { rec.resetError = errMsg(e); });

  // Back to top and recount (virtualisation confirmation).
  const up = await tagReport(0);
  await page.evaluate(SET_SCROLL_IN_PAGE, { top: 0 }).catch(() => {});
  await sleep(500);
  const top = await tagReport(0);
  rec.backAtTop = {
    rowsInDom: top.rows, viewProfileButtons: top.buttons, buttonsInView: top.buttonsInView, scrollTop: top.scroller?.scrollTop ?? null,
    r1RowPresent: top.tagged?.row ?? false, r1ButtonPresent: top.tagged?.btn ?? false, beforeScrollTopWasReset: up.scroller?.scrollTop ?? null,
  };
  rec.rowsChangedByScroll = pre.rows !== bottom.rows || pre.buttons !== bottom.buttons;
  report.study.openR1AfterEnumerationBackAtTop = await attempt(`${g.id} (after step-scroll, back at top)`, 0, g.run, 'R1');
}

// ---------------------------------------------------------------- finalize
const yn = (v) => (v === true ? 'yes' : v === false ? 'NO' : '-');
function summarize(rep) {
  const o = [];
  o.push('# Direct-report open discovery', '');
  o.push(`Run: ${rep.meta.startedAt}, seed hash ${rep.meta.seedHash}, elapsed ${Math.round(rep.meta.elapsedMs / 1000)} s${rep.meta.watchdog ? ' (WATCHDOG cut it short)' : ''}`, '');
  o.push('## Steps');
  for (const s of rep.steps) o.push(`- ${s.tag}: ${s.ok ? 'ok' : `FAILED: ${s.error}`} (${s.ms} ms)`);
  o.push('', '## Climb');
  const c = rep.climb;
  o.push(c ? `- levels climbed: ${c.levelsClimbed}, focus hashes: ${c.hashes.join(' -> ')}, all distinct: ${c.distinct}${c.stops ? `, stopped: ${c.stops}` : ''}` : '- not run');
  o.push('', '## Direct-reports section');
  const s = rep.study;
  if (!s || s.error || !s.before) o.push(`- ${s?.error ?? 'not run'}`);
  else {
    o.push(`- header pattern: ${s.headerPattern}; declared count: ${s.declaredCount ?? 'none'}`);
    o.push(`- before any scroll: rows in DOM ${s.before.rowsInDom} (sized ${s.before.rowsSized}, in view ${s.before.rowsInView}); view-profile buttons ${s.before.viewProfileButtons} (in view ${s.before.viewProfileButtonsInView})`);
    o.push(`- scroll container: ${s.scrollingContainer}; overflow ancestors: ${s.overflowAncestors.length ? s.overflowAncestors.map((a) => `${a.tag}${a.role ? `[role=${a.role}]` : ''} ${a.overflowY} sH=${a.scrollHeight}/cH=${a.clientHeight}${a.scrolls ? ' SCROLLS' : ''}${a.isSection ? ' (the section itself)' : ''}`).join(' | ') : 'none'}`);
    o.push(`- page scroll: ${JSON.stringify(s.before.pageScroll)}`);
    const ss = s.stepScroll;
    o.push(`- step-scroll: ${ss.log.length} reads; scrollTop ${ss.log.map((l) => l.scrollTop).join(', ')}; rows in DOM ${ss.log.map((l) => l.rows).join(', ')}; buttons ${ss.log.map((l) => l.buttons).join(', ')}; new distinct rows ${ss.log.map((l) => l.newDistinctRows).join(', ')}`);
    o.push(`- distinct rows seen ${ss.distinctRowsSeen} vs max in DOM at once ${ss.maxRowsAtOnce}; VIRTUALISED: ${yn(s.virtualised)}; rows/buttons changed by scrolling: ${yn(s.rowsChangedByScroll)}`);
    o.push(`- at bottom: rows ${s.atBottom.rowsInDom}, buttons ${s.atBottom.viewProfileButtons}, R1 row present ${yn(s.atBottom.r1RowPresent)}, R1 button present ${yn(s.atBottom.r1ButtonPresent)}, R1 in view ${yn(s.atBottom.r1RowInView)}`);
    o.push(`- back at top: rows ${s.backAtTop.rowsInDom}, buttons ${s.backAtTop.viewProfileButtons}, R1 row present ${yn(s.backAtTop.r1RowPresent)}, R1 button present ${yn(s.backAtTop.r1ButtonPresent)}`);
  }
  const line = (r) =>
    !r ? 'not run'
      : r.skipped ? `skipped (${r.skipped})`
        : `${r.ok ? 'OPENED' : 'not opened'} | row ${yn(r.rowPresent)} btn ${yn(r.buttonPresent)} avatar ${yn(r.avatarPresent)} inView ${yn(r.rowInView)} ariaMatches ${r.ariaLocatorMatches} | vanished ${yn(r.vanishedBeforeClick)} err ${r.errorClass ?? 'none'} | focusChanged ${yn(r.focusChanged)} leftOrgTab ${yn(r.leftOrgTab)}${r.focusTarget ? ` focusTarget ${r.focusTarget}` : ''}${r.post ? ` | post: org tab ${r.post.afterOrgTabClick ? 'left, re-clicked' : r.post.orgTabSelected ? 'selected' : r.post.orgTabVisible ? 'visible, not selected' : 'not shown'}, tabs [${r.post.tabs.join(' / ')}]` : ''}`;
  o.push('', '## KEY QUESTION: does the enumeration scroll break the later open of R1?');
  o.push(`- control, fresh view, NO prior scroll (strategy g): ${line(rep.control)}`);
  o.push(`- after step-scroll, still at bottom (strategy g): ${line(s?.openR1AfterEnumerationAtBottom)}`);
  o.push(`- after step-scroll, back at top (strategy g): ${line(s?.openR1AfterEnumerationBackAtTop)}`);
  const ctl = rep.control?.ok;
  const aft = s?.openR1AfterEnumerationAtBottom;
  o.push(`- verdict: ${ctl === undefined || !aft ? 'inconclusive (a leg did not run)' : ctl && !aft.ok ? `YES, the enumeration breaks it (fresh opens, after-scroll does not; at-bottom R1 button present: ${yn(aft.buttonPresent)})` : !ctl && !aft.ok ? 'NO, R1 fails even with no prior scroll; the cause is elsewhere (skip-level card or the click itself)' : 'NO, R1 opens after the enumeration too'}`);
  o.push('', '## Strategy matrix (fresh skip-level view before each attempt)');
  for (const r of rep.matrix) o.push(`- ${r.report} ${r.strategy}: ${line(r)}${r.reset ? ` [reset: ${r.reset}]` : ''}`);
  const winners = [...new Set(rep.matrix.filter((r) => r.ok).map((r) => r.strategy))];
  o.push('', `Strategies that opened a report: ${winners.length ? winners.join(', ') : 'NONE'}`);
  return o.join('\n');
}

function finalize(reason) {
  if (finalized) return 0;
  finalized = true;
  report.meta.elapsedMs = Date.now() - START;
  report.meta.watchdog = reason === 'watchdog';
  const nm = nameList();
  const snap = scrubDeep(report, nm);
  const summary = scrubString(summarize(snap), nm);
  const outs = { 'report.json': JSON.stringify(snap, null, 2), 'SUMMARY.md': summary };
  try {
    for (const [file, text] of Object.entries(outs)) assertClean(text, nm, file);
  } catch (e) {
    console.error(`REFUSING TO WRITE OUTPUT: ${e.message}`);
    return 3;
  }
  const dir = resolve(ROOT, '.session/discovery-descent', new Date(START).toISOString().replace(/[:.]/g, '-'));
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(outs)) writeFileSync(resolve(dir, file), text);
  console.log(summary);
  console.log(`\nWritten to ${dir}`);
  return 0;
}

const watchdog = setTimeout(() => {
  say('watchdog: time is up, writing what we have');
  const code = finalize('watchdog');
  context.close().catch(() => {});
  setTimeout(() => process.exit(code), 3000).unref();
  process.exit(code);
}, HARD_MS);

// ---------------------------------------------------------------- run
let exitCode = 0;
try {
  await step('ready', async () => {
    await page.goto(cfg.teamsUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    say('waiting for Teams (up to 60 s). Sign in in the window if asked, then re-run.');
    const ms = await waitReady(60_000);
    origin = new URL(page.url()).origin;
    report.ready = { ready: ms !== null, readyAfterMs: ms, originHost: new URL(origin).host };
    if (ms === null) throw new Error('no ready signal');
  }, 70_000);

  await step('climb', async () => {
    report.climb = await climb(2);
    if (climbedLevels < 2) throw new Error(`reached ${climbedLevels} of 2 levels up; studying where it stopped`);
  }, 120_000);

  await step('control-open-R1-no-scroll', async () => {
    report.control = await attempt('g-aria-locator-nth-no-scroll (fresh, no scroll)', 0, STRATEGIES[6].run, 'R1');
    await ensureSkip();
  }, 40_000);

  await step('study-reports', studyReports, 90_000);

  await step('matrix', async () => {
    // Fresh skip-level view: the study left the list scrolled and possibly on another card.
    if (left() > 60_000) {
      const c = await withTimeout(climb(2), 60_000, 'fresh climb');
      report.climb.freshReclimbSameSkip = c.skipHash === skipHash;
    }
    for (let i = 0; i < 3; i++) {
      for (const s of STRATEGIES) {
        if (left() < 15_000) { report.matrix.push({ strategy: s.id, report: `R${i + 1}`, skipped: 'time budget' }); continue; }
        let rec;
        try {
          const how = await ensureSkip();
          rec = await attempt(s.id, i, s.run);
          rec.startedFrom = how;
        } catch (e) {
          rec = { strategy: s.id, report: `R${i + 1}`, ok: false, error: errMsg(e), skipped: 'could not reach a clean view' };
        }
        report.matrix.push(rec);
        say(`${rec.report} ${rec.strategy}: ${rec.ok ? 'OPENED' : rec.skipped ?? `no (${rec.errorClass ?? 'no switch'})`}`);
        if (rec.switched || rec.focusChanged) {
          try { rec.reset = await ensureSkip(); } catch (e) { rec.reset = `failed: ${errMsg(e)}`; }
        }
      }
    }
  }, 200_000);
} catch (e) {
  report.fatal = errMsg(e);
} finally {
  clearTimeout(watchdog);
  exitCode = finalize('done');
  await withTimeout(context.close(), 8000, 'close').catch(() => {});
  process.exit(exitCode);
}
