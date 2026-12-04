/**
 * Installs the fake Teams on a Playwright context: every document request to
 * https://teams.microsoft.com/** gets the same single-page fixture, everything
 * else under that host (favicon, scripts, photos) gets an empty 404.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ME, PEERS, PEOPLE } from './org.js';

export { ME, PEERS, PEOPLE, SEED, displayName } from './org.js';

const PAGE_JS = readFileSync(fileURLToPath(new URL('./page.js', import.meta.url)), 'utf8');

export function fixtureHtml(options = {}) {
  const data = JSON.stringify({ people: PEOPLE, peers: PEERS, me: ME, options }).replace(/</g, '\\u003c');
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Microsoft Teams (fixture)</title></head>' +
    `<body><script>window.__FIXTURE = ${data};</script><script>${PAGE_JS}</script></body></html>`
  );
}

/**
 * @param {import('playwright').BrowserContext} context
 * @param {{ trustedCardOnly?: boolean, delayMs?: number }} options
 * @returns {Promise<{ stats: Record<string, number> }>} click telemetry reported by the page
 */
export async function installFakeTeams(context, options = {}) {
  const stats = {};
  await context.exposeFunction('__fx', (kind) => {
    stats[kind] = (stats[kind] ?? 0) + 1;
  });
  const html = fixtureHtml(options);
  await context.route('https://teams.microsoft.com/**', (route) => {
    const request = route.request();
    if (request.resourceType() === 'document') {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  return { stats };
}
