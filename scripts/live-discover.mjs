/**
 * LIVE DISCOVERY against the real Teams web app. Run by a person with a visible
 * browser (it needs the network); nothing here types a password.
 *
 *   node scripts/live-discover.mjs <seed-email>
 *
 * Launches Playwright's bundled Chromium WITHOUT the extension on the persistent
 * profile .session/live-profile (already signed in), then runs tagged steps:
 *   ready  which candidate selectors say "Teams is ready"
 *   a      deep link to the seed's chat
 *   b      which profile-card trigger opens the card (verified by the Organization tab)
 *   c      Organization tab + REDACTED structural snapshot of the panel
 *   d      manager navigation experiments (7 input methods), each verified by the focus hash
 *   e      the same battery on a direct report (or a peer) entry
 *   f      search fallback
 * and writes report.json, responses.json, panel.json and SUMMARY.md to
 * .session/discovery/<timestamp>/ (git-ignored).
 *
 * PRIVACY: every response is reduced to keys and value TYPES in memory, names are
 * compared by hash, and a final scrub plus an assertion refuse to write any output
 * that still holds an email, a GUID or a name read from the panel.
 * The whole run is bounded by a watchdog (finalises and exits before 6 minutes).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  hash, maskUrl, maskIds, redactLabel, ariaPattern, nameWordsOf, undouble, shapeOf, inspectBody,
  scrubDeep, scrubString, assertClean,
} from './lib/redact.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const { chromium } = await import('playwright');
const { chromiumPath } = await import('../e2e/helpers.js');

const seed = process.argv[2];
if (!seed?.includes('@')) {
  console.error('usage: node scripts/live-discover.mjs <seed-email>');
  process.exit(2);
}

const START = Date.now();
const HARD_MS = 345_000; // watchdog: finalise and exit before the 6 minute mark
const left = () => START + HARD_MS - Date.now();
const say = (m) => console.log(`[discover ${new Date().toTimeString().slice(0, 8)}] ${m}`);
const cfg = JSON.parse(readFileSync(resolve(ROOT, 'extension/config/selectors.json'), 'utf8'));
const L = cfg.labels;
const ORG_RX = /organi[sz]a/i;
const BACK_RX = /back|voltar|revenir|volver/i;
const VIEW_RX = /view profile|exibir perfil|afficher le profil|ver perfil|profile/i;
const joinRx = (list) => list.map((x) => `(?:${x})`).join('|');

// ---------------------------------------------------------------- state
const names = new Set([seed, seed.split('@')[0], ...seed.split('@')[0].split(/[._-]+/)].filter((x) => x.length >= 3));
const addNames = (labels) => {
  for (const l of labels) if (l && l.length >= 3) names.add(l);
  for (const w of nameWordsOf(labels)) names.add(w);
};
const nameList = () => [...names];

const report = {
  meta: { startedAt: new Date(START).toISOString(), seedHash: hash(seed), node: process.version },
  steps: [],
  ready: null,
  deepLink: null,
  card: null,
  panelSummary: null,
  managerNav: null,
  descent: null,
  search: null,
  popupsOpened: 0,
};
let panelSnapshot = null;
const responses = [];
let currentStep = 'init';
let finalized = false;
const pending = [];
let mgrName = null;

// ---------------------------------------------------------------- helpers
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function step(tag, fn, maxMs) {
  currentStep = tag;
  const rec = { tag, ok: false, ms: 0 };
  const t0 = Date.now();
  if (left() < 4000) {
    rec.error = 'skipped: time budget exhausted';
  } else {
    try {
      await withTimeout(fn(), Math.min(maxMs, left()), `step ${tag}`);
      rec.ok = true;
    } catch (e) {
      rec.error = errMsg(e);
    }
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
context.on('page', (p) => {
  if (p !== page) report.popupsOpened += 1;
});

// ---------------------------------------------------------------- response capture
const JSONISH = /json|text\/plain|x-ndjson/i;
context.on('response', (resp) => {
  if (finalized || responses.length >= 3000) return;
  const stepTag = currentStep;
  pending.push(
    (async () => {
      const headers = resp.headers();
      const ct = headers['content-type'] ?? '';
      if (!JSONISH.test(ct)) return;
      const status = resp.status();
      if (status === 204 || (status >= 300 && status < 400)) return;
      const entry = {
        step: stepTag,
        method: resp.request().method(),
        url: maskUrl(resp.url()),
        status,
        contentType: ct.split(';')[0],
      };
      let buf;
      try {
        buf = await withTimeout(resp.body(), 5000, 'body');
      } catch {
        entry.body = 'unavailable';
        responses.push(entry);
        return;
      }
      entry.bytes = buf.length;
      if (buf.length > 4 * 1024 * 1024) {
        entry.body = 'over 4 MiB, skipped';
        responses.push(entry);
        return;
      }
      let parsed;
      const text = buf.toString('utf8');
      try {
        parsed = JSON.parse(text);
      } catch {
        if (/ndjson/i.test(ct)) {
          try {
            parsed = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
          } catch {
            /* fall through */
          }
        }
      }
      if (parsed === undefined) {
        entry.body = 'not json';
        responses.push(entry);
        return;
      }
      let shape = shapeOf(parsed, 6);
      if (JSON.stringify(shape).length > 20_000) shape = shapeOf(parsed, 3);
      const c = inspectBody(parsed);
      Object.assign(entry, { shape, emails: c.emails, persons: c.persons, hierarchyPaths: c.hierarchyPaths });
      responses.push(entry);
    })().catch(() => {}),
  );
});

// ---------------------------------------------------------------- in-page functions (serialised)
// Verbatim FOCUS_IN_PAGE logic of extension/core/crawlDom.js.
const FOCUS_IN_PAGE = (arg) => {
  const Lb = (arg && arg.labels) || arg || {};
  const list = Array.isArray(Lb.sectionFocus) ? Lb.sectionFocus.filter((x) => typeof x === 'string' && x) : [];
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
      /* invalid selector in this engine */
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

const TAG_LI_IN_PAGE = ({ kind, rx, focusRx }) => {
  document.querySelectorAll('[data-toc-probe]').forEach((e) => e.removeAttribute('data-toc-probe'));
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
    const li = kind === 'manager' ? lis[lis.length - 1] : lis[0];
    li.setAttribute('data-toc-probe', 'li');
    return {
      found: true,
      count: lis.length,
      imgLabels: Array.from(li.querySelectorAll('[role="img"][aria-label]')).map((e) => e.getAttribute('aria-label')),
    };
  }
  return { found: false, count: 0, imgLabels: [] };
};

const TAG_VIEW_IN_PAGE = ({ rx }) => {
  const li = document.querySelector('[data-toc-probe="li"]');
  document.querySelectorAll('[data-toc-probe="view"]').forEach((e) => e.removeAttribute('data-toc-probe'));
  if (!li) return false;
  const re = new RegExp(rx, 'i');
  const el = Array.from(li.querySelectorAll('[aria-label]')).find((e) => re.test(e.getAttribute('aria-label') || ''));
  if (!el) return false;
  el.setAttribute('data-toc-probe', 'view');
  return true;
};

const SNAPSHOT_IN_PAGE = () => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const describe = (el) => ({
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute('role'),
    tid: el.getAttribute('data-tid'),
    aria: el.getAttribute('aria-label'),
    tabindex: el.getAttribute('tabindex'),
    pointer: getComputedStyle(el).cursor === 'pointer',
    onclick: typeof el.onclick === 'function' || el.hasAttribute('onclick'),
    roleBtnAncestor: Boolean(el.closest('[role="button"],button,a[href]')),
  });
  const tree = (el, d) => {
    const n = describe(el);
    const kids = Array.from(el.children);
    if (d < 3) n.children = kids.slice(0, 12).map((c) => tree(c, d + 1));
    else n.childCount = kids.length;
    return n;
  };
  const sections = Array.from(document.querySelectorAll('section[aria-label]')).filter(vis).map((s) => ({
    label: s.getAttribute('aria-label'),
    imgLabels: Array.from(s.querySelectorAll('[role="img"][aria-label]')).map((e) => e.getAttribute('aria-label')),
    items: Array.from(s.querySelectorAll('li')).filter(vis).slice(0, 25).map((li) => {
      const all = Array.from(li.querySelectorAll('*'));
      return {
        tree: tree(li, 0),
        hasButton: Boolean(li.querySelector('button,[role="button"]')),
        pointerElements: all.filter((e) => getComputedStyle(e).cursor === 'pointer').length,
        clickHandlerElements: all.filter(
          (e) => typeof e.onclick === 'function' || e.hasAttribute('onclick') || e.matches('[role="button"],button,a[href]'),
        ).length,
      };
    }),
  }));
  return {
    sections,
    dialogOpen: Boolean(document.querySelector('dialog[open]')),
    tabs: Array.from(document.querySelectorAll('[role="tab"]')).filter(vis).map((t) => t.textContent || ''),
  };
};

const OPTIONS_IN_PAGE = ({ words }) => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const sels = ['[role="option"]', '[role="listbox"] li', '[data-tid*="suggest" i]', '[data-tid*="search-result" i]'];
  const out = {};
  let tagged = false;
  document.querySelectorAll('[data-toc-probe="opt"]').forEach((e) => e.removeAttribute('data-toc-probe'));
  for (const sel of sels) {
    let els = [];
    try {
      els = Array.from(document.querySelectorAll(sel)).filter(vis);
    } catch {
      /* ignore */
    }
    const people = els.filter((e) => {
      const txt = ((e.textContent || '') + ' ' + (e.getAttribute('aria-label') || '')).toLowerCase();
      return words.some((w) => txt.includes(w.toLowerCase()));
    });
    out[sel] = { visible: els.length, matchingName: people.length };
    if (!tagged && people.length) {
      people[0].setAttribute('data-toc-probe', 'opt');
      tagged = true;
    }
  }
  return { bySelector: out, tagged };
};

// ---------------------------------------------------------------- page helpers
const focusRead = async () => {
  const raw = await withTimeout(
    page.evaluate(FOCUS_IN_PAGE, { sectionFocus: L.sectionFocus }),
    3000,
    'focus',
  ).catch(() => null);
  if (raw) addNames([raw]);
  return hash(raw);
};

async function pollFocusChange(base, ms = 4000) {
  const t0 = Date.now();
  let h = await focusRead();
  while (h === base && Date.now() - t0 < ms) {
    await sleep(250);
    h = await focusRead();
  }
  return { changed: h !== base, hash: h, ms: Date.now() - t0 };
}

const tabsNow = async () => {
  const raw = await withTimeout(
    page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="tab"]'))
        .filter((t) => {
          const r = t.getBoundingClientRect();
          return r.width > 2 && r.height > 2;
        })
        .map((t) => t.textContent || ''),
    ),
    3000,
    'tabs',
  ).catch(() => []);
  return raw.map((t) => redactLabel(undouble(t), nameList()));
};

const orgTab = () => page.locator('[role="tab"]').filter({ hasText: ORG_RX, visible: true }).first();
const orgTabVisible = () => orgTab().isVisible().catch(() => false);

// ---------------------------------------------------------------- readiness
async function candidatesNow(list) {
  return withTimeout(
    page.evaluate(CANDIDATES_IN_PAGE, { selectors: list, loginForm: cfg.loginFormSignals }),
    4000,
    'candidates',
  ).catch(() => null);
}

const READY_LIST = [
  ...new Set([
    ...cfg.loginSignals,
    '[data-tid*="app-bar" i]',
    'nav[aria-label]',
    '[role="navigation"]',
    '[data-tid="app-layout-area--main"]',
    'button[aria-label*="Chat" i]',
    '#app-mount',
  ]),
];

async function waitReady(maxMs) {
  const t0 = Date.now();
  const firstSeenMs = {};
  const webApp = [];
  let readyAt = null;
  let last = null;
  while (Date.now() - t0 < maxMs && left() > 5000) {
    last = await candidatesNow(READY_LIST);
    if (last) {
      for (const m of last.matched) if (!(m.sel in firstSeenMs)) firstSeenMs[m.sel] = Date.now() - t0;
      const loginHost = /login\.(microsoftonline|live|microsoft)\./i.test(last.host);
      const positive = last.matched.some((m) => m.visible);
      if (positive && !last.loginFormVisible && !loginHost && readyAt === null) readyAt = Date.now() - t0;
    }
    if (readyAt !== null && Date.now() - t0 - readyAt >= 5000) break; // settle window
    if (readyAt === null) {
      for (const sel of cfg.webAppTriggers ?? []) {
        if (webApp.includes(sel)) continue;
        if (await page.locator(sel).first().isVisible().catch(() => false)) {
          webApp.push(sel);
          await page.locator(sel).first().click({ timeout: 3000 }).catch(() => {});
        }
      }
    }
    await sleep(1000);
  }
  return {
    ready: readyAt !== null,
    readyAfterMs: readyAt,
    matchedAtEnd: (last?.matched ?? []).map((m) => ({ selector: m.sel, visible: m.visible })),
    firstSeenMs,
    loginFormVisibleAtEnd: last?.loginFormVisible ?? null,
    webAppTriggersClicked: webApp,
    candidatesTried: READY_LIST,
    loginSignalsFromConfigMatched: cfg.loginSignals.filter((s) => s in firstSeenMs),
  };
}

// ---------------------------------------------------------------- stages a, b, c
let origin = 'https://teams.microsoft.com';

async function stageA() {
  const rec = { originHost: new URL(origin).host };
  const link = `${origin}/_#/l/chat/0/0?users=${seed}`;
  await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const r = await waitReady(45_000);
  rec.readyAfterMs = r.readyAfterMs;
  const t0 = Date.now();
  rec.visibleTriggers = [];
  while (Date.now() - t0 < 30_000 && left() > 5000) {
    rec.visibleTriggers = [];
    for (const sel of cfg.profileCardTriggers) {
      if (await page.locator(sel).first().isVisible().catch(() => false)) rec.visibleTriggers.push(sel);
    }
    if (rec.visibleTriggers.length) break;
    await sleep(1000);
  }
  rec.pathAfterLoad = maskUrl(page.url());
  rec.focusHash = await focusRead();
  rec.tabsAfterLoad = await tabsNow();
  return rec;
}

async function stageB() {
  const rec = { attempts: [], winner: null };
  const waitTab = (ms) =>
    orgTab().waitFor({ state: 'visible', timeout: ms }).then(() => true).catch(() => false);
  const attempt = async (action, selector, ms, run) => {
    const a = { action, selector, visible: false, opened: false };
    rec.attempts.push(a);
    try {
      const target = page.locator(selector).first();
      a.visible = await target.isVisible().catch(() => false);
      if (!a.visible) return false;
      await run(target);
      a.opened = await waitTab(ms);
      if (!a.opened) {
        a.tabsAfter = await tabsNow();
        await page.keyboard.press('Escape').catch(() => {});
        await sleep(200);
      }
    } catch (e) {
      a.error = errMsg(e);
    }
    if (a.opened) rec.winner = { action, selector };
    return a.opened;
  };
  const budgetEnd = Date.now() + 70_000;
  for (const sel of cfg.profileCardTriggers) {
    if (Date.now() > budgetEnd) break;
    if (await attempt('click', sel, 6000, (t) => t.click({ timeout: 4000 }))) return rec;
  }
  for (const sel of cfg.profileCardHovers ?? []) {
    if (Date.now() > budgetEnd) break;
    if (await attempt('hover', sel, 6000, (t) => t.hover({ timeout: 4000 }))) return rec;
  }
  for (const trig of cfg.profileMenuTriggers ?? []) {
    if (Date.now() > budgetEnd) break;
    const ok = await attempt('menu', trig, 6000, async (t) => {
      await t.click({ timeout: 4000 });
      const item = page.locator('[role="menuitem"]').filter({ hasText: new RegExp(joinRx(L.menuProfile), 'i') }).first();
      await item.click({ timeout: 4000 });
    });
    if (ok) return rec;
  }
  return rec;
}

async function stageC({ snapshot }) {
  await orgTab().click({ timeout: 5000 });
  const t0 = Date.now();
  let h = 'none';
  while (h === 'none' && Date.now() - t0 < 10_000) {
    h = await focusRead();
    if (h === 'none') await sleep(300);
  }
  if (!snapshot) return { focusHash: h };
  const raw = await withTimeout(page.evaluate(SNAPSHOT_IN_PAGE), 8000, 'snapshot');
  // Names first, so the redaction below knows every word.
  addNames(raw.sections.flatMap((s) => s.imgLabels));
  const nm = nameList();
  const words = nameWordsOf(raw.sections.flatMap((s) => s.imgLabels));
  const redactNode = (n) => ({
    tag: n.tag,
    role: n.role,
    tid: n.tid ? maskIds(n.tid) : null,
    ariaPattern: n.aria ? ariaPattern(n.aria, words.concat(nm)) : null,
    tabindex: n.tabindex,
    cursorPointer: n.pointer,
    clickHandler: n.onclick,
    roleButtonAncestor: n.roleBtnAncestor,
    ...(n.children ? { children: n.children.map(redactNode) } : { childCount: n.childCount }),
  });
  panelSnapshot = {
    dialogOpen: raw.dialogOpen,
    tabs: raw.tabs.map((t) => redactLabel(undouble(t), nm)),
    sections: raw.sections.map((s) => ({
      label: redactLabel(s.label, nm),
      peopleImages: s.imgLabels.length,
      items: s.items.map((it) => ({
        hasButton: it.hasButton,
        pointerElements: it.pointerElements,
        clickHandlerElements: it.clickHandlerElements,
        tree: redactNode(it.tree),
      })),
    })),
  };
  report.panelSummary = {
    sections: panelSnapshot.sections.map((s) => ({ label: s.label, items: s.items.length })),
  };
  return { focusHash: h };
}

let seedHash = 'none';
async function rerunAtoC() {
  const a = await stageA();
  const b = await stageB();
  if (!b.winner) return 'no card';
  const c = await stageC({ snapshot: false });
  seedHash = seedHash === 'none' ? c.focusHash : seedHash;
  return c.focusHash === seedHash ? 'redo-abc' : 'redo-abc-but-other-focus';
}

// ---------------------------------------------------------------- reset
async function resetTo(target, { full }) {
  if ((await focusRead()) === target) return 'already';
  const scoped = page.locator('dialog, [role="dialog"]').getByRole('button', { name: BACK_RX }).first();
  const global = page.getByRole('button', { name: BACK_RX }).first();
  for (const [label, btn] of [['back-in-dialog', scoped], ['back-global', global]]) {
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ timeout: 3000 }).catch(() => {});
      const t0 = Date.now();
      while (Date.now() - t0 < 4000) {
        if ((await focusRead()) === target) return label;
        await sleep(250);
      }
    }
  }
  if (full && left() > 40_000) return rerunWithin();
  return 'failed';
}
const rerunWithin = () => withTimeout(rerunAtoC(), 40_000, 'reset a-c').catch((e) => `failed: ${errMsg(e)}`);

// ---------------------------------------------------------------- navigation battery
const liLoc = () => page.locator('[data-toc-probe="li"]').first();
const tagLi = (kind) =>
  withTimeout(
    page.evaluate(TAG_LI_IN_PAGE, {
      kind,
      rx: joinRx(
        kind === 'manager' ? L.sectionManagers : kind === 'directReports' ? L.sectionDirectReports : L.sectionPeers,
      ),
      focusRx: joinRx(L.sectionFocus),
    }),
    4000,
    'tag li',
  );

const METHODS = [
  { id: '1-click-button', run: () => liLoc().locator('button[aria-label]').first().click({ timeout: 3000 }) },
  { id: '2-click-avatar', run: () => liLoc().locator('[role="img"]').first().click({ timeout: 3000 }) },
  {
    id: '3-hover-800-click',
    run: async () => {
      const btn = liLoc().locator('button[aria-label]').first();
      const t = (await btn.count()) ? btn : liLoc();
      await t.hover({ timeout: 3000 });
      await sleep(800);
      await t.click({ timeout: 3000 });
    },
  },
  {
    id: '4-focus-enter',
    run: async () => {
      const btn = liLoc().locator('button[aria-label]').first();
      const t = (await btn.count()) ? btn : liLoc();
      await t.focus({ timeout: 3000 });
      await page.keyboard.press('Enter');
    },
  },
  { id: '5-dblclick', run: () => liLoc().dblclick({ timeout: 3000 }) },
  {
    id: '6-view-profile-element',
    run: async () => {
      const ok = await page.evaluate(TAG_VIEW_IN_PAGE, { rx: VIEW_RX.source });
      if (!ok) throw new Error('no element with a view-profile aria-label in the item');
      await page.locator('[data-toc-probe="view"]').first().click({ timeout: 3000 });
    },
  },
  {
    id: '7-more-options-menu',
    run: async (rec) => {
      const more = liLoc()
        .locator(
          'button[aria-label*="more" i],button[aria-label*="mais" i],button[aria-label*="plus" i],button[aria-label*="más" i],button[aria-label*="option" i],button[aria-label*="opç" i]',
        )
        .first();
      if (!(await more.count())) throw new Error('no more-options button in the item');
      await more.click({ timeout: 3000 });
      await sleep(700);
      const items = await page
        .evaluate(() =>
          Array.from(document.querySelectorAll('[role="menuitem"],[role="menu"] button'))
            .filter((e) => {
              const r = e.getBoundingClientRect();
              return r.width > 2 && r.height > 2;
            })
            .map((e) => e.getAttribute('aria-label') || e.textContent || ''),
        )
        .catch(() => []);
      rec.menuItems = items.map((t) => redactLabel(undouble(t), nameList()));
      const view = page.locator('[role="menuitem"]').filter({ hasText: VIEW_RX }).first();
      if (await view.isVisible().catch(() => false)) {
        rec.menuHasViewProfile = true;
        await view.click({ timeout: 3000 });
      } else {
        rec.menuHasViewProfile = false;
      }
    },
  },
];

async function battery(kind, baseHash, { full, budgetMs }) {
  const results = [];
  const end = Date.now() + budgetMs;
  let mgrNameSeen = false;
  for (const m of METHODS) {
    const rec = { method: m.id };
    results.push(rec);
    if (Date.now() > end || left() < 15_000) {
      rec.skipped = 'time budget';
      continue;
    }
    try {
      const tag = await tagLi(kind);
      rec.itemsInSection = tag.count;
      if (!tag.found) {
        rec.error = 'target item not found on screen';
        const lost = await resetTo(baseHash, { full });
        rec.reset = lost;
        if (lost.startsWith('failed')) break;
        continue;
      }
      if (kind === 'manager' && !mgrNameSeen && tag.imgLabels[0]) {
        addNames(tag.imgLabels);
        mgrName = nameWordsOf([tag.imgLabels[0]]).join(' ') || tag.imgLabels[0];
        mgrNameSeen = true;
      }
      const urlBefore = maskUrl(page.url());
      const popupsBefore = report.popupsOpened;
      await m.run(rec);
      const res = await pollFocusChange(baseHash, 4000);
      rec.focusChanged = res.changed;
      rec.leftOrgTab = res.hash === 'none';
      rec.ok = res.changed && res.hash !== 'none';
      if (res.changed && res.hash === 'none' && (await orgTabVisible())) {
        await orgTab().click({ timeout: 3000 }).catch(() => {});
        const again = await pollFocusChange('none', 4000);
        rec.ok = again.changed && again.hash !== baseHash;
        rec.viaOrgTabReclick = rec.ok;
      }
      rec.urlChanged = maskUrl(page.url()) !== urlBefore;
      rec.newWindows = report.popupsOpened - popupsBefore;
      rec.panelStillOpen = (await focusRead()) !== 'none' || (await orgTabVisible());
      if (!rec.ok) rec.tabsAfter = await tabsNow();
      if (!rec.ok) await page.keyboard.press('Escape').catch(() => {});
      rec.reset = await resetTo(baseHash, { full });
      if (rec.reset.startsWith('failed')) {
        rec.note = 'could not return to the starting profile; battery stopped';
        break;
      }
    } catch (e) {
      rec.error = errMsg(e);
      await page.keyboard.press('Escape').catch(() => {});
      rec.reset = await resetTo(baseHash, { full }).catch(() => 'failed');
      if (String(rec.reset).startsWith('failed')) break;
    }
  }
  return results;
}

// ---------------------------------------------------------------- search
async function searchStep() {
  const rec = { skipped: null };
  report.search = rec;
  if (!mgrName) {
    rec.skipped = 'no manager name was read from the panel';
    return;
  }
  const words = nameWordsOf([mgrName]);
  const openBox = async () => {
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(300);
    for (const key of cfg.searchShortcuts ?? []) {
      await page.keyboard.press(key).catch(() => {});
      await sleep(1200);
      for (const sel of cfg.searchBoxTriggers) {
        if (await page.locator(sel).first().isVisible().catch(() => false)) return { via: `shortcut ${key}`, sel };
      }
    }
    for (const sel of cfg.searchBoxTriggers) {
      const box = page.locator(sel).first();
      if (await box.isVisible().catch(() => false)) {
        await box.click({ timeout: 3000 }).catch(() => {});
        return { via: 'click box', sel };
      }
    }
    return null;
  };
  const typeName = async (sel) => {
    await page.locator(sel).first().click({ timeout: 3000 }).catch(() => {});
    await page.keyboard.press('ControlOrMeta+A').catch(() => {});
    await page.keyboard.type(mgrName, { delay: 25 });
  };
  const observe = async () => {
    const urlBefore = rec._url;
    await sleep(3000);
    const header = await page
      .locator('[data-tid="chat-title"]')
      .first()
      .textContent({ timeout: 1500 })
      .catch(() => null);
    return {
      orgTabAppeared: await orgTabVisible(),
      urlChanged: maskUrl(page.url()) !== urlBefore,
      chatHeaderMatchesName: header ? words.some((w) => header.toLowerCase().includes(w.toLowerCase())) : false,
      tabs: await tabsNow(),
    };
  };

  const opened = await openBox();
  rec.boxOpened = Boolean(opened);
  if (!opened) return;
  rec.boxVia = opened.via;
  rec.boxSelector = opened.sel;
  await typeName(opened.sel);
  await sleep(3500);
  const opts = await page.evaluate(OPTIONS_IN_PAGE, { words });
  rec.suggestions = opts.bySelector;
  rec.peopleSuggestionAppeared = Object.values(opts.bySelector).some((o) => o.matchingName > 0);

  rec._url = maskUrl(page.url());
  await page.keyboard.press('Enter');
  rec.enter = await observe();

  // second pass: click the suggestion instead of Enter
  const again = await openBox();
  if (again) {
    await typeName(again.sel);
    await sleep(3500);
    const o2 = await page.evaluate(OPTIONS_IN_PAGE, { words });
    rec.clickSuggestionTagged = o2.tagged;
    if (o2.tagged) {
      rec._url = maskUrl(page.url());
      await page.locator('[data-toc-probe="opt"]').first().click({ timeout: 3000 }).catch((e) => {
        rec.clickError = errMsg(e);
      });
      rec.clickSuggestion = await observe();
    }
  }
  delete rec._url;
}

// ---------------------------------------------------------------- finalize
function summarize(rep, resp) {
  const L2 = [];
  const ready = rep.ready;
  L2.push('# Teams discovery summary', '');
  L2.push(`Run: ${rep.meta.startedAt}, seed hash ${rep.meta.seedHash}, elapsed ${Math.round(rep.meta.elapsedMs / 1000)} s${rep.meta.watchdog ? ' (WATCHDOG cut it short)' : ''}`, '');
  L2.push('## Steps');
  for (const s of rep.steps) L2.push(`- ${s.tag}: ${s.ok ? 'ok' : `FAILED: ${s.error}`} (${s.ms} ms)`);
  L2.push('', '## Ready detection');
  if (ready) {
    L2.push(`- ready: ${ready.ready} after ${ready.readyAfterMs} ms (login form visible at end: ${ready.loginFormVisibleAtEnd})`);
    L2.push(`- matched at end: ${ready.matchedAtEnd.map((m) => `${m.selector}${m.visible ? '' : ' (hidden)'}`).join('; ') || 'none'}`);
    L2.push(`- config loginSignals that matched: ${ready.loginSignalsFromConfigMatched.join('; ') || 'NONE'}`);
    L2.push(`- first seen (ms): ${Object.entries(ready.firstSeenMs).map(([k, v]) => `${k}=${v}`).join('; ')}`);
  } else L2.push('- not recorded');
  L2.push('', '## Profile card');
  if (rep.card) {
    L2.push(`- opened by: ${rep.card.winner ? `${rep.card.winner.action} on ${rep.card.winner.selector}` : 'NOTHING'}`);
    L2.push(`- attempts: ${rep.card.attempts.map((a) => `${a.action} ${a.selector} (${a.visible ? 'visible' : 'absent'}${a.opened ? ', OPENED' : ''})`).join(' | ')}`);
  } else L2.push('- not recorded');
  L2.push('', '## Panel');
  L2.push(rep.panelSummary ? rep.panelSummary.sections.map((s) => `- ${s.label}: ${s.items} item(s)`).join('\n') : '- not recorded');
  const bat = (title, b) => {
    L2.push('', `## ${title}`);
    if (!b) return L2.push('- not run');
    L2.push(`- baseline: ${b.kind}`);
    for (const r of b.results ?? []) {
      L2.push(
        `- ${r.method}: ${r.ok ? 'WORKED' : r.skipped ? `skipped (${r.skipped})` : r.error ? `error: ${r.error}` : 'no focus change'}` +
          `${r.focusChanged !== undefined ? ` [changed=${r.focusChanged}, leftOrgTab=${r.leftOrgTab}, url=${r.urlChanged}, windows=${r.newWindows}]` : ''}` +
          `${r.menuItems ? ` menu=[${r.menuItems.join(' | ')}]` : ''}${r.reset ? ` reset=${r.reset}` : ''}`,
      );
    }
  };
  bat('Manager navigation (d)', rep.managerNav);
  bat('Descent / peer entry (e)', rep.descent);
  L2.push('', '## Search fallback (f)');
  const s = rep.search;
  if (!s) L2.push('- not run');
  else if (s.skipped) L2.push(`- skipped: ${s.skipped}`);
  else {
    L2.push(`- box opened: ${s.boxOpened} (${s.boxVia ?? '-'}; selector ${s.boxSelector ?? '-'})`);
    L2.push(`- people suggestion appeared: ${s.peopleSuggestionAppeared}; ${JSON.stringify(s.suggestions ?? {})}`);
    L2.push(`- Enter: ${JSON.stringify(s.enter ?? null)}`);
    L2.push(`- click suggestion: ${JSON.stringify(s.clickSuggestion ?? (s.clickSuggestionTagged === false ? 'no suggestion to click' : null))}`);
  }
  const score = (r) => (r.persons ?? 0) * 2 + (r.hierarchyPaths?.length ?? 0) * 10 + Math.min(r.emails ?? 0, 50) / 5;
  const top = resp.filter((r) => score(r) > 0).sort((a, b) => score(b) - score(a)).slice(0, 10);
  L2.push('', `## Top ${top.length} responses (of ${resp.length} captured)`);
  top.forEach((r, i) => {
    L2.push(
      `${i + 1}. [${r.step}] ${r.method} ${r.url} -> ${r.status}; persons=${r.persons}, emails=${r.emails}; hierarchy keys: ${r.hierarchyPaths.join(', ') || 'none'}`,
    );
  });
  return L2.join('\n');
}

function finalize(reason) {
  if (finalized) return 0;
  finalized = true;
  report.meta.elapsedMs = Date.now() - START;
  report.meta.watchdog = reason === 'watchdog';
  report.meta.responsesCaptured = responses.length;
  const nm = nameList();
  const snap = scrubDeep(report, nm);
  const resp = scrubDeep(responses, nm);
  const panel = scrubDeep(panelSnapshot ?? { note: 'no panel snapshot was taken' }, nm);
  let summary = summarize(snap, resp);
  summary = scrubString(summary, nm);
  const outs = { 'report.json': JSON.stringify(snap, null, 2), 'responses.json': JSON.stringify(resp, null, 2), 'panel.json': JSON.stringify(panel, null, 2), 'SUMMARY.md': summary };
  try {
    for (const [file, text] of Object.entries(outs)) assertClean(text, nm, file);
  } catch (e) {
    console.error(`REFUSING TO WRITE OUTPUT: ${e.message}`);
    return 3;
  }
  const dir = resolve(ROOT, '.session/discovery', new Date(START).toISOString().replace(/[:.]/g, '-'));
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
    say('waiting for Teams (up to 5 min). Sign in in the window if asked.');
    report.ready = await waitReady(300_000);
    origin = new URL(page.url()).origin;
    report.ready.originHost = new URL(origin).host;
    if (!report.ready.ready) throw new Error('no ready signal');
  }, 305_000);

  await step('a-deeplink', async () => {
    report.deepLink = await stageA();
  }, 90_000);

  await step('b-card', async () => {
    report.card = await stageB();
    if (!report.card.winner) throw new Error('no trigger opened the profile card');
  }, 85_000);

  await step('c-org-tab', async () => {
    const c = await stageC({ snapshot: true });
    seedHash = c.focusHash;
    report.panelSummary = { ...report.panelSummary, seedFocusHash: seedHash };
    if (seedHash === 'none') throw new Error('Organization tab clicked but no focus person found');
  }, 40_000);

  let firstWinner = null;
  await step('d-manager-nav', async () => {
    const results = await battery('manager', seedHash, { full: true, budgetMs: 100_000 });
    report.managerNav = { kind: 'manager (last item of the managers section)', results };
    firstWinner = METHODS.find((m) => results.find((r) => r.method === m.id && r.ok)) ?? null;
  }, 115_000);

  await step('e-descent', async () => {
    let kind = 'peers';
    let baseline = seedHash;
    let full = true;
    if (firstWinner) {
      // Land on the manager's profile with the first method that worked.
      const t = await tagLi('manager');
      if (t.found) {
        await firstWinner.run({});
        const ch = await pollFocusChange(seedHash, 4000);
        if (ch.changed && ch.hash !== 'none') {
          baseline = ch.hash;
          const dr = await tagLi('directReports');
          if (dr.found) {
            kind = 'directReports';
            full = false;
          } else {
            report.descent = { note: 'manager switch worked but no direct report visible; trying peers there', kind: 'peers' };
            kind = 'peers';
            full = false;
          }
        } else {
          await resetTo(seedHash, { full: true });
        }
      }
    }
    const results = await battery(kind, baseline, { full, budgetMs: 85_000 });
    report.descent = {
      ...(report.descent ?? {}),
      kind: `${kind} entry ${baseline === seedHash ? 'on the seed panel (no manager switch worked)' : "on the manager's panel (after a successful switch)"}`,
      results,
    };
  }, 100_000);

  await step('f-search', searchStep, 60_000);
} catch (e) {
  report.fatal = errMsg(e);
} finally {
  clearTimeout(watchdog);
  await withTimeout(Promise.allSettled(pending), 8000, 'drain').catch(() => {});
  exitCode = finalize('done');
  await withTimeout(context.close(), 8000, 'close').catch(() => {});
  process.exit(exitCode);
}
