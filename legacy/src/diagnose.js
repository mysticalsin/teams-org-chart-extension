/**
 * Photographs what was on screen when something was not found.
 *
 * The Teams UI is obfuscated and changes by tenant, language and version, so
 * guessing selectors does not scale. Each failure becomes calibration material:
 * we keep the visible elements and suggest what to put in config/selectors.json.
 *
 * The file written to disk is redacted: visible texts become «text» and
 * aria-labels «name» (people's names live in both). Structure stays: tags,
 * data-tid, role, placeholders. Suggestions are computed from the unredacted
 * snapshot in memory; their label/text-based selectors are redacted on disk.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { companyPath } from './companies.js';

// A function, not a constant: the captures are of a client's screen, and the
// active company can change without the server restarting.
const diagDir = () => companyPath('diagnostics');

/** Runs inside the page: collects the visible elements that tend to matter. */
const collect = () => {
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 2 && rect.height > 2;
  };
  const text = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 70);
  const take = (selector, limit) =>
    Array.from(document.querySelectorAll(selector)).filter(visible).slice(0, limit);
  const attr = (el, name) => el.getAttribute(name) || undefined;

  return {
    // No query or fragment: the deep link carries users={e-mail}.
    url: location.origin + location.pathname,
    title: document.title,
    tids: take('[data-tid]', 150).map((el) => ({
      tid: attr(el, 'data-tid'),
      tag: el.tagName.toLowerCase(),
      role: attr(el, 'role'),
      label: attr(el, 'aria-label'),
      text: text(el) || undefined,
    })),
    tabs: take('[role="tab"]', 40).map((el) => ({
      text: text(el),
      tid: attr(el, 'data-tid'),
      label: attr(el, 'aria-label'),
      selected: attr(el, 'aria-selected') === 'true',
    })),
    inputs: take('input, textarea, [contenteditable="true"], [role="combobox"], [role="searchbox"]', 40).map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: attr(el, 'type'),
      placeholder: attr(el, 'placeholder'),
      label: attr(el, 'aria-label'),
      tid: attr(el, 'data-tid'),
      role: attr(el, 'role'),
    })),
    buttons: take('button, [role="button"]', 80)
      .map((el) => ({ text: text(el), tid: attr(el, 'data-tid'), label: attr(el, 'aria-label') }))
      .filter((item) => item.text || item.label),
  };
};

const SEARCH = /pesquis|search|busca|procur/i;
const ORG_TAB = /organiza|organization|organograma|org chart/i;
const PROFILE = /person|profile|perfil|contact|people|card/i;

/** Builds a Playwright selector from what the element offers. */
function selectorFor(item) {
  if (item.tid) return `[data-tid="${item.tid}"]`;
  if (item.placeholder) return `${item.tag ?? '*'}[placeholder="${item.placeholder}"]`;
  if (item.label) return `[aria-label="${item.label}"]`;
  return undefined;
}

const unique = (values) => [...new Set(values.filter(Boolean))];

/** Translates the page snapshot into candidates for config/selectors.json. */
export function suggestSelectors(snapshot) {
  if (!snapshot || snapshot.error) return { searchBoxTriggers: [], orgTabTriggers: [], profileCardTriggers: [] };

  const matches = (item, pattern) =>
    pattern.test(`${item.placeholder ?? ''} ${item.label ?? ''} ${item.tid ?? ''} ${item.text ?? ''}`);

  return {
    searchBoxTriggers: unique(
      snapshot.inputs.filter((item) => matches(item, SEARCH)).map(selectorFor),
    ),
    orgTabTriggers: unique(
      snapshot.tabs.filter((item) => matches(item, ORG_TAB)).map((item) =>
        selectorFor(item) ?? (item.text ? `[role="tab"]:has-text("${item.text}")` : undefined),
      ),
    ),
    profileCardTriggers: unique(
      snapshot.tids.filter((item) => matches(item, PROFILE)).map(selectorFor),
    ).slice(0, 8),
  };
}

const redactLabel = (value) => (value === undefined ? undefined : '«name»');
const redactText = (value) => (value ? '«text»' : value);

/** Quoted values of label/text-based selectors may hold a name; the file does not keep them. */
const redactSelector = (selector) =>
  selector
    .replace(/\[aria-label="[^"]*"\]/g, '[aria-label="«name»"]')
    .replace(/:has-text\("[^"]*"\)/g, ':has-text("«text»")');

/** Origin + path only; the query and the fragment of a deep link hold an e-mail. */
const safeUrl = (href) => {
  try {
    const u = new URL(href);
    return u.origin + u.pathname;
  } catch {
    return String(href).split(/[?#]/)[0];
  }
};

/** A copy of the snapshot safe to write to disk: no visible text, no aria-label. */
export function redactSnapshot(snapshot) {
  if (!snapshot || snapshot.error) return snapshot;
  const mapList = (list, fn) => (Array.isArray(list) ? list.map(fn) : list);
  const clean = (item) => {
    const out = { ...item };
    if ('text' in out) out.text = redactText(out.text);
    if ('label' in out) out.label = redactLabel(out.label);
    return out;
  };
  return {
    ...snapshot,
    url: snapshot.url ? safeUrl(snapshot.url) : snapshot.url,
    title: snapshot.title ? '«title»' : snapshot.title,
    tids: mapList(snapshot.tids, clean),
    tabs: mapList(snapshot.tabs, clean),
    inputs: mapList(snapshot.inputs, clean),
    buttons: mapList(snapshot.buttons, clean),
  };
}

/** The same redaction for the suggestion lists. */
export function redactSuggestions(suggestions) {
  return Object.fromEntries(
    Object.entries(suggestions).map(([key, list]) => [key, list.map(redactSelector)]),
  );
}

let counter = 0;

/**
 * Saves the page snapshot and returns a short summary for the log.
 * @returns {Promise<{file?: string, summary: string, suggestions: object}>}
 */
export async function snapshotPage(page, label) {
  let snapshot;
  try {
    snapshot = await page.evaluate(collect);
  } catch (error) {
    return { summary: `could not inspect the page (${error.message})`, suggestions: {} };
  }

  const suggestions = suggestSelectors(snapshot);

  const target = diagDir();
  mkdirSync(target, { recursive: true });
  const file = resolve(target, `${label}-${++counter}.json`);
  writeFileSync(file, JSON.stringify(
      {
        label,
        snapshot: redactSnapshot(snapshot),
        suggestions: redactSuggestions(suggestions),
      },
      null,
      2,
    ));

  const parts = [];
  for (const [key, values] of Object.entries(suggestions)) {
    if (values.length) parts.push(`${key}: ${values.slice(0, 3).join(' | ')}`);
  }

  return {
    file,
    suggestions,
    summary: parts.length
      ? `candidates on screen -> ${parts.join(' ;; ')}`
      : `nothing recognizable on screen (${snapshot.tabs.length} tabs, ${snapshot.inputs.length} fields)`,
  };
}
