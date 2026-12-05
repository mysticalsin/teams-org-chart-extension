/**
 * Live run on the real tenant, driven end to end except the sign-in.
 *
 *   node scripts/live-run.mjs <seed-email> [depth=1]
 *
 * Opens a visible Chromium (Playwright's bundled build: branded Chrome ignores
 * --load-extension) with the PACKAGED extension, a persistent profile in
 * .session/live-profile (git-ignored, so the Teams login is kept between runs),
 * and the real Teams. The person signs in by hand; nothing here types a
 * password. Then it creates a company, crawls from the seed and prints a
 * summary made of COUNTS and diagnostics only: people's names are masked, so the
 * output can be pasted anywhere. The window stays open afterwards to look at the
 * org chart; closing it ends the script.
 */
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
process.env.TOC_E2E_EXTENSION_DIR ??= resolve(ROOT, 'dist/teams-org-chart-extension-v0.4.0');
const { chromium } = await import('playwright');
const { chromiumPath, trustedCopy, createCompany, startCrawl, waitFinal, events, readOrg, TEAMS_URL } =
  await import('../e2e/helpers.js');

const [seed, depth = '1'] = process.argv.slice(2);
if (!seed?.includes('@')) {
  console.error('usage: node scripts/live-run.mjs <seed-email> [depth]');
  process.exit(2);
}

const say = (m) => console.log(`[live ${new Date().toTimeString().slice(0, 8)}] ${m}`);
const profile = resolve(ROOT, '.session/live-profile');
mkdirSync(profile, { recursive: true });

// "debugger" granted at install, so the hybrid driver can escalate without a prompt.
const ext = trustedCopy();
const context = await chromium.launchPersistentContext(profile, {
  executablePath: chromiumPath(),
  headless: false,
  viewport: null,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--no-sandbox'],
});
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
const signedIn = Date.now();
for (;;) {
  const ok = await teams.locator('[data-tid="app-bar"], [data-tid="appBar"], #app-bar').first()
    .isVisible().catch(() => false);
  if (ok) break;
  if (Date.now() - signedIn > 15 * 60_000) {
    say('No Teams sign-in after 15 minutes: stopping.');
    await context.close();
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 5000));
}
say(`Signed in to Teams (${Math.round((Date.now() - signedIn) / 1000)}s). Starting the crawl.`);

await app.bringToFront();
await app.evaluate(() => {
  window.__events = [];
  new EventSource('/api/progress').onmessage = (e) => window.__events.push(JSON.parse(e.data));
});
const company = `Live ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
await createCompany(app, company);
await startCrawl(app, seed, { depth, full: true });
say(`Crawling from the seed, depth ${depth}. Watch the Teams tab.`);

let final;
try {
  final = await waitFinal(app, 30 * 60_000);
} catch (error) {
  final = { type: 'timeout', message: String(error.message).split('\n')[0] };
}

// ---- summary: counts and diagnostics, names masked ----------------------------
const graph = await readOrg(app).catch(() => ({ people: {} }));
const people = Object.values(graph.people ?? {});
const names = people.map((p) => p.name).filter(Boolean).sort((a, b) => b.length - a.length);
const mask = (text) => names.reduce((t, n) => t.split(n).join('«person»'), String(text ?? ''));
const seedRec = people.find((p) => (p.email ?? '').toLowerCase() === seed.toLowerCase());

const log = await events(app).catch(() => []);
const notable = log
  .filter((e) => /labels tried|on screen|did not|not found|could not|error|warning|switching to trusted|lost|truncat|cap/i
    .test(String(e.message ?? '')))
  .map((e) => `${e.type}: ${mask(e.message)}`);

console.log('\n===== LIVE RUN SUMMARY (names masked) =====');
console.log(JSON.stringify({
  final: final.type,
  finalMessage: final.type === 'done' ? undefined : mask(final.message),
  people: people.length,
  withEmail: people.filter((p) => p.email).length,
  withJobTitle: people.filter((p) => p.jobTitle).length,
  withPhone: people.filter((p) => p.phone).length,
  withDepartment: people.filter((p) => p.department).length,
  seedFound: Boolean(seedRec),
  seedHasManager: Boolean(seedRec?.managerKey),
  seedDirectReports: seedRec?.directReports?.length ?? 0,
  managersAboveSeed: (() => { let n = 0; let k = seedRec?.managerKey; const seen = new Set();
    while (k && !seen.has(k)) { seen.add(k); n++; k = graph.people[k]?.managerKey; } return n; })(),
  stats: final.type === 'done'
    ? Object.fromEntries(['visited', 'lostBranches', 'recovered', 'namesakes', 'skipped', 'limitReached']
      .map((k) => [k, final[k]]))
    : undefined,
}, null, 2));
console.log(`notable steps (${notable.length}):`);
for (const line of notable.slice(-25)) console.log('  ' + line);
console.log('===== END =====\n');

say('The window stays open so you can look at the org chart in the panel. Close it to finish.');
await new Promise((done) => context.on('close', done));
