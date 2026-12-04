/**
 * Local server for the POC.
 *
 *   npm run serve
 *
 * Starts a UI at http://localhost:4173 where you can type a person's name,
 * generate the org chart starting from them and export the result as CSV.
 *
 * The crawler's browser stays alive between crawls, so you log in only once
 * per server session.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { openTeams, loadConfig, waitForLogin } from './browser.js';
import { readPlacement, appWindowCommand } from './placement.js';
import { ResponseCapture } from './capture.js';
import { loadGraph, saveGraph, backupGraph } from './store.js';
import { resolveSeed, formatProgress, resolveScope } from './crawler-core.js';
import { crawlOrgDom } from './crawlDom.js';
import { buildHtml } from './view.js';
import { toCsv } from './csv.js';
import { parseArgs } from './prompt.js';
import { startLog, logLine, logFile } from './log.js';
import { VERSION } from './version.js';
import { captureLogoInBackground, imageType } from './logo.js';
import {
  pathsOf,
  listCompanies,
  readCompany,
  createCompany,
  renameCompany,
  removeCompany,
  recordCrawl,
  setActiveCompany,
  activeCompany,
  migrateLegacy,
} from './companies.js';

const args = parseArgs();
const port = Number(args.port ?? process.env.PORT ?? 4173);

/* Before anything else: bring the loose org.json and Chrome profile into the
   first company. It has to happen here, before any browser opens -- moving a
   profile that is in use would corrupt the session -- and before the log,
   which from now on is written inside the company folder. */
const migration = migrateLegacy();

startLog({ port, company: activeCompany() ?? '(none)' });

const state = {
  company: activeCompany(),
  graph: loadGraph(),
  browser: null,
  running: false,
  stop: false,
  clients: new Set(),
  // Kept so that a client connecting in the middle of a crawl sees what has
  // already happened, instead of an empty screen.
  log: [],
};

if (migration) {
  const parts = [`Your data became the company "${migration.name}".`];
  if (migration.data) parts.push(`${migration.people} people came along (the original data/org.json stayed where it was).`);
  if (migration.profile) parts.push('The Teams login came along too, so you do not need to sign in again.');
  if (migration.error) parts.push(`I could not move the login (${migration.error}); you will need to sign in once.`);
  state.log.push({ type: 'log', message: parts.join(' ') });
  logLine(parts.join(' '));
}

function broadcast(event) {
  state.log.push(event);

  // Also to stdout and to disk: the browser tab and the black window go away,
  // and the file is the only thing left to understand what happened afterwards.
  const line = formatProgress(event);
  if (line) {
    console.log(line);
    logLine(line.replace(/\s+$/, ''));
  }

  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of state.clients) client.write(payload);
}

/*
 * One launch at a time. The app now asks for Chrome as soon as it opens, and a
 * click on "Generate org chart" in the same second would launch a second
 * Chrome on the same profile, which Chrome refuses. In a queue, the second
 * call finds the first one's window and reuses it.
 */
let browserQueue = Promise.resolve();
function ensureBrowser(placement) {
  const next = browserQueue.then(() => openBrowser(placement));
  browserQueue = next.catch(() => {});
  return next;
}

/** Opens Chrome beside the app with Teams loaded, for whoever is about to crawl. */
async function openBeside(placement) {
  try {
    const { page } = await ensureBrowser(placement);
    if (page.url() === 'about:blank') {
      await page.goto(loadConfig().teamsUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    }
  } catch (error) {
    broadcast({ type: 'log', message: `Could not open Chrome yet: ${error.message}` });
  }
}

async function openBrowser(placement) {
  const sameCompany = state.browser?.company === state.company;
  if (state.browser && sameCompany && !state.browser.page.isClosed()) return state.browser;

  if (state.browser) {
    const previous = state.browser;
    state.browser = null;

    if (!sameCompany) {
      // The open window is logged in to the previous client. Reusing it would
      // crawl one company with another company's session.
      broadcast({ type: 'log', message: 'Company changed: closing the previous one\'s Chrome...' });
      await previous.context.close().catch(() => {});
    } else {
      // Closing the tab does not kill Chrome. If the process is still alive,
      // opening another tab in it beats relaunching: it keeps the Teams session
      // already loaded.
      const newPage = await previous.context.newPage().catch(() => null);
      if (newPage) {
        broadcast({ type: 'log', message: 'The Teams tab was closed. Opening another one in the same window...' });
        const capture = new ResponseCapture(newPage, { patterns: [] }).start();
        state.browser = { context: previous.context, page: newPage, capture, company: state.company };
        return state.browser;
      }

      broadcast({ type: 'log', message: 'The Chrome window was closed. Opening it again...' });
      // Without this close, the old process keeps holding the profile lock and
      // the openTeams call below fails. That is why crawling only worked again
      // after restarting the server: restarting killed the child Chrome too.
      await previous.context.close().catch(() => {});
    }
  } else {
    broadcast({
      type: 'log',
      message: 'Opening Chrome beside this window, on the other half of its screen.',
    });
  }

  const { context, page } = await openTeams({ beside: placement ?? true });
  const capture = new ResponseCapture(page, { patterns: [] }).start();
  state.browser = { context, page, capture, company: state.company };
  return state.browser;
}

/** Closes the window without leaving the Chrome process holding the profile. */
async function closeBrowser() {
  const open = state.browser;
  state.browser = null;
  await open?.context.close().catch(() => {});
}

/**
 * Switches the company in use.
 *
 * It closes Chrome on purpose: the next openTeams starts on the new company's
 * profile, which already has its login stored on disk -- nobody has to type a
 * password again, and the two sessions never meet.
 */
async function switchCompany(slug) {
  setActiveCompany(slug);
  state.company = slug;
  await closeBrowser();
  state.graph = loadGraph();
  state.log = [];
  const company = readCompany(slug);
  broadcast({ type: 'company', company });
  broadcast({ type: 'graph' });
  return company;
}

async function runCrawl({ seed, scope, fresh, full, placement }) {
  try {
    // Re-read on every crawl, so tweaking a selector does not require restarting the server.
    const config = loadConfig();
    if (fresh) {
      // This is the only place that deletes the whole org chart. A copy first,
      // because on the other side of the click there may be hours of crawling.
      const copy = backupGraph();
      state.graph = { people: {} };
      saveGraph(state.graph);
      broadcast({ type: 'graph' });
      if (copy) {
        broadcast({
          type: 'log',
          message:
            `Previous graph saved to ${copy}. If that was a mistake, rename it to org.json and restart. ` +
            'All the old copies stay in that folder -- none overwrites another.',
        });
      }
    }

    const { page, capture } = await ensureBrowser(placement);

    broadcast({ type: 'log', message: 'Checking the Teams session...' });
    await page.goto(config.teamsUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});

    /* The client's logo shows on the LOGIN SCREEN and disappears as soon as
       Teams loads -- so the search runs alongside the wait for login and stops
       with it. Once captured, never again. */
    const currentCompany = state.company ? readCompany(state.company) : null;
    const stopLogo =
      currentCompany && !currentCompany.hasLogo
        ? captureLogoInBackground(page, pathsOf(state.company).logo)
        : null;

    const loggedIn = await waitForLogin(page, config, { timeoutMs: 5 * 60_000 });
    const logo = stopLogo ? await stopLogo() : null;
    if (logo) broadcast({ type: 'company', company: readCompany(state.company) });

    if (!loggedIn) {
      broadcast({ type: 'log', message: 'Login not confirmed by the known selectors; going ahead anyway.' });
    }

    const resolved = await resolveSeed({
      page,
      config,
      capture,
      query: seed,
      graph: state.graph,
      onProgress: broadcast,
    });

    if (resolved.error) {
      broadcast({ type: 'error', message: resolved.error });
      if (resolved.diagnostic?.file) {
        broadcast({ type: 'log', message: `Diagnostic report saved to ${resolved.diagnostic.file}` });
      }
      return;
    }

    if (resolved.alternatives?.length) {
      const others = resolved.alternatives.map((p) => p.displayName ?? p.key).join(', ');
      broadcast({ type: 'log', message: `Other similar names, in case this is not the right person: ${others}` });
    }

    state.graph.seed = resolved.key;

    if (scope.unlimited) {
      broadcast({
        type: 'log',
        message:
          `No level limit: I will keep going down while there are direct reports, up to ${scope.maxPeople} people. ` +
          'In a large area this takes hours — you can press "Stop" at any time, and what was already collected stays saved.',
      });
    }

    // Reads the rendered HTML. Network capture is no good for the hierarchy:
    // 123 responses observed, zero recognizable relations.
    const summary = await crawlOrgDom({
      page,
      config,
      graph: state.graph,
      seedEmail: resolved.key,
      maxDepth: scope.maxDepth,
      maxPeople: scope.maxPeople,
      full: Boolean(full),
      shouldStop: () => state.stop,
      onProgress: broadcast,
    });

    if (summary.error) {
      broadcast({ type: 'error', message: summary.error });
      return;
    }
    for (const warning of summary.truncated ?? []) {
      broadcast({ type: 'log', message: `The UI truncated a list: "${warning}"` });
    }

    // An incomplete org chart that presents itself as complete is worse than
    // none, so both reasons for stopping early are shown on screen.
    if (summary.limitReached) {
      broadcast({
        type: 'log',
        message: `I stopped at ${summary.visited} people: that is this crawl's safety cap. The org chart below is incomplete.`,
      });
    }
    if (summary.recovered) {
      broadcast({
        type: 'log',
        message: `Teams lost the "Voltar ao perfil anterior" button ${summary.recovered} time(s); each time the crawl reopened the profile it was on and carried on.`,
      });
    }
    if (summary.lostBranches) {
      broadcast({
        type: 'log',
        message:
          `${summary.lostBranches} branch(es) were left unexplored: Teams lost the "Voltar ao perfil anterior" button and reopening the profile by e-mail or by the path from the starting person failed too. ` +
          'Running again starting from one of those people completes what was missing.',
      });
    }
    if (summary.namesakes) {
      broadcast({
        type: 'log',
        message:
          `${summary.namesakes} person(s) had the same name as someone else and were told apart by e-mail. ` +
          'They show up with the "namesake" tag — they are different people, not repeated rows.',
      });
    }
    if (summary.unverifiedNamesakes) {
      broadcast({
        type: 'log',
        message:
          `${summary.unverifiedNamesakes} repeated name(s) went unchecked: they exceeded this crawl's limit of reopenings. ` +
          'If two of them are different people, one team may have ended up hanging under the other.',
      });
    }

    if (summary.skipped) {
      broadcast({
        type: 'log',
        message:
          `${summary.skipped} person(s) in the list could not be opened: Teams removed the button from the screen before the click. ` +
          'Running again usually picks up whoever was missed.',
      });
    }

    for (const dead of summary.uselessTriggers ?? []) {
      broadcast({
        type: 'log',
        message:
          `The trigger ${dead.selector} was tried ${dead.attempts} times and never opened a profile. ` +
          'Removing it from profileCardTriggers in config/selectors.json (or in the company\'s data/companies/<company>/selectors.json) saves that time on every crawl.',
      });
    }

    // A wait that timed out and a wait that was merely slow call for opposite remedies.
    if (summary.switches && (summary.switches.ok || summary.switches.timedOut)) {
      const t = summary.switches;
      const average = (ms, n) => (n ? `${(ms / n / 1000).toFixed(1)}s each` : '-');
      broadcast({
        type: 'log',
        message:
          `Profile switches: ${t.ok} succeeded (${average(t.msOk, t.ok)}), ` +
          `${t.timedOut} hit the timeout (${average(t.msTimedOut, t.timedOut)}).`,
      });
    }

    // Where the time went: without this, "it takes too long" has nowhere to start.
    if (summary.timing) {
      const s = (ms) => `${Math.round(ms / 1000)}s`;
      const t = summary.timing;
      broadcast({
        type: 'log',
        message:
          `Time: ${s(t.total)} in total — ${s(t.start)} opening Chrome and Teams, ` +
          `${s(t.details)} reading profile tabs, ${s(t.navigation)} switching profiles, ` +
          `${s(t.recovery)} resuming when Teams lost the "back" button, ` +
          `${s(t.lists)} opening collapsed lists, ${s(t.photos)} downloading photos.`,
      });
    }

    // The company card shows "how many people" without opening the whole
    // graph, so the count has to be saved here, at the end of the crawl.
    if (state.company) {
      recordCrawl(state.company, { people: Object.keys(state.graph.people ?? {}).length });
    }

    broadcast({ type: 'done', ...summary });
  } catch (error) {
    broadcast({ type: 'error', message: error.message });
  } finally {
    /* Chrome closes as soon as the crawl ends, however it ended: a window left
       open looks like the crawl is still running, and it keeps holding the
       company's profile. The login is stored in that profile, so the next
       crawl opens Chrome already signed in. Closed before running goes false,
       so a new crawl never meets the window on its way out. */
    if (state.browser) {
      broadcast({ type: 'log', message: 'Closing Chrome. The login stays saved for the next crawl.' });
      await closeBrowser();
    }
    state.running = false;
    state.stop = false;
  }
}

/** Bodies larger than this are refused: nothing the screen sends comes close. */
const MAX_BODY = 1_000_000;

/**
 * Reads a JSON object from the request.
 *
 * Resolves `{ body }` or `{ error, status }`, never throws and never hangs: an
 * oversized or broken body is an answer for the client, not a reason to leave
 * the request open.
 */
const readBody = (req) =>
  new Promise((resolve) => {
    let raw = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_BODY) {
        finish({ status: 413, error: 'request body too large' });
        req.destroy();
      }
    });
    req.on('error', () => finish({ status: 400, error: 'could not read the request body' }));
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        finish({ status: 400, error: 'the request body is not valid JSON' });
        return;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        finish({ status: 400, error: 'the request body must be a JSON object' });
        return;
      }
      finish({ body });
    });
  });

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

/* --- who may talk to this server ------------------------------------------
   The server holds real colleagues' names, e-mails and phones, and it can
   delete a client's data. It is meant for the person sitting at this machine
   only, so:

   - it binds 127.0.0.1, never the office network;
   - the Host header must name this server on loopback, which shuts out a
     website that points its own domain at 127.0.0.1 (DNS rebinding);
   - an Origin header, when present, must be this server's own page, which
     shuts out any other website the browser has open;
   - a POST must say it is JSON, which a website cannot send with a plain
     no-cors form or fetch without the browser asking first (and that question
     fails the Origin check above). */

const HOST = '127.0.0.1';

/** The port actually bound, which is the one the browser puts in Host. */
const boundPort = () => server.address()?.port ?? port;

function allowedHosts() {
  const p = boundPort();
  return new Set([`localhost:${p}`, `127.0.0.1:${p}`]);
}

function allowedOrigins() {
  const p = boundPort();
  return new Set([`http://localhost:${p}`, `http://127.0.0.1:${p}`]);
}

/** The reason to refuse a request, or null when it may go on. */
function refusal(req) {
  if (!allowedHosts().has(req.headers.host ?? '')) {
    return { status: 403, error: 'this server only answers on localhost' };
  }
  const origin = req.headers.origin;
  if (origin !== undefined && !allowedOrigins().has(origin)) {
    return { status: 403, error: 'requests from other sites are not allowed' };
  }
  if (req.method === 'POST') {
    const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') {
      return { status: 415, error: 'send the request as application/json' };
    }
  }
  return null;
}

/**
 * The company a request names, or an error to answer with.
 *
 * Only a slug equal to one listed in data/companies/ counts. An empty string,
 * "." or "acme/.." would otherwise resolve to the companies folder itself --
 * and removing that is removing every client at once.
 */
function knownCompany(body) {
  if (typeof body.slug !== 'string' || body.slug === '') {
    return { status: 400, error: 'company missing' };
  }
  const company = listCompanies().find((c) => c.slug === body.slug);
  if (!company) return { status: 404, error: 'unknown company' };
  return { company };
}

const server = createServer(async (req, res) => {
  const refused = refusal(req);
  if (refused) {
    // Drain what was sent, so the client gets the answer instead of a reset.
    req.resume();
    json(res, refused.status, { error: refused.error });
    return;
  }

  let pathname;
  try {
    ({ pathname } = new URL(req.url, `http://localhost:${boundPort()}`));
  } catch {
    json(res, 400, { error: 'bad request' });
    return;
  }

  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(buildHtml({ mode: 'live' }));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/org') {
    json(res, 200, state.graph);
    return;
  }

  /* --- companies --------------------------------------------------------
     There is no catalog: the list is whatever exists in data/companies/.
     Switching company switches the data folder AND the Chrome profile, so no
     crawl can be running in the middle of a switch. */

  if (req.method === 'GET' && pathname === '/api/companies') {
    json(res, 200, { companies: listCompanies(), active: state.company ?? null });
    return;
  }

  // The logo captured at login. The slug comes from the URL, so it only counts
  // if it matches a company that exists -- there is no way to ask for an
  // arbitrary file through here.
  const logo = pathname.match(/^\/api\/companies\/([^/]+)\/logo$/);
  if (req.method === 'GET' && logo) {
    let wanted;
    try {
      wanted = decodeURIComponent(logo[1]);
    } catch {
      json(res, 400, { error: 'bad company name' });
      return;
    }
    const company = listCompanies().find((c) => c.slug === wanted);
    if (!company?.hasLogo) {
      json(res, 404, { error: 'no logo' });
      return;
    }
    const bytes = readFileSync(pathsOf(company.slug).logo);
    res.writeHead(200, { 'Content-Type': imageType(bytes), 'Cache-Control': 'no-cache' });
    res.end(bytes);
    return;
  }

  if (req.method === 'POST' && pathname.startsWith('/api/companies/')) {
    if (state.running) {
      json(res, 409, { error: 'a crawl is in progress; stop it before touching the companies' });
      return;
    }

    const read = await readBody(req);
    if (read.error) {
      json(res, read.status, { error: read.error });
      return;
    }
    const { body } = read;
    const action = pathname.slice('/api/companies/'.length);

    try {
      if (action === 'new') {
        const company = createCompany(String(body.name ?? ''));
        await switchCompany(company.slug);
        json(res, 200, { company: readCompany(company.slug) });
        return;
      }

      if (action === 'active' || action === 'rename' || action === 'remove') {
        // Checked before anything touches the disk: see knownCompany().
        const known = knownCompany(body);
        if (known.error) {
          json(res, known.status, { error: known.error });
          return;
        }
        const { slug } = known.company;

        if (action === 'active') {
          json(res, 200, { company: await switchCompany(slug) });
          return;
        }

        if (action === 'rename') {
          json(res, 200, { company: renameCompany(slug, String(body.name ?? '')) });
          return;
        }

        // Deletes the data AND the client's login, with no trash. Requires
        // explicit confirmation so a stray click does not take hours of
        // crawling with it.
        if (body.confirm !== true) {
          json(res, 400, { error: 'confirmation missing' });
          return;
        }
        if (slug === state.company) await closeBrowser();
        removeCompany(slug);
        /* The screen still needs a company to show, so it gets the first one
           left -- but only in memory. Writing that guess to
           active-company.json would make `npm run clean` and the other
           commands treat it as the user's choice. Choosing one in the UI is
           what persists it (switchCompany). */
        state.company = activeCompany() ?? null;
        state.graph = loadGraph();
        state.log = [];
        json(res, 200, { removed: known.company.name, active: state.company });
        return;
      }
    } catch (error) {
      json(res, 400, { error: error.message });
      return;
    }
  }

  // The CSV comes from the server, not from a Blob built in the browser. The
  // Blob path depended on URL.createObjectURL and on the machine's download
  // policy, and when it failed the button simply did nothing. Here it is a
  // plain http download, from the same generator `npm run export:csv` uses.
  if (req.method === 'GET' && pathname === '/api/csv') {
    if (Object.keys(state.graph.people ?? {}).length === 0) {
      json(res, 409, { error: 'no people collected yet' });
      return;
    }
    // With several clients, "org-chart.csv" twice in the Downloads folder is
    // how client data gets mixed up without anyone noticing.
    const fileName = state.company ? `org-chart-${state.company}.csv` : 'org-chart.csv';
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${fileName}"`,
    });
    res.end(toCsv(state.graph));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/progress') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    for (const event of state.log) res.write(`data: ${JSON.stringify(event)}\n\n`);
    state.clients.add(res);
    req.on('close', () => state.clients.delete(res));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/crawl') {
    if (state.running) {
      json(res, 409, { error: 'a crawl is already in progress' });
      return;
    }

    const read = await readBody(req);
    if (read.error) {
      json(res, read.status, { error: read.error });
      return;
    }
    const { body } = read;
    const seed = String(body.seed ?? '').trim();
    if (!seed) {
      json(res, 400, { error: 'enter a name or e-mail' });
      return;
    }
    // Without a company there is nowhere to store it: the graph would end up
    // loose in data/, outside any client's folder.
    if (!state.company) {
      json(res, 409, { error: 'choose or create a company before crawling' });
      return;
    }

    state.running = true;
    state.stop = false;
    state.log = [];
    json(res, 200, { ok: true });

    runCrawl({
      seed,
      scope: resolveScope(body.depth),
      full: Boolean(body.full),
      fresh: Boolean(body.fresh),
      placement: readPlacement(body.placement),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/browser') {
    // While a crawl runs, Chrome is the crawl's: nothing else opens or moves it.
    if (state.running) {
      json(res, 409, { error: 'a crawl is already in progress' });
      return;
    }
    const read = await readBody(req);
    if (read.error) {
      json(res, read.status, { error: read.error });
      return;
    }
    if (!state.company) {
      json(res, 409, { error: 'choose or create a company first' });
      return;
    }
    json(res, 200, { ok: true });
    openBeside(readPlacement(read.body.placement));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/stop') {
    state.stop = true;
    json(res, 200, { ok: true });
    return;
  }

  json(res, 404, { error: 'unknown route' });
});

/**
 * Opens the UI in the default browser. Whoever uses the tool does not always
 * know what to do with a URL printed in the terminal, so we open it for them.
 * `--no-open` turns it off (useful on a server without a graphical interface).
 */
function openInBrowser(url) {
  if (args['no-open']) return;

  // A Chrome window of its own first: it can sit on the left half of the
  // screen, with the crawl's Chrome on the right (placement.js says why).
  const appWindow = appWindowCommand(url, process.platform, existsSync);
  if (appWindow) {
    spawn(appWindow.command, appWindow.args, { stdio: 'ignore', detached: true })
      .on('error', () => openInDefaultBrowser(url))
      .unref();
    return;
  }
  openInDefaultBrowser(url);
}

function openInDefaultBrowser(url) {
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';

  spawn(command, [url], { shell: process.platform === 'win32', stdio: 'ignore', detached: true })
    .on('error', () => {
      // No default browser configured: the URL printed below still works.
    })
    .unref();
}

// Loopback only: see refusal() above.
server.listen(port, HOST, () => {
  const url = `http://localhost:${boundPort()}`;
  console.log(`\n  Teams org chart ${VERSION}`);
  console.log(`  Open at ${url}`);
  console.log('  If the window does not open on its own, copy this address into your browser.\n');
  console.log('  Chrome opens beside the app so you can sign in to Teams.');
  console.log('  To quit, close this window or press Ctrl+C.\n');
  console.log(`  Everything that happens is recorded in ${logFile()}`);
  console.log('  If something goes wrong, run: npm run diagnostics\n');
  logLine(`server up at ${url}`);
  openInBrowser(url);
});

// An unhandled failure used to kill the process without leaving a trace in the
// file -- which is exactly the failure that matters most to whoever is
// investigating afterwards.
process.on('uncaughtException', (error) => {
  logLine(`UNHANDLED ERROR: ${error?.stack ?? error}`);
  console.error(error);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logLine(`UNHANDLED PROMISE REJECTION: ${reason?.stack ?? reason}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    state.stop = true;
    await state.browser?.context.close().catch(() => {});
    server.close();
    process.exit(0);
  });
}
