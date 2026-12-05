/**
 * "Start from" (DESIGN section 11): the seed is a LEAF person, so crawling down from
 * them finds nobody. Climbing the manager chain first is what maps the company.
 *
 * The fake Teams mirrors the real tenant: the entries of the Managers list DO switch
 * the card, but ignore synthetic clicks (options.managersTrustedOnly).
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import {
  createCompany, events, exportCsv, launch, leftoverProcesses, lockHeld, openTabs, readOrg, startCrawl, trustedCopy, waitFinal,
} from './helpers.js';
import { assertCsv, assertFieldCoverage, assertWholeOrg } from './scenarios.js';
import { PEOPLE, SEED } from './teams-fixture/index.js';

// Renata Coelho: three levels below the CTO (Braga > Nunes > Pacheco > Coelho), no reports.
const LEAF = 'renata.coelho@contoso.com';

let h;
let copy;

afterEach(async () => {
  await h?.close();
  assert.deepEqual(await leftoverProcesses(h?.browserPid), [], 'no Chromium left behind');
  if (copy) rmSync(copy, { recursive: true, force: true });
  h = undefined;
  copy = undefined;
});

const logOf = async (app) => (await events(app)).map((e) => e.message ?? '').join('\n');

test('trusted mode: a leaf seed + "the top of the organization" + no limit maps the WHOLE org', { timeout: 420_000 }, async () => {
  copy = trustedCopy();
  h = await launch({ extensionDir: copy, grantDebugger: true, teams: { trustedCardOnly: true, managersTrustedOnly: true, nearestManagerOnly: true } });
  const { app } = await openTabs(h);
  await createCompany(app, 'Contoso Climb');
  await startCrawl(app, LEAF, { startFrom: 'top', depth: 'unlimited' });

  const final = await waitFinal(app, 400_000);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.equal(final.lostBranches, 0);
  assert.equal(final.visited, PEOPLE.length, 'the descent from the top reached everybody');

  const log = await logOf(app);
  assert.match(log, /climbing to the top of the manager chain above the seed/);
  assert.match(log, /starting point: Braga, Helena \(found via the manager chain\)/);
  assert.match(log, /hop 3: climbing to Braga, Helena/, 'hop by hop, nearest manager each time');
  assert.equal(h.fake.stats['manager-ignored'] ?? 0, 0, 'no non-nearest manager was ever clicked');
  assert.doesNotMatch(log, /climb failed/);
  assert.ok(!(await events(app)).some((e) => e.type === 'warning'), 'no zero-reports warning: the crawl did not start at the leaf');

  // Trusted first: the debugger is on before the first click, so nothing synthetic is ever tried.
  assert.equal(h.fake.stats['avatar-synthetic'] ?? 0, 0);
  assert.equal(h.fake.stats['manager-synthetic'] ?? 0, 0);
  assert.ok((h.fake.stats['manager-trusted'] ?? 0) >= 3, 'three hops, each a trusted click');
  assert.equal(await lockHeld(app), false);

  const graph = await readOrg(app);
  assertWholeOrg(graph); // same assertions as the full DOM run, including graph.seed = the top
  assert.equal(graph.seed, SEED);
  assertCsv(await exportCsv(app), graph);
});

test('trusted mode: the top person\'s card shows no e-mail, the climb still maps the whole org', { timeout: 420_000 }, async () => {
  copy = trustedCopy();
  h = await launch({
    extensionDir: copy,
    grantDebugger: true,
    teams: { trustedCardOnly: true, managersTrustedOnly: true, hideEmailFor: [SEED] },
  });
  const { app } = await openTabs(h);
  await createCompany(app, 'Climb No Email');
  await startCrawl(app, LEAF, { startFrom: 'top', depth: 'unlimited' });

  const final = await waitFinal(app, 400_000);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.equal(final.visited, PEOPLE.length);
  const log = await logOf(app);
  assert.match(log, /could not confirm .*e-mail .*the crawl starts on the open card without it/);
  assert.match(log, /card e-mails seen: 0, rejected: 0 \(reason: none visible\)/);
  assert.doesNotMatch(log, /climb failed/);

  const graph = await readOrg(app);
  const people = Object.values(graph.people);
  assert.equal(people.length, PEOPLE.length);
  const top = people.find((p) => p.displayName === 'Braga, Helena');
  assert.ok(top && !top.email, 'the top person is mapped, without an e-mail');
  // Everybody else has theirs, and every manager link is intact (by name, the top has no e-mail).
  for (const person of PEOPLE.filter((q) => q.email !== SEED)) {
    const node = people.find((p) => p.email === person.email);
    assert.ok(node, `${person.email} mapped`);
    const manager = node.managerKey ? graph.people[node.managerKey] : undefined;
    const wanted = PEOPLE.find((q) => q.email === person.manager);
    assert.equal(manager?.displayName, `${wanted.last}, ${wanted.first}`, `${person.email} manager`);
  }
});

test('trusted mode, real card layout: Overview-only labelled fields, a decoy address on every card, full field coverage', { timeout: 420_000 }, async () => {
  copy = trustedCopy();
  h = await launch({
    extensionDir: copy,
    grantDebugger: true,
    teams: { trustedCardOnly: true, managersTrustedOnly: true, realCardLayout: true },
  });
  const { app } = await openTabs(h);
  await createCompany(app, 'Climb Real Card');
  await startCrawl(app, LEAF, { startFrom: 'top', depth: 'unlimited' });

  const final = await waitFinal(app, 400_000);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.equal(final.visited, PEOPLE.length);
  const log = await logOf(app);
  assert.doesNotMatch(log, /climb failed/);
  assert.match(log, /card e-mails seen: 2, rejected: 1 \(taken from the e-mail label\)/);

  const graph = await readOrg(app);
  assert.equal(Object.keys(graph.people).length, PEOPLE.length);
  assertFieldCoverage(graph);
});

test('DOM mode with managers ignoring synthetic clicks: the climb fails clearly, nothing is crawled', { timeout: 300_000 }, async () => {
  h = await launch({ grantDebugger: false, teams: { managersTrustedOnly: true } });
  const { app } = await openTabs(h);
  await createCompany(app, 'Climb Denied');
  await startCrawl(app, LEAF, { startFrom: 'top', depth: 'unlimited' });

  const final = await waitFinal(app);
  assert.equal(final.type, 'error', JSON.stringify(final));
  assert.match(final.message, /climb failed at step "open the manager's card"/);
  assert.ok((h.fake.stats['manager-synthetic'] ?? 0) >= 1, 'the synthetic click was tried');
  assert.equal(h.fake.stats['manager-trusted'] ?? 0, 0);

  const all = await events(app);
  assert.ok(!all.some((e) => e.type === 'found'), 'no person was crawled: no silent partial result');
  assert.ok(!all.some((e) => e.type === 'done'));
  assert.equal(await lockHeld(app), false, 'lock released after the failure');
  const graph = await readOrg(app);
  assert.ok(Object.keys(graph.people).length < PEOPLE.length, 'the org was not mapped');
});

test('startFrom 0 on a leaf seed: finishes, with the zero-reports warning', { timeout: 300_000 }, async () => {
  h = await launch({ grantDebugger: false });
  const { app } = await openTabs(h);
  await createCompany(app, 'Climb Zero');
  await startCrawl(app, LEAF, { startFrom: 0, depth: 'unlimited' });

  const final = await waitFinal(app);
  assert.equal(final.type, 'done', JSON.stringify(final));
  const warning = (await events(app)).find((e) => e.type === 'warning');
  assert.ok(warning, 'a warning event appeared');
  assert.match(warning.message, /no direct reports in Teams/);
  assert.match(warning.message, /top of the organization/);
  assert.doesNotMatch(await logOf(app), /climbing/);
});
