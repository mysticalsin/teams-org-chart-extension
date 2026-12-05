/**
 * Live QA harness: crawls the real Teams org chart several times in ONE browser
 * session and scores the result. Needs a visible browser and the network, so a
 * person runs it.
 *
 *   node scripts/live-qa.mjs <seed-email> [--start-from 0|1|2|3|top] [--depth 1..6|unlimited]
 *        [--runs 3] [--label text] [--run-timeout <minutes, default 20>]
 *        [--me <signed-in user's email>] [--email-min 90] [--phone-min 50]
 *
 * Runs `runs` crawls, each into a FRESH company (no "profile already read" shortcut
 * can hide a regression), then one WARM crawl into the last company to measure the
 * speedup. Writes .session/qa/<ts>-<label>/report.json and REPORT.md, and prints
 * REPORT.md. PRIVACY: nothing in any output names a person, email, phone or id:
 * people are P1..Pn (salted hash kept in memory), and a final assertion checks it.
 *
 * Exit codes: 0 PASS, 1 FAIL, 2 harness error, 3 privacy assertion failed
 * (nothing is written in that case).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT, openLive, collectEvents } from './lib/live-browser.mjs';
import {
  createMasker, scoreRun, scoreStability, verdict, overall, speedup,
  makeTextMasker, assertNoLeak, renderMarkdown, DEFAULT_THRESHOLDS,
} from './lib/qa-score.js';

const usage = 'usage: node scripts/live-qa.mjs <seed-email> [--start-from 0|1|2|3|top] [--depth 1..6|unlimited] [--runs 3] [--label <text>] [--run-timeout <min>] [--me <email>] [--email-min 90] [--phone-min 50]';
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  return argv.splice(i, 2)[1] ?? fallback;
};
const startFrom = flag('start-from', '0');
const depth = flag('depth', '2');
const runs = Number(flag('runs', '3'));
const label = String(flag('label', 'qa')).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'qa';
const runTimeoutMin = Number(flag('run-timeout', '20'));
const me = flag('me');
const thresholds = {
  emailMin: Number(flag('email-min', DEFAULT_THRESHOLDS.emailMin)),
  phoneMin: Number(flag('phone-min', DEFAULT_THRESHOLDS.phoneMin)),
};
const seed = argv[0];
if (!seed?.includes('@') || !['0', '1', '2', '3', 'top'].includes(startFrom) || !/^([1-6]|unlimited)$/.test(depth)
  || !Number.isInteger(runs) || runs < 1 || runs > 10 || !(runTimeoutMin > 0)
  || Object.values(thresholds).some((x) => !Number.isFinite(x))) {
  console.error(usage);
  process.exit(2);
}
const runTimeoutMs = runTimeoutMin * 60_000;

const say = (m) => console.log(`[qa ${new Date().toTimeString().slice(0, 8)}] ${m}`);
const firstLine = (e) => String(e?.message ?? e).split('\n')[0].slice(0, 200);

/** Rejects after ms; never leaves a timer behind. */
async function withTimeout(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms); })]);
  } finally { clearTimeout(timer); }
}

let live;
const bail = async (code) => { await live?.close?.(); process.exit(code); };
process.on('SIGINT', () => bail(2));
process.on('SIGTERM', () => bail(2));

try {
  live = await openLive({ say });
  const { app, appUrl, helpers } = live;
  const { createCompany, startCrawl, waitFinal, events, readOrg, clickStop } = helpers;
  await app.bringToFront();

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const collected = []; // { index, kind, status, wallMs, graph, events, final, error }

  async function crawl(index, kind) {
    const rec = { index, kind, status: 'ok', wallMs: null, graph: { people: {} }, events: [], final: undefined, error: undefined };
    let t0 = Date.now();
    try {
      await withTimeout((async () => {
        if (kind === 'fresh') {
          await app.goto(appUrl); // clean panel state; the EventSource dies with the page
          await collectEvents(app);
          await createCompany(app, `QA ${stamp} r${index}`);
        } else {
          await app.evaluate(() => { window.__events.length = 0; }); // warm: same company, same page
        }
        t0 = Date.now();
        await startCrawl(app, seed, { depth, startFrom, full: true });
        rec.final = await waitFinal(app, runTimeoutMs);
        rec.wallMs = Date.now() - t0;
      })(), runTimeoutMs + 120_000, `run ${index}`);
    } catch (error) {
      rec.status = 'failed';
      rec.error = firstLine(error);
      rec.wallMs = Date.now() - t0;
      await clickStop(app).catch(() => {});
    }
    rec.graph = await withTimeout(readOrg(app), 60_000, 'readOrg').catch(() => ({ people: {} }));
    rec.events = await withTimeout(events(app), 30_000, 'events').catch(() => []);
    say(`${kind} run ${index}: ${rec.status}${rec.error ? ` (${rec.error})` : ''}, ${Object.keys(rec.graph.people ?? {}).length} people, ${Math.round(rec.wallMs / 1000)}s`);
    collected.push(rec);
  }

  for (let i = 1; i <= runs; i++) {
    say(`fresh run ${i}/${runs}: depth ${depth}, start-from ${startFrom}`);
    await crawl(i, 'fresh');
  }
  say('warm run: same company, profiles already read');
  await crawl(runs + 1, 'warm');

  // ---- score and mask ------------------------------------------------------------
  const graphs = collected.map((r) => r.graph);
  const extraSecrets = [seed, me].filter(Boolean);
  const masker = createMasker();
  const textMask = makeTextMasker(graphs, masker, extraSecrets); // registers every person: P-numbers follow the graphs
  const maskDeep = (v) => (typeof v === 'string' ? textMask(v)
    : Array.isArray(v) ? v.map(maskDeep)
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskDeep(x)]))
        : v);

  const NOTABLE = /warn|error|did not|could not|labels tried/i;
  const notableOf = (evs) => {
    const counts = new Map();
    for (const e of evs) {
      const text = String(e.message ?? '');
      if (e.type !== 'warning' && e.type !== 'error' && !NOTABLE.test(text)) continue;
      const line = `${e.type}: ${textMask(text)}`.slice(0, 300);
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    return [...counts].slice(-40).map(([line, n]) => (n > 1 ? `${line} (x${n})` : line));
  };

  const reportRuns = collected.map((r) => ({
    index: r.index,
    kind: r.kind,
    status: r.status,
    error: r.error ? textMask(r.error) : undefined,
    wallMs: r.wallMs,
    final: r.final ? maskDeep(r.final) : undefined,
    metrics: scoreRun(r.graph, { final: r.final, events: r.events, wallMs: r.wallMs, userEmail: me, masker, failed: r.status === 'failed' }),
    notable: notableOf(r.events),
  }));

  const fresh = reportRuns.filter((r) => r.kind === 'fresh');
  const warm = reportRuns.find((r) => r.kind === 'warm');
  // A warm run that could not even start is reported, not judged; one that ran is judged like the rest.
  const judged = reportRuns.filter((r) => r.kind === 'fresh' || r.status === 'ok');
  const freshOk = collected.filter((r) => r.kind === 'fresh' && r.status === 'ok');
  const stability = scoreStability(freshOk.map((r) => r.graph), masker);
  const seedRec = Object.entries(collected[0]?.graph?.people ?? {}).find(([, p]) => String(p.email ?? '').trim().toLowerCase() === seed.toLowerCase());

  const report = {
    meta: { label, ts: stamp, runs, depth, startFrom, runTimeoutMin, seedFound: Boolean(seedRec), seed: seedRec ? masker.id(seedRec[0]) : undefined, signedInUserKnown: Boolean(me) },
    thresholds: { ...DEFAULT_THRESHOLDS, ...thresholds },
    runs: reportRuns,
    stability,
    overall: overall(judged.map((r) => r.metrics)),
    speedup: speedup(fresh.filter((r) => r.status === 'ok').map((r) => r.wallMs), warm?.status === 'ok' ? warm.wallMs : undefined),
    verdict: verdict(judged.map((r) => r.metrics), stability, thresholds),
  };
  if (warm?.status === 'failed') report.verdict.notes = [`warm run did not complete (not judged): ${warm.error}`];

  const json = JSON.stringify(report, null, 2);
  const md = renderMarkdown(report);

  // ---- privacy gate: nothing is written unless clean -------------------------------
  const leak = assertNoLeak([json, md, label], graphs, extraSecrets);
  if (!leak.ok) {
    console.error(`PRIVACY ASSERTION FAILED: ${leak.count} leaked value(s) ${JSON.stringify(leak.kinds)}. Nothing written.`);
    await bail(3);
  }
  const dir = resolve(ROOT, '.session/qa', `${stamp}-${label}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'report.json'), json);
  writeFileSync(resolve(dir, 'REPORT.md'), md);
  console.log(`\n${md}`);
  console.log(`Report written to ${dir}`);
  console.log(`Privacy assertion: passed (no names, emails, phones or ids in the output).`);
  await bail(report.verdict.pass ? 0 : 1);
} catch (error) {
  console.error(`HARNESS ERROR: ${firstLine(error)}`);
  await bail(2);
}
