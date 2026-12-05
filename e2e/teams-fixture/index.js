/**
 * Installs the fake Teams on a Playwright context: every document request to
 * https://teams.microsoft.com/** gets the same single-page fixture, everything
 * else under that host (favicon, scripts, photos) gets an empty 404.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ME, PEERS, PEOPLE } from './org.js';
import { LARGE_PEOPLE } from './org-large.js';
import { WIDE_PEOPLE } from './org-wide.js';

export { ME, PEERS, PEOPLE, SEED, displayName } from './org.js';
export { LARGE_PEOPLE } from './org-large.js';
export { WIDE_PEOPLE } from './org-wide.js';

const TEAMS_FIXTURE_URL = 'https://teams.microsoft.com/v2/';
const PAGE_JS = readFileSync(fileURLToPath(new URL('./page.js', import.meta.url)), 'utf8');

export function fixtureHtml(options = {}) {
  const people = options.org === 'large' ? LARGE_PEOPLE : options.org === 'wide' ? WIDE_PEOPLE : PEOPLE;
  const data = JSON.stringify({ people, peers: PEERS, me: ME, options }).replace(/</g, '\\u003c');
  return (
    `<!doctype html><html lang="${options.lang === 'fr' ? 'fr' : 'en'}"><head><meta charset="utf-8"><title>Microsoft Teams (fixture)</title></head>` +
    `<body><script>window.__FIXTURE = ${data};</script><script>${PAGE_JS}</script></body></html>`
  );
}

/**
 * @param {import('playwright').BrowserContext} context
 * @param {{ trustedCardOnly?: boolean, managersTrustedOnly?: boolean, hideEmailFor?: string[], nearestManagerOnly?: boolean, profileTab?: boolean, backWorksEvery?: number, backWrongEvery?: number, chatOpenEvery?: number, nameOverrides?: object, managerListShortNames?: boolean, flickerFor?: string, flickerMs?: number, realCardLayout?: boolean, delayMs?: number, loadMs?: number, switchMs?: number, tabMs?: number, org?: 'large'|'wide', virtualReports?: { visible: number }, lang?: 'fr' }} options
 * @returns {Promise<{ stats: Record<string, number> }>} click telemetry reported by the page
 */
export async function installFakeTeams(context, options = {}) {
  const stats = {};
  await context.exposeFunction('__fx', (kind) => {
    stats[kind] = (stats[kind] ?? 0) + 1;
  });
  const html = fixtureHtml(options);
  const served = new WeakSet();
  await context.route('https://teams.microsoft.com/**', (route) => {
    const request = route.request();
    if (request.resourceType() === 'document') {
      try {
        served.add(request.frame().page());
      } catch {
        // a document without a page (service worker): nothing to track
      }
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    }
    return route.fulfill({ status: 404, body: '' });
  });

  // Windows the EXTENSION opens (chrome.windows.create, parallel tabs) start their
  // first navigation before Playwright attaches, so that load escapes context.route
  // (measured: it went to the real Teams and on to the Microsoft sign-in page). The
  // launcher blocks real DNS, so it now fails offline instead; load it once more,
  // under the route. In real Chrome the window simply loads Teams.
  context.on('page', async (page) => {
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    if (served.has(page) || page.isClosed()) return;
    const url = page.url();
    if (/^chrome-error:|teams\.microsoft\.com|login\.microsoftonline\.com/.test(url)) {
      await page.goto(TEAMS_FIXTURE_URL).catch(() => {});
    }
  });
  return { stats };
}
