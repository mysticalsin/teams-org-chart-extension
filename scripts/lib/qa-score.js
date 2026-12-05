/**
 * Pure scoring for scripts/live-qa.mjs: no browser, no file system, no network.
 *
 * Everything that leaves this module is MASKED: people are P1..Pn through a masker
 * that keeps only salted hashes in memory, so a report can be pasted anywhere.
 * The graph shape is the extension's: { people: { [key]: { displayName, email,
 * phone, jobTitle, company, department, officeLocation, managerKey, directReports,
 * crawledAt, campos, error } } }. "Profile opened" means crawledAt is set.
 */
import { createHash, randomBytes } from 'node:crypto';

export const DEFAULT_THRESHOLDS = { emailMin: 90, phoneMin: 50 };
export const COVERAGE_FIELDS = ['email', 'phone', 'jobTitle', 'company', 'department', 'officeLocation'];

const norm = (s) => String(s ?? '').trim().toLowerCase();
const has = (v) => v != null && String(v).trim() !== '';
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : 0);
const round1 = (n) => Math.round(n * 10) / 10;
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const nameOf = (p) => p?.displayName ?? p?.name;
const MIN_NAME = 3;
const MIN_KEY = 8;

/** key -> P1..Pn, consistent for the life of the masker; raw keys are never stored. */
export function createMasker(salt = randomBytes(16)) {
  const ids = new Map();
  const hash = (key) => createHash('sha256').update(salt).update(String(key)).digest('hex');
  return {
    id(key) {
      const h = hash(key);
      if (!ids.has(h)) ids.set(h, `P${ids.size + 1}`);
      return ids.get(h);
    },
    get size() { return ids.size; },
  };
}

function linkIntegrity(people) {
  const keys = Object.keys(people);
  let dangling = 0;
  let danglingReports = 0;
  const mismatch = new Set();
  for (const k of keys) {
    const p = people[k];
    const m = p.managerKey;
    if (m) {
      if (!people[m]) dangling++;
      else if (!(people[m].directReports ?? []).includes(k)) mismatch.add(`${m}>${k}`);
    }
    for (const r of p.directReports ?? []) {
      if (!people[r]) danglingReports++;
      else if (people[r].managerKey !== k) mismatch.add(`${k}>${r}`);
    }
  }
  const state = new Map(); // 1 = on the current path, 2 = done
  let cycles = 0;
  for (const k of keys) {
    if (state.has(k)) continue;
    const path = [];
    let c = k;
    while (c && people[c] && !state.has(c)) {
      state.set(c, 1);
      path.push(c);
      c = people[c].managerKey;
    }
    if (c && state.get(c) === 1) cycles++;
    for (const x of path) state.set(x, 2);
  }
  const m = mismatch.size;
  return { dangling, danglingReports, mismatch: m, cycles, errors: dangling + danglingReports + m + cycles };
}

/**
 * Wrong attribution: people whose email is another person's email (every member of
 * a shared-email group) or the signed-in user's. The signed-in user may legitimately
 * hold their own email once, so that group counts n - 1.
 */
function wrongAttribution(people, userEmail, masker) {
  const groups = new Map();
  for (const [k, p] of Object.entries(people)) {
    const e = norm(p.email);
    if (e) groups.set(e, [...(groups.get(e) ?? []), k]);
  }
  const me = norm(userEmail);
  const wrong = [];
  for (const [e, ks] of groups) {
    if (ks.length < 2) continue;
    wrong.push(...(e === me ? ks.slice(1) : ks));
  }
  return { count: wrong.length, people: wrong.map((k) => masker.id(k)).sort() };
}

/**
 * Scores one crawl.
 * @param graph  the panel's /api/org answer
 * @param o.final the final progress event; o.events the progress events; o.wallMs
 * @param o.userEmail the signed-in user's email (optional); o.failed the run threw/timed out
 */
export function scoreRun(graph, { final, events = [], wallMs, userEmail, masker, failed = false } = {}) {
  const people = graph?.people ?? {};
  const keys = Object.keys(people);
  const open = keys.filter((k) => people[k].crawledAt);
  const coverage = Object.fromEntries(COVERAGE_FIELDS.map((f) => [f, pct(open.filter((k) => has(people[k][f])).length, open.length)]));
  const extras = open.map((k) => Object.keys(people[k].campos ?? {}).length);
  const errorEvents = events.filter((e) => e.type === 'error').length || (final?.type === 'error' ? 1 : 0);
  const personErrors = keys.filter((k) => has(people[k].error)).length;
  return {
    failed,
    people: keys.length,
    opened: open.length,
    coverage,
    extraFields: { total: extras.reduce((a, b) => a + b, 0), people: extras.filter((n) => n > 0).length },
    wrongAttribution: wrongAttribution(people, userEmail, masker),
    links: linkIntegrity(people),
    lostBranches: final?.lostBranches ?? 0,
    unexplored: (final?.truncated ?? []).length,
    errors: personErrors + errorEvents + (failed ? 1 : 0),
    wallMs: wallMs ?? null,
    perPersonSec: wallMs != null && open.length ? round1(wallMs / 1000 / open.length) : null,
  };
}

/** Same people / same manager links / same emails across graphs (Jaccard per dimension). */
export function scoreStability(graphs, masker) {
  if (graphs.length < 2) return { runs: graphs.length, stable: true, differing: [], dims: {}, note: 'fewer than 2 runs' };
  const dimensions = {
    people: (k) => [k],
    links: (k, p) => [`${k}>${p.managerKey ?? ''}`],
    emails: (k, p) => [`${k}|${norm(p.email)}`],
  };
  const dims = {};
  const differing = [];
  for (const [name, item] of Object.entries(dimensions)) {
    const sets = graphs.map((g) => {
      const m = new Map();
      for (const [k, p] of Object.entries(g?.people ?? {})) for (const i of item(k, p)) m.set(i, k);
      return m;
    });
    const union = new Map();
    for (const s of sets) for (const [i, k] of s) union.set(i, k);
    const inter = [...union.keys()].filter((i) => sets.every((s) => s.has(i)));
    const diffKeys = [...new Set([...union].filter(([i]) => !inter.includes(i)).map(([, k]) => k))];
    const jaccard = union.size ? Math.round((inter.length / union.size) * 10000) / 10000 : 1;
    dims[name] = {
      jaccard,
      pct: Math.round(jaccard * 1000) / 10,
      diff: union.size - inter.length,
      keys: diffKeys.map((k) => masker.id(k)).slice(0, 25),
    };
    if (jaccard < 1) differing.push(name);
  }
  return { runs: graphs.length, stable: differing.length === 0, differing, dims };
}

/** PASS only when every criterion holds; failures[] says which and why. */
export function verdict(runs, stability, thresholds = {}) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const sum = (f) => runs.reduce((a, r) => a + f(r), 0);
  const scored = runs.filter((r) => !r.failed);
  const criteria = [];
  const add = (id, pass, detail) => criteria.push({ id, pass, detail });
  const zero = (id, n, what) => add(id, n === 0, `${what}: ${n} (must be 0)`);
  zero('wrongAttribution', sum((r) => r.wrongAttribution.count), 'wrong attributions');
  zero('linkIntegrity', sum((r) => r.links.errors), 'link integrity errors');
  zero('lostBranches', sum((r) => r.lostBranches), 'lost branches');
  zero('errors', sum((r) => r.errors), 'errors');
  for (const [id, dim] of [['stabilityPeople', 'people'], ['stabilityLinks', 'links']]) {
    const d = stability?.dims?.[dim];
    add(id, !d || d.jaccard === 1, d ? `${dim} stability ${d.pct}% across ${stability.runs} runs (must be 100%)` : `${dim} stability n/a (single run)`);
  }
  for (const [id, field, min] of [['emailCoverage', 'email', t.emailMin], ['phoneCoverage', 'phone', t.phoneMin]]) {
    const low = scored.map((r, i) => [i + 1, r.coverage[field]]).filter(([, c]) => c < min);
    add(id, low.length === 0,
      scored.length === 0 ? `${field} coverage: n/a, no completed run`
        : `${field} coverage must be >= ${min}% in every run${low.length ? `; below: ${low.map(([i, c]) => `run ${i} ${c}%`).join(', ')}` : ''}`);
  }
  return {
    pass: criteria.every((c) => c.pass),
    thresholds: t,
    criteria,
    failures: criteria.filter((c) => !c.pass).map((c) => `${c.id}: ${c.detail}`),
  };
}

export function overall(runs) {
  const scored = runs.filter((r) => !r.failed);
  const ppl = scored.map((r) => r.people);
  const times = scored.map((r) => r.perPersonSec).filter((x) => x != null);
  return {
    runs: runs.length,
    completed: scored.length,
    people: { min: ppl.length ? Math.min(...ppl) : 0, max: ppl.length ? Math.max(...ppl) : 0, mean: round1(mean(ppl)) },
    coverage: Object.fromEntries(COVERAGE_FIELDS.map((f) => [f, round1(mean(scored.map((r) => r.coverage[f])))])),
    wrongAttribution: runs.reduce((a, r) => a + r.wrongAttribution.count, 0),
    linkErrors: runs.reduce((a, r) => a + r.links.errors, 0),
    lostBranches: runs.reduce((a, r) => a + r.lostBranches, 0),
    unexplored: runs.reduce((a, r) => a + r.unexplored, 0),
    errors: runs.reduce((a, r) => a + r.errors, 0),
    perPersonSec: times.length ? round1(mean(times)) : null,
  };
}

export function speedup(freshWallMs, warmMs) {
  const freshMeanMs = freshWallMs.length ? Math.round(mean(freshWallMs)) : null;
  return { freshMeanMs, warmMs: warmMs ?? null, ratio: freshMeanMs && warmMs ? round1(freshMeanMs / warmMs) : null };
}

// ---- privacy ----------------------------------------------------------------

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EMAIL_RE = /[^\s@<>()"',;]+@[^\s@<>()"',;]+\.[a-z]{2,}/gi;
const PHONE_RE = /\+?\d[\d ().-]{5,}\d/g;

/** Every secret string the graphs hold, by kind. Never leaves this module. */
function secrets(graphs, extra = []) {
  const out = { name: new Set(), email: new Set(extra.map(norm).filter(Boolean)), phone: new Set(), key: new Set() };
  for (const g of graphs) {
    for (const [k, p] of Object.entries(g?.people ?? {})) {
      if (has(nameOf(p)) && String(nameOf(p)).trim().length >= MIN_NAME) out.name.add(String(nameOf(p)).trim());
      if (has(p.email)) out.email.add(norm(p.email));
      if (has(p.phone) && String(p.phone).replace(/\D/g, '').length >= 6) out.phone.add(String(p.phone).trim());
      if (String(k).length >= MIN_KEY) out.key.add(String(k));
    }
  }
  return out;
}

/** Text masker: names, emails and keys of the graphs become P#; stray emails and phones are blanked. */
export function makeTextMasker(graphs, masker, extra = []) {
  const pairs = [];
  for (const g of graphs) {
    for (const [k, p] of Object.entries(g?.people ?? {})) {
      const id = masker.id(k);
      if (has(nameOf(p)) && String(nameOf(p)).trim().length >= MIN_NAME) pairs.push([String(nameOf(p)).trim(), id]);
      if (has(p.email)) pairs.push([String(p.email).trim(), id]);
      if (String(k).length >= MIN_KEY) pairs.push([String(k), id]);
    }
  }
  for (const e of extra) if (has(e)) pairs.push([String(e).trim(), '«email»']);
  pairs.sort((a, b) => b[0].length - a[0].length);
  const rules = pairs.map(([needle, to]) => [new RegExp(esc(needle), 'gi'), to]);
  return (text) => {
    let t = String(text ?? '');
    for (const [re, to] of rules) t = t.replace(re, to);
    return t.replace(EMAIL_RE, '«email»').replace(PHONE_RE, '«phone»');
  };
}

/** True leaks only: reports the count per kind, never the leaked value. */
export function assertNoLeak(texts, graphs, extra = []) {
  const hay = texts.map((t) => String(t ?? '')).join('\n');
  const low = hay.toLowerCase();
  const s = secrets(graphs, extra);
  const kinds = { name: 0, email: 0, phone: 0, key: 0 };
  for (const n of s.name) if (low.includes(n.toLowerCase())) kinds.name++;
  for (const e of s.email) if (low.includes(e)) kinds.email++;
  for (const p of s.phone) if (hay.includes(p)) kinds.phone++;
  for (const k of s.key) if (low.includes(k.toLowerCase())) kinds.key++;
  const count = kinds.name + kinds.email + kinds.phone + kinds.key;
  return { ok: count === 0, count, kinds };
}

// ---- markdown ---------------------------------------------------------------

export function renderMarkdown(r) {
  const L = [];
  const v = r.verdict;
  L.push(`# Live QA report${r.meta?.label ? `: ${r.meta.label}` : ''}`, '');
  L.push(`**Verdict: ${v.pass ? 'PASS' : 'FAIL'}**`, '');
  L.push(`Thresholds: email coverage >= ${v.thresholds.emailMin}%, phone coverage >= ${v.thresholds.phoneMin}% of opened profiles; 0 wrong attributions, 0 link errors, 0 lost branches, 0 errors, 100% stability on people and links.`, '');
  if (!v.pass) L.push('Failing criteria:', ...v.failures.map((f) => `- ${f}`), '');
  L.push('## Criteria', '', '| Criterion | Result | Detail |', '|---|---|---|');
  for (const c of v.criteria) L.push(`| ${c.id} | ${c.pass ? 'pass' : 'FAIL'} | ${c.detail} |`);
  L.push('', '## Runs', '', '| Run | Kind | Status | People | Opened | Email % | Phone % | Title % | Company % | Dept % | Office % | Extra fields | Wrong attr. | Link errs | Lost | Unexplored | Errors | Wall s | s/person |', '|' + '---|'.repeat(19));
  for (const run of r.runs) {
    const m = run.metrics;
    const c = m.coverage;
    L.push(`| Run ${run.index} | ${run.kind} | ${run.status} | ${m.people} | ${m.opened} | ${c.email} | ${c.phone} | ${c.jobTitle} | ${c.company} | ${c.department} | ${c.officeLocation} | ${m.extraFields.total} | ${m.wrongAttribution.count} | ${m.links.errors} | ${m.lostBranches} | ${m.unexplored} | ${m.errors} | ${m.wallMs != null ? Math.round(m.wallMs / 1000) : '-'} | ${m.perPersonSec ?? '-'} |`);
  }
  const st = r.stability;
  L.push('', '## Stability across fresh runs', '');
  if (!st?.dims || !Object.keys(st.dims).length) L.push(st?.note ?? 'n/a');
  else {
    L.push('| Dimension | Jaccard | Diff count | Differing people |', '|---|---|---|---|');
    for (const [d, x] of Object.entries(st.dims)) L.push(`| ${d} | ${x.pct}% | ${x.diff} | ${x.keys.join(', ') || '-'} |`);
    L.push('', st.stable ? 'Stable.' : `Differs on: ${st.differing.join(', ')}.`);
  }
  const sp = r.speedup;
  L.push('', '## Warm run', '', sp?.warmMs ? `Fresh mean ${Math.round(sp.freshMeanMs / 1000)} s, warm ${Math.round(sp.warmMs / 1000)} s, speedup x${sp.ratio}.` : 'No warm run measured.');
  for (const run of r.runs) {
    if (!run.notable?.length) continue;
    L.push('', `## Notable steps, run ${run.index} (masked)`, '', ...run.notable.map((n) => `- ${n}`));
  }
  return L.join('\n') + '\n';
}
