/**
 * Org chart traversal by reading the rendered HTML.
 *
 * Replaces the network capture, which did not work: the Teams hierarchy does
 * not travel as parseable JSON, it only exists drawn on screen.
 *
 * The descent uses the interface itself. Each direct report has an "Exibir
 * perfil de X" button; clicking it swaps the card to that person, and the
 * header has a "Voltar ao perfil anterior". That is a stack, so the traversal
 * is depth-first, and we need nobody's e-mail except the seed's.
 *
 * Teams' stack is not ours, though: it gets lost on deep crawls. So each visit
 * also carries its own path from the seed, and when "back" fails the crawl
 * finds its way back to the node it was on instead of dropping the branch.
 */
import {
  downloadPhotos,
  readOrgPanel,
  scrollReportsPanel,
  tagReport,
  readPersonDetails,
  chooseEmail,
  explainEmails,
  isSamePerson,
  isSameFocus,
  sharesName,
  classifyLines,
  mapFields,
} from './scrape.js';
import {
  keyOf,
  toGraph,
  resolveIdentity,
  markNamesakes,
  reassignReport,
} from './identity.js';
import { saveGraph, upsertPerson, applyRelation } from './store.js';
import { makeLabels } from './labels.js';
import { pickClimbTarget, STARTUP_BACKOFF_MS } from './climb.js';

/*
 * The Teams UI words (tab names, section names, button texts) come from
 * config.labels, not from this file: they change with the language Teams runs in
 * and a company's selectors override has to be able to fix them. `L` below is
 * makeLabels(config.labels): resolved sources, Node-side RegExps and the JSON
 * argument for each in-page function. Callers that pass no `L` get the
 * Portuguese/English words the crawler always used.
 */
const LEGACY = makeLabels(undefined);

// How many times it is worth reopening an already visited name just to check
// whether it is the same person. Without a cap, a tenant full of "Silva, Joao"
// would double the crawl time.
const RECHECKS_PER_NAME = 3;
const RECHECKS_TOTAL = 40;

/**
 * CSS selector by exact aria-label.
 *
 * `getByLabel(...).first()` always opens the SAME person when two namesakes
 * share the label. With the raw selector we can ask for `.nth(i)` and reach the
 * second one.
 */
const ariaSelector = (label) =>
  `[aria-label="${label.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;

/**
 * Name of whoever is in focus on the card: our anchor to know the screen changed.
 *
 * Only a VISIBLE focus section counts. Teams can keep the previous profile's
 * view in the HTML, hidden, after switching: the first section in the document
 * was then that stale one, its name never changed, and every profile switch ran
 * to the 12s ceiling (8 of 8 in a real crawl) although the screen had changed.
 */
const FOCUS_IN_PAGE = (arg) => {
  const L = (arg && arg.labels) || arg || {};
  const list = Array.isArray(L.sectionFocus) ? L.sectionFocus.filter((x) => typeof x === 'string' && x) : [];
  const FOCUS = new RegExp(list.length ? list.map((x) => '(?:' + x + ')').join('|') : 'foco|focus', 'i');
  const section = Array.from(document.querySelectorAll('section[aria-label]')).find((s) => {
    const r = s.getBoundingClientRect();
    return r.width > 2 && r.height > 2 && FOCUS.test(s.getAttribute('aria-label') || '');
  });
  const marker = section && section.querySelector('[role="img"][aria-label]');
  return marker ? marker.getAttribute('aria-label') : null;
};

/**
 * Waits for the card to show ANOTHER person.
 *
 * We replaced the fixed sleeps with this: I used to wait 3s per person whether
 * it was needed or not, which added up to minutes of useless waiting in a crawl
 * of dozens of profiles.
 *
 * The person in focus only exists on the Organização tab. Where Teams opens
 * the new profile on another tab ("Overview"), that section never came back
 * on its own and every switch ran to the ceiling: 8 of 8 in a real crawl. So
 * the card leaving the org tab also counts as "the profile changed". The
 * heading confirms it is a different person. Organization is opened only when
 * the heading cannot confirm, because opening it now would throw away Overview.
 */
export async function waitForFocusChange(page, previous, timeoutMs = 12_000, L = LEGACY) {
  const deadline = Date.now() + timeoutMs;
  const arg = { prev: previous, labels: L.focusChange };
  const outcome = await page
    .waitForFunction(
      ({ prev, labels }) => {
        const pat = (key, dflt) => {
          const list = Array.isArray(labels?.[key]) ? labels[key].filter((x) => typeof x === 'string' && x) : [];
          return new RegExp(list.length ? list.map((x) => '(?:' + x + ')').join('|') : dflt, 'i');
        };
        const FOCUS = pat('sectionFocus', 'foco|focus');
        const ORG = pat('orgTab', 'organiza');
        const isVisible = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 2 && r.height > 2;
        };
        // Visible only, for the same reason as FOCUS_IN_PAGE.
        const section = Array.from(document.querySelectorAll('section[aria-label]')).find(
          (s) => isVisible(s) && FOCUS.test(s.getAttribute('aria-label') || ''),
        );
        const marker = section && section.querySelector('[role="img"][aria-label]');
        const name = marker ? marker.getAttribute('aria-label') : null;
        if (name && name !== prev) return 'changed';
        if (name) return false;
        const orgTab = Array.from(document.querySelectorAll('[role="tab"]')).find(
          (t) => isVisible(t) && ORG.test(t.textContent || ''),
        );
        return orgTab && orgTab.getAttribute('aria-selected') !== 'true' ? 'other-tab' : false;
      },
      arg,
      { timeout: timeoutMs },
    )
    .then((handle) => handle.jsonValue())
    .catch(() => null);

  if (outcome === 'changed') return true;
  if (outcome !== 'other-tab') return false;

  // The card left the Organization tab (it usually opens on Overview). Confirm
  // the switch by the name in focus. The heading alone is not enough: a click
  // can show the new person and, a moment later, replace the card with the chat.
  await ensureOrgTab(page, L);
  const remaining = Math.max(1000, deadline - Date.now());
  return page
    .waitForFunction(
      ({ prev, labels }) => {
        const list = Array.isArray(labels?.sectionFocus) ? labels.sectionFocus.filter((x) => typeof x === 'string' && x) : [];
        const FOCUS = new RegExp(list.length ? list.map((x) => '(?:' + x + ')').join('|') : 'foco|focus', 'i');
        const section = Array.from(document.querySelectorAll('section[aria-label]')).find((s) => {
          const r = s.getBoundingClientRect();
          return r.width > 2 && r.height > 2 && FOCUS.test(s.getAttribute('aria-label') || '');
        });
        const marker = section && section.querySelector('[role="img"][aria-label]');
        const name = marker ? marker.getAttribute('aria-label') : null;
        return Boolean(name) && name !== prev;
      },
      arg,
      { timeout: remaining },
    )
    .then(() => true)
    .catch(() => false);
}

/**
 * A wait ceiling that calibrates itself to the machine.
 *
 * A fixed number is a bad deal for both sides. On a fast machine, the ceiling
 * only shows up when the wait is going to fail, and then it costs the full 12s,
 * which in a real crawl added up to 109s just switching profiles. On a slow
 * machine or a bad VPN, lowering the number blindly would abandon work that
 * was going to succeed.
 *
 * So the ceiling now equals what THIS machine has shown it needs: a multiple of
 * the median of the waits that succeeded, between a floor and a ceiling. While
 * there are not enough samples, the ceiling applies: distrusting the unknown is
 * cheap.
 */
export function adaptivePace({ floor = 3000, ceiling = 12_000, factor = 4, minSamples = 3 } = {}) {
  const samples = [];
  return {
    limit() {
      if (samples.length < minSamples) return ceiling;
      const sorted = [...samples].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      return Math.max(floor, Math.min(ceiling, Math.round(median * factor)));
    },
    record(ms) {
      samples.push(ms);
      // Short window: if Teams slows down mid-crawl, the ceiling rises with it
      // instead of staying stuck on the average from the start.
      if (samples.length > 12) samples.shift();
    },
  };
}

/** Is the Organização tab open? If not, open it and wait for the panel to appear. */
/**
 * Which profile tab is on screen. Runs inside the page.
 * 'org' | 'content' | 'present' | 'missing'.
 */
function tabState(labels) {
  const L = labels || {};
  const pat = (key, dflt) => {
    const list = Array.isArray(L[key]) ? L[key].filter((x) => typeof x === 'string' && x) : [];
    return new RegExp(list.length ? list.map((x) => '(?:' + x + ')').join('|') : dflt, 'i');
  };
  const ORG = pat('orgTab', 'organiza');
  const CHAT = pat('chatTabs', 'chat|arquivo|file|mensagem|message');
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  let sawOrg = false;
  let orgSelected = false;
  let contentSelected = false;
  for (const tab of document.querySelectorAll('[role="tab"]')) {
    if (!visible(tab)) continue;
    const text = tab.textContent || '';
    const selected = tab.getAttribute('aria-selected') === 'true';
    if (ORG.test(text)) {
      sawOrg = true;
      if (selected) orgSelected = true;
    } else if (selected && !CHAT.test(text)) {
      contentSelected = true;
    }
  }
  if (!sawOrg) return 'missing';
  if (orgSelected) return 'org';
  if (contentSelected) return 'content';
  return 'present';
}

function cardTitle() {
  const card = document.querySelector('[role="dialog"][open], dialog[open], [role="dialog"]');
  const heading = card && card.querySelector('h1');
  return ((heading && heading.textContent) || '').replace(/\s+/g, ' ').trim() || null;
}

/** null when this driver does not run the probe (the unit-test fakes). */
async function readTabState(page, L) {
  const value = await page.evaluate(tabState, { orgTab: L.src?.orgTab, chatTabs: L.src?.chatTabs }).catch(() => null);
  return value === 'org' || value === 'content' || value === 'present' || value === 'missing' ? value : null;
}

/**
 * The profile card is open when its org tab exists. Selecting that tab is a
 * separate click, paid once later, when the reporting list is actually read.
 * A driver that cannot answer the probe still selects the tab, as before.
 */
async function cardConfirmed(page, L) {
  const where = await readTabState(page, L);
  if (where == null) return ensureOrgTab(page, L);
  return where !== 'missing';
}

async function ensureOrgTab(page, L = LEGACY) {
  // A hidden tab of a stale view does not count: clicking it opens nothing.
  const tab = page.locator('[role="tab"]').filter({ hasText: L.rx.orgTab, visible: true }).first();
  if ((await tab.count().catch(() => 0)) === 0) return false;

  if ((await tab.getAttribute('aria-selected').catch(() => null)) !== 'true') {
    await tab.click({ timeout: 8000 }).catch(() => {});
    // Ready when the focus section exists, not when the clock says 2.5s.
    // If the card leaves for the chat, the Organization tab is gone: stop at
    // once. Waiting out the 10s here is what made a wiped card stall the crawl.
    await page
      .waitForFunction(
        (labels) => {
          const pat = (key, dflt) => {
            const list = Array.isArray(labels?.[key]) ? labels[key].filter((x) => typeof x === 'string' && x) : [];
            return list.length ? list.map((x) => '(?:' + x + ')').join('|') : dflt;
          };
          const visible = (el) => {
            const r = el.getBoundingClientRect();
            return r.width > 2 && r.height > 2;
          };
          const ORG = new RegExp(pat('orgTab', 'organiza'), 'i');
          const orgTab = Array.from(document.querySelectorAll('[role="tab"]')).find(
            (el) => visible(el) && ORG.test(el.textContent || ''),
          );
          if (!orgTab) return true;
          const READY = new RegExp(
            pat('sectionFocus', 'foco|focus') + '|' + pat('sectionDirectReports', 'relat[oó]rios diretos|direct report'),
            'i',
          );
          return Array.from(document.querySelectorAll('section[aria-label]')).some((s) => {
            const r = s.getBoundingClientRect();
            return r.width > 2 && r.height > 2 && READY.test(s.getAttribute('aria-label') || '');
          });
        },
        { ...L.ready, orgTab: L.src?.orgTab },
        { timeout: 10_000 },
      )
      .catch(() => {});
  }
  return true;
}

/**
 * Opens the profile card of the person in the current chat.
 *
 * Tries each candidate and CONFIRMS by checking that the Organização tab
 * appeared. I used to trust the click and carry on with the wrong card, which
 * is what made the log say "card opened" when it had actually opened the chat
 * details.
 */
async function openProfileCard(page, config, onStep, memory = {}) {
  if (await openProfileCardOnce(page, config, onStep, memory)) return true;
  // Extension only: synthetic (DOM) clicks may be what failed. Switch to trusted
  // clicks (chrome.debugger) and give the whole sequence one more go.
  if (await escalateClicks(page, onStep)) return openProfileCardOnce(page, config, onStep, memory);
  return false;
}

/**
 * Switches the driver from synthetic DOM clicks to trusted ones, when it can.
 * Resolves true only if it really switched, so callers retry exactly once: after
 * escalating, canEscalate() is false and a second failure is final.
 */
async function escalateClicks(page, onStep) {
  if (!page.driver?.canEscalate?.()) return false;
  onStep('switching to trusted clicks (chrome.debugger)');
  return Boolean(await page.driver.escalate());
}

async function openProfileCardOnce(page, config, onStep, memory = {}) {
  const L = labelsOf(config);
  const attempts = [
    ...(config.profileCardTriggers ?? []).map((selector) => ({ action: 'click', selector })),
    ...(config.profileCardHovers ?? []).map((selector) => ({ action: 'hover', selector })),
  ];

  /**
   * The trigger that worked last time goes first.
   *
   * Each wrong attempt costs the click plus 4s waiting for the org chart tab
   * that never comes. On a real tenant the first trigger in the list failed 23
   * times out of 23, and the second one hit 22: that was almost two minutes per
   * crawl spent repeating a selector that had never worked there. The right
   * order depends on the tenant, so it is learned instead of guessed in the
   * configuration.
   */
  if (memory.winner) {
    const i = attempts.findIndex(
      (t) => t.action === memory.winner.action && t.selector === memory.winner.selector,
    );
    if (i > 0) attempts.unshift(...attempts.splice(i, 1));
  }

  const record = (selector, succeeded) => {
    if (!memory.stats) return;
    const e = memory.stats.get(selector) ?? { attempts: 0, successes: 0 };
    e.attempts += 1;
    if (succeeded) e.successes += 1;
    memory.stats.set(selector, e);
  };

  /*
   * How long to wait for the Organização tab after each attempt. Until a
   * trigger has worked in this crawl, the card may be loading for the first
   * time: right after a sign-in on a fresh profile, Teams fetches the card's
   * code on the first open, and 4s ran out before the tab appeared on every
   * trigger. Once one worked, the card is warm and 4s is plenty.
   */
  const cardWait = memory.winner ? 4000 : 12_000;

  for (const { action, selector } of attempts) {
    const target = page.locator(selector).first();
    if (!(await target.isVisible().catch(() => false))) continue;

    if (action === 'hover') {
      // In Teams, resting the mouse over the avatar opens the card without clicking.
      await target.hover({ timeout: 5000 }).catch(() => {});
    } else {
      await target.click({ timeout: 5000 }).catch(() => {});
    }

    // Instead of sleeping and hoping: wait for the org chart tab to show up. It
    // returns as soon as the tab appears, and gives up fast when the trigger
    // was the wrong one.
    await page
      .locator('[role="tab"]')
      .filter({ hasText: L.rx.orgTab, visible: true })
      .first()
      .waitFor({ state: 'visible', timeout: cardWait })
      .catch(() => {});

    if (await ensureOrgTab(page, L)) {
      record(selector, true);
      memory.winner = { action, selector };
      onStep(`profile card opened and confirmed (${action} on ${selector})`);
      return true;
    }
    record(selector, false);
    onStep(`${action} on ${selector} did not open the card, trying the next one`);
    // What did open, if anything: a card whose org tab has another name shows
    // up here, and that is the difference between a wrong trigger and a tenant
    // that hides the org chart.
    const tabs = await visibleTabs(page);
    if (tabs.length) onStep(`   tabs on screen after it: ${tabs.map((t) => redactLabel(t)).join(' | ')}`);
    await page.keyboard.press('Escape').catch(() => {});
    // Closing a popup with Escape does not take half a second. That was 600ms
    // paid on every wrong attempt, with nothing waiting on it.
    await page.waitForTimeout(200);
  }

  // Last resort: the header's "..." menu usually has "Exibir perfil".
  for (const trigger of config.profileMenuTriggers ?? []) {
    const menu = page.locator(trigger).first();
    if (!(await menu.isVisible().catch(() => false))) continue;

    await menu.click({ timeout: 5000 }).catch(() => {});
    const item = page.locator('[role="menuitem"]').filter({ hasText: L.rx.menuProfile }).first();
    await item.waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});

    if (await item.isVisible().catch(() => false)) {
      await item.click({ timeout: 5000 }).catch(() => {});
      await page
        .locator('[role="tab"]')
        .filter({ hasText: L.rx.orgTab, visible: true })
        .first()
        .waitFor({ state: 'visible', timeout: 5000 })
        .catch(() => {});
      if (await ensureOrgTab(page, L)) {
        onStep(`card opened through the "..." menu (${trigger})`);
        return true;
      }
    }
    onStep(`the menu ${trigger} did not lead to the profile`);
    await page.keyboard.press('Escape').catch(() => {});
  }

  return false;
}

const labelCache = new WeakMap();
/** The labels of a config, built once per config object. */
function labelsOf(config) {
  if (!config || typeof config !== 'object') return LEGACY;
  if (!labelCache.has(config)) labelCache.set(config, makeLabels(config.labels));
  return labelCache.get(config);
}

/** Did the chat really open? Tells "wrong e-mail" apart from "card did not open". */
async function chatIsOpen(page) {
  const markers = ['[data-tid="chat-title"]', '[data-tid="chat-title-avatar"]', '[data-tid^="participant-"]'];
  for (const marker of markers) {
    if (await page.locator(marker).first().isVisible().catch(() => false)) return true;
  }
  return false;
}

/** The labels of the tabs on screen, clipped: Teams UI words, not people's data. */
async function visibleTabs(page) {
  return page
    .evaluate(() =>
      Array.from(document.querySelectorAll('[role="tab"]'))
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 2 && r.height > 2;
        })
        .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 24))
        .filter(Boolean)
        .slice(0, 8),
    )
    .catch(() => []);
}

/** The aria-labels of the org chart sections on screen, clipped: Teams UI words. */
async function visibleSections(page) {
  return page
    .evaluate(() =>
      Array.from(document.querySelectorAll('section[aria-label]'))
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 2 && r.height > 2;
        })
        .map((el) => (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 32))
        .filter(Boolean)
        .slice(0, 8),
    )
    .catch(() => []);
}

/**
 * One line a user can paste into the "Teams language and labels" editor: which
 * label lists were tried and what is actually on screen. Only Teams UI words (tab
 * names, section aria-labels); the focus person's name, when known, is cut out of
 * a section label in case Teams put it there.
 */
/**
 * A Teams UI label made safe to print: Teams sometimes puts a person in a label
 * ("Works with Ana Braga"). Cut at 40 characters, then hide every word after the
 * first that starts with a capital letter, and any known name word anywhere.
 */
export function redactLabel(label, nameWords = []) {
  const known = new Set(nameWords.map((w) => w.toLowerCase()));
  return String(label ?? '')
    .slice(0, 40)
    .split(/\s+/)
    .filter(Boolean)
    .map((word, i) =>
      known.has(word.toLowerCase().replace(/[^\p{L}]/gu, '')) || (i > 0 && /^\p{Lu}/u.test(word)) ? '«…»' : word,
    )
    .join(' ');
}

export async function labelDiagnostics(page, L, { sections = false, seenSections, name } = {}) {
  const clip = (list) => {
    const text = list.join(' | ');
    return text.length > 110 ? `${text.slice(0, 107)}...` : text;
  };
  const tried = [`orgTab [${clip(L.src.orgTab)}]`];
  if (sections) {
    tried.push(`sectionFocus [${clip(L.src.sectionFocus)}]`, `sectionDirectReports [${clip(L.src.sectionDirectReports)}]`);
  }
  const words = (name ?? '').split(/[^\p{L}]+/u).filter((w) => w.length >= 2);
  const tabs = (await visibleTabs(page)).map((t) => redactLabel(t, words));
  const seen = [`tabs [${tabs.join(' | ') || 'none'}]`];
  if (sections) {
    const found = seenSections ?? (await visibleSections(page));
    seen.push(`sections [${found.map((l) => redactLabel(l, words)).join(' | ') || 'none'}]`);
  }
  return `labels tried: ${tried.join(', ')}; seen on screen: ${seen.join(', ')}`;
}

/** Lists what was clickable in the header, so I can stop guessing selectors. */
async function inspectHeader(page) {
  return page
    .evaluate(() => {
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 2 && r.height > 2 && r.top < 320;
      };
      const clip = (v) => (v && v.length > 24 ? `${v.slice(0, 24)}«...»` : v);
      // The Teams title bar (app launcher, search, settings, your own avatar)
      // is the same on every screen and used to fill the whole list, pushing
      // the chat header, which is where the trigger lives, out of it.
      const TITLE_BAR = '[data-tid="app-layout-area--title-bar"], [data-tid="title-bar"]';
      const LAYOUT = /^(all-phased-rendering-complete|experience-layout|slot-measurer|app-layout-area--)/;
      return Array.from(document.querySelectorAll('button, [role="button"], [data-tid], [role="img"]'))
        .filter(isVisible)
        .filter((el) => !el.closest(TITLE_BAR))
        .filter((el) => !LAYOUT.test(el.getAttribute('data-tid') ?? ''))
        .slice(0, 40)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          tid: el.getAttribute('data-tid') ?? undefined,
          label: clip(el.getAttribute('aria-label') ?? undefined),
        }))
        .filter((e) => e.tid || e.label);
    })
    .catch(() => []);
}

// Profile card tabs that are worth opening, and the ones that are not.
//
// Each tab costs a click and up to 6s waiting for confirmation. Opening "Notas"
// to find 12 fields, 0 e-mails and 0 phones, which is what a real crawl
// recorded, is the kind of expense that is paid once per person and vanishes
// into the total.
/**
 * Is this a tab with content, or a control of the tab bar?
 *
 * Teams also uses role="tab" on the overflow button ("+1", "+3"), which opens
 * no content at all. In a real crawl it was opened 11 times, once per person,
 * and since it is never selected the wait ran all the way to the ceiling every
 * time; on its own it accounted for a good part of the time spent reading
 * profiles.
 */
export function contentTab(text) {
  const cleaned = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return false;
  if (/^\+\s*\d+$/.test(cleaned)) return false;   // "+1", "+ 3": tab bar overflow
  return /\p{L}{3}/u.test(cleaned);               // must contain a real word
}

// Scoped to the org chart sections: outside them there is "Exibir mais
// aplicativos", from the Teams bar, which has nothing to do with people.
// A text match cannot be a CSS selector, so this runs in the page and returns the
// distinct aria-labels of the section buttons that say "show more".
const MORE_BUTTON_LABELS = (arg) => {
  const L = (arg && arg.labels) || arg || {};
  const list = Array.isArray(L.showMore) ? L.showMore.filter((x) => typeof x === 'string' && x) : [];
  const SHOW_MORE = new RegExp(list.length ? list.map((x) => '(?:' + x + ')').join('|') : 'mostrar mais|exibir mais|show more', 'i');
  const out = [];
  for (const b of document.querySelectorAll('section[aria-label] button[aria-label]')) {
    const label = b.getAttribute('aria-label') || '';
    if (SHOW_MORE.test(label) && !out.includes(label)) out.push(label);
  }
  return out;
};

// "Exibir mais pessoas trabalhando com X" opens the peers list, which does not
// go into the org chart (labels.irrelevantMore). Each of those clicks cost a round
// trip and up to 4s of waiting to load people who would be discarded right after.

/**
 * Opens the lists the interface left collapsed.
 *
 * The panel hides part of the people behind "Mostrar mais 2 gerentes ocultos"
 * and "Exibir mais pessoas trabalhando com X". Without clicking those buttons,
 * the reading is silently incomplete, which is the worst kind of incomplete.
 */
async function expandLists(page, step, L = LEGACY) {
  let expanded = 0;
  // A button that did not reveal anyone is not clicked again. One that did
  // (another page of a virtualised list, still labelled "Show more") is.
  const dead = new Set();

  for (let round = 0; round < 40; round++) {
    const texts = (await page.evaluate(MORE_BUTTON_LABELS, L.more).catch(() => [])) ?? [];

    let target;
    let label = '';
    for (const text of texts) {
      if (L.rx.irrelevantMore.test(text) || dead.has(text)) continue;
      const candidate = page
        .locator(`section[aria-label] button${ariaSelector(text)}`)
        .filter({ visible: true })
        .first();
      if (!(await candidate.isVisible().catch(() => false))) continue;
      target = candidate;
      label = text;
      break;
    }
    if (!target) break;

    const before = await page.locator('section[aria-label] li').count().catch(() => 0);
    await target.click({ timeout: 5000 }).catch(() => {});

    const grew = await page
      .waitForFunction((n) => document.querySelectorAll('section[aria-label] li').length > n, before, { timeout: 4000 })
      .then(() => true)
      .catch(() => false);

    // If the list did not grow, the button was not a people one. Record it and
    // do not insist: that is what burned 8s per useless click.
    if (!grew) {
      dead.add(label);
      continue;
    }

    expanded++;
    step(`   expanded: "${label.slice(0, 46)}"`);
  }

  return expanded;
}

/** Steps of 60% of the viewport, at most this many (a list of ~700 rows at 4 rows a screen). */
const MAX_SCROLL_STEPS = 200;
/** A virtualizer draws the new rows a frame or two after the scroll. */
const SCROLL_SETTLE_MS = 120;

/**
 * Reads the Organization panel INCLUDING every direct report.
 *
 * Teams virtualizes the direct reports list: rows outside the viewport are not in the DOM, so a
 * plain readOrgPanel sees only the first few. When the list scrolls, this walks it from the top
 * down in steps, merging what each step shows (by the stable label of the "View profile" entry;
 * the same label twice in one view are two people), and stops at the end of the list or when the
 * number Teams declares ("Direct reports (13)") has been reached. The list is left at the top.
 * A list that does not scroll costs one extra evaluate.
 */
async function readOrgPanelAll(page, L, step = () => {}) {
  const probe = await page.evaluate(scrollReportsPanel, { labels: L.panel, action: 'top' }).catch(() => undefined);
  if (probe?.scrollable) await page.waitForTimeout(SCROLL_SETTLE_MS);
  const first = await page.evaluate(readOrgPanel, L.panel).catch(() => undefined);
  if (!first?.focus || !probe?.scrollable) return first;

  const byLabel = new Map(); // label -> people shown with it, in order
  const order = [];
  const merge = (reading) => {
    const seenNow = new Map();
    for (const person of reading.directReports ?? []) {
      const key = person.openLabel ?? person.name;
      const n = seenNow.get(key) ?? 0;
      seenNow.set(key, n + 1);
      if (!byLabel.has(key)) {
        byLabel.set(key, []);
        order.push(key);
      }
      byLabel.get(key)[n] = person;
    }
  };
  const total = () => order.reduce((n, k) => n + byLabel.get(k).length, 0);

  merge(first);
  const declared = probe.declared;
  let last = probe;
  for (let i = 0; i < MAX_SCROLL_STEPS && !last.atEnd && !(declared && total() >= declared); i++) {
    last = (await page.evaluate(scrollReportsPanel, { labels: L.panel, action: 'step' }).catch(() => undefined)) ?? { atEnd: true };
    await page.waitForTimeout(SCROLL_SETTLE_MS);
    const reading = await page.evaluate(readOrgPanel, L.panel).catch(() => undefined);
    if (reading?.focus) merge(reading);
  }
  await page.evaluate(scrollReportsPanel, { labels: L.panel, action: 'top' }).catch(() => {});

  const people = order.flatMap((k) => byLabel.get(k).filter(Boolean));
  step(`   direct reports list scrolls: ${people.length} found${declared ? ` of ${declared} declared` : ''}`);
  return { ...first, directReports: people };
}

/**
 * Scrolls the direct reports list from the top until an element matching `selector` is on screen.
 * Resolves true when it is. A list that does not scroll is checked once.
 */
async function scrollToSelector(page, L, selector) {
  const shown = () => page.locator(selector).filter({ visible: true }).count().catch(() => 0);
  const probe = await page.evaluate(scrollReportsPanel, { labels: L.panel, action: 'top' }).catch(() => undefined);
  if (probe?.scrollable) await page.waitForTimeout(SCROLL_SETTLE_MS);
  if ((await shown()) > 0) return true;
  if (!probe?.scrollable) return false;
  for (let i = 0; i < MAX_SCROLL_STEPS; i++) {
    const at = (await page.evaluate(scrollReportsPanel, { labels: L.panel, action: 'step' }).catch(() => undefined)) ?? { atEnd: true };
    await page.waitForTimeout(SCROLL_SETTLE_MS);
    if ((await shown()) > 0) return true;
    if (at.atEnd) return false;
  }
  return false;
}

/** A value for a double-quoted CSS attribute selector. */
const attrValue = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/** The tags tagReport puts on the row of the person about to be opened (see scrape.js). */
const OPEN_ROW = '[data-toc-open="1"]';
const OPEN_AVATAR = '[data-toc-open-avatar="1"]';
const avatarOf = (report) => `[role="img"][aria-label="${attrValue(report.rowLabel)}"]`;

/**
 * Finds the row of a direct report IN THE PAGE and tags it (tagReport: avatar label + which
 * occurrence, then the nearest row-like ancestor, scrolled into view). The click that follows goes
 * to a plain attribute selector, so no selector has to guess the markup of the row.
 *
 * The tag is checked once the scroll has settled (a list that recycles rows redraws the element
 * and drops the attribute). When the avatar is not in the page: a collapsed list is re-opened and
 * a virtualized one is walked, up to three tries, like findButton.
 */
async function tagRow(page, report, step, L = LEGACY) {
  const tag = async (index) => {
    const arg = { avatarLabel: report.rowLabel, index, labels: L.panel };
    const r = await page.evaluate(tagReport, arg).catch(() => undefined);
    if (!r?.found) return false;
    // A list that scrolls may redraw its rows a frame after the scroll (virtualized): wait for that,
    // then tag the element that is there NOW, without scrolling again. A list that does not scroll
    // is tagged at once.
    if (r.scrollable) await page.waitForTimeout(SCROLL_SETTLE_MS);
    for (let k = 0; k < 3; k++) {
      const again = k === 0 && !r.scrollable ? r : await page.evaluate(tagReport, { ...arg, scroll: false }).catch(() => undefined);
      if (!again?.found) return false;
      await page.waitForTimeout(60);
      const alive = await page.evaluate(tagReport, { action: 'alive' }).catch(() => undefined);
      if (alive?.alive) return true;
    }
    return false;
  };
  const index = report.rowIndex ?? 0;
  if (await tag(index)) return true;

  if (await expandLists(page, () => {}, L)) {
    step('   the list had collapsed; I reopened it and searched again');
    if (await tag(index)) return true;
  }
  for (let tryNo = 1; tryNo <= 3; tryNo++) {
    if (!(await scrollToSelector(page, L, avatarOf(report)))) break;
    step(`   scrolled the list to ${report.name} (try ${tryNo} of 3)`);
    if (await tag(tryNo === 1 ? index : 0)) return true;
    await page.waitForTimeout(SCROLL_SETTLE_MS * 2);
  }
  return false;
}

const clearTags = (page) => page.evaluate(tagReport, { action: 'clear' }).catch(() => {});

/** How long a fallback way of opening a person gets to switch the card. */
const FALLBACK_WAIT_MS = 4000;

/**
 * Opens a person from the list of the Organization tab and waits for the card to switch.
 *
 * A direct report is opened by clicking their ROW. The inner "View profile" button is NEVER
 * clicked: on the real tenant it leaves the Organization tab for the CHAT (tabs Chat / Shared /
 * Notes / Storyline), and a card that did not switch cost every report but one in a live run.
 * Order, each verified by the card switching: row click (once more after escalating to trusted
 * clicks), avatar click, focus + Enter, double click on the row.
 *
 * `row: false` (managers, or a reading without row data) keeps the old button click.
 *
 * @returns {Promise<{ found: boolean, switched: boolean, via?: string }>}
 */
async function openReport(page, report, { step, L, before, limitMs, row = true, escalate = async () => false, memory = {} }) {
  if (!row || !report.rowLabel) {
    const button = await findButton(page, report, step, L);
    if (!button) return { found: false, switched: false };
    await button.click({ timeout: 8000 }).catch(() => {});
    let switched = await waitForFocusChange(page, before, limitMs, L);
    if (!switched && (await escalate())) {
      await button.click({ timeout: 8000 }).catch(() => {});
      switched = await waitForFocusChange(page, before, limitMs, L);
    }
    return { found: true, switched, via: 'button' };
  }

  // Every way acts on the TAGGED row or avatar (see tagRow), never on the "View profile" button.
  const ways = [
    ['row click', () => page.locator(OPEN_ROW).first().click({ timeout: 8000 })],
    ['avatar click', () => page.locator(OPEN_AVATAR).first().click({ timeout: 5000 })],
    [
      'focus + Enter',
      async () => {
        await page.locator(OPEN_ROW).first().focus({ timeout: 5000 });
        await page.keyboard.press('Enter');
      },
    ],
    ['double click', () => page.locator(OPEN_ROW).first().dblclick({ timeout: 5000 })],
  ];

  // The way that worked last time goes first: a tenant where only the avatar opens a person would
  // otherwise pay a failed row click (the whole wait) for every single person.
  const winner = ways.findIndex(([name]) => name === memory.via);
  if (winner > 0) ways.unshift(...ways.splice(winner, 1));
  const fallbackWait = Math.min(FALLBACK_WAIT_MS, limitMs);

  let found = false;
  try {
    for (let i = 0; i < ways.length; i++) {
      // Tagged again before each way: the previous attempt may have redrawn the list.
      if (!(await tagRow(page, report, step, L))) return { found, switched: false };
      found = true;
      const [name, run] = ways[i];
      await run().catch(() => {});
      if (await waitForFocusChange(page, before, i === 0 ? limitMs : fallbackWait, L)) {
        memory.via = name;
        return { found, switched: true, via: name };
      }
      step(`   ${name} did not switch the card to ${report.name}${i < ways.length - 1 ? '; trying the next way' : ''}`);

      // Synthetic clicks may be what failed: the verified step escalates once and repeats the way.
      if (i === 0 && (await escalate()) && (await tagRow(page, report, step, L))) {
        await run().catch(() => {});
        if (await waitForFocusChange(page, before, limitMs, L)) {
          memory.via = name;
          return { found, switched: true, via: `${name} (trusted)` };
        }
      }
    }
    return { found, switched: false };
  } finally {
    // Never leave a tag behind: the next read of the page must not see it.
    await clearTags(page);
  }
}

/**
 * Finds the button that opens the profile of someone in the list.
 *
 * "Somebody's button vanished from the screen" had different causes and the
 * code treated them all as one: it gave up on the person. In a real crawl that
 * skipped dozens of profiles. Here they become attempts in order of cost:
 *
 *   1. the item exists but is outside the visible area: the Teams list only
 *      draws what is on screen, so scrolling to it is what makes it exist;
 *   2. the screen redrew and the index moved: searching by label finds it
 *      again;
 *   3. the list came back COLLAPSED after we visited someone, and whoever was
 *      behind "Mostrar mais" is no longer in the HTML. Expanding again
 *      recovers it.
 */
async function findButton(page, person, step, L = LEGACY) {
  const candidates = () => {
    // Read on every call: a retry after a scroll resets the index (see below).
    const index = person.openIndex ?? 0;
    const list = [];
    // Visible ones only, on every path: the index is counted among visible
    // elements (readOrgPanel), and a hidden copy of the list left by a previous
    // view was what "first()" found, so the person was skipped as vanished.
    const shown = { visible: true };
    // By index first: two namesakes have the same "Exibir perfil de X", and the
    // first is not necessarily the one we are looking for.
    if (person.openLabel) list.push(page.locator(ariaSelector(person.openLabel)).filter(shown).nth(index));
    if (person.openSelector) {
      list.push(page.getByLabel(person.openSelector, { exact: true }).filter(shown).first());
    }
    if (person.openLabel && index > 0) {
      list.push(page.locator(ariaSelector(person.openLabel)).filter(shown).first());
    }
    return list;
  };

  const attempt = async () => {
    for (const target of candidates()) {
      if ((await target.count().catch(() => 0)) === 0) continue;
      await target.scrollIntoViewIfNeeded({ timeout: 2500 }).catch(() => {});
      if (await target.isVisible().catch(() => false)) return target;
    }
    return undefined;
  };

  const found = await attempt();
  if (found) return found;

  const expanded = await expandLists(page, () => {}, L);
  if (expanded) {
    step('   the list had collapsed; I reopened it and searched again');
    const again = await attempt();
    if (again) return again;
  }

  // A virtualized list draws only the rows near the viewport: the button is not in the page until
  // its row is scrolled into view, and the element is NEW after that, so it is looked up again.
  // Up to three tries (the index among same-named rows is only trusted on the first).
  if (person.openLabel) {
    for (let tryNo = 1; tryNo <= 3; tryNo++) {
      if (!(await scrollToSelector(page, L, ariaSelector(person.openLabel)))) break;
      step(`   scrolled the list to ${person.name} (try ${tryNo} of 3)`);
      const revealed = await attempt();
      if (revealed) return revealed;
      person = { ...person, openIndex: 0 };
      await page.waitForTimeout(SCROLL_SETTLE_MS * 2);
    }
  }
  return undefined;
}

/**
 * Goes through the card's other tabs ("Visao geral", "Contato") to gather
 * e-mail, phone and the rest. Returns to the Organização tab when done.
 */
async function collectDetails(page, step, returnToOrgTab = true, expectedName = undefined, L = LEGACY) {
  const gathered = { emails: new Set(), labeled: new Set(), labeledAnywhere: new Set(), phones: new Set(), lines: [], fields: {} };
  // Who the card claimed to be, so the caller can check it is really the person
  // asked for. Without it, a card that did not change went unnoticed.
  let nameOnCard;
  let scope;
  // Visible tabs only: a hidden tab of a stale view costs a 5s click timeout.
  const tabs = page.locator('[role="tab"]').filter({ visible: true });
  const total = await tabs.count().catch(() => 0);

  // The contact fields live on the content tabs, NEVER on the Organization tab (that one is for the
  // reports list: it showed 0 e-mails and 0 phones on every real card). Profile first, then Overview,
  // then whatever else is there. The tab bar is read once, the clicks go by index like before.
  const texts = [];
  for (let i = 0; i < total; i++) texts.push((await tabs.nth(i).textContent().catch(() => '')) ?? '');
  const rank = (t) => (/profile|perfil|profil/i.test(t) ? 0 : /overview|vis[aã]o geral|vue d|resumen|general/i.test(t) ? 1 : 2);
  const order = texts
    .map((text, i) => ({ text, i }))
    .filter(({ text }) => !(L.rx.orgTab.test(text) || L.rx.chatTabs.test(text) || !contentTab(text)))
    .sort((a, b) => rank(a.text) - rank(b.text) || a.i - b.i);

  for (const { text, i } of order) {
    const tab = tabs.nth(i);

    // A tab that is already showing its panel does not need another click, or
    // the wait for aria-selected. The card often opens on Overview.
    const already = (await tab.getAttribute('aria-selected').catch(() => null)) === 'true';
    if (!already) {
      await tab.click({ timeout: 5000 }).catch(() => {});

      // By the ELEMENT itself, not by index: the tab bar redraws when switching
      // tabs, and an index that slipped never confirmed, so the wait ran to the
      // ceiling every time, for every person.
      const marker = await tab.elementHandle().catch(() => null);
      if (marker) {
        await page
          // The extension cannot hand a DOM node to the page (no eval under MV3
          // CSP, JSON-only arguments), so the handle marks its element and we
          // query that mark. Same element, same check.
          .waitForFunction(
            (sel) => document.querySelector(sel)?.getAttribute('aria-selected') === 'true',
            marker.selector,
            { timeout: 3000 },
          )
          .catch(() => {});
        await marker.dispose().catch(() => {});
      }
    }

    const details = await page.evaluate(readPersonDetails, { expectedName: expectedName ?? null, labels: L.details }).catch(() => undefined);
    if (!details) continue;

    for (const email of details.emails) gathered.emails.add(email);
    for (const email of details.labeledEmails ?? []) gathered.labeled.add(email);
    for (const email of details.labeledEmailsAnywhere ?? []) gathered.labeledAnywhere.add(email);
    for (const tel of details.phones) gathered.phones.add(tel);
    gathered.lines.push(...details.lines);
    // The first tab to state a field wins (Profile is read first).
    for (const [label, value] of Object.entries(details.fields ?? {})) if (!(label in gathered.fields)) gathered.fields[label] = value;
    if (!nameOnCard && details.name) nameOnCard = details.name;
    if (details.scope === 'document') scope = 'document';
    const fieldCount = Object.keys(details.fields ?? {}).length;
    step(`   tab "${text.trim().slice(0, 20)}": ${fieldCount} fields, ${details.emails.length} e-mails, ${details.phones.length} phones`);
  }

  if (returnToOrgTab) await ensureOrgTab(page, L);
  return {
    name: nameOnCard,
    scope: scope ?? 'card',
    emails: [...gathered.emails],
    labeledEmails: [...gathered.labeled],
    labeledEmailsAnywhere: [...gathered.labeledAnywhere],
    phones: [...gathered.phones],
    lines: gathered.lines,
    fields: gathered.fields,
  };
}

/**
 * collectDetails plus the check that the card read is the person asked for.
 *
 * A card that still shows somebody else (a synthetic click that Teams ignored, as
 * on the real tenant: "the open card was <seed>'s, not <manager>'s") is a VERIFIED
 * failure, like a profile switch that never happens: escalate to trusted clicks
 * and read once more. Only one retry. If the card is still wrong, or there is no
 * way to escalate, the data is dropped rather than written into the wrong person.
 *
 * `collect` and `escalate` are injected so the policy runs without a page.
 */
export async function collectVerified({ collect, expectedName, escalate, step, recover }) {
  const wrongCard = (d) => Boolean(d?.name) && !isSamePerson(expectedName, d.name);
  let details = await collect();
  if (wrongCard(details)) {
    step(`   the open card was ${details.name}'s, not ${expectedName}'s`);
    if (await escalate()) details = await collect();
  }
  // Still the wrong card: Teams is showing somebody else (a Back that landed elsewhere, a stray open).
  // Go back to the person we mean (the caller knows how) and read once more, instead of losing the data.
  if (wrongCard(details) && recover) {
    step(`   going back to ${expectedName}'s card to read it again`);
    if (await recover()) details = await collect();
  }
  if (wrongCard(details)) {
    step(`   the open card was ${details.name}'s, not ${expectedName}'s; ignored that data`);
    return undefined;
  }
  return details;
}

/**
 * Where to resume from when the card navigation gets lost on `path`.
 *
 * `path` runs from the seed (index 0) to the node we need to be back on. A
 * person whose e-mail we already read can be reopened directly by the deep
 * link; from there, the rest of the path is replayed by clicking. The deepest
 * such person goes first, because each replayed hop costs a profile switch.
 * The seed always closes the list: its e-mail is the one we always have.
 *
 * At most `tries` anchors: when the way down fails from one person it tends to
 * fail from the ones above too, and each attempt reloads Teams.
 */
export function recoveryAnchors(path, tries = 3) {
  const anchors = [];
  for (let i = path.length - 1; i > 0 && anchors.length < tries - 1; i--) {
    if (path[i].email) anchors.push(i);
  }
  anchors.push(0);
  return anchors;
}

/**
 * The chat deep link for `email`. Teams web runs on two hosts, so the template
 * carries {origin} and it is filled from the Teams tab itself. A template without
 * {origin} (an old per-company override) keeps working as it did.
 */
async function deepLink(page, config, email) {
  const origin = config.personDeepLink.includes('{origin}') ? await page.origin() : '';
  return config.personDeepLink
    .replace('{origin}', origin)
    .replace('{email}', encodeURIComponent(email));
}

/**
 * A chat deep link on the same document leaves the previous profile card up for
 * a moment and then rebuilds the page, taking that card with it. Confirming the
 * leftover card and reading it after the rebuild finds no tabs at all. Wait
 * until that card is gone. A page that has none continues immediately.
 */
async function waitForChatSettle(page) {
  // Unit fakes of the page only implement the calls those tests reach.
  if (typeof page.waitForFunction !== 'function') return;
  await page
    .waitForFunction(() => !document.querySelector('dialog[open], [role="dialog"]'), { timeout: 1500 })
    .catch(() => {});
}

/** Opens the chat with `email` and, on it, that person's profile card. */
async function openByEmail(page, config, email, step, memory) {
  try {
    await page.goto(await deepLink(page, config, email), {
      waitUntil: 'domcontentloaded',
      timeout: 45_000,
    });
  } catch {
    return false;
  }

  await waitForChatSettle(page);
  await page
    .locator('[data-tid="chat-title"], [data-tid="chat-title-avatar"], [data-tid^="participant-"]')
    .first()
    .waitFor({ state: 'visible', timeout: 20_000 })
    .catch(() => {});

  return openProfileCard(page, config, step, memory);
}

/**
 * Goes back to the starting point when the card navigation gets lost.
 *
 * The seed's deep link is the one position we can always reach, because the
 * seed is the one person whose e-mail we have from the start.
 */
async function reopenSeed(page, config, seedEmail, step, memory, seedFocus) {
  /*
   * Cheap path first: the CHAT is still open behind the card. Closing the card
   * and opening it again from the header brings the starting person back
   * without reloading Teams.
   *
   * Reloading is the most expensive operation we do, and a real crawl paid for
   * it 19 times. But the cheap path has a risk the expensive one does not: if
   * Escape does not close the card, what is on screen is the WRONG person and
   * the traversal would start walking another person's tree believing it is
   * the seed. That is why it only counts with confirmation of who is in focus;
   * without it, it falls back to the usual reload.
   */
  if (seedFocus) {
    await page.keyboard.press('Escape').catch(() => {});
    if (await openProfileCard(page, config, () => {}, memory)) {
      const focus = await page.evaluate(FOCUS_IN_PAGE, labelsOf(config).focus).catch(() => null);
      if (focus && focus === seedFocus) {
        step('   went back to the starting person without reloading Teams');
        return true;
      }
      step('   the reopened card was not the starting person\'s; reloading');
    }
  }

  return openByEmail(page, config, seedEmail, step, memory);
}

/**
 * Was this name's profile read in a PREVIOUS crawl (so its tabs can be skipped)?
 * A person read earlier in THIS crawl does not count: reopening the name then is a
 * namesake check, and without the tabs there is no e-mail to tell the two apart.
 */
export function wasReadBefore(graph, visited, nameKey) {
  const known = graph.people[nameKey];
  return Boolean(known?.email && known?.crawledAt) && !graph.homonimos?.[nameKey] && !visited.has(nameKey);
}

/**
 * After a namesake is split off, the name key's owner gets back the manager the
 * other manager's list had overwritten (applyRelation moves managerKey) and
 * reassignReport then dropped.
 */
export function restoreOwnerManager(graph, origin, nameKey) {
  const owner = graph.people[nameKey];
  const previous = origin?.previousManagerKey;
  if (!owner || !previous || previous === origin.managerKey || owner.managerKey !== undefined) return;
  if (graph.people[previous]) owner.managerKey = previous;
}

/** Writes into the graph what was read from a panel. */
export function recordReading(graph, reading, focusKey) {
  const { people, relations } = toGraph(reading, { focusKey });
  // A job title taken from a profile beats the one in somebody else's list: the
  // list entry carries no e-mail, so for a namesake it would overwrite the title
  // of whoever owns the name key.
  for (const person of people.values()) {
    if (person.key !== focusKey && graph.people[person.key]?.crawledAt) delete person.jobTitle;
  }
  for (const person of people.values()) upsertPerson(graph, person);
  for (const relation of relations) applyRelation(graph, relation);
  return { people: people.size, relations: relations.length };
}

/**
 * Downloads the photos of whoever showed up in the panel and has no photo in
 * the graph yet.
 *
 * In a batch and only once per person: the photo is the most expensive data we
 * collect, and the one that changes least.
 */
async function collectPhotos(page, graph, reading, step, focusKey) {
  const pending = new Map();

  // Without the peers: they do not go into the graph, and downloading the
  // photo of someone who will not appear is the most expensive crawl cost
  // incurred for nothing.
  for (const person of [reading.focus, ...reading.managers, ...reading.directReports]) {
    if (!person?.photo || !person.name) continue;
    // The photo of whoever is in focus goes to the resolved key, not to the
    // name's: otherwise the freshly separated namesake would show up with the
    // other one's face.
    const key = person === reading.focus && focusKey ? focusKey : keyOf(person.name);
    if (graph.people[key]?.photo) continue;
    pending.set(person.photo, key);
  }
  if (pending.size === 0) return 0;

  const downloaded = await page.evaluate(downloadPhotos, [...pending.keys()]).catch(() => ({}));

  let n = 0;
  for (const [url, key] of pending) {
    if (!downloaded[url]) continue;
    upsertPerson(graph, { key, photo: downloaded[url] });
    n++;
  }
  if (n) step(`   ${n} photo(s) downloaded`);
  return n;
}

/**
 * Reads the Organization panel until a person is in focus, re-opening the Organization tab
 * before every read (a switch or a redraw can leave the card on Overview). Time-based.
 */
async function readFocusWithin(page, L, waitMs, shouldStop = () => false) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    await ensureOrgTab(page, L);
    const reading = await page.evaluate(readOrgPanel, L.panel).catch(() => undefined);
    if (reading?.focus) return reading;
    if (shouldStop() || Date.now() >= deadline) return undefined;
    await page.waitForTimeout(300);
  }
}

/**
 * Startup of the climb: the deep link, the card and the person in focus, retried as a unit up
 * to three times (waiting 2 s, 4 s, 6 s) before giving up. Every retry is a step.
 * @returns {Promise<{ reading?: object, cardOpened: boolean, stopped?: boolean }>}
 */
async function openStartingCard(page, config, { email, step, memory, shouldStop, label, backoffMs = STARTUP_BACKOFF_MS, focusWaitMs = 8000 }) {
  const L = labelsOf(config);
  let cardOpened = false;
  for (let attempt = 0; attempt <= backoffMs.length; attempt++) {
    if (attempt > 0) {
      step(`   ${label}: retry ${attempt} of ${backoffMs.length} in ${backoffMs[attempt - 1] / 1000}s (the card did not come up)`);
      await page.waitForTimeout(backoffMs[attempt - 1]);
    }
    if (shouldStop()) return { cardOpened, stopped: true };
    step(`${label}: opening the chat with ${email}`);
    if (!(await openByEmail(page, config, email, step, memory))) continue;
    cardOpened = true;
    const reading = await readFocusWithin(page, L, focusWaitMs, shouldStop);
    if (reading) return { reading, cardOpened };
  }
  return { cardOpened };
}

/** Is the Organization tab showing `name` in focus? (Module-level twin of crawlOrgDom's focusIs.) */
async function focusNameIs(page, L, name, { tolerant = false } = {}) {
  if (!(await ensureOrgTab(page, L))) return false;
  const now = await page.evaluate(readOrgPanel, L.panel).catch(() => undefined);
  if (!now?.focus?.name) return false;
  return (tolerant ? isSameFocus : isSamePerson)(now.focus.name, name);
}

/**
 * Polls until the card shows `name` (tolerant match), re-opening the Organization tab before
 * each read. A card that has just switched can still be settling, or flash the previous person.
 */
async function settleOnName(page, L, name, waitMs, shouldStop = () => false) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (await focusNameIs(page, L, name, { tolerant: true })) return true;
    if (shouldStop() || Date.now() >= deadline) return false;
    await page.waitForTimeout(300);
  }
}

/**
 * "Start from" (DESIGN section 11): finds the person `levels` above the seed.
 *
 * Levels only ever counted DOWN, so a seed with no reports mapped nothing. Teams
 * lists the manager chain on the seed's own Organization tab (top-down); clicking
 * an entry switches the card to that person, whose card then yields the e-mail
 * the descent needs for its deep link. The descent itself is NOT touched: the
 * caller runs crawlOrgDom from the returned e-mail.
 *
 * Each step is verified, and a failure names its step, so a click that Teams
 * ignored never turns into a silently shorter crawl.
 *
 * @param {object} options
 * @param {string} options.seedEmail
 * @param {number|'top'} options.levels   1, 2, 3... levels up, or 'top' of the chain
 * @param {object} [options.graph]        every manager seen is recorded here, as in the crawl
 * @param {number} [options.switchTimeoutMs]  how long a click gets to switch the card (12 s)
 * @param {number[]} [options.startupBackoffMs]  waits before each startup retry (2 s, 4 s, 6 s)
 * @param {number} [options.settleWaitMs]  how long the climbed card gets to settle on the target (10 s)
 * @param {number} [options.focusWaitMs]  how long to wait for the person in focus per startup attempt (8 s)
 * @returns {Promise<{email?:string,emailReason?:string,name:string,chain:string[],note?:string}|{error:string}|{stopped:true}>}
 *   The e-mail is optional: the crawl starts on the open card (startOnCurrentCard), not by deep link.
 */
export async function climbFrom(
  page,
  config,
  {
    seedEmail, levels = 'top', graph, onProgress = () => {}, shouldStop = () => false, switchTimeoutMs = 12_000,
    startupBackoffMs, focusWaitMs, settleWaitMs = 10_000,
  } = {},
) {
  const step = (message) => onProgress({ type: 'step', message });
  const L = labelsOf(config);
  const fail = (what, why) => ({
    error: `climb failed at step "${what}": ${why}. Nothing was crawled. Choose Start from: This person to crawl down from the e-mail you typed.`,
  });
  const memory = { winner: undefined, stats: new Map() };
  const record = (reading, focusKey) => {
    if (graph?.people && reading?.focus) {
      recordReading(graph, reading, focusKey);
      // Saved at once: a climb that fails later must still leave the chain it read.
      saveGraph(graph);
    }
  };

  if (!seedEmail?.includes('@')) return fail('open the starting person', `"${seedEmail}" is not an e-mail`);
  if (shouldStop()) return { stopped: true };

  // Deep link + card + the person in focus, as ONE unit that is retried (startup is where
  // a fresh tab is slowest: the chat header or the card can come up late or get redrawn).
  const startup = await openStartingCard(page, config, {
    email: seedEmail, step, memory, shouldStop, label: 'climbing', backoffMs: startupBackoffMs, focusWaitMs,
  });
  if (startup.stopped) return { stopped: true };
  if (!startup.reading) {
    return fail(
      startup.cardOpened ? 'read the managers' : "open the starting person's card",
      startup.cardOpened
        ? 'the Organization tab shows nobody in focus'
        : 'the chat or the profile card did not open (check that the e-mail exists in the tenant)',
    );
  }
  const seedReading = startup.reading;
  record(seedReading, keyOf(seedReading.focus.name));

  const chain = (seedReading.managers ?? []).map((m) => m.name);
  step(`   managers above ${seedReading.focus.name}, top-down: ${chain.length ? chain.join(' > ') : 'none'}`);

  /**
   * One hop: click the nearest manager of the card on screen, verify by name that the card
   * switched (a switch can land on another tab: focusNameIs re-opens the Organization tab),
   * once more after escalating. Resolves true when the card now shows `target`.
   */
  const hopTo = async (target) => {
    let landed = false;
    for (let attempt = 0; attempt < 2 && !landed; attempt++) {
      if (shouldStop()) return false;
      if (attempt === 1 && !(await escalateClicks(page, step))) break;
      await ensureOrgTab(page, L);
      const button = await findButton(page, target, step, L);
      if (!button) break;
      const before = await page.evaluate(FOCUS_IN_PAGE, L.focus).catch(() => null);
      await button.click({ timeout: 8000 }).catch(() => {});
      await waitForFocusChange(page, before, switchTimeoutMs, L);
      landed = await focusNameIs(page, L, target.name, { tolerant: true });
      if (!landed && attempt === 0) step(`   the card did not switch to ${target.name}`);
    }
    return landed;
  };

  /** The panel of the card on screen. An empty managers list is read once more: it may still be drawing. */
  const readSettled = async () => {
    await ensureOrgTab(page, L);
    let reading = await page.evaluate(readOrgPanel, L.panel).catch(() => undefined);
    if (reading?.focus && !(reading.managers ?? []).length) {
      await page.waitForTimeout(1000);
      await ensureOrgTab(page, L);
      const again = await page.evaluate(readOrgPanel, L.panel).catch(() => undefined);
      // Only if it is still the same card: a flicker must not swap in another person's panel.
      if (again?.focus && isSameFocus(again.focus.name, reading.focus.name)) reading = again;
    }
    return reading;
  };

  // Hop by hop: always the nearest manager (the last item of the list), then read THAT card.
  let reading = seedReading;
  let target = { name: seedReading.focus.name };
  let hops = 0;
  const wanted = levels === 'top' ? Infinity : levels;
  for (;;) {
    const picked = pickClimbTarget(reading.managers, levels, hops);
    if (picked.note) step(`   ${picked.note}`);
    if (picked.index < 0) break;
    const next = reading.managers[picked.index];
    if (!next.openLabel && !next.openSelector) {
      return fail("open the manager's card", `hop ${hops + 1}: ${next.name} has no clickable entry in the managers list`);
    }
    step(`hop ${hops + 1}${wanted === Infinity ? '' : ` of ${wanted}`}: climbing to ${next.name}`);
    if (!(await hopTo(next))) {
      if (shouldStop()) return { stopped: true };
      return fail(
        "open the manager's card",
        `hop ${hops + 1}: the card never switched to ${next.name}, even after trying trusted clicks`,
      );
    }
    hops += 1;
    target = next;
    reading = (await readSettled()) ?? reading;
    if (reading.focus) record(reading, keyOf(reading.focus.name));
  }

  if (hops === 0) {
    // Already the top (or nothing to climb): the crawl simply starts at the seed.
    return { email: seedEmail, name: seedReading.focus.name, chain, hops };
  }

  // From here the person is the one the CARD calls itself: the managers list may spell the name
  // differently (one surname fewer, other order), and everything below must match the card.
  const listName = target.name;
  const cardName = reading.focus?.name ?? listName;

  /**
   * The climbed card shows `cardName`: polled (it may still be settling, or flash the previous
   * person), and if it stays wrong the LAST hop is re-run once (re-read the panel the card shows
   * now, click the managers entry that matches the person) before giving up. Never a deep link.
   */
  const confirmLanded = async () => {
    if (await settleOnName(page, L, cardName, settleWaitMs, shouldStop)) return true;
    step(`   the card on screen is not ${cardName}'s; repeating the last hop once`);
    await ensureOrgTab(page, L);
    const now = await page.evaluate(readOrgPanel, L.panel).catch(() => undefined);
    const entry = (now?.managers ?? []).find((m) => isSameFocus(m.name, listName));
    if (!entry || !(await hopTo(entry))) return false;
    return settleOnName(page, L, cardName, settleWaitMs, shouldStop);
  };
  if (!(await confirmLanded())) {
    if (shouldStop()) return { stopped: true };
    return fail("confirm the climbed person's card", `the card never settled on ${cardName}, even after repeating the last hop`);
  }

  // The e-mail comes from the card itself. It is NOT needed to descend (the crawl starts
  // on the open card); it only lets a lost "back" be recovered by deep link. A card that
  // still shows somebody else, or an address that does not look like the person's, is
  // tried once more after escalating, then left unconfirmed with the reason.
  let email;
  let emailReason;
  for (let attempt = 0; attempt < 2 && !email; attempt++) {
    if (shouldStop()) return { stopped: true };
    if (attempt === 1) await escalateClicks(page, step);
    const details = await collectDetails(page, step, false, cardName, L).catch(() => undefined);
    if (details && details.name && !isSameFocus(cardName, details.name)) {
      emailReason = 'the card shows somebody else';
      continue;
    }
    email = details ? chooseEmail(cardName, details, { own: [seedEmail] }).email : undefined;
    if (!email) {
      const why = explainEmails(cardName, details ?? {}, { own: [seedEmail] });
      emailReason = why.reason ?? 'none visible';
      if (attempt === 1) step(`   ${why.line}`);
    }
  }
  if (!email) {
    step(`   could not confirm ${cardName}'s e-mail (${emailReason}); the crawl starts on the open card without it`);
  }

  // Reading the tabs can leave the card on another tab, or drifting: settle again, so the crawl
  // that follows starts on the right card with the Organization tab up.
  if (!(await confirmLanded())) {
    if (shouldStop()) return { stopped: true };
    return fail("confirm the climbed person's card", `after reading the card, it no longer shows ${cardName}`);
  }

  return { email, emailReason: email ? undefined : emailReason, name: cardName, chain, hops };
}

/**
 * `maxDepth` accepts Infinity: it descends while there are direct reports. In
 * that mode the only brake is `maxPeople`, and hitting it is reported in
 * `limitReached`: a crawl that stops at the cap is incomplete, and whoever
 * reads it needs to know.
 *
 * @returns {Promise<{visited:number,total:number,truncated:string[],limitReached:boolean,lostBranches:number}>}
 */
export async function crawlOrgDom({
  page,
  config,
  graph,
  seedEmail,
  ownEmails,
  startOnCurrentCard,
  reopenRoot,
  startupBackoffMs = STARTUP_BACKOFF_MS,
  startSettleMs = 10_000,
  focusCeilingMs = 12_000,
  maxDepth = 1,
  maxPeople = 50,
  full = false,
  onProgress = () => {},
  shouldStop = () => false,
}) {
  const step = (message) => onProgress({ type: 'step', message });
  const L = labelsOf(config);
  const visited = new Set();
  const truncated = new Set();
  const rechecks = new Map();
  let visitedCount = 0;
  let limitReached = false;
  let lostBranches = 0;
  let recovered = 0;
  let namesakes = 0;
  let rechecksSpent = 0;
  let rechecksDenied = 0;
  let skipped = 0;

  // Which trigger opens the profile card on this tenant. Learned the first time
  // and reused for the rest of the crawl.
  const cardState = { winner: undefined, stats: new Map() };
  // Who is in focus when we are on the starting person. It is the confirmation
  // that allows resuming the crawl without reloading Teams.
  let seedFocus;
  // How long it usually takes for the card to show another person on this
  // machine. Without it, every failed switch costs the whole ceiling.
  const focusPace = adaptivePace({ ceiling: focusCeilingMs, floor: Math.min(3000, focusCeilingMs) });
  // Which way of opening a person's card worked last (see openReport).
  const openMemory = { via: undefined };
  // How often "Back to previous profile" really returned to the parent.
  const backStats = { ok: 0, failed: 0, said: false };

  /**
   * Where the time went.
   *
   * "Why does it take so long?" only has an honest answer with measurement: the
   * stages cost orders of magnitude apart and intuition gets wrong which one is
   * expensive. This goes to the log and to the end of the crawl.
   */
  const timing = { details: 0, lists: 0, photos: 0, navigation: 0, recovery: 0, start: 0 };
  // Switching profiles became 78% of the time, and a ceiling that blows and a
  // wait that takes long are OPPOSITE problems: the first is solved by lowering
  // the number, the second is not solved by waiting less. Without separating
  // the two, the next adjustment would be a guess.
  const switches = { ok: 0, msOk: 0, timedOut: 0, msTimedOut: 0 };
  const recordSwitch = (ms, succeeded) => {
    if (succeeded) { switches.ok += 1; switches.msOk += ms; }
    else { switches.timedOut += 1; switches.msTimedOut += ms; }
  };
  const startedAt = Date.now();
  const timed = async (bucket, task) => {
    const t0 = Date.now();
    try {
      return await task();
    } finally {
      timing[bucket] += Date.now() - t0;
    }
  };

  /** Did we reach the cap? Records it, so the end of the crawl can warn. */
  const isFull = () => {
    if (visitedCount < maxPeople) return false;
    limitReached = true;
    return true;
  };

  /**
   * Is it worth reopening this already visited name to check whether it is
   * another person?
   *
   * We only spend a reopening when there is a reason: the name appears twice in
   * the same list, or appears under a different manager from the one we
   * already had. In a tree, those two situations are exactly the namesake
   * signal.
   */
  const canRecheck = (key) => {
    const spent = rechecks.get(key) ?? 0;
    if (spent >= RECHECKS_PER_NAME || rechecksSpent >= RECHECKS_TOTAL) {
      rechecksDenied++;
      return false;
    }
    rechecks.set(key, spent + 1);
    rechecksSpent++;
    return true;
  };

  // E-mail that can reopen the root by deep link (recovery when "back" is lost).
  // Known up front, or learned from the root's own card; with none, a lost branch is
  // reported instead of restarted from somebody else.
  let rootEmail = seedEmail?.includes('@') ? seedEmail : undefined;

  // The traversal enters through the deep link, which only accepts an e-mail. A
  // name resolved to an internal identifier is no use here, so better say so
  // plainly. (Not needed when the crawl starts on the card already open.)
  if (!startOnCurrentCard?.name && !seedEmail?.includes('@')) {
    return {
      error: `"${seedEmail}" is not an e-mail. The crawl starts from a chat deep link, which requires the person's full e-mail.`,
    };
  }

  const startT = Date.now();
  if (startOnCurrentCard?.name) {
    // Started from a climb: the card already shows the root. No deep link, no chat check,
    // no card opening; confirm who is on it, make sure the Organization tab is up.
    step(`starting on the open card of ${startOnCurrentCard.name}`);
    if (!(await settleOnName(page, L, startOnCurrentCard.name, startSettleMs, shouldStop))) {
      return {
        error: `the card on screen is not ${startOnCurrentCard.name}'s, so the crawl did not start (it never falls back to the typed e-mail, that would restart from the wrong person).`,
      };
    }
  } else {
    // Deep link + chat + card, retried as a unit (waiting 2 s, 4 s, 6 s): a fresh tab is
    // slowest on its first load, and a card opened too early can be redrawn away.
    let failure;
    for (let attempt = 0; attempt <= startupBackoffMs.length; attempt++) {
      if (attempt > 0) {
        step(`   retry ${attempt} of ${startupBackoffMs.length} in ${startupBackoffMs[attempt - 1] / 1000}s (${failure})`);
        await page.waitForTimeout(startupBackoffMs[attempt - 1]);
        if (shouldStop()) break;
      }
      step(`opening the chat with ${seedEmail}`);
      await page.goto(await deepLink(page, config, seedEmail), {
        waitUntil: 'domcontentloaded',
        timeout: 45_000,
      });
      // Ready when the chat header exists, not after a fixed 4s.
      await page
        .locator('[data-tid="chat-title"], [data-tid="chat-title-avatar"], [data-tid^="participant-"]')
        .first()
        .waitFor({ state: 'visible', timeout: attempt === 0 ? 30_000 : 15_000 })
        .catch(() => {});

      if (!(await chatIsOpen(page))) {
        failure = 'chat did not open';
        continue;
      }
      if (!(await openProfileCard(page, config, step, cardState))) {
        failure = 'card did not open';
        continue;
      }
      failure = undefined;
      break;
    }

    if (failure === 'chat did not open') {
      return {
        error: `the chat with ${seedEmail} did not open. Check that the e-mail exists in the tenant: the deep link does not complain about a nonexistent e-mail, it just loads nothing.`,
      };
    }
    if (failure) {
      const candidates = await inspectHeader(page);
      step('no strategy opened the card. Clickable elements at the top of the screen:');
      for (const c of candidates.slice(0, 18)) {
        step(`   <${c.tag}> data-tid=${c.tid ?? '-'} aria-label=${c.label ?? '-'}`);
      }
      // If Teams runs in a language the labels do not cover, the org tab is on
      // screen under another name: this line is what to copy into the editor.
      step(`   ${await labelDiagnostics(page, L)}`);
      return {
        error: 'could not open the profile card. The list above shows what was clickable: the right trigger is among them. If your Teams is not in English or Portuguese, the tab names in the "labels tried" line are what to add under Advanced: Teams language and labels.',
        candidates,
      };
    }
  }

  timing.start = Date.now() - startT;

  /** Is the card on screen showing `name` on the Organização tab? */
  const focusIs = async (name) => {
    if (!(await ensureOrgTab(page, L))) return false;
    const now = await page.evaluate(readOrgPanel, L.panel).catch(() => undefined);
    return Boolean(now?.focus?.name) && isSamePerson(now.focus.name, name);
  };

  /**
   * Puts the card back on the last node of `path` after Teams lost its stack.
   *
   * Reopening only the seed used to end the branch for every node below level
   * 0: each manager on the way up found no "back" either, so a single loss
   * dropped the whole subtree under the seed's direct report. Here the node
   * itself is reached again, so only the hop that failed is paid for.
   */
  async function returnTo(path) {
    // The root can only be reopened by deep link if its e-mail is known.
    // (or, when a climb started the crawl and the root has no e-mail, by repeating the climb)
    for (const anchor of recoveryAnchors(path).filter((a) => a !== 0 || rootEmail || reopenRoot)) {
      if (shouldStop()) return false;
      const opened =
        anchor === 0
          ? rootEmail
            ? await reopenSeed(page, config, rootEmail, step, cardState, seedFocus)
            : await Promise.resolve(reopenRoot()).catch(() => false)
          : await openByEmail(page, config, path[anchor].email, step, cardState);
      if (!opened || !(await focusIs(path[anchor].name))) {
        step(`   could not reopen ${path[anchor].name}'s card${anchor ? '; trying further up' : ''}`);
        continue;
      }

      let reached = true;
      for (const hop of path.slice(anchor + 1)) {
        if (!hop.report) {
          reached = false;
          break;
        }
        const focusBefore = await page.evaluate(FOCUS_IN_PAGE, L.focus).catch(() => null);
        const hopped = await openReport(page, hop.report, {
          step, L, before: focusBefore, limitMs: focusPace.limit(), row: hop.descends !== false, memory: openMemory,
          escalate: () => escalateClicks(page, step),
        });
        if (!hopped.found) {
          reached = false;
          break;
        }
        if (!(await focusIs(hop.name))) {
          reached = false;
          break;
        }
      }
      if (reached) {
        const hops = path.length - 1 - anchor;
        step(`   back on ${path.at(-1).name} (from ${path[anchor].name}${hops ? `, ${hops} click(s) down` : ''})`);
        return true;
      }
      step(`   lost the way down from ${path[anchor].name}`);
    }
    return false;
  }

  /**
   * Reads the current panel and descends into the direct reports.
   *
   * `descend` separates "this branch continues" from "I opened the profile just
   * to get the data". The starting person's managers and peers fall in the
   * second case: they go into the graph, but do not open new branches.
   *
   * `origin` says where we came from: the manager whose list brought us here
   * and the key his panel recorded for this person. If the e-mail reveals
   * another person, that is where the wrong edge is corrected.
   *
   * `trail` is the path from the seed to the manager, and `openedBy` the entry
   * of his panel that opened this person: what `returnTo` replays when Teams
   * loses its own "back".
   */
  /**
   * The LOCATION INVARIANT: before any action that depends on the card on screen (reading details,
   * finding the reports' rows, opening the next report), the card must be the one of the last person
   * of `path`, on a profile (the Organization tab exists: the chat view has none). When it is not, go
   * back to that person (deep link by e-mail, else the path from the nearest ancestor with one, else a
   * repeated climb) before doing anything. Cheap when already there.
   */
  async function ensureOn(path, why) {
    const node = path.at(-1);
    if (await focusIs(node.name)) return true;
    step(`   not on ${node.name}'s card (${why}); going back to it`);
    return timed('recovery', () => returnTo(path));
  }

  async function visit(depth, descend = true, origin = undefined, trail = [], openedBy = undefined) {
    if (shouldStop() || isFull()) return;

    // The card opens on Overview. Read that and Contact first, then open
    // Organization once for the reporting list. Doing it the other way around
    // clicks Organization, leaves it for the profile tabs, and clicks it again.
    const where = await readTabState(page, L);
    let prefetched;
    if (where === 'content') {
      const clickedKey = openedBy?.name ? keyOf(openedBy.name) : null;
      if (!(clickedKey && wasReadBefore(graph, visited, clickedKey))) {
        const expectedName = openedBy?.name || (await page.evaluate(cardTitle).catch(() => null));
        prefetched = await timed('details', () =>
          collectVerified({
            collect: () => collectDetails(page, step, false, expectedName, L).catch(() => undefined),
            expectedName,
            escalate: () => escalateClicks(page, step),
            step,
          }),
        );
      }
    }
    if (where !== 'org') await ensureOrgTab(page, L);

    // Before reading: open what the interface collapsed, otherwise the reading lies.
    await timed('lists', () => expandLists(page, step, L));

    let reading = await readOrgPanelAll(page, L, step);
    // The chat link can confirm a card and then rebuild the page, so the panel
    // we just opened is already gone. One more open reads the card that stayed.
    if (!reading?.focus && depth === 0) {
      step('panel without a person in focus; opening the card once more');
      if (await openProfileCard(page, config, step, cardState)) {
        // The first read may have been a card the chat then wiped. Drop it
        // and read the card that stayed, from the org panel.
        prefetched = undefined;
        await ensureOrgTab(page, L);
        await timed('lists', () => expandLists(page, step, L));
        reading = await readOrgPanelAll(page, L, step);
      }
    }
    if (!reading?.focus) {
      // A click can land on the chat (no Organization tab, no person in focus).
      // Hand it back so the parent returns to its own card and tries once more.
      if (depth > 0 && openedBy) {
        step(`   ${openedBy.name}'s card is not a profile (chat, or empty); trying once more from the parent`);
        return 'desync';
      }
      step('panel without a person in focus, going back');
      step(`   ${await labelDiagnostics(page, L, { sections: true, seenSections: reading?.sectionsSeen, name: reading?.focus?.name })}`);
      return;
    }

    // The click that brought us here must have landed on the person we clicked. A card of somebody
    // with no word in common is a desync (a stray open, a Back that went elsewhere): hand it back to the
    // parent, which goes back to its own card and tries once more.
    if (depth > 0 && openedBy && !sharesName(reading.focus.name, openedBy.name)) {
      step(`   the card on screen is ${reading.focus.name}'s, not ${openedBy.name}'s (the click landed elsewhere)`);
      return 'desync';
    }

    if (depth === 0 && !seedFocus) {
      seedFocus = (await page.evaluate(FOCUS_IN_PAGE, L.focus).catch(() => null)) ?? undefined;
    }

    // If we are not going to descend from here, there is no reason to go back
    // to the Organização tab after reading the details: it saves a click and a wait.
    const needsOrgTab = (descend && depth < maxDepth) || (full && depth === 0);

    // Enrichment: the card's other tabs bring e-mail and phone, which the org
    // chart panel does not have. It comes BEFORE deciding who this person is,
    // because the e-mail is the only tiebreaker we have between two namesakes;
    // while it arrived afterwards, the second "Silva, Joao" was discarded as a
    // repeat without ever being compared with the first.
    // Profile already read in a previous crawl, with an e-mail in the graph:
    // reopening the tabs to reread the same data is the most expensive step of
    // the crawl, and the second run was paying that price in full again. A
    // name already known as ambiguous does not take the shortcut: there the
    // e-mail is what needs checking.
    const likelyKey = keyOf(reading.focus.name);
    const known = graph.people[likelyKey];
    const alreadyRead = wasReadBefore(graph, visited, likelyKey);

    // Where this person sits, for getting back to them when Teams shows somebody else. Their e-mail
    // is used the moment it is known (a deep link is cheaper than replaying a path).
    const pathToHere = [
      ...trail,
      { name: reading.focus.name, email: depth === 0 ? rootEmail : known?.email, report: openedBy },
    ];

    let details;
    if (alreadyRead) {
      step(`   ${reading.focus.name} was already read in a previous crawl; I did not reopen the tabs`);
    } else if (prefetched) {
      details = prefetched;
    } else {
      // Is the card left on screen really this person's? When the click fails,
      // the previous card stays open and everything on it (e-mail, phone, area)
      // would end up in the profile of someone who was never opened. In the CSV
      // this showed up as the e-mail of whoever ran the crawl filling the
      // "manager" column for half the organization.
      // LOCATION INVARIANT: details are read only from this person's own card.
      if (!(await ensureOn(pathToHere, 'before reading the details'))) {
        step(`   could not get back to ${reading.focus.name}'s card; ending this branch`);
        lostBranches++;
        return;
      }
      details = await timed('details', () =>
        collectVerified({
          collect: () => collectDetails(page, step, needsOrgTab, reading.focus.name, L).catch(() => undefined),
          expectedName: reading.focus.name,
          escalate: () => escalateClicks(page, step),
          recover: () => timed('recovery', () => returnTo(pathToHere)),
          step,
        }),
      );
    }

    if (details?.scope === 'document') {
      step('   could not find the profile card on screen; read the whole page and checked everything by name');
    }

    const fromCard = details ? mapFields(details.fields, L.src) : undefined;
    const fromLines = details ? classifyLines(details.lines, reading.focus.name, L.src) : undefined;
    const own = ownEmails ?? [seedEmail];
    const email = details ? chooseEmail(reading.focus.name, details, { own }).email : undefined;

    // An empty field with a reason on screen is worth more than a field filled
    // with someone else's address. We only say so when there was an e-mail and
    // it was rejected.
    if (details && !email && details.emails.length) {
      step(`   the e-mail on screen does not look like ${reading.focus.name}'s; left it blank`);
    }
    if (details && (!email || details.emails.length > 1)) {
      step(`   ${explainEmails(reading.focus.name, details, { own }).line}`);
    }
    if (depth === 0 && !rootEmail && email) rootEmail = email;

    const identity = resolveIdentity(graph, { name: reading.focus.name, email });
    const key = identity.key;

    if (visited.has(key)) {
      step(`   ${reading.focus.name} was already read in this crawl`);
      return;
    }
    visited.add(key);
    visitedCount++;

    if (identity.collision) {
      namesakes++;
      step(`   WARNING: another person named ${reading.focus.name}. Separating the two.`);
    }

    // Which of the direct reports were already in the graph under ANOTHER
    // manager. It has to be read before recording the reading: applyRelation
    // overwrites managerKey, and afterwards the change could no longer be
    // noticed, and it is one of the two signs that two equal names may be two
    // people.
    const previousManager = new Map();
    for (const p of reading.directReports ?? []) {
      const k = keyOf(p.name);
      if (graph.people[k]?.managerKey !== undefined) previousManager.set(k, graph.people[k].managerKey);
    }

    const summary = recordReading(graph, reading, key);
    upsertPerson(graph, { key, crawledAt: new Date().toISOString(), depth: depth });

    if (identity.collision) {
      markNamesakes(graph, key, identity.siblings);
      // The manager's panel recorded the edge with the name's key, not knowing
      // there were two people in it. Now we know which is which.
      if (origin) {
        reassignReport(graph, {
          managerKey: origin.managerKey,
          from: identity.nameKey,
          to: key,
          exclusive: origin.exclusive,
        });
        restoreOwnerManager(graph, origin, identity.nameKey);
      }
    }
    // A name already known as ambiguous and with no e-mail to break the tie: it
    // goes into the graph, but flagged. Better a node with declared doubt than
    // a guess.
    if (identity.ambiguous) upsertPerson(graph, { key, identidadeIncerta: true });

    await timed('photos', () => collectPhotos(page, graph, reading, step, key).catch(() => 0));

    if (details) {
      // The label/value pairs rule; the line heuristics are only a fallback.
      upsertPerson(graph, {
        key,
        crawledAt: new Date().toISOString(),
        depth: depth,
        email,
        phone: fromCard.phone ?? details.phones[0],
        phoneLabel: fromCard.phoneLabel,
        jobTitle: fromCard.jobTitle ?? reading.focus.jobTitle ?? fromLines.jobTitle,
        department: fromCard.department ?? fromLines.department,
        officeLocation: fromCard.officeLocation ?? fromLines.officeLocation,
        company: fromCard.company,
        // Unlabelled addresses seen around the card are NOT stored: some tenants show the
        // signed-in user's address on every card, and the extension cannot always know who
        // that is (live e2e caught it on the climbed person's record). An address under a
        // label of this card is kept: the e-mail itself, or a labelled one in `campos`.
        // Everything the card shows that has no field of its own goes here.
        campos: Object.keys(fromCard.extras).length ? fromCard.extras : undefined,
      });
    }

    saveGraph(graph);

    onProgress({
      type: 'found',
      label: reading.focus.name,
      people: summary.people,
      reports: reading.directReports.length,
    });
    // A truncated peers list is not a loss: it does not go into the org chart.
    // Warning about it led people to think hierarchy was missing when it was not.
    for (const warning of reading.truncated ?? []) {
      if (L.rx.peersMore.test(warning)) continue;
      if (L.rx.truncatedPeople.test(warning)) truncated.add(warning);
    }

    // Direct reports descend the tree. Managers and peers, in full mode, are
    // visited only to fill in their data, without opening new branches, or the
    // crawl would grow out of control.
    const toVisit = [];
    const retriedOnce = new Set();
    if (descend && depth < maxDepth) {
      for (const p of reading.directReports) toVisit.push({ person: p, descends: true });
    }
    // Managers yes, peers no: a manager is part of the reporting chain, a
    // "person who works with" is part of no structure. Opening each peer's
    // profile cost a whole cycle of clicks per person who then did not even
    // make it into the org chart.
    if (full && depth === 0) {
      for (const p of reading.managers) toVisit.push({ person: p, descends: false });
    }
    if (toVisit.length === 0) return;

    // Where this node sits, for finding the way back to it. The e-mail is what
    // lets the deep link reopen it directly; an earlier crawl's counts too.
    const here = {
      name: reading.focus.name,
      email: depth === 0 ? (rootEmail ?? email) : (email ?? graph.people[key]?.email),
      report: openedBy,
    };
    const path = [...trail, here];

    // How many entries of the direct reports list share the same name. Two is
    // the hardest case: two namesakes under the SAME manager.
    const inList = new Map();
    for (const p of reading.directReports ?? []) {
      const k = keyOf(p.name);
      inList.set(k, (inList.get(k) ?? 0) + 1);
    }

    for (const { person: report, descends } of toVisit) {
      if (shouldStop() || isFull()) return;
      if (!report.openSelector && !report.openLabel) continue;

      const childKey = keyOf(report.name);
      const repeatedInList = descends && (inList.get(childKey) ?? 0) > 1;
      const changedManager = previousManager.has(childKey) && previousManager.get(childKey) !== key;

      // An already visited name is only worth reopening when there is reason to
      // suspect it is another person. Without this check, the second namesake
      // was discarded here, before any e-mail existed to compare them.
      if (visited.has(childKey)) {
        const suspicious = repeatedInList || changedManager;
        if (!suspicious || !canRecheck(childKey)) continue;
        step(`   ${report.name} appeared before; checking whether it is the same person`);
      }

      // The reports' rows are only on this person's card: be on it before looking for one.
      if (!(await ensureOn(path, `before opening ${report.name}`))) {
        step(`   could not get back to ${here.name}; ending this branch`);
        lostBranches++;
        return;
      }

      step(`${descends ? 'level ' + (depth + 1) : 'details'}: opening the profile of ${report.name}`);

      const focusBefore = await page.evaluate(FOCUS_IN_PAGE, L.focus).catch(() => null);
      let opened = { found: false, switched: false };
      await timed('navigation', async () => {
        const t0 = Date.now();
        opened = await openReport(page, report, {
          step, L, before: focusBefore, limitMs: focusPace.limit(), row: descends, memory: openMemory,
          escalate: () => escalateClicks(page, step),
        });
        if (!opened.found) return;
        recordSwitch(Date.now() - t0, opened.switched);
        if (opened.switched) focusPace.record(Date.now() - t0);
      });

      if (!opened.found) {
        step(`   ${report.name}'s row vanished from the screen, skipping`);
        // What the page held at that moment: a copy that exists but is hidden,
        // no copy at all, or another profile on screen (the "back" did not
        // land). Each one has a different fix, and guessing cost two rounds.
        const seen = await page
          .evaluate((label) => {
            const all = Array.from(document.querySelectorAll('[aria-label]')).filter(
              (el) => el.getAttribute('aria-label') === label,
            );
            const shown = all.filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 2 && r.height > 2;
            });
            return { all: all.length, shown: shown.length };
          }, report.rowLabel ?? report.openLabel ?? '')
          .catch(() => null);
        const onScreen = await page.evaluate(FOCUS_IN_PAGE, L.focus).catch(() => null);
        step(
          `   (${seen?.all ?? '?'} with that label in the page, ${seen?.shown ?? '?'} visible; ` +
            `profile on screen: ${onScreen ?? 'none'})`,
        );
        skipped++;
        continue;
      }

      // Switching profile usually resets the tab to "Visao geral".
      // Confirm the card, but do not select Organization yet: visit reads
      // Overview and Contact first, then opens Organization once.
      if (await cardConfirmed(page, L)) {
        // The origin only follows the direct reports: it is the one edge this
        // panel states without ambiguity, and therefore the only one we know
        // how to correct.
        const childOrigin = descends
          ? { managerKey: key, exclusive: !repeatedInList, previousManagerKey: previousManager.get(childKey) }
          : undefined;
        const outcome = await visit(depth + 1, descends, childOrigin, path, report);
        // The click landed on somebody else: one more try, after going back to this person's card.
        if (outcome === 'desync' && !retriedOnce.has(childKey)) {
          retriedOnce.add(childKey);
          toVisit.push({ person: report, descends });
        } else if (outcome === 'desync') {
          skipped++;
        }
      } else {
        step(`   the Organização tab did not open for ${report.name} (a chat view, or a card without that tab)`);
        step(`   ${await labelDiagnostics(page, L, { name: report.name })}`);
        // Not on a profile: back to this person's card (below), and one more try at the report.
        if (!retriedOnce.has(childKey)) {
          retriedOnce.add(childKey);
          toVisit.push({ person: report, descends });
        } else {
          skipped++;
        }
      }

      // The click may never have left this node: the switch timed out and the
      // child's visit read us again. Pressing "back" then would leave it.
      if (await focusIs(here.name)) continue;

      const goBack = page.getByLabel(L.rx.backButton).filter({ visible: true }).first();
      // "Back" is on screen but on the real tenant it returned to the parent only 2 times in 8. Once it
      // has failed three times and at least twice as often as it worked, stop paying its wait for each
      // sibling and reopen the parent directly (by its e-mail, or by the path), which is what follows anyway.
      const backGivenUp = backStats.failed >= 3 && backStats.failed >= 2 * backStats.ok;
      if (backGivenUp && !backStats.said) {
        backStats.said = true;
        step(`   "back" has not worked ${backStats.failed} of ${backStats.failed + backStats.ok} times; reopening the parent directly from now on`);
      }
      if (!backGivenUp && (await goBack.isVisible().catch(() => false))) {
        await timed('navigation', async () => {
          const focusBeforeBack = await page.evaluate(FOCUS_IN_PAGE, L.focus).catch(() => null);
          await goBack.click({ timeout: 5000 }).catch(() => {});
          const backT = Date.now();
          const wentBack = await waitForFocusChange(page, focusBeforeBack, Math.min(focusPace.limit(), 6000), L);
          recordSwitch(Date.now() - backT, wentBack);
          if (!wentBack) step('   "back" did not change the profile on screen');
          if (wentBack) focusPace.record(Date.now() - backT);
        });
        // The next button is looked for on THIS panel, so "back" landing on
        // another profile (or several levels up) has to be caught here.
        if (await focusIs(here.name)) {
          backStats.ok += 1;
          continue;
        }
        backStats.failed += 1;
        step(`   "back" did not land on ${here.name}; finding the way back`);
      } else if (backGivenUp) {
        step(`   reopening ${here.name} without "back"`);
      } else {
        step(`   no "Voltar ao perfil anterior"; finding the way back to ${here.name}`);
      }

      // Teams lost its stack. Ending the branch here dropped every report still
      // left on this node AND on each manager above it, since none of them had a
      // "back" either: one loss cost the seed's whole subtree. Getting back onto
      // this node keeps the loss to the hop that failed.
      if (!(await timed('recovery', () => returnTo(path)))) {
        // Whoever was left behind is not a detail -- in a crawl with no level
        // limit it can be a whole directorate, so we count it to warn at the end.
        step(`   could not get back to ${here.name}; ending this branch`);
        lostBranches++;
        return;
      }
      recovered++;
    }
  }

  await visit(0);
  saveGraph(graph);

  return {
    visited: visitedCount,
    total: Object.keys(graph.people).length,
    truncated: [...truncated],
    limitReached,
    lostBranches,
    recovered,
    namesakes,
    unverifiedNamesakes: rechecksDenied,
    skipped,
    timing: { ...timing, total: Date.now() - startedAt },
    switches,
    // Triggers that were tried several times and never opened anything.
    // Removing them from the configuration saves their time in EVERY future
    // crawl -- and without this list there was no way to know which they were.
    uselessTriggers: [...cardState.stats.entries()]
      .filter(([, e]) => e.successes === 0 && e.attempts >= 3)
      .map(([selector, e]) => ({ selector, attempts: e.attempts })),
  };
}
