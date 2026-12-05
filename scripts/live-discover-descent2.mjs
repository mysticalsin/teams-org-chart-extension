/**
 * LIVE DISCOVERY 2: (Q1) why does the descent open only ~3 reports and then lose the branch, and
 * (Q2) why does an opened report yield 0 emails although its card shows a labelled Email?
 * Run by a person with a visible browser (needs the network); nothing here types a password.
 *
 *   node scripts/live-discover-descent2.mjs <seed-email>
 *
 * Launches Playwright's Chromium WITHOUT the extension on the persistent signed-in profile
 * .session/live-profile, then:
 *   ready   wait for Teams
 *   climb   to the skip-level (nearest-manager clicks, each verified by the focus-name hash)
 *   enum    direct reports of the skip-level by avatar aria-label (R1..Rk, declared count)
 *   Q1      SIBLING NAVIGATION MATRIX, i in 1..min(k,8): clean parent view, open Ri by its ROW
 *           (trusted click), verify the card switched; then try to RETURN to the parent by
 *           (a) the "Back to previous profile" button, (b) browser Back, (c) chat deep link (only
 *           possible with the parent's email, which we do not have: recorded as such).
 *           Recorded per i: openOK, backButtonPresent, returnMethodThatWorked, backOnParentList.
 *           Then a CHAIN test: R1, return, R2, return, ... with the best method, no re-climb.
 *   Q2      for the first 3 reports that open: every tab of the card, redacted field map (labels and
 *           value TYPES), the extension's readPersonDetails as COUNTS, and chooseEmail (accepted or
 *           rejected, and why). Also the reader's view right at open (Org tab, what descent sees).
 * Output: .session/discovery-descent2/<timestamp>/{report.json,SUMMARY.md} (git-ignored).
 *
 * PRIVACY: only counts, hashes, value TYPES, masked error classes. People are R1..Rk, focus is a
 * hash. A final scrub plus assertions refuse to write (exit 3) if a collected name, email, GUID
 * or phone-like number survives. Hard cap 6 minutes (watchdog), every step try/caught, browser closed.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  hash, maskIds, redactLabel, nameWordsOf, undouble, scrubDeep, scrubString, assertOutputsClean,
  declaredCount, classifyClickError, classifyValue, fieldLabel,
} from './lib/redact.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const { chromium } = await import('playwright');
const { chromiumPath } = await import('../e2e/helpers.js');
const { readPersonDetails, chooseEmail, explainEmails } = await import('../extension/core/scrape.js');
const { makeLabels } = await import('../extension/core/labels.js');

const seed = process.argv[2];
if (!seed?.includes('@')) {
  console.error('usage: node scripts/live-discover-descent2.mjs <seed-email>');
  process.exit(2);
}

const START = Date.now();
const HARD_MS = 345_000;
const left = () => START + HARD_MS - Date.now();
const say = (m) => console.log(`[descent2 ${new Date().toTimeString().slice(0, 8)}] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cfg = JSON.parse(readFileSync(resolve(ROOT, 'extension/config/selectors.json'), 'utf8'));
const L = cfg.labels;
const READER_LABELS = makeLabels(cfg.labels).details;
const joinRx = (list) => list.map((x) => `(?:${x})`).join('|');
const ORG_RX = /organi[sz]a/i;
const VIEW_SRC = joinRx(L.viewProfile);
const MGR_SRC = joinRx(L.sectionManagers);
const REPORTS_SRC = joinRx(L.sectionDirectReports);
const FOCUS_SRC = joinRx(L.sectionFocus);
// The exact back-button wording asked for, plus the configured one.
const BACK_SRC = `back to previous profile|voltar ao perfil anterior|revenir au profil|volver al perfil|${joinRx(L.backButton)}`;
const BACK_RX = new RegExp(BACK_SRC, 'i');
const EMAIL_LABEL_RX = /e-?mail|correio|courriel|correo/i;
const PHONE_LABEL_RX = /mobile|phone|telefone|celular|m[oó]vil|portable|t[eé]l[eé]phone|ramal/i;

// ---------------------------------------------------------------- state
const names = new Set([seed, seed.split('@')[0], ...seed.split('@')[0].split(/[._-]+/)].filter((x) => x.length >= 3));
const addNames = (labels) => {
  for (const w of nameWordsOf(labels.filter(Boolean))) if (w.length >= 3) names.add(w);
};
const nameList = () => [...names];
const report = {
  meta: { startedAt: new Date(START).toISOString(), seedHash: hash(seed), node: process.version },
  steps: [], ready: null, climb: null, enumeration: null, matrix: [], chain: null, q2: [], fatal: null,
};
let finalized = false;
let skipHash = 'none';
let climbedLevels = 0;
let lastFocusRaw = null;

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

const TAG_MANAGER_IN_PAGE = ({ rx, focusRx, viewRx }) => {
  document.querySelectorAll('[data-toc]').forEach((e) => e.removeAttribute('data-toc'));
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
    li.setAttribute('data-toc', 'row');
    const btn = Array.from(li.querySelectorAll('button[aria-label],[role="button"][aria-label]')).find((b) => vre.test(b.getAttribute('aria-label') || ''))
      || li.querySelector('button[aria-label]');
    if (btn) btn.setAttribute('data-toc', 'btn');
    return { found: true, count: lis.length, hasBtn: Boolean(btn) };
  }
  return { found: false, count: 0, hasBtn: false };
};

// Direct-reports section; when idx >= 0 tags that li as data-toc=row. Returns row signatures (avatar aria-labels).
const REPORTS_IN_PAGE = ({ rx, focusRx, idx }) => {
  document.querySelectorAll('[data-toc]').forEach((e) => e.removeAttribute('data-toc'));
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  const re = new RegExp(rx, 'i');
  const fre = new RegExp(focusRx, 'i');
  const sec = Array.from(document.querySelectorAll('section[aria-label]')).find((s) => {
    const label = s.getAttribute('aria-label') || '';
    return vis(s) && re.test(label) && !fre.test(label);
  });
  if (!sec) return { found: false };
  const lis = Array.from(sec.querySelectorAll('li'));
  const head = sec.querySelector('h1,h2,h3,h4,[role="heading"]');
  let tagged = false;
  if (idx >= 0 && lis[idx]) { lis[idx].setAttribute('data-toc', 'row'); tagged = true; }
  return {
    found: true,
    ariaLabel: sec.getAttribute('aria-label'),
    headText: head ? (head.textContent || '').trim() : null,
    rows: lis.length,
    sigs: lis.map((li) => { const i = li.querySelector('[role="img"][aria-label]'); return i ? i.getAttribute('aria-label') : null; }),
    tagged,
  };
};

const TABS_IN_PAGE = () =>
  Array.from(document.querySelectorAll('[role="tab"]'))
    .filter((t) => { const r = t.getBoundingClientRect(); return r.width > 2 && r.height > 2; })
    .map((t) => ({ text: t.textContent || '', selected: t.getAttribute('aria-selected') === 'true' }));

// Visible buttons that look like "back to previous profile" (strict) and any back-ish button (loose, counted only).
const BACKBTN_IN_PAGE = ({ strict }) => {
  const re = new RegExp(strict, 'i');
  const loose = /back|voltar|revenir|volver|retour/i;
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  const all = Array.from(document.querySelectorAll('button,[role="button"]')).filter(vis);
  const text = (b) => `${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${b.textContent || ''}`;
  return {
    strict: all.filter((b) => re.test(text(b))).length,
    loose: all.filter((b) => loose.test(text(b))).length,
    inDialog: all.some((b) => re.test(text(b)) && b.closest('dialog,[role="dialog"]')),
  };
};

// Light card capture: label/value rows, aria "Label: value", mailto/tel anchors. Raw values stay in Node memory only.
const CAPTURE_LITE_IN_PAGE = () => {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const rectOk = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  const dialog = Array.from(document.querySelectorAll('dialog, [role="dialog"]')).find(rectOk);
  const sel = Array.from(document.querySelectorAll('[role="tab"][aria-selected="true"]')).find(rectOk);
  const panel = sel && sel.getAttribute('aria-controls') ? document.getElementById(sel.getAttribute('aria-controls')) : null;
  const root = dialog || panel || (sel && sel.closest('[role="tablist"]') && sel.closest('[role="tablist"]').parentElement) || document.body;
  const where = dialog ? 'dialog' : panel ? 'pane' : root === document.body ? 'document' : 'pane';
  const entries = [];
  const push = (source, label, value, href) => { if (entries.length < 400) entries.push({ source, label, value, href: href || '' }); };
  for (const dt of root.querySelectorAll('dt')) {
    const dd = dt.nextElementSibling;
    if (dd && dd.tagName === 'DD') push('dt/dd', norm(dt.textContent), norm(dd.textContent));
  }
  for (const e of root.querySelectorAll('[aria-label*=":"]')) {
    const a = e.getAttribute('aria-label') || '';
    const i = a.indexOf(':');
    if (i >= 1 && i <= 40) push('aria', norm(a.slice(0, i)), norm(a.slice(i + 1)));
  }
  for (const e of root.querySelectorAll('div, li, tr, p, span')) {
    const kids = Array.from(e.children).filter((k) => norm(k.textContent));
    if (kids.length !== 2 || e.children.length !== 2 || norm(e.textContent).length > 200) continue;
    const a = norm(kids[0].textContent);
    if (a.length > 40 || kids[0].children.length > 2) continue;
    push('row', a, norm(kids[1].textContent));
  }
  for (const a of root.querySelectorAll('a[href^="mailto:" i], a[href^="tel:" i]')) {
    push('anchor', norm(a.getAttribute('aria-label') || ''), norm(a.textContent), a.getAttribute('href'));
  }
  const title = norm(root.querySelector('h1')?.textContent);
  return { where, title, entries };
};

// ---------------------------------------------------------------- page helpers
const focusRead = async () => {
  const raw = await withTimeout(page.evaluate(FOCUS_IN_PAGE, { sectionFocus: L.sectionFocus }), 3000, 'focus').catch(() => null);
  if (raw) { addNames([raw]); lastFocusRaw = raw; }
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
  return { visible: Boolean(org), selected: Boolean(org?.selected), tabs: tabs.map((t) => fieldLabel(undouble(t.text), nameList())) };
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
const tagReport = (idx) =>
  withTimeout(page.evaluate(REPORTS_IN_PAGE, { rx: REPORTS_SRC, focusRx: FOCUS_SRC, idx }), 5000, 'reports');
const backButtons = () => withTimeout(page.evaluate(BACKBTN_IN_PAGE, { strict: BACK_SRC }), 3000, 'backbtn').catch(() => ({ strict: 0, loose: 0, inDialog: false }));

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
      if (await orgTab().waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false)) return 'ok';
      await page.keyboard.press('Escape').catch(() => {});
    }
    await sleep(1000);
  }
  throw new Error('no profile-card trigger opened the card');
}

/** Climb `levels` managers up from the seed. Sets skipHash. */
async function climb(levels) {
  const rec = { hashes: [], levelsClimbed: 0, stops: null };
  await openSeedCard();
  if (!(await openOrgTab())) throw new Error('Organization tab did not show a focus person');
  let h = await focusRead();
  rec.hashes.push(h);
  for (let n = 0; n < levels; n++) {
    const t = await withTimeout(page.evaluate(TAG_MANAGER_IN_PAGE, { rx: MGR_SRC, focusRx: FOCUS_SRC, viewRx: VIEW_SRC }), 4000, 'tag mgr');
    if (!t.found) { rec.stops = `no managers item at level ${n}`; break; }
    await page.locator('[data-toc="btn"]').first().click({ timeout: 4000 }).catch(async () => {
      await page.locator('[data-toc="row"]').first().click({ timeout: 4000 });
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

/** Clean view of the skip-level's Organization tab. Cheapest route first, full climb last. */
async function ensureSkip() {
  const finish = async (how) => { await sleep(300); return how; };
  const org = await orgState();
  if (org.visible && !org.selected) await openOrgTab().catch(() => {});
  if ((await focusRead()) === skipHash) return finish('already');
  const back = page.getByRole('button', { name: BACK_RX }).first();
  if (await back.isVisible().catch(() => false)) {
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

// ---------------------------------------------------------------- open a report by its ROW, and check the return
/** Opens the idx-th report by clicking its ROW (trusted input). Verifies the card switched. */
async function openRow(idx) {
  const rec = { openOK: false };
  const t = await tagReport(idx);
  if (!t.found) { rec.skipped = 'direct-reports section not on screen'; return rec; }
  if (!t.tagged) { rec.skipped = 'row not in DOM'; return rec; }
  try {
    await page.locator('[data-toc="row"]').first().click({ timeout: 4000 });
  } catch (e) {
    rec.errorClass = classifyClickError(e?.message);
    rec.error = errMsg(e);
  }
  const res = await pollFocusChange(skipHash, 5000);
  let hashNow = res.hash;
  if (res.changed && hashNow === 'none' && (await orgTab().isVisible().catch(() => false))) {
    await openOrgTab().catch(() => {});
    hashNow = await focusRead();
  }
  rec.focusChanged = res.changed;
  rec.focusHash = hashNow;
  rec.openOK = res.changed && hashNow !== 'none' && hashNow !== skipHash;
  const o = await orgState();
  rec.orgTabSelectedAfterOpen = o.selected;
  return rec;
}

/** Are we back on the parent's Organization tab with the reports list on screen? Polls up to `ms`. */
async function landing(ms = 4500) {
  const t0 = Date.now();
  let out;
  for (;;) {
    let h = await focusRead();
    let clickedOrg = false;
    if (h === 'none' && (await orgTab().isVisible().catch(() => false))) {
      await openOrgTab().catch(() => {});
      clickedOrg = true;
      h = await focusRead();
    }
    const org = await orgState();
    const rep = await tagReport(-1).catch(() => ({ found: false }));
    out = {
      focusIsParent: h === skipHash,
      orgTabSelected: org.selected,
      orgTabNeededClick: clickedOrg,
      listVisible: Boolean(rep.found && rep.rows > 0),
      rows: rep.found ? rep.rows : 0,
    };
    out.backOnParentList = out.focusIsParent && out.listVisible;
    if (out.backOnParentList || Date.now() - t0 > ms) return out;
    await sleep(400);
  }
}

async function returnBy(method) {
  const rec = { method, tried: false, worked: false };
  if (method === 'backButton') {
    const b = await backButtons();
    rec.buttonPresent = b.strict > 0;
    rec.strictCount = b.strict;
    rec.looseBackLikeCount = b.loose;
    rec.inDialog = b.inDialog;
    if (!rec.buttonPresent) { rec.note = 'no button matching the back-to-previous-profile wording in the DOM'; return rec; }
    rec.tried = true;
    try {
      await page.getByRole('button', { name: BACK_RX }).first().click({ timeout: 3000 });
    } catch (e) {
      // aria-label may differ from the accessible name: fall back to a DOM-tagged click
      rec.roleClickError = classifyClickError(e?.message);
      rec.fallbackClick = await page.evaluate(({ src }) => {
        const re = new RegExp(src, 'i');
        const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
        const b = Array.from(document.querySelectorAll('button,[role="button"]')).filter(vis)
          .find((x) => re.test(`${x.getAttribute('aria-label') || ''} ${x.getAttribute('title') || ''} ${x.textContent || ''}`));
        if (b) b.setAttribute('data-toc', 'back');
        return Boolean(b);
      }, { src: BACK_SRC }).catch(() => false);
      if (rec.fallbackClick) await page.locator('[data-toc="back"]').first().click({ timeout: 3000 }).catch(() => {});
    }
  } else if (method === 'goBack') {
    rec.tried = true;
    const r = await page.goBack({ timeout: 8000, waitUntil: 'domcontentloaded' }).catch(() => 'error');
    rec.navigated = r !== null && r !== 'error';
    rec.historyEntry = r !== null;
    if (r === 'error') rec.note = 'goBack threw';
    await sleep(1500);
  }
  rec.landing = await landing();
  rec.worked = rec.landing.backOnParentList;
  return rec;
}

// ---------------------------------------------------------------- Q2: field read on an opened report's card
const classifyEntries = (entries) => {
  const nm = nameList();
  const rows = entries.map((e) => {
    const raw = e.href && /^(mailto|tel):/i.test(e.href) ? e.href : e.value;
    return { label: fieldLabel(e.label, nm), rawLabel: e.label, type: classifyValue(raw, nm), source: e.source };
  });
  const emailRows = rows.filter((r) => EMAIL_LABEL_RX.test(r.rawLabel));
  const phoneRows = rows.filter((r) => PHONE_LABEL_RX.test(r.rawLabel));
  for (const e of entries) if (classifyValue(e.value, nm) === 'name-like') addNames([e.value]);
  return {
    entries: rows.length,
    labelledEmailRow: emailRows.length > 0,
    labelledEmailTypes: [...new Set(emailRows.map((r) => r.type))],
    labelledEmailIsEmailTyped: emailRows.some((r) => r.type === 'email'),
    labelledPhoneRow: phoneRows.length > 0,
    labelledPhoneTypes: [...new Set(phoneRows.map((r) => r.type))],
    mailtoAnchors: entries.filter((e) => /^mailto:/i.test(e.href)).length,
    telAnchors: entries.filter((e) => /^tel:/i.test(e.href)).length,
    emailTypedValuesAnywhere: rows.filter((r) => r.type === 'email').length,
    fieldMap: [...new Map(rows.filter((r) => r.label && r.type !== 'none').map((r) => [`${r.label}|${r.type}`, { label: r.label, type: r.type }])).values()].slice(0, 40),
  };
};

/** The extension's reader + chooseEmail on the CURRENT card state. Counts and verdicts only. */
async function readerView() {
  const d = await withTimeout(
    page.evaluate(readPersonDetails, { expectedName: lastFocusRaw, labels: READER_LABELS }), 8000, 'reader',
  ).catch((e) => ({ error: errMsg(e) }));
  if (!d || d.error) return { error: d?.error ?? 'no result' };
  if (d.name) addNames([d.name]);
  const nm = nameList();
  for (const v of Object.values(d.fields ?? {})) if (classifyValue(v, nm) === 'name-like') addNames([v]);
  const verdictFor = (who) => {
    if (!who) return { chosen: 'no', reason: 'no name to match against' };
    const c = chooseEmail(who, d, { own: [seed] });
    if (c.email) return { chosen: 'yes', source: c.source, reason: c.source === 'label' ? 'taken from the e-mail label' : 'local part resembles the name' };
    const ex = explainEmails(who, d, { own: [seed] });
    return { chosen: 'no', reason: ex.reason ?? 'no e-mail in the details', seen: ex.seen };
  };
  return {
    emails: d.emails.length,
    phones: d.phones.length,
    labeledEmails: (d.labeledEmails ?? []).length,
    labeledEmailsAnywhere: (d.labeledEmailsAnywhere ?? []).length,
    scope: d.scope,
    hasName: Boolean(d.name),
    fieldLabels: Object.entries(d.fields ?? {}).map(([label, value]) => ({ label: fieldLabel(label, nm), type: classifyValue(value, nm) })),
    chooseWithCardName: verdictFor(d.name),
    chooseWithFocusName: verdictFor(lastFocusRaw),
  };
}

function verdictOf(dom, rd) {
  if (!dom || !rd || rd.error) return 'unknown (capture or reader failed)';
  if (!dom.labelledEmailRow && !dom.mailtoAnchors && !dom.emailTypedValuesAnywhere) return 'email NOT PRESENT on this tab';
  if (rd.emails === 0 && rd.labeledEmailsAnywhere === 0) return 'email PRESENT in the DOM but NOT READ by readPersonDetails';
  const c = rd.chooseWithCardName.chosen === 'yes' || rd.chooseWithFocusName.chosen === 'yes';
  if (!c) return `email READ but REJECTED by chooseEmail (${rd.chooseWithCardName.reason})`;
  return 'email PRESENT, READ and ACCEPTED';
}

async function readCard(id, focusHash) {
  const rec = { id, focusHash, atOpen: null, tabs: [], notes: [] };
  report.q2.push(rec);
  // What descent sees: the reader on the card exactly as it is right after the open (Org tab still selected).
  const o = await orgState();
  rec.atOpen = { tabs: o.tabs, orgSelected: o.selected, reader: await readerView() };
  const dialogTabs = page.locator('dialog [role="tab"], [role="dialog"] [role="tab"]').filter({ visible: true });
  const useDialog = (await dialogTabs.count().catch(() => 0)) > 0;
  const tabs = useDialog ? dialogTabs : page.locator('[role="tab"]').filter({ visible: true });
  const total = await tabs.count().catch(() => 0);
  rec.tabCount = total;
  rec.inDialog = useDialog;
  for (let i = 0; i < total && left() > 15_000; i++) {
    const t = { tab: `tab#${i + 1}`, selected: false };
    rec.tabs.push(t);
    try {
      const tab = tabs.nth(i);
      t.tab = fieldLabel(undouble((await tab.textContent({ timeout: 2000 }).catch(() => '')) ?? ''), nameList()) || t.tab;
      await tab.click({ timeout: 4000 });
      await sleep(600);
      const cap = await withTimeout(page.evaluate(CAPTURE_LITE_IN_PAGE), 8000, 'capture');
      if (cap.title) addNames([cap.title]);
      t.where = cap.where;
      t.dom = classifyEntries(cap.entries);
      t.reader = await readerView();
      t.verdict = verdictOf(t.dom, t.reader);
    } catch (e) {
      t.error = errMsg(e);
    }
  }
  // Summaries across the tabs.
  const anyDom = rec.tabs.some((t) => t.dom?.labelledEmailRow);
  const anyDomTyped = rec.tabs.some((t) => t.dom?.labelledEmailIsEmailTyped);
  const readEmails = Math.max(0, ...rec.tabs.map((t) => t.reader?.emails ?? 0));
  const accepted = rec.tabs.some((t) => t.reader?.chooseWithCardName?.chosen === 'yes' || t.reader?.chooseWithFocusName?.chosen === 'yes');
  const firstRej = rec.tabs.find((t) => t.reader && t.reader.emails > 0 && t.reader.chooseWithCardName.chosen === 'no');
  rec.summary = {
    labelledEmailRowOnAnyTab: anyDom,
    labelledEmailIsEmailTyped: anyDomTyped,
    tabsWithLabelledEmail: rec.tabs.filter((t) => t.dom?.labelledEmailRow).map((t) => t.tab),
    maxEmailsReadByReader: readEmails,
    descentViewEmailsRead: rec.atOpen.reader?.emails ?? null,
    chooseEmailAccepted: accepted,
    rejectionReason: accepted ? null : (firstRej?.reader.chooseWithCardName.reason ?? (readEmails === 0 ? 'nothing to choose from (reader found no email)' : 'unknown')),
    verdict: accepted ? 'email PRESENT, READ and ACCEPTED on at least one tab'
      : readEmails > 0 ? `email READ but REJECTED by chooseEmail (${firstRej?.reader.chooseWithCardName.reason ?? 'unknown'})`
        : anyDom || anyDomTyped ? 'email PRESENT in the DOM but NOT READ by readPersonDetails'
          : 'email NOT PRESENT on any tab',
  };
  // Back to the Org tab (the product stays there) and confirm the focus held.
  await openOrgTab().catch(() => {});
  rec.focusStable = (await focusRead()) === focusHash;
  if (!rec.focusStable) rec.notes.push('focus changed while reading tabs');
  return rec;
}

// ---------------------------------------------------------------- Q1: enumeration, matrix, chain
async function enumerate() {
  const t = await tagReport(-1);
  if (!t.found) throw new Error('direct-reports section not found on the skip-level Organization tab');
  addNames(t.sigs.filter(Boolean));
  report.enumeration = {
    rowsInDom: t.rows,
    avatarLabelled: t.sigs.filter(Boolean).length,
    distinctAvatarLabels: new Set(t.sigs.filter(Boolean).map((s) => hash(s))).size,
    declaredCount: declaredCount(t.ariaLabel, t.headText),
    ids: t.sigs.slice(0, 8).map((_, i) => `R${i + 1}`),
    k: t.rows,
  };
}

async function matrix() {
  const k = Math.min(report.enumeration?.k ?? 0, 8);
  let q2Done = 0;
  for (let i = 0; i < k; i++) {
    if (left() < 90_000) { report.matrix.push({ report: `R${i + 1}`, skipped: 'time budget (kept for the chain test)' }); continue; }
    const rec = { report: `R${i + 1}` };
    report.matrix.push(rec);
    try {
      rec.startedFrom = await ensureSkip();
      Object.assign(rec, await openRow(i));
      say(`${rec.report}: open ${rec.openOK ? 'OK' : `no (${rec.errorClass ?? rec.skipped ?? 'no switch'})`}`);
      if (!rec.openOK) continue;
      if (q2Done < 3 && left() > 120_000) {
        q2Done += 1;
        await readCard(`R${i + 1}`, rec.focusHash).catch((e) => report.q2.push({ id: `R${i + 1}`, error: errMsg(e) }));
      }
      // (a) back button
      rec.backButtonPresent = (await backButtons()).strict > 0;
      rec.returnA = await returnBy('backButton');
      // (b) browser Back: independent test for the first 3, otherwise only when (a) failed
      if (i < 3 || !rec.returnA.worked) {
        if (rec.returnA.worked || !(await focusRead().then((h) => h !== skipHash && h !== 'none'))) {
          rec.startedFromForB = await ensureSkip();
          const again = await openRow(i);
          rec.reopenForBOK = again.openOK;
          if (again.openOK) rec.returnB = await returnBy('goBack');
        } else {
          rec.returnB = await returnBy('goBack');
        }
      }
      rec.returnC = { tried: false, note: 'parent email unknown (only the seed email is known), deep link not possible' };
      const worked = [rec.returnA?.worked && 'backButton', rec.returnB?.worked && 'goBack'].filter(Boolean);
      rec.returnMethodThatWorked = worked.length ? worked.join('+') : 'none';
      rec.backOnParentList = worked.length > 0;
      say(`${rec.report}: backButtonPresent ${rec.backButtonPresent}, return worked: ${rec.returnMethodThatWorked}`);
    } catch (e) {
      rec.error = errMsg(e);
    }
  }
}

/** R1, return, R2, return, ... with the best method and NO re-climb: how many siblings open in a row? */
async function chain() {
  const done = report.matrix.filter((r) => r.openOK);
  const a = done.filter((r) => r.returnA?.worked).length;
  const b = done.filter((r) => r.returnB?.worked).length;
  const method = a >= b && a > 0 ? 'backButton' : b > 0 ? 'goBack' : null;
  const rec = { method, attempts: [], consecutiveOpened: 0 };
  report.chain = rec;
  const k = Math.min(report.enumeration?.k ?? 0, 8);
  if (!method) { rec.note = 'no return method worked in the matrix; chain not attempted'; return; }
  await ensureSkip();
  for (let i = 0; i < k && left() > 12_000; i++) {
    const at = { report: `R${i + 1}` };
    rec.attempts.push(at);
    Object.assign(at, await openRow(i));
    if (!at.openOK) { rec.stoppedAt = at.report; break; }
    rec.consecutiveOpened += 1;
    const r = await returnBy(method);
    at.returned = r.worked;
    if (!r.worked) { rec.stoppedAt = `${at.report} (return failed)`; break; }
  }
  rec.reachedAll = rec.consecutiveOpened === k;
}

// ---------------------------------------------------------------- finalize
const yn = (v) => (v === true ? 'yes' : v === false ? 'NO' : '-');
function summarize(rep) {
  const o = [];
  o.push('# Descent discovery 2 (sibling navigation and field read)', '');
  o.push(`Run: ${rep.meta.startedAt}, seed hash ${rep.meta.seedHash}, elapsed ${Math.round(rep.meta.elapsedMs / 1000)} s${rep.meta.watchdog ? ' (WATCHDOG cut it short)' : ''}`, '');
  o.push('## Steps');
  for (const s of rep.steps) o.push(`- ${s.tag}: ${s.ok ? 'ok' : `FAILED: ${s.error}`} (${s.ms} ms)`);
  const c = rep.climb;
  o.push('', `Climb: ${c ? `levels ${c.levelsClimbed}, hashes ${c.hashes.join(' -> ')}, distinct ${c.distinct}${c.stops ? `, stopped: ${c.stops}` : ''}` : 'not run'}`);
  const e = rep.enumeration;
  o.push(`Direct reports: ${e ? `k=${e.rowsInDom} rows, ${e.distinctAvatarLabels} distinct avatar labels, declared count ${e.declaredCount ?? 'none'}` : 'not enumerated'}`, '');

  // ---- Q1
  const m = rep.matrix.filter((r) => r.openOK !== undefined);
  const opened = m.filter((r) => r.openOK);
  const withA = opened.filter((r) => r.returnA);
  const aWorked = withA.filter((r) => r.returnA.worked).length;
  const bTried = opened.filter((r) => r.returnB);
  const bWorked = bTried.filter((r) => r.returnB.worked).length;
  const present = opened.filter((r) => r.backButtonPresent).length;
  o.push('## Q1 Descent navigation: does sibling #2+ become reachable?');
  o.push(`- reports opened by ROW click: ${opened.length} of ${m.length} tried`);
  o.push(`- "Back to previous profile" button present in the DOM after opening: ${present} of ${opened.length}`);
  o.push(`- return by the back button landed on the parent's list: ${aWorked} of ${withA.filter((r) => r.returnA.tried).length} clicks`);
  o.push(`- return by browser Back landed on the parent's list: ${bWorked} of ${bTried.length} tries`);
  o.push('- return by chat deep link: not tried (the parent email is unknown, only the seed is known)');
  const ch = rep.chain;
  if (ch) {
    o.push(`- CHAIN (open, return, open next, no re-climb)${ch.method ? ` via ${ch.method}` : ''}: ${ch.note ?? `${ch.consecutiveOpened} consecutive reports opened${ch.stoppedAt ? `, stopped at ${ch.stoppedAt}` : ''}${ch.reachedAll ? ', ALL reached' : ''}`}`);
  }
  const bestMethod = aWorked > 0 && aWorked >= bWorked ? 'the back button' : bWorked > 0 ? 'browser Back' : null;
  o.push('', `ANSWER Q1: ${opened.length === 0 ? 'no report could be opened, so navigation was not testable.' : bestMethod
    ? `${bestMethod} returns to the parent list (back button present ${present}/${opened.length}); ${ch?.reachedAll ? 'sibling #2+ IS reachable in a chain without re-climbing' : `a chain reached ${ch?.consecutiveOpened ?? 0} reports before stopping${ch?.stoppedAt ? ` (${ch.stoppedAt})` : ''}`}.`
    : `NEITHER the back button (present ${present}/${opened.length}) nor browser Back returns to the parent list; sibling #2+ is NOT reachable without re-climbing or a deep link.`}`, '');
  o.push('Per report: openOK | backButtonPresent | returnMethodThatWorked | backOnParentList');
  for (const r of rep.matrix) {
    o.push(`- ${r.report}: ${r.skipped ? `skipped (${r.skipped})` : r.error ? `ERROR ${r.error}` : `${yn(r.openOK)} | ${yn(r.backButtonPresent)} | ${r.returnMethodThatWorked ?? '-'} | ${yn(r.backOnParentList)}${r.returnA?.landing ? ` | after button: focusIsParent ${yn(r.returnA.landing.focusIsParent)} orgTab ${yn(r.returnA.landing.orgTabSelected)} list ${yn(r.returnA.landing.listVisible)}` : ''}${r.returnB?.landing ? ` | after goBack: focusIsParent ${yn(r.returnB.landing.focusIsParent)} list ${yn(r.returnB.landing.listVisible)}` : ''}`}`);
  }

  // ---- Q2
  o.push('', '## Q2 Field read on an opened report card');
  const people = rep.q2.filter((p) => p.summary);
  for (const p of people) {
    const s = p.summary;
    o.push(`- ${p.id}: tabs [${p.tabs.map((t) => t.tab).join(' / ')}]; labelled Email row on: [${s.tabsWithLabelledEmail.join(' / ') || 'none'}], email-typed value ${yn(s.labelledEmailIsEmailTyped)}`);
    o.push(`  - descent view (card as just opened, Org tab): reader emails ${s.descentViewEmailsRead}, phones ${p.atOpen.reader?.phones ?? '-'}, scope ${p.atOpen.reader?.scope ?? '-'}`);
    for (const t of p.tabs) {
      if (t.error) { o.push(`  - tab ${t.tab}: ERROR ${t.error}`); continue; }
      o.push(`  - tab ${t.tab}: DOM labelledEmail ${yn(t.dom?.labelledEmailRow)} (types ${t.dom?.labelledEmailTypes.join('/') || '-'}), labelledPhone ${yn(t.dom?.labelledPhoneRow)}, mailto ${t.dom?.mailtoAnchors}; reader emails ${t.reader?.emails}, phones ${t.reader?.phones}, labeledEmails ${t.reader?.labeledEmails}, scope ${t.reader?.scope}; chooseEmail chosen ${t.reader?.chooseWithCardName?.chosen} (${t.reader?.chooseWithCardName?.reason}) | ${t.verdict}`);
    }
    o.push(`  - verdict: ${s.verdict}`);
  }
  const unread = people.filter((p) => p.summary.verdict.includes('NOT READ')).length;
  const rejected = people.filter((p) => p.summary.verdict.includes('REJECTED')).length;
  const okp = people.filter((p) => p.summary.verdict.includes('ACCEPTED')).length;
  const absent = people.filter((p) => p.summary.verdict.includes('NOT PRESENT')).length;
  const descent0 = people.filter((p) => (p.summary.descentViewEmailsRead ?? 0) === 0).length;
  o.push('', `ANSWER Q2 (${people.length} cards read): email present+read+accepted ${okp}, present but NOT READ ${unread}, read but REJECTED ${rejected}, not present ${absent}. In the descent view (Org tab, right after opening) the reader found 0 emails on ${descent0} of ${people.length}. ${
    people.length === 0 ? 'No card could be read.'
      : okp > 0 && descent0 > 0 ? 'The email is readable and accepted once its tab (see the labelled-Email tab above) is selected; the descent reads the card while the Org tab is selected, where it is absent.'
        : unread > 0 ? 'The labelled Email exists in the DOM but readPersonDetails does not pick it up: fix the reader, not the navigation.'
          : rejected > 0 ? 'The reader sees an email and chooseEmail refuses it: see the reason on each tab.'
            : absent > 0 ? 'No Email row at all on these cards.' : ''}`);
  return o.join('\n');
}

function finalize(reason) {
  if (finalized) return 0;
  finalized = true;
  report.meta.elapsedMs = Date.now() - START;
  report.meta.watchdog = reason === 'watchdog';
  const nm = nameList();
  let snap;
  let summary;
  try {
    snap = scrubDeep(report, nm);
    summary = scrubString(summarize(snap), nm);
  } catch (e) {
    console.error(`SUMMARY FAILED: ${errMsg(e)}`);
    return 3;
  }
  const outs = { 'report.json': JSON.stringify(snap, null, 2), 'SUMMARY.md': summary };
  try {
    assertOutputsClean(outs, nm, seed);
  } catch (e) {
    console.error(`REFUSING TO WRITE OUTPUT: ${e.message}`);
    return 3;
  }
  const dir = resolve(ROOT, '.session/discovery-descent2', new Date(START).toISOString().replace(/[:.]/g, '-'));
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
    if (climbedLevels < 2) throw new Error(`reached ${climbedLevels} of 2 levels up; using where it stopped`);
  }, 120_000);

  await step('enumerate', enumerate, 20_000);
  await step('matrix+field-read', matrix, 215_000);
  await step('chain', chain, 70_000);
} catch (e) {
  report.fatal = errMsg(e);
} finally {
  clearTimeout(watchdog);
  exitCode = finalize('done');
  await withTimeout(context.close(), 8000, 'close').catch(() => {});
  process.exit(exitCode);
}
