/**
 * LIVE FIELD DISCOVERY: which person fields does the real Teams profile card show, and where?
 * Run by a person with a visible browser (it needs the network); nothing here types a password.
 *
 *   node scripts/live-discover-fields.mjs <seed-email>
 *
 * Same launch as scripts/live-discover.mjs (persistent profile .session/live-profile, no extension).
 * Visits up to 4 people with trusted Playwright clicks: P1 seed, P2 nearest manager, P3 one direct
 * report of P2, P4 the top manager. For each person and EVERY tab of the card it captures a
 * REDACTED field map (label -> value TYPE, location href/text/aria/title, DOM path pattern,
 * visibility, dialog or pane), then runs the extension's own readPersonDetails on the same tab
 * and diffs the two. Output: .session/discovery-fields/<ts>/fields.json and SUMMARY.md.
 *
 * PRIVACY: names, emails, phones, addresses and ids never reach an output. Values become types,
 * labels pass only when short and not name-like, and a final assertion (collected names, seed,
 * email, GUID and phone patterns) refuses to write anything dirty (exit 3).
 * Hard time cap 6 minutes (watchdog), try/catch per step.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  hash, maskIds, nameWordsOf, undouble, processEntries, fieldLabel, classifyValue, diffTab,
  renderSummary, scrubDeep, assertOutputsClean,
} from './lib/redact.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const { chromium } = await import('playwright');
const { chromiumPath } = await import('../e2e/helpers.js');
const { readPersonDetails } = await import('../extension/core/scrape.js');
const { makeLabels } = await import('../extension/core/labels.js');

const seed = process.argv[2];
if (!seed?.includes('@')) {
  console.error('usage: node scripts/live-discover-fields.mjs <seed-email>');
  process.exit(2);
}

const START = Date.now();
const HARD_MS = 345_000;
const left = () => START + HARD_MS - Date.now();
const say = (m) => console.log(`[fields ${new Date().toTimeString().slice(0, 8)}] ${m}`);
const cfg = JSON.parse(readFileSync(resolve(ROOT, 'extension/config/selectors.json'), 'utf8'));
const L = cfg.labels;
const READER_LABELS = makeLabels(cfg.labels).details;
const ORG_RX = /organi[sz]a/i;
const joinRx = (list) => list.map((x) => `(?:${x})`).join('|');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, label = 'op') => {
  let t;
  return Promise.race([
    Promise.resolve(p).finally(() => clearTimeout(t)),
    new Promise((_, rej) => {
      t = setTimeout(() => rej(new Error(`timeout after ${ms}ms: ${label}`)), ms);
    }),
  ]);
};
const errMsg = (e) => maskIds(String(e?.message ?? e).split('\n')[0]).slice(0, 160);

// ---------------------------------------------------------------- state
const names = new Set([seed, seed.split('@')[0], ...seed.split('@')[0].split(/[._-]+/)].filter((x) => x.length >= 3));
const addNames = (labels) => {
  for (const l of labels) if (l && l.length >= 3) names.add(l);
  for (const w of nameWordsOf(labels)) names.add(w);
};
const nameList = () => [...names];
const fields = { meta: { startedAt: new Date(START).toISOString(), node: process.version }, steps: [], people: [], notes: [] };
let finalized = false;
let context = null;

async function step(tag, fn, maxMs) {
  const rec = { tag, ok: false, ms: 0 };
  const t0 = Date.now();
  if (left() < 4000) rec.error = 'skipped: time budget exhausted';
  else {
    try {
      await withTimeout(fn(), Math.min(maxMs, left()), `step ${tag}`);
      rec.ok = true;
    } catch (e) {
      rec.error = errMsg(e);
    }
  }
  rec.ms = Date.now() - t0;
  fields.steps.push(rec);
  say(`step ${tag}: ${rec.ok ? 'ok' : `FAILED (${rec.error})`} in ${rec.ms} ms`);
}

// ---------------------------------------------------------------- finalise
async function finalize(code = 0) {
  if (finalized) return;
  finalized = true;
  let exit = code;
  try {
    const clean = scrubDeep(fields, nameList());
    const json = JSON.stringify(clean, null, 2);
    const md = renderSummary(clean);
    assertOutputsClean({ 'fields.json': json, 'SUMMARY.md': md }, nameList(), seed);
    const ts = new Date(START).toISOString().replace(/[:.]/g, '-');
    const dir = resolve(ROOT, '.session/discovery-fields', ts);
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, 'fields.json'), json);
    writeFileSync(resolve(dir, 'SUMMARY.md'), md);
    say(`wrote ${dir}`);
    console.log(`\n${md}`);
  } catch (e) {
    console.error(`REFUSING TO WRITE: ${errMsg(e)}`);
    exit = 3;
  }
  if (context) await withTimeout(context.close(), 5000, 'close').catch(() => {});
  process.exit(exit);
}
const watchdog = setTimeout(() => {
  fields.notes.push('watchdog: hard time cap reached, partial result');
  finalize(0);
}, HARD_MS);
watchdog.unref?.();

// ---------------------------------------------------------------- launch
const profile = resolve(ROOT, '.session/live-profile');
mkdirSync(profile, { recursive: true });
context = await chromium.launchPersistentContext(profile, {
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
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const matched = [];
  for (const sel of selectors) {
    try {
      const els = Array.from(document.querySelectorAll(sel));
      if (els.length) matched.push({ sel, visible: els.some(vis) });
    } catch {
      /* invalid selector */
    }
  }
  const loginFormVisible = loginForm.some((sel) => {
    try {
      return Array.from(document.querySelectorAll(sel)).some(vis);
    } catch {
      return false;
    }
  });
  return { matched, loginFormVisible, host: location.host };
};

// Marks the li to click: manager = last li of the managers section; report = first li whose avatar label is not in `skip`.
const TAG_LI_IN_PAGE = ({ kind, rx, focusRx, skip }) => {
  document.querySelectorAll('[data-fd-li]').forEach((e) => e.removeAttribute('data-fd-li'));
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const re = new RegExp(rx, 'i');
  const fre = new RegExp(focusRx, 'i');
  const sections = Array.from(document.querySelectorAll('section[aria-label]')).filter(
    (s) => vis(s) && re.test(s.getAttribute('aria-label') || '') && !fre.test(s.getAttribute('aria-label') || ''),
  );
  for (const s of sections) {
    const lis = Array.from(s.querySelectorAll('li')).filter(vis);
    if (!lis.length) continue;
    const labelOf = (li) => {
      const img = li.querySelector('[role="img"][aria-label]');
      return img ? img.getAttribute('aria-label') : '';
    };
    const li = kind === 'manager' ? lis[lis.length - 1] : lis.find((x) => !skip.includes(labelOf(x) || ''));
    if (!li) continue;
    li.setAttribute('data-fd-li', '1');
    return { found: true, count: lis.length, imgLabels: Array.from(li.querySelectorAll('[role="img"][aria-label]')).map((e) => e.getAttribute('aria-label')) };
  }
  return { found: false, count: 0, imgLabels: [] };
};

// Tags collapsed expanders inside the card (never tabs, popups or close/back/chat/call buttons).
const TAG_EXPANDERS_IN_PAGE = ({ include, exclude }) => {
  document.querySelectorAll('[data-fd-exp]').forEach((e) => e.removeAttribute('data-fd-exp'));
  const inc = new RegExp(include, 'i');
  const exc = new RegExp(exclude, 'i');
  const roots = Array.from(document.querySelectorAll('dialog[open], dialog, [role="dialog"]')).filter((d) => {
    const r = d.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  });
  let n = 0;
  for (const root of roots.slice(0, 1)) {
    for (const b of Array.from(root.querySelectorAll('button, [role="button"]'))) {
      const r = b.getBoundingClientRect();
      if (r.width <= 2 || r.height <= 2 || b.getAttribute('role') === 'tab') continue;
      if (b.getAttribute('aria-expanded') === 'true' || b.hasAttribute('aria-haspopup')) continue;
      if (b.getAttribute('aria-selected') === 'true' || b.closest('[role="tablist"]')) continue;
      const text = ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')).trim();
      if (!inc.test(text) || exc.test(text) || text.length > 80) continue;
      b.setAttribute('data-fd-exp', String(n));
      if (++n >= 6) return n;
    }
  }
  return n;
};

// Raw capture of the open tab. Values stay in memory of the caller; the caller reduces them to types.
const CAPTURE_IN_PAGE = ({ tidRx }) => {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const rectOk = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const hiddenKind = (el) => {
    if (rectOk(el)) {
      const cs = getComputedStyle(el);
      return cs.visibility === 'hidden' || cs.display === 'none' ? 'hidden' : null;
    }
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return 'hidden';
    if (/rect\(0/.test(cs.clip) || /inset\(50%\)/.test(cs.clipPath)) return 'sr-only';
    const r = el.getBoundingClientRect();
    if (r.width <= 1 && r.height <= 1) return 'sr-only';
    return 'zero-size';
  };
  const EMAIL = /[\w.+'-]+@[\w-]+\.[\w.-]+/;
  const PHONE = /\+?\d[\d\s().-]{7,}\d/;
  const ACTION = /copy|call|e-?mail|mail|chat|phone|ligar|copiar|appeler|copier|llamar|correo|courriel|tel[eé]fon|telefone|message|mensag|video|v[ií]deo/i;
  const HOSTS = /teams|maps|bing|google\.[a-z.]+\/maps|outlook|microsoft|office/i;

  const dialog = Array.from(document.querySelectorAll('dialog[open], dialog, [role="dialog"]')).find(rectOk);
  const roots = [];
  if (dialog) roots.push({ el: dialog, where: 'dialog' });
  const sel = Array.from(document.querySelectorAll('[role="tab"][aria-selected="true"]')).find(rectOk);
  const panel = sel && sel.getAttribute('aria-controls') ? document.getElementById(sel.getAttribute('aria-controls')) : null;
  if (panel && !(dialog && dialog.contains(panel))) roots.push({ el: panel, where: 'pane' });
  if (!roots.length) {
    const bar = sel && sel.closest('[role="tablist"]');
    const pane = bar && bar.parentElement;
    roots.push(pane ? { el: pane, where: 'pane' } : { el: document.body, where: 'document' });
  }

  const entries = [];
  const tids = new Set();
  let title = '';
  const pathOf = (el, root) => {
    const chain = [];
    for (let e = el; e && e !== root && chain.length < 6; e = e.parentElement) {
      chain.unshift({ t: e.tagName, r: e.getAttribute('role'), d: e.getAttribute('data-tid') });
    }
    return chain;
  };
  const push = (root, el, source, label, value, loc, href) => {
    if (entries.length >= 500) return;
    entries.push({ source, label, value, href: href || '', loc, path: pathOf(el, root.el), vis: hiddenKind(el), where: root.where });
  };

  for (const root of roots) {
    const r = root.el;
    title = title || norm(r.querySelector('h1')?.textContent);
    for (const e of r.querySelectorAll('[data-tid]')) {
      const d = e.getAttribute('data-tid') || '';
      if (new RegExp(tidRx, 'i').test(d) && tids.size < 60) tids.add(d);
    }
    // dt / dd
    for (const dt of r.querySelectorAll('dt')) {
      const dd = dt.nextElementSibling;
      if (dd && dd.tagName === 'DD') push(root, dd, 'dt/dd', norm(dt.textContent), norm(dd.textContent), 'text');
    }
    // aria-label "Label: value"
    for (const e of r.querySelectorAll('[aria-label*=":"]')) {
      const a = e.getAttribute('aria-label') || '';
      const i = a.indexOf(':');
      if (i < 1 || i > 40) continue;
      const value = norm(a.slice(i + 1));
      push(root, e, 'aria-label', norm(a.slice(0, i)), value, norm(e.textContent).includes(value) ? 'text+aria' : 'aria');
    }
    // label + value rows: an element with exactly two non-empty element children
    for (const e of r.querySelectorAll('div, li, tr, p, span')) {
      const kids = Array.from(e.children).filter((k) => norm(k.textContent));
      if (kids.length !== 2 || e.children.length !== 2 || norm(e.textContent).length > 200) continue;
      const a = norm(kids[0].textContent);
      if (a.length > 40 || kids[0].children.length > 2) continue;
      push(root, kids[1], 'row', a, norm(kids[1].textContent), 'text');
    }
    // headings followed by text
    for (const h of r.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')) {
      const next = h.nextElementSibling;
      if (next && norm(next.textContent) && norm(next.textContent).length < 200) {
        push(root, next, 'heading', norm(h.textContent), norm(next.textContent), 'text');
      }
    }
    // links
    for (const a of r.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      const lab = norm(a.getAttribute('aria-label') || a.getAttribute('title') || '');
      if (/^mailto:|^tel:/i.test(href)) {
        push(root, a, 'link', lab || norm(a.textContent).slice(0, 40), '', norm(a.textContent) ? 'href+text' : 'href', href);
      } else if (/^https:/i.test(href)) {
        let host = '';
        try { host = new URL(href).host + new URL(href).pathname; } catch { /* ignore */ }
        if (HOSTS.test(host)) push(root, a, 'link', lab, href, 'href', href);
      }
    }
    // action buttons (aria-label only)
    for (const b of r.querySelectorAll('button[aria-label], [role="button"][aria-label]')) {
      const a = b.getAttribute('aria-label') || '';
      if (ACTION.test(a) && a.length < 80) push(root, b, 'button', a, EMAIL.test(a) || PHONE.test(a) ? a : '', 'aria');
    }
    // title attributes that hold a value
    for (const e of r.querySelectorAll('[title]')) {
      const t = e.getAttribute('title') || '';
      if (EMAIL.test(t) || PHONE.test(t)) push(root, e, 'title', '', t, 'title');
    }
    // visible or hidden text leaves that are an email or a phone, labelled by the previous short leaf
    const walker = document.createTreeWalker(r, NodeFilter.SHOW_TEXT);
    let prev = '';
    let n;
    while ((n = walker.nextNode())) {
      const t = norm(n.textContent);
      if (!t || !n.parentElement) continue;
      if (t.length < 160 && (EMAIL.test(t) || PHONE.test(t))) {
        push(root, n.parentElement, 'leaf', prev.length <= 40 ? prev : '', t, 'text');
      }
      prev = t;
    }
  }
  return { entries, tids: [...tids], title, scope: roots.map((x) => x.where).join('+'), dialogOpen: Boolean(dialog) };
};

// ---------------------------------------------------------------- page helpers
const focusRaw = () =>
  withTimeout(page.evaluate(FOCUS_IN_PAGE, { sectionFocus: L.sectionFocus }), 3000, 'focus').catch(() => null);
async function focusRead() {
  const raw = await focusRaw();
  if (raw) addNames([raw]);
  return { raw, hash: hash(raw) };
}
async function pollFocusChange(base, ms = 4000) {
  const t0 = Date.now();
  let f = await focusRead();
  while (f.hash === base && Date.now() - t0 < ms) {
    await sleep(250);
    f = await focusRead();
  }
  return { changed: f.hash !== base, ...f };
}
const orgTab = () => page.locator('[role="tab"]').filter({ hasText: ORG_RX, visible: true }).first();
const orgTabVisible = () => orgTab().isVisible().catch(() => false);

/** Click the Organization tab and wait until the focus section shows; returns {raw, hash}. */
async function toOrgTab() {
  if (await orgTabVisible()) await orgTab().click({ timeout: 4000 }).catch(() => {});
  const t0 = Date.now();
  let f = await focusRead();
  while (f.hash === 'none' && Date.now() - t0 < 8000) {
    await sleep(300);
    f = await focusRead();
  }
  return f;
}

// ---------------------------------------------------------------- open the seed's card
async function openSeedCard() {
  const origin = 'https://teams.microsoft.com';
  await page.goto(`${origin}/_#/l/chat/0/0?users=${seed}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const list = [...new Set([...cfg.loginSignals, '[data-tid*="app-bar" i]'])];
  const t0 = Date.now();
  let ready = false;
  while (Date.now() - t0 < 45_000 && left() > 5000 && !ready) {
    const c = await withTimeout(page.evaluate(CANDIDATES_IN_PAGE, { selectors: list, loginForm: cfg.loginFormSignals }), 4000, 'ready').catch(() => null);
    if (c && c.matched.some((m) => m.visible) && !c.loginFormVisible && !/login\./i.test(c.host)) {
      ready = true;
      break;
    }
    if (!c?.matched.length) {
      for (const sel of cfg.webAppTriggers ?? []) {
        if (await page.locator(sel).first().isVisible().catch(() => false)) await page.locator(sel).first().click({ timeout: 3000 }).catch(() => {});
      }
    }
    await sleep(1000);
  }
  if (!ready) throw new Error('Teams never became ready (sign in on the visible window, then rerun)');
  await sleep(4000);
  const t1 = Date.now();
  while (Date.now() - t1 < 30_000) {
    for (const sel of cfg.profileCardTriggers) {
      const target = page.locator(sel).first();
      if (!(await target.isVisible().catch(() => false))) continue;
      await target.click({ timeout: 4000 }).catch(() => {});
      if (await orgTab().waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false)) return;
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(200);
    }
    for (const sel of cfg.profileCardHovers ?? []) {
      const target = page.locator(sel).first();
      if (!(await target.isVisible().catch(() => false))) continue;
      await target.hover({ timeout: 4000 }).catch(() => {});
      if (await orgTab().waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false)) return;
    }
    await sleep(1000);
  }
  throw new Error('no profile card trigger opened the card');
}

// ---------------------------------------------------------------- navigation between people
const tagLi = (kind, skip = []) =>
  withTimeout(
    page.evaluate(TAG_LI_IN_PAGE, {
      kind,
      rx: joinRx(kind === 'manager' ? L.sectionManagers : L.sectionDirectReports),
      focusRx: joinRx(L.sectionFocus),
      skip,
    }),
    4000,
    'tag li',
  );

/** Trusted switch: tries the button, the avatar, then the item itself; verified by the focus hash. */
async function switchTo(kind, base, skip = []) {
  const targets = ['button[aria-label]', '[role="img"]', null];
  for (const sub of targets) {
    if (left() < 15_000) break;
    const tag = await tagLi(kind, skip).catch(() => ({ found: false }));
    if (!tag.found) return { ok: false, reason: `no ${kind} item on screen` };
    if (tag.imgLabels?.[0]) addNames([tag.imgLabels[0]]);
    const li = page.locator('[data-fd-li="1"]').first();
    const target = sub ? li.locator(sub).first() : li;
    if (sub && !(await target.count().catch(() => 0))) continue;
    try {
      await target.click({ timeout: 3000 });
    } catch {
      continue;
    }
    let res = await pollFocusChange(base, 4000);
    if (res.changed && res.hash === 'none' && (await orgTabVisible())) {
      res = await toOrgTab().then((f) => ({ ...f, changed: f.hash !== base && f.hash !== 'none' }));
    }
    if (res.changed && res.hash !== 'none') return { ok: true, raw: res.raw, hash: res.hash, via: sub ?? 'item' };
    await page.keyboard.press('Escape').catch(() => {});
  }
  return { ok: false, reason: 'no input method switched the focus' };
}

// ---------------------------------------------------------------- one person, every tab
const EXP_INCLUDE = 'show more|more|exibir mais|afficher plus|ver más|contact|details';
const EXP_EXCLUDE = 'close|fechar|fermer|cerrar|back|voltar|retour|volver|chat|call|ligar|appeler|llamar|more options|mais op|plus d.option|más opci|copy|copiar|copier|share|compartilhar|remove|delete|excluir';

async function capturePerson(id, role, focus) {
  const person = { id, role, focusHash: focus.hash, tabs: [], notes: [] };
  fields.people.push(person);
  const dialogTabs = page.locator('dialog [role="tab"], [role="dialog"] [role="tab"]').filter({ visible: true });
  const useDialog = (await dialogTabs.count().catch(() => 0)) > 0;
  const tabs = useDialog ? dialogTabs : page.locator('[role="tab"]').filter({ visible: true });
  const total = await tabs.count().catch(() => 0);
  say(`${id}: ${total} tabs (${useDialog ? 'in dialog' : 'no dialog, pane'})`);
  const titleRaw = { value: null };
  for (let i = 0; i < total && left() > 20_000; i++) {
    const tab = tabs.nth(i);
    const rec = { tab: '', selected: false, expanders: 0, scope: '', entries: [], tids: [], card: { email: 0, phone: 0 }, actions: { email: 0, phone: 0 }, reader: null, diff: [] };
    person.tabs.push(rec);
    try {
      const text = undouble((await tab.textContent({ timeout: 2000 }).catch(() => '')) ?? '');
      rec.tab = fieldLabel(text, nameList()) || `tab#${i + 1}`;
      await tab.click({ timeout: 4000 });
      const handle = await tab.elementHandle({ timeout: 2000 }).catch(() => null);
      if (handle) {
        rec.selected = await page
          .waitForFunction((el) => el.getAttribute('aria-selected') === 'true', handle, { timeout: 3000 })
          .then(() => true)
          .catch(() => false);
        await handle.dispose().catch(() => {});
      }
      await sleep(500);
      // expanders: trusted clicks, two rounds
      for (let round = 0; round < 2; round++) {
        const n = await page.evaluate(TAG_EXPANDERS_IN_PAGE, { include: EXP_INCLUDE, exclude: EXP_EXCLUDE }).catch(() => 0);
        if (!n) break;
        for (let k = 0; k < n; k++) {
          const b = page.locator(`[data-fd-exp="${k}"]`).first();
          if (await b.click({ timeout: 2000 }).then(() => true).catch(() => false)) rec.expanders += 1;
          await sleep(300);
        }
      }
      const cap = await withTimeout(page.evaluate(CAPTURE_IN_PAGE, { tidRx: 'contact|email|phone|location|office|department|title|company|manager' }), 8000, 'capture');
      rec.scope = cap.scope;
      if (cap.title && !titleRaw.value) {
        titleRaw.value = cap.title;
        addNames([cap.title]);
      }
      const p = processEntries(cap.entries, nameList());
      for (const w of p.learnedNames) names.add(w);
      const again = processEntries(cap.entries, nameList()); // second pass with the newly learned names
      rec.entries = again.entries;
      rec.card = again.distinct;
      rec.actions = again.actions;
      rec.tids = [...new Set(cap.tids.map((t) => maskIds(t)))];
      // the extension's own reader, same args as crawlDom.collectDetails
      const d = await withTimeout(
        page.evaluate(readPersonDetails, { expectedName: titleRaw.value, labels: READER_LABELS }),
        8000,
        'reader',
      ).catch(() => null);
      if (d) {
        rec.reader = {
          emails: d.emails.length,
          phones: d.phones.length,
          scope: d.scope,
          lines: d.lines.length,
          fields: Object.entries(d.fields ?? {}).map(([label, value]) => ({ label: fieldLabel(label, nameList()), type: classifyValue(value, nameList()) })),
        };
        for (const v of Object.values(d.fields ?? {})) addNames(classifyValue(v, nameList()) === 'name-like' ? [v] : []);
      }
      rec.diff = diffTab(rec);
      if (!(await page.locator('dialog[open], [role="dialog"]').first().isVisible().catch(() => false)) && useDialog) {
        person.notes.push(`card closed after tab ${rec.tab}; later tabs skipped`);
        break;
      }
    } catch (e) {
      rec.error = errMsg(e);
    }
  }
  // back to the Organization tab and verify the focus is still this person
  const back = await toOrgTab();
  person.focusStable = back.hash === focus.hash;
  if (!person.focusStable) person.notes.push('focus changed while reading tabs');
  return back;
}

// ---------------------------------------------------------------- main
const seen = [];
async function main() {
  let cur = null;
  await step('open-card', async () => {
    await openSeedCard();
    cur = await toOrgTab();
    if (cur.hash === 'none') throw new Error('Organization tab opened but no focus section was read');
    seen.push(cur.raw);
  }, 130_000);
  if (!cur || cur.hash === 'none') return;

  await step('P1-seed', async () => {
    cur = await capturePerson('P1', 'seed', cur);
    if (cur.hash === 'none') cur = await toOrgTab();
  }, 80_000);

  let p2 = null;
  await step('P2-manager', async () => {
    const sw = await switchTo('manager', cur.hash);
    if (!sw.ok) throw new Error(sw.reason);
    fields.notes.push(`P2 reached via ${sw.via}`);
    seen.push(sw.raw);
    p2 = sw;
    cur = await capturePerson('P2', 'nearest manager', sw);
  }, 80_000);
  if (!p2) return;

  let p3 = null;
  await step('P3-direct-report', async () => {
    if (cur.hash === 'none') cur = await toOrgTab();
    const sw = await switchTo('report', cur.hash, seen);
    if (!sw.ok) throw new Error(sw.reason);
    fields.notes.push(`P3 reached via ${sw.via}`);
    seen.push(sw.raw);
    p3 = sw;
    cur = await capturePerson('P3', 'direct report of P2', sw);
  }, 80_000);
  if (!p3) return;

  await step('P4-top-manager', async () => {
    if (cur.hash === 'none') cur = await toOrgTab();
    let top = null;
    let hops = 0;
    let base = cur.hash;
    while (hops < 8 && left() > 40_000) {
      const sw = await switchTo('manager', base);
      if (!sw.ok) break;
      hops += 1;
      top = sw;
      base = sw.hash;
    }
    fields.notes.push(`top manager search: ${hops} hops up from P3`);
    if (!top) throw new Error('P3 has no manager section to climb');
    if (top.hash === p2.hash) {
      fields.notes.push('top manager is P2 (already captured); P4 skipped');
      return;
    }
    await capturePerson('P4', 'top manager', top);
  }, 100_000);
}

try {
  await main();
} catch (e) {
  fields.notes.push(`main: ${errMsg(e)}`);
}
await finalize(0);
