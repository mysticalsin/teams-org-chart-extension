/**
 * Shared harness for the offline E2E gate (DESIGN section 8, gate 3).
 * Playwright's bundled Chromium (new headless, channel 'chromium') loads the
 * unpacked extension; the fake Teams is served by context.route.
 */
import { chromium } from 'playwright';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeTeams } from './teams-fixture/index.js';

// TOC_E2E_EXTENSION_DIR points the suite at the packaged folder (dist/...), so
// the gate also proves what colleagues actually install, not only the sources.
export const EXTENSION_DIR =
  process.env.TOC_E2E_EXTENSION_DIR || fileURLToPath(new URL('../extension', import.meta.url));
export const TEAMS_URL = 'https://teams.microsoft.com/v2/';

/**
 * The full (non-headless-shell) Chromium build. The one Playwright expects if it is
 * installed, else the newest cached one (the cache here holds chromium-1228 while the
 * installed Playwright asks for a newer revision). TOC_E2E_CHROMIUM overrides.
 */
export function chromiumPath() {
  if (process.env.TOC_E2E_CHROMIUM) return process.env.TOC_E2E_CHROMIUM;
  const expected = chromium.executablePath();
  if (existsSync(expected)) return expected;
  const cache = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  const rev = (name) => Number(name.split('-')[1]);
  const found = readdirSync(cache)
    .filter((n) => /^chromium-\d+$/.test(n))
    .sort((a, b) => rev(b) - rev(a))
    .map((n) => join(cache, n, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'))
    .find(existsSync);
  if (!found) throw new Error('No Playwright Chromium found: run "npx playwright install chromium"');
  return found;
}

/** A copy of the extension with "debugger" moved from optional_permissions to permissions. */
export function trustedCopy() {
  const dir = mkdtempSync(join(tmpdir(), 'toc-ext-trusted-'));
  cpSync(EXTENSION_DIR, dir, { recursive: true, filter: (src) => !/[\\/]test([\\/]|$)/.test(src) });
  const file = join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  manifest.optional_permissions = (manifest.optional_permissions ?? []).filter((p) => p !== 'debugger');
  manifest.permissions = [...new Set([...manifest.permissions, 'debugger'])];
  writeFileSync(file, JSON.stringify(manifest, null, 2));
  return dir;
}

/**
 * Launches Chromium with the extension and the fake Teams.
 * @param {{ extensionDir?: string, grantDebugger: boolean, teams?: object }} opts
 *   grantDebugger: what the (stubbed) permission prompt answers. Headless Chromium has no
 *   UI to click "Allow" on, so chrome.permissions.request is replaced in extension pages
 *   by a stub that resolves to this value immediately (see `permissionStub`).
 */
export async function launch({ extensionDir = EXTENSION_DIR, grantDebugger, teams = {} }) {
  const profile = mkdtempSync(join(tmpdir(), 'toc-e2e-profile-'));
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: chromiumPath(), // full Chromium = new headless; the headless shell cannot load extensions
    headless: true,
    viewport: { width: 1280, height: 900 },
    acceptDownloads: true,
    args: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      // The crawler runs in a hidden tab while Teams is in front; keep its timers at full speed.
      '--no-sandbox', // Chromium's own sandbox cannot nest inside a restricted build environment
      '--disable-crash-reporter',
      // Offline for real: no hostname resolves, so a page that escapes context.route
      // fails instead of reaching the internet (the Teams fixture is served by the route).
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  });
  const browserPid = context.browser()?.process?.()?.pid;

  const fake = await installFakeTeams(context, teams);

  // Test-only stub of the permission prompt, installed in every document of the
  // extension origin (page-side, before app.js runs); the extension files are untouched.
  await context.addInitScript(permissionStub, { grant: grantDebugger });

  let worker = context.serviceWorkers()[0];
  worker ??= await context.waitForEvent('serviceworker', { timeout: 20_000 });
  const extensionId = new URL(worker.url()).host;

  return {
    context,
    extensionId,
    fake,
    appUrl: `chrome-extension://${extensionId}/app.html`,
    async close() {
      await context.close().catch(() => {});
      rmSync(profile, { recursive: true, force: true });
    },
    browserPid,
  };
}

function permissionStub({ grant }) {
  if (location.protocol !== 'chrome-extension:') return;
  const request = async () => grant;
  try {
    chrome.permissions.request = request;
  } catch {
    /* handled by the test: it asserts the stub took effect */
  }
  window.__permissionStub = { grant, installed: chrome.permissions.request === request };
}

// ---- driving the real UI -------------------------------------------------------

/**
 * Opens the app page in the main window and Teams in a popup WINDOW of its own, so
 * both are visible at once (like a side panel next to Teams). A hidden tab gets no
 * animation frames, which Playwright's actionability checks wait for.
 */
export async function openTabs(h) {
  const app = await h.context.newPage();
  app.consoleLog = [];
  app.on('console', (m) => app.consoleLog.push(`${m.type()}: ${m.text()}`));
  app.on('pageerror', (e) => app.consoleLog.push(`pageerror: ${e.message}`));
  await app.goto(h.appUrl);
  const [teams] = await Promise.all([
    h.context.waitForEvent('page'),
    app.evaluate((url) => { window.open(url, 'teams', 'popup=yes,width=1100,height=800'); }, TEAMS_URL),
  ]);
  await teams.locator('[data-tid="app-bar"]').waitFor({ state: 'visible', timeout: 15_000 });
  // Every progress event, replayed from the start by the router, for the assertions.
  await app.evaluate(() => {
    window.__events = [];
    new EventSource('/api/progress').onmessage = (e) => window.__events.push(JSON.parse(e.data));
  });
  app.teams = teams;
  return { teams, app };
}

/**
 * Opens the company form whatever state the panel is in: on a first run it is already up; with
 * companies saved the list is folded away behind "Switch company", and the form lives in it.
 */
async function openCompanyForm(app) {
  const input = app.locator('#company-new');
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await input.isVisible().catch(() => false)) return;
    const toggle = app.locator('#switch-company');
    // "Close" means the list is already open and the form is about to show.
    if ((await toggle.isVisible().catch(() => false)) && /switch/i.test((await toggle.textContent().catch(() => '')) ?? '')) {
      await toggle.click({ timeout: 5_000 }).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('the company form never became visible (neither the first-run form nor "Switch company")');
}

/**
 * Creates a company through the UI and waits until it is the active one. Safe to call again in
 * the same session (the second company hides behind "Switch company"), and retried: a click
 * that lands while the panel is still redrawing is lost, so each attempt re-checks the state.
 */
export async function createCompany(app, name) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await openCompanyForm(app);
      await app.locator('#company-new').fill(name, { timeout: 10_000 });
      await app.locator('#company-form button[type=submit]').click({ timeout: 10_000 });
      await app.locator('#crawl-company').filter({ hasText: name }).waitFor({ timeout: 15_000 });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const seen = await app.evaluate(() => ({
    intro: document.getElementById('companies-intro')?.textContent,
    crawlCompany: document.getElementById('crawl-company')?.textContent,
    cards: [...document.querySelectorAll('.company-card__name')].map((n) => n.textContent),
    listHidden: document.getElementById('companies')?.hidden,
  })).catch(() => ({}));
  throw new Error(`company "${name}" not shown: ${JSON.stringify(seen)}\nconsole: ${(app.consoleLog ?? []).join(' | ')}\n${lastError?.message}`);
}

/**
 * Fills the crawl form (no limit, profile opening on, start from this person) and clicks Generate.
 * `tabs` is only touched when asked for: the "Parallel tabs" control exists only on
 * the parked feat/parallel-tabs branch.
 */
export async function startCrawl(app, seed, { depth = 'unlimited', startFrom, full = true, tabs } = {}) {
  // After a crawl the form folds into a summary bar: "Collect again" brings it back. Without a
  // click the seed field is hidden and fill() times out (the warm second run of a session).
  const seedField = app.locator('#seed');
  if (!(await seedField.isVisible().catch(() => false))) {
    const again = app.locator('#recrawl');
    if (await again.isVisible().catch(() => false)) await again.click({ timeout: 5_000 }).catch(() => {});
  }
  await seedField.waitFor({ state: 'visible', timeout: 20_000 });
  await seedField.fill(seed, { timeout: 10_000 });
  await app.locator('#depth').selectOption(depth);
  // "Start from": 0 / 1 / 2 / 3 / 'top'. Left alone it keeps its default, "This person".
  if (startFrom !== undefined) await app.locator('#startfrom').selectOption(String(startFrom));
  if (tabs !== undefined) await app.locator('#tabs').selectOption(String(tabs));
  await app.locator('#full').setChecked(full);
  await app.locator('#start').click();
}

/** Clicks Stop (the app tab must be in front to receive the click). */
export async function clickStop(app) {
  await app.locator('#stop').click();
}

export const events = (app) => app.evaluate(() => window.__events.slice());

/** Waits for the final progress event ('done' or 'error') and returns it. */
export async function waitFinal(app, timeout = 240_000) {
  try {
    const handle = await app.waitForFunction(
      () => window.__events.find((e) => e.type === 'done' || e.type === 'error'),
      undefined,
      { timeout, polling: 250 },
    );
    return await handle.jsonValue();
  } catch (error) {
    const tail = (await events(app).catch(() => [])).slice(-40).map((e) => `${e.type}: ${e.message ?? e.label ?? ''}`);
    throw new Error(`${error.message}\nlast progress events:\n${tail.join('\n')}`);
  }
}

export const readOrg = (app) => app.evaluate(() => fetch('/api/org').then((r) => r.json()));

/** The page's own fetch to a router route: { status, body }. */
export const api = (app, method, path, body) =>
  app.evaluate(
    async ([m, p, b]) => {
      const r = await fetch(p, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    [method, path, body],
  );

export const lockHeld = (app) =>
  app.evaluate(async () => Boolean((await chrome.storage.session.get('crawl-lock'))['crawl-lock']));

/** Clicks "Export CSV" and returns the downloaded file as a Buffer. */
export async function exportCsv(app) {
  const [download] = await Promise.all([app.waitForEvent('download'), app.locator('#export').click()]);
  const path = await download.path();
  return readFileSync(path);
}

async function downloadBy(app, selector) {
  const [download] = await Promise.all([app.waitForEvent('download'), app.locator(selector).click()]);
  const path = await download.path();
  return readFileSync(path);
}

/** Clicks "Export cheat sheet" and returns the HTML. */
export async function exportCheatSheet(app) {
  return (await downloadBy(app, '#export-cheatsheet')).toString('utf8');
}

/** Clicks "Export Excel" and returns the xlsx bytes. */
export async function exportXlsx(app) {
  return downloadBy(app, '#export-xlsx');
}

/** Splits the exporter's CSV (';' separated, quoted cells) into rows. */
export function parseCsv(buffer) {
  const text = buffer.toString('utf8').replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ';') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

export const CSV_COLUMNS = [
  'name', 'email', 'key', 'job_title', 'phone', 'phone_type', 'department', 'office', 'company', 'manager_name',
  'manager_email', 'manager_key', 'direct_reports', 'total_below', 'levels_to_top', 'top_leader',
  'manager_span', 'profile_opened', 'duplicate_name', 'crawl_level', 'collected_at', 'error', 'extra_fields',
];

/** Chromium processes that belong to this profile directory are gone. */
export async function leftoverProcesses(pid) {
  if (!pid) return [];
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return [];
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return [pid];
}
