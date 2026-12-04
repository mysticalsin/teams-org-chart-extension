/**
 * Collection from the command line. The web interface (npm run serve) does the
 * same with a form, showing each step.
 *
 *   npm run crawl -- --seed person@contoso.com --depth 2
 *
 * Options:
 *   --seed <email>  starting person (required on the first run)
 *   --depth <n>     how many levels to go down from the seed (default 2)
 *   --depth all     goes down while there are direct reports, with no level limit
 *   --max <n>       cap on people visited (default depends on the depth)
 *   --headless      runs without a window
 */
import { openTeams, loadConfig, waitForLogin } from './browser.js';
import { loadGraph, orgFile } from './store.js';
import { crawlOrgDom } from './crawlDom.js';
import { formatProgress, resolveScope } from './crawler-core.js';
import { normalizeEmail } from './extract.js';
import { parseArgs } from './prompt.js';

const args = parseArgs();
const config = loadConfig();

const graph = loadGraph();
const seed = normalizeEmail(args.seed) ?? graph.seed;

if (!seed) {
  console.error('Give the e-mail of the starting person: npm run crawl -- --seed person@contoso.com');
  process.exit(1);
}

const { context, page } = await openTeams({ headless: Boolean(args.headless) });

let interrupted = false;
process.on('SIGINT', () => {
  console.log('\nInterrupted. Saving what was already collected...');
  interrupted = true;
});

const report = (event) => {
  const line = formatProgress(event);
  if (line) console.log(line);
};

console.log('Confirming the Teams session...');
await page.goto(config.teamsUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
if (!(await waitForLogin(page, config, { timeoutMs: 5 * 60_000 }))) {
  console.log('Login not confirmed. If the app loaded, we carry on; otherwise run: npm run login');
}

graph.seed = seed;

// "all" (and the old "tudo") become Infinity; any number goes through the same
// handling the web interface uses, so the two paths do not diverge.
const requested = /^(all|unlimited|tudo)$/i.test(String(args.depth ?? '')) ? 'unlimited' : args.depth;
const scope = resolveScope(requested);

const summary = await crawlOrgDom({
  page,
  config,
  graph,
  seedEmail: seed,
  maxDepth: scope.maxDepth,
  maxPeople: Number(args.max ?? scope.maxPeople),
  full: args.full !== 'false' && args.full !== false,
  shouldStop: () => interrupted,
  onProgress: report,
});

if (summary.error) {
  console.error(`\n${summary.error}`);
  await context.close();
  process.exit(1);
}

console.log(`\n${summary.total} people in ${orgFile()}`);
console.log(`${summary.visited} profiles visited in this run.`);
for (const warning of summary.truncated ?? []) console.log(`The interface truncated a list: "${warning}"`);
if (summary.limitReached) {
  console.log(`Stopped at ${summary.visited} people (the --max cap): the org chart is incomplete.`);
}
if (summary.recovered) {
  console.log(`Teams lost the "Voltar ao perfil anterior" button ${summary.recovered} time(s); the crawl found its way back each time.`);
}
if (summary.lostBranches) {
  console.log(`${summary.lostBranches} branch(es) left unexplored: Teams lost the "Voltar ao perfil anterior" button and the way back failed too.`);
}
if (summary.namesakes) {
  console.log(`${summary.namesakes} person(s) with the same name as someone else, told apart by e-mail.`);
}
if (summary.unverifiedNamesakes) {
  console.log(`${summary.unverifiedNamesakes} repeated name(s) left unchecked: they went past the reopen limit.`);
}
console.log('To view it: npm run render (or npm run serve)');

await context.close();
