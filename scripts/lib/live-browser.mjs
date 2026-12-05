/**
 * Shared by scripts/live-run.mjs and scripts/live-qa.mjs: opens Playwright's bundled
 * Chromium headful with the PACKAGED extension (dist/teams-org-chart-extension-v<version>,
 * built by `npm run package`) plus a trusted copy (debugger permission granted), on the
 * persistent signed-in profile .session/live-profile, then waits until Teams is ready.
 * Nothing here types a password.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const ROOT = resolve(new URL('../..', import.meta.url).pathname);

export async function openLive({ say = () => {}, signInTimeoutMs = 15 * 60_000 } = {}) {
  const version = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).version;
  process.env.TOC_E2E_EXTENSION_DIR ??= resolve(ROOT, `dist/teams-org-chart-extension-v${version}`);
  const { chromium } = await import('playwright');
  const helpers = await import('../../e2e/helpers.js');
  const { chromiumPath, trustedCopy, TEAMS_URL } = helpers;

  // "Teams is ready": any of the config's loginSignals, plus the app bar by a loose match.
  const config = JSON.parse(readFileSync(resolve(process.env.TOC_E2E_EXTENSION_DIR, 'config/selectors.json'), 'utf8'));
  const readySelector = [...(config.loginSignals ?? []), '[data-tid*="app-bar" i]'].join(', ');

  const profile = resolve(ROOT, '.session/live-profile');
  mkdirSync(profile, { recursive: true });
  const ext = trustedCopy(); // "debugger" granted at install, so the hybrid driver can escalate
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: chromiumPath(),
    headless: false,
    viewport: null,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--no-sandbox'],
  });
  const close = async () => { await Promise.race([context.close().catch(() => {}), new Promise((r) => setTimeout(r, 15_000))]); };
  try {
    await context.addInitScript(() => {
      if (location.protocol === 'chrome-extension:') chrome.permissions.request = async () => true;
    });
    let worker = context.serviceWorkers()[0];
    worker ??= await context.waitForEvent('serviceworker', { timeout: 20_000 });
    const appUrl = `chrome-extension://${new URL(worker.url()).host}/app.html`;

    const app = await context.newPage();
    await app.goto(appUrl);
    const teams = await context.newPage();
    await teams.goto(TEAMS_URL);

    say('Teams is open in the Chromium window. Sign in there if asked (your own account, MFA as usual).');
    const started = Date.now();
    for (;;) {
      if (await teams.locator(readySelector).first().isVisible().catch(() => false)) break;
      if (Date.now() - started > signInTimeoutMs) throw new Error(`No Teams sign-in after ${Math.round(signInTimeoutMs / 60_000)} minutes`);
      await new Promise((r) => setTimeout(r, 5000));
    }
    say(`Signed in to Teams (${Math.round((Date.now() - started) / 1000)}s).`);
    return { context, app, teams, appUrl, helpers, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Starts collecting the panel's progress events into window.__events (after every page load). */
export const collectEvents = (app) => app.evaluate(() => {
  window.__events = [];
  new EventSource('/api/progress').onmessage = (e) => window.__events.push(JSON.parse(e.data));
});
