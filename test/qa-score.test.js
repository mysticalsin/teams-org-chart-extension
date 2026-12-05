import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMasker, scoreRun, scoreStability, verdict, overall, speedup,
  makeTextMasker, assertNoLeak, renderMarkdown, DEFAULT_THRESHOLDS,
} from '../scripts/lib/qa-score.js';

const person = (over = {}) => ({ crawledAt: '2026-01-01', email: 'x@c.com', phone: '1', jobTitle: 'J', company: 'C', department: 'D', officeLocation: 'O', ...over });

/** boss -> a, b ; a -> c.  All opened, unique emails. */
function graph(mut) {
  const g = { people: {
    boss: person({ email: 'boss@c.com', displayName: 'Boss Person', directReports: ['a', 'b'] }),
    a: person({ email: 'a@c.com', displayName: 'Alice Anders', managerKey: 'boss', directReports: ['c'], campos: { k: 'v', k2: 'v2' } }),
    b: person({ email: 'b@c.com', displayName: 'Bob Brown', managerKey: 'boss' }),
    c: person({ email: 'c@c.com', displayName: 'Carol Cole', managerKey: 'a' }),
  } };
  mut?.(g.people);
  return g;
}
const score = (g, extra = {}) => scoreRun(g, { masker: createMasker(), final: { type: 'done', visited: 4, lostBranches: 0 }, wallMs: 8000, ...extra });

test('masker is consistent and anonymous', () => {
  const m = createMasker();
  assert.equal(m.id('k1'), 'P1');
  assert.equal(m.id('k2'), 'P2');
  assert.equal(m.id('k1'), 'P1');
  assert.ok(!JSON.stringify(m).includes('k1'));
});

test('clean graph scores perfectly', () => {
  const s = score(graph());
  assert.equal(s.people, 4);
  assert.equal(s.opened, 4);
  assert.equal(s.coverage.email, 100);
  assert.equal(s.coverage.phone, 100);
  assert.equal(s.wrongAttribution.count, 0);
  assert.equal(s.links.errors, 0);
  assert.equal(s.errors, 0);
  assert.equal(s.extraFields.total, 2);
  assert.equal(s.extraFields.people, 1);
  assert.equal(s.perPersonSec, 2);
});

test('coverage is over opened profiles only and uses the right maths', () => {
  const g = graph((p) => {
    p.b.crawledAt = undefined; p.b.email = undefined; // not opened: ignored
    p.c.phone = ''; p.c.jobTitle = '  ';
    p.a.email = undefined;
  });
  const s = score(g);
  assert.equal(s.opened, 3);
  assert.equal(s.coverage.email, 66.7);
  assert.equal(s.coverage.phone, 66.7);
  assert.equal(s.coverage.jobTitle, 66.7);
  assert.equal(s.coverage.company, 100);
});

test('no opened profile gives 0 coverage and null per-person time', () => {
  const s = score(graph((p) => Object.values(p).forEach((x) => { x.crawledAt = undefined; })));
  assert.equal(s.coverage.email, 0);
  assert.equal(s.perPersonSec, null);
});

test('wrong attribution: duplicate emails and signed-in user email', () => {
  const dup = score(graph((p) => { p.c.email = 'A@c.com '; }));
  assert.equal(dup.wrongAttribution.count, 2);
  assert.deepEqual(dup.wrongAttribution.people.every((x) => /^P\d+$/.test(x)), true);
  // the signed-in user may appear once, never on several people
  const once = score(graph(), { userEmail: 'a@c.com' });
  assert.equal(once.wrongAttribution.count, 0);
  const many = score(graph((p) => { p.b.email = 'me@c.com'; p.c.email = 'ME@c.com'; p.a.email = 'me@c.com'; }), { userEmail: 'me@c.com' });
  assert.equal(many.wrongAttribution.count, 2);
});

test('link integrity: dangling manager, mismatch, cycle, dangling report', () => {
  assert.equal(score(graph((p) => { p.c.managerKey = 'ghost'; })).links.dangling, 1);
  const mis = score(graph((p) => { p.b.managerKey = 'a'; }));
  assert.ok(mis.links.mismatch >= 1);
  const cyc = score(graph((p) => { p.boss.managerKey = 'c'; p.c.directReports = ['boss']; }));
  assert.equal(cyc.links.cycles, 1);
  const self = score(graph((p) => { p.b.managerKey = 'b'; }));
  assert.equal(self.links.cycles, 1);
  assert.equal(score(graph((p) => { p.b.directReports = ['nobody']; })).links.danglingReports, 1);
  assert.equal(score(graph()).links.errors, 0);
});

test('counts: lost, unexplored, person errors, error events, failed run', () => {
  const s = score(graph((p) => { p.b.error = 'x'; }), { final: { type: 'done', lostBranches: 2, truncated: ['t1', 't2', 't3'] } });
  assert.equal(s.lostBranches, 2);
  assert.equal(s.unexplored, 3);
  assert.equal(s.errors, 1);
  assert.equal(score(graph(), { final: { type: 'error' } }).errors, 1);
  assert.equal(score(graph(), { events: [{ type: 'error' }], final: { type: 'error' } }).errors, 1);
  assert.equal(score(graph(), { final: undefined, failed: true }).errors, 1);
});

test('stability: identical runs are 100%', () => {
  const st = scoreStability([graph(), graph(), graph()], createMasker());
  assert.equal(st.stable, true);
  assert.deepEqual(st.differing, []);
  assert.equal(st.dims.people.jaccard, 1);
});

test('stability: person, link and email diffs are told apart and masked', () => {
  const m = createMasker();
  const g2 = graph((p) => { delete p.c; p.a.directReports = []; });
  const st = scoreStability([graph(), g2], m);
  assert.equal(st.stable, false);
  assert.ok(st.differing.includes('people'));
  assert.equal(st.dims.people.diff, 1);
  assert.equal(st.dims.people.jaccard, 0.75);
  assert.deepEqual(st.dims.people.keys, ['P1']);

  const link = scoreStability([graph(), graph((p) => { p.b.managerKey = 'a'; })], createMasker());
  assert.deepEqual(link.differing, ['links']);
  const em = scoreStability([graph(), graph((p) => { p.b.email = 'zzz@c.com'; })], createMasker());
  assert.deepEqual(em.differing, ['emails']);
  assert.ok(!JSON.stringify(em).includes('zzz'));
});

test('stability with a single run is trivially stable', () => {
  assert.equal(scoreStability([graph()], createMasker()).stable, true);
});

const dim = { jaccard: 1, pct: 100, diff: 0, keys: [] };
const stable = { runs: 2, stable: true, differing: [], dims: { people: dim, links: dim, emails: dim } };
const good = () => score(graph());

test('verdict PASS on a clean set of runs', () => {
  const v = verdict([good(), good()], stable);
  assert.equal(v.pass, true);
  assert.deepEqual(v.failures, []);
  assert.deepEqual(v.thresholds, DEFAULT_THRESHOLDS);
});

test('verdict FAIL lists each failing criterion', () => {
  const bad = score(graph((p) => { p.c.email = 'a@c.com'; p.b.managerKey = 'ghost'; p.a.error = 'e'; }),
    { final: { type: 'done', lostBranches: 1 } });
  const unstable = { ...stable, stable: false, differing: ['people'], dims: { ...stable.dims, people: { ...dim, jaccard: 0.5, pct: 50 } } };
  const v = verdict([bad, good()], unstable);
  assert.equal(v.pass, false);
  for (const id of ['wrongAttribution', 'linkIntegrity', 'lostBranches', 'errors', 'stabilityPeople']) {
    assert.ok(v.failures.some((f) => f.startsWith(id)), `missing ${id}: ${v.failures.join(' / ')}`);
  }
});

test('verdict email/phone thresholds are configurable and inclusive', () => {
  const g = graph((p) => { p.a.phone = ''; p.b.phone = ''; p.c.phone = ''; }); // 25% phone
  const s = score(g);
  assert.ok(verdict([s], stable).failures.some((f) => f.startsWith('phoneCoverage')));
  assert.equal(verdict([s], stable, { phoneMin: 25 }).pass, true);
  const g2 = graph((p) => { p.a.email = ''; }); // 75% email
  assert.ok(verdict([score(g2)], stable).failures.some((f) => f.startsWith('emailCoverage')));
  assert.equal(verdict([score(g2)], stable, { emailMin: 75 }).pass, true);
});

test('verdict: a failed run fails but is not judged on coverage', () => {
  const failed = score({ people: {} }, { failed: true, final: undefined });
  const v = verdict([failed], stable);
  assert.equal(v.pass, false);
  assert.ok(v.failures.some((f) => f.startsWith('errors')));
  assert.ok(!v.failures.some((f) => f.startsWith('emailCoverage')));
});

test('overall and speedup', () => {
  const o = overall([good(), good()]);
  assert.equal(o.runs, 2);
  assert.equal(o.coverage.email, 100);
  assert.equal(o.people.mean, 4);
  const sp = speedup([10000, 20000], 5000);
  assert.equal(sp.freshMeanMs, 15000);
  assert.equal(sp.ratio, 3);
  assert.equal(speedup([10000], undefined).ratio, null);
});

test('text masking replaces names, emails, keys and stray contact data', () => {
  const g = graph();
  const m = createMasker();
  const mask = makeTextMasker([g], m, ['seed@c.com']);
  const out = mask('could not open Alice Anders (a@c.com) via boss; call +1 (514) 555-0100; seed@c.com; other@x.org');
  assert.ok(!/Alice|a@c\.com|555|seed@|other@/.test(out), out);
  assert.match(out, /P\d+/);
});

test('leak assertion catches names, emails, phones and keys, and passes clean output', () => {
  const g = graph((p) => { p.a.phone = '+1 514 555 0100'; });
  assert.equal(assertNoLeak(['all P1 and P2, 3 errors'], [g], ['seed@c.com']).ok, true);
  for (const text of ['Alice Anders was here', 'mail A@C.COM', 'tel +1 514 555 0100', 'seed@c.com']) {
    const r = assertNoLeak([text], [g], ['seed@c.com']);
    assert.equal(r.ok, false, text);
    assert.ok(r.count >= 1);
  }
  assert.ok(!JSON.stringify(assertNoLeak(['Alice Anders'], [g])).includes('Alice'));
});

test('markdown report renders without raw data', () => {
  const rep = { meta: { label: 'x', ts: 't' }, thresholds: DEFAULT_THRESHOLDS,
    runs: [{ index: 1, kind: 'fresh', status: 'ok', wallMs: 1000, metrics: good() }],
    stability: stable, overall: overall([good()]), speedup: speedup([1000], 500), verdict: verdict([good()], stable) };
  const md = renderMarkdown(rep);
  assert.match(md, /PASS/);
  assert.match(md, /Run 1/);
});
