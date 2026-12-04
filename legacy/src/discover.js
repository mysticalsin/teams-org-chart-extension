/**
 * Calibration step -- observer mode.
 *
 *   npm run discover
 *
 * Opens Teams with your session and keeps watching the screen while YOU
 * navigate by hand. There is no need to press anything at the right moment: it
 * takes a snapshot every few seconds and keeps the first one in which the org
 * chart shows up.
 *
 * The goal is just one: to find out how the "Organization" tab is drawn in YOUR
 * tenant, so we stop guessing selectors.
 *
 * Texts are replaced by «text» and long aria-labels cut to «name» before
 * leaving here: what matters is the structure (tags, data-tid, role), not the
 * name of whoever appears on screen. Network responses are stored as their URL
 * (no query string), status and the shape of the body (keys, never values).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { openTeams, loadConfig, waitForLogin } from './browser.js';
import { companyPath } from './companies.js';
import { ResponseCapture } from './capture.js';
import { extractOrgData } from './extract.js';
import { describeResponse } from './shape.js';
import { parseArgs } from './prompt.js';

const args = parseArgs();
const TARGET = String(args.tab ?? 'Organization');
const SECONDS = Number(args.seconds ?? 240);
const outDir = companyPath('discovery');

/* --- runs inside the page --------------------------------------------- */
const inspect = (target) => {
  // Only a short single word with no @ survives; anything else may be a name or e-mail.
  const redactLabel = (value) =>
    value.length > 22 || /\s|@/.test(value) ? '«name»' : value;
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const attrs = (el) =>
    ['data-tid', 'role', 'aria-label', 'aria-selected', 'type'].reduce((acc, name) => {
      const value = el.getAttribute(name);
      if (!value) return acc;
      // aria-label may carry a person's name ("Chat with ..."): keep only a prefix.
      acc[name] = name === 'aria-label' ? redactLabel(value) : value.slice(0, 80);
      return acc;
    }, {});

  // Skeleton with the text redacted: preserves the structure, discards the content.
  const skeleton = (el, depth = 0) => {
    if (depth > 5 || !isVisible(el)) return '';
    const tag = el.tagName.toLowerCase();
    const pairs = Object.entries(attrs(el))
      .map(([k, v]) => ` ${k}="${v}"`)
      .join('');
    const children = Array.from(el.children).filter(isVisible).slice(0, 10);
    const hasText = Array.from(el.childNodes).some(
      (n) => n.nodeType === 3 && n.textContent.trim(),
    );
    const inside = children.length
      ? children.map((f) => skeleton(f, depth + 1)).join('')
      : hasText
        ? '«text»'
        : '';
    return `<${tag}${pairs}>${inside}</${tag}>`;
  };

  const ancestors = (el) => {
    const out = [];
    let current = el.parentElement;
    for (let i = 0; i < 6 && current; i++) {
      out.push({ tag: current.tagName.toLowerCase(), ...attrs(current) });
      current = current.parentElement;
    }
    return out;
  };

  const labelOf = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);

  // Broad match: any leaf whose text RESEMBLES the target. Requiring exact text
  // is what made me miss it before.
  const targetNorm = target.toLowerCase().slice(0, 6);
  const matches = Array.from(document.querySelectorAll('*'))
    .filter((el) => isVisible(el) && el.children.length <= 1)
    .filter((el) => labelOf(el).toLowerCase().includes(targetNorm))
    .slice(0, 8)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      // Only a tab's own label is an interface string; anything else may be a name.
      text: el.closest('[role="tab"]') ? labelOf(el) : '«text»',
      ...attrs(el),
      clickable: Boolean(el.closest('button, [role="button"], [role="tab"], [tabindex], a')),
      ancestors: ancestors(el),
    }));

  // Tab labels are interface strings ("Chat", "Files"), not personal data.
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'))
    .filter(isVisible)
    .map((el) => ({ text: labelOf(el), ...attrs(el) }));

  return {
    url: location.origin + location.pathname,
    foundTarget: matches.length > 0,
    targets: matches,
    tabs,
    // The profile card is a NATIVE <dialog>, not a [role="dialog"].
    dialogs: Array.from(document.querySelectorAll('dialog, [role="dialog"], [role="complementary"]'))
      .filter(isVisible)
      .map((el) => ({ ...attrs(el), skeleton: skeleton(el).slice(0, 4000) })),
  };
};

/** Photographs the open panel at greater depth, to design the scraper. */
const snapshotPanel = () => {
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  // People's names live inside aria-label ("Iniciar um chat com Fulano"), so
  // labels are dropped unless they are one short word with no @.
  const attrs = (el) =>
    ['data-tid', 'role', 'aria-label'].reduce((acc, name) => {
      const value = el.getAttribute(name);
      if (!value) return acc;
      acc[name] =
        name === 'aria-label'
          ? value.length > 22 || /\s|@/.test(value)
            ? '«name»'
            : value
          : value.slice(0, 60);
      return acc;
    }, {});

  const skeleton = (el, depth = 0) => {
    if (depth > 9 || !isVisible(el)) return '';
    const tag = el.tagName.toLowerCase();
    const pairs = Object.entries(attrs(el))
      .map(([k, v]) => ` ${k}="${v}"`)
      .join('');
    const children = Array.from(el.children).filter(isVisible).slice(0, 12);
    const hasText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim());
    const inside = children.length
      ? children.map((f) => skeleton(f, depth + 1)).join('')
      : hasText
        ? '«text»'
        : '';
    return `<${tag}${pairs}>${inside}</${tag}>`;
  };

  // Anchoring on the <dialog> failed: it does not always exist or pass the
  // visibility test. The tab, however, always exists -- so we climb from it.
  const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) =>
    /organiza/i.test(el.textContent || ''),
  );
  if (!tab) return { error: 'could not find the Organização tab at the time of the snapshot' };

  const tablist = tab.closest('[role="tablist"]') ?? tab.parentElement;

  // A tab's content lives in the tabpanel. Climbing from the tablist caught the
  // card header, not the org chart.
  let panel = Array.from(document.querySelectorAll('[role="tabpanel"]')).filter(isVisible)[0];
  if (!panel) {
    panel = tablist?.parentElement?.nextElementSibling ?? tablist;
    for (let i = 0; i < 4 && panel?.parentElement; i++) {
      if (panel.querySelectorAll('*').length > 120) break;
      panel = panel.parentElement;
    }
  }

  const people = panel.querySelectorAll('img, [data-tid*="avatar" i], [class*="avatar" i]').length;

  return {
    selectedTab: tab.getAttribute('aria-selected'),
    tabText: (tab.textContent || '').trim().slice(0, 40),
    people,
    totalElements: panel.querySelectorAll('*').length,
    skeleton: skeleton(panel).slice(0, 30000),
    tabpanels: document.querySelectorAll('[role=\"tabpanel\"]').length,
    // Safety net: if the cut is wrong, we still have the page's <dialog>s.
    dialogsInPage: document.querySelectorAll('dialog').length,
  };
};

/* --- observation loop -------------------------------------------------- */
const config = loadConfig();
const { context, page } = await openTeams();

await page.goto(config.teamsUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
console.log('\nChecking the session...');
await waitForLogin(page, config, { timeoutMs: 5 * 60_000 });

const capture = new ResponseCapture(page, { patterns: [] }).start();

console.log('\n' + '='.repeat(64));
console.log('NOW IT IS UP TO YOU, IN THE CHROME WINDOW:');
console.log('  1. open the profile of someone who has a manager and direct reports');
console.log(`  2. click the "${TARGET}" tab`);
console.log('  3. leave the org chart on screen and wait');
console.log('');
console.log(`I look at the screen every 3s for up to ${SECONDS}s and tell you when I find it.`);
console.log('You do not need to press anything. You can close Chrome when I say I found it.');
console.log('='.repeat(64) + '\n');

mkdirSync(outDir, { recursive: true });

const endAt = Date.now() + SECONDS * 1000;
let found;
let ticks = 0;
let lastTabs = '';
let panel;
const allTabs = [];

while (Date.now() < endAt && !found) {
  await page.waitForTimeout(3000).catch(() => {});
  if (page.isClosed()) {
    console.log('Window closed.');
    break;
  }

  const view = await page.evaluate(inspect, TARGET).catch(() => undefined);
  if (!view) break;

  ticks++;

  // Whenever the tab list changes, show the labels. Without this I only saw the
  // count and kept guessing which tab was the right one.
  const signature = view.tabs.map((a) => a.text).join('|');
  if (signature && signature !== lastTabs) {
    lastTabs = signature;
    console.log(`\n   TABS ON SCREEN (${view.tabs.length}):`);
    for (const tab of view.tabs) {
      console.log(`     "${tab.text}"  data-tid=${tab['data-tid'] ?? '-'}  aria-label=${tab['aria-label'] ?? '-'}`);
    }
    allTabs.push(view.tabs);
  }

  if (view.foundTarget) {
    found = view;
    console.log(`\n>>> FOUND the tab on screen. Clicking it and photographing the panel...\n`);

    // The final click is ours: it is the only way to see the rendered org chart.
    const tab = page.locator('[role="tab"]').filter({ hasText: /organiza/i }).first();
    await tab.click({ timeout: 8000 }).catch((e) => console.log('   click failed:', e.message));
    await page.waitForTimeout(5000);

    panel = await page.evaluate(snapshotPanel).catch((e) => ({ error: e.message }));
    // Write now, not at the end: if something hangs later, the snapshot is already saved.
    writeFileSync(resolve(outDir, 'org-panel.json'), JSON.stringify(panel, null, 2));
    console.log(
      `>>> Panel photographed: selected tab=${panel.selectedTab ?? '?'}, ` +
        `${panel.totalElements ?? 0} elements, ${panel.people ?? 0} avatars. ` +
        `${panel.error ? 'ERROR: ' + panel.error : 'You can close Chrome.'}\n`,
    );
  } else if (ticks % 5 === 0) {
    console.log(`   ...looking for "${TARGET}" (${view.tabs.length} tabs, ${view.dialogs.length} panels)`);
  }
}

const responses = await capture.settle({ quietMs: 500, timeoutMs: 4000 }).catch(() => []);
capture.stop();

// Bodies stay in memory (the report below reads them); only their shape is stored.
writeFileSync(
  resolve(outDir, 'responses.json'),
  JSON.stringify(responses.map(describeResponse), null, 2),
);
writeFileSync(resolve(outDir, 'tabs-seen.json'), JSON.stringify(allTabs, null, 2));
if (found) writeFileSync(resolve(outDir, 'org-tab.json'), JSON.stringify(found, null, 2));
if (panel) {
  writeFileSync(resolve(outDir, 'org-panel.json'), JSON.stringify(panel, null, 2));
  console.log('\n=== ORG CHART PANEL ===');
  console.log(`  ${panel.totalElements ?? 0} elements, ${panel.people ?? 0} avatars`);
  console.log(`  structure in ${resolve(outDir, 'org-panel.json')}`);
  if (panel.error) console.log(`  error: ${panel.error}`);
}

if (allTabs.length) {
  console.log('\n=== ALL THE TABS THAT PASSED THROUGH THE SCREEN ===');
  const seen = new Map();
  for (const group of allTabs) {
    for (const tab of group) seen.set(tab.text || tab['aria-label'], tab);
  }
  for (const [text, tab] of seen) {
    console.log(`  "${text}"  data-tid=${tab['data-tid'] ?? '-'}`);
  }
}

/* --- report ------------------------------------------------------------ */
console.log('\n=== THE "' + TARGET + '" TAB ===');
if (found) {
  for (const target of found.targets) {
    const selector = target['data-tid']
      ? `[data-tid="${target['data-tid']}"]`
      : `${target.tag}:text-is("${TARGET}")`;
    console.log(`\n  element: <${target.tag}> role=${target.role ?? '-'} data-tid=${target['data-tid'] ?? '-'}`);
    console.log(`  inside something clickable: ${target.clickable}`);
    console.log(`  ancestors: ${target.ancestors.map((a) => a['data-tid'] ?? a.role ?? a.tag).join(' < ')}`);
    console.log(`  >>> SELECTOR: ${selector}`);
  }
  console.log(`\n  full details in ${resolve(outDir, 'org-tab.json')}`);
} else {
  console.log('  It did not show up on screen during the observation.');
  console.log('  If the tab has another name, run: npm run discover -- --tab "Exact Name"');
}

const { people, relations } = extractOrgData(responses);
console.log('\n=== HIERARCHY IN THE NETWORK RESPONSES ===');
console.log(`  ${responses.length} responses | ${people.size} people | ${relations.length} relations`);
if (relations.length) {
  const useful = responses
    .map((r) => ({ url: r.url, n: extractOrgData([r]).relations.length }))
    .filter((r) => r.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, 5);
  console.log('  endpoints with hierarchy:');
  for (const u of useful) console.log(`    [${u.n}] ${u.url.slice(0, 120)}`);
}

await context.close().catch(() => {});
