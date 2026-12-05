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
import { PEOPLE, SEED, WIDE_PEOPLE } from './teams-fixture/index.js';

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
  assert.equal(h.fake.stats['button-chat'] ?? 0, 0, 'the inner "View profile" button (it opens the chat) was never clicked');
  assert.ok((h.fake.stats['view-trusted'] ?? 0) >= PEOPLE.length - 1, 'reports were opened by trusted row clicks');
  assert.doesNotMatch(log, /climb failed/);
  assert.ok(!(await events(app)).some((e) => e.type === 'warning'), 'no zero-reports warning: the crawl did not start at the leaf');

  // Trusted first: the debugger is on before the first click, so nothing synthetic is ever tried.
  assert.equal(h.fake.stats['avatar-synthetic'] ?? 0, 0);
  assert.equal(h.fake.stats['manager-synthetic'] ?? 0, 0);
  assert.ok((h.fake.stats['manager-trusted'] ?? 0) >= 3, 'three hops, each a trusted click');
  assert.equal(await lockHeld(app), false);

  const graph = await readOrg(app);
  assertWholeOrg(graph); // same assertions as the full DOM run, including graph.seed = the top
  const opened = Object.values(graph.people).filter((p) => p.crawledAt);
  assert.equal(opened.length, PEOPLE.length, 'Opened > 0: the climbed person and everybody below were opened (crawledAt)');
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

test('trusted mode: accents + two surnames, a shorter spelling in the Managers list, a card settling late: the descent still runs', { timeout: 420_000 }, async () => {
  copy = trustedCopy();
  const nameOverrides = {
    [SEED]: { first: 'Helenê', last: 'Gonçalves Braga' },
    'rafael.nunes@contoso.com': { first: 'Cahê', last: 'Nunes-Lima de Souza' },
  };
  h = await launch({
    extensionDir: copy,
    grantDebugger: true,
    teams: {
      trustedCardOnly: true, managersTrustedOnly: true, nearestManagerOnly: true, realCardLayout: true,
      managerListShortNames: true, nameOverrides, flickerFor: SEED, flickerMs: 1200,
    },
  });
  const { app } = await openTabs(h);
  await createCompany(app, 'Climb Accents');
  await startCrawl(app, LEAF, { startFrom: 'top', depth: 'unlimited' });

  const final = await waitFinal(app, 400_000);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.ok(final.visited > 0, 'Opened > 0');
  const log = await logOf(app);
  assert.doesNotMatch(log, /climb failed|did not start/);
  assert.match(log, /starting point: Gonçalves Braga, Helenê \(found via the manager chain\)/);

  const graph = await readOrg(app);
  const people = Object.values(graph.people);
  const top = people.find((p) => p.displayName === 'Gonçalves Braga, Helenê');
  assert.ok(top?.crawledAt, 'the climbed person was opened');
  assert.equal(top.email, SEED);
  assert.equal(top.phone, PEOPLE[0].phone);
  const withEmail = people.filter((p) => p.crawledAt && p.email);
  assert.ok(withEmail.length >= PEOPLE.length - 1, `opened people carry their e-mail (${withEmail.length})`);
  for (const node of people.filter((p) => p.crawledAt)) {
    assert.ok(!JSON.stringify(node).includes('me.crawler@contoso.com'), `${node.displayName} carries the decoy`);
  }
});

test('trusted mode: the card flashes the WRONG person after the last hop and settles; the descent runs', { timeout: 420_000 }, async () => {
  copy = trustedCopy();
  h = await launch({
    extensionDir: copy,
    grantDebugger: true,
    teams: { trustedCardOnly: true, managersTrustedOnly: true, realCardLayout: true, flickerFor: SEED, flickerMs: 2500 },
  });
  const { app } = await openTabs(h);
  await createCompany(app, 'Climb Flicker');
  await startCrawl(app, LEAF, { startFrom: 'top', depth: 'unlimited' });

  const final = await waitFinal(app, 400_000);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.equal(final.visited, PEOPLE.length, 'Opened: everybody');
  assert.doesNotMatch(await logOf(app), /did not start|climb failed/);
  assertFieldCoverage(await readOrg(app));
});

test('trusted mode, virtualized reports: a start card with 13 reports, 4 rows in the DOM at a time, all 13 enumerated and opened', { timeout: 420_000 }, async () => {
  copy = trustedCopy();
  h = await launch({
    extensionDir: copy,
    grantDebugger: true,
    teams: {
      org: 'wide', virtualReports: { visible: 4 }, trustedCardOnly: true, managersTrustedOnly: true, nearestManagerOnly: true,
      realCardLayout: true,
    },
  });
  const { app } = await openTabs(h);
  await createCompany(app, 'Climb Virtual');
  const reports = WIDE_PEOPLE.slice(1);
  await startCrawl(app, reports.at(-1).email, { startFrom: 'top', depth: 'unlimited' });

  const final = await waitFinal(app, 400_000);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.equal(final.skipped, 0, '0 unexplored: no "removed before the click"');
  assert.equal(final.visited, WIDE_PEOPLE.length, 'the start card plus all 13');
  const log = await logOf(app);
  assert.match(log, /direct reports list scrolls: 13 found of 13 declared/);
  assert.equal(h.fake.stats['button-chat'] ?? 0, 0, 'rows, never the chat button');
  assert.doesNotMatch(log, /could not be opened/);

  const graph = await readOrg(app);
  for (const person of WIDE_PEOPLE) {
    const node = Object.values(graph.people).find((p) => p.email === person.email);
    assert.ok(node?.crawledAt, `${person.email} opened`);
    assert.equal(node.phone, person.phone, `${person.email} phone`);
    assert.equal(node.jobTitle, person.title, `${person.email} job title`);
  }
});

test('trusted mode: only the avatar opens a person (the row click is ignored): every report is still opened, never via the button', { timeout: 420_000 }, async () => {
  copy = trustedCopy();
  h = await launch({
    extensionDir: copy,
    grantDebugger: true,
    teams: { trustedCardOnly: true, managersTrustedOnly: true, nearestManagerOnly: true, realCardLayout: true, rowOpenVia: 'avatar' },
  });
  const { app } = await openTabs(h);
  await createCompany(app, 'Climb Avatar');
  await startCrawl(app, LEAF, { startFrom: 'top', depth: 'unlimited' });

  const final = await waitFinal(app, 400_000);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.equal(final.skipped, 0);
  assert.equal(final.visited, PEOPLE.length, 'Opened == everybody');
  assert.equal(h.fake.stats['button-chat'] ?? 0, 0, 'never the chat button');
  assertFieldCoverage(await readOrg(app));
});

test('trusted mode, real tenant card: contact fields only on the Profile tab, Back rarely goes back; everybody is opened, 0 lost branches', { timeout: 420_000 }, async () => {
  copy = trustedCopy();
  h = await launch({
    extensionDir: copy,
    grantDebugger: true,
    teams: {
      trustedCardOnly: true, managersTrustedOnly: true, nearestManagerOnly: true, realCardLayout: true, profileTab: true,
      backWorksEvery: 4,
    },
  });
  const { app } = await openTabs(h);
  await createCompany(app, 'Climb Profile Tab');
  await startCrawl(app, LEAF, { startFrom: 'top', depth: 'unlimited' });

  const final = await waitFinal(app, 400_000);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.equal(final.lostBranches, 0, '0 lost branches');
  assert.equal(final.skipped, 0);
  assert.equal(final.visited, PEOPLE.length, 'Opened == everybody');
  assert.equal(h.fake.stats['button-chat'] ?? 0, 0, 'the chat button was never clicked');
  const log = await logOf(app);
  assert.match(log, /tab "Profile": \d+ fields/, 'the Profile tab is read');
  assert.doesNotMatch(log, /tab "Organization"/, 'the Organization tab is not read for fields');
  assertFieldCoverage(await readOrg(app));
});

test('trusted mode, desync: Back lands on the grandparent or does nothing, some opens land on the chat; everybody is opened exactly', { timeout: 420_000 }, async () => {
  copy = trustedCopy();
  h = await launch({
    extensionDir: copy,
    grantDebugger: true,
    teams: {
      trustedCardOnly: true, managersTrustedOnly: true, nearestManagerOnly: true, realCardLayout: true, profileTab: true,
      backWorksEvery: 2, backWrongEvery: 2, chatOpenEvery: 5,
    },
  });
  const { app } = await openTabs(h);
  await createCompany(app, 'Climb Desync');
  await startCrawl(app, LEAF, { startFrom: 'top', depth: 'unlimited' });

  const final = await waitFinal(app, 400_000);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.equal(final.lostBranches, 0, '0 lost branches');
  assert.equal(final.skipped, 0);
  assert.equal(final.visited, PEOPLE.length, 'every report opened');
  assert.doesNotMatch(await logOf(app), /ignored that data/, 'no card was read as somebody else');
  assert.equal(h.fake.stats['button-chat'] ?? 0, 0);

  const graph = await readOrg(app);
  assertFieldCoverage(graph);
  // No wrong attribution: every manager link is the fixture's.
  for (const person of PEOPLE.filter((q) => q.manager)) {
    const node = Object.values(graph.people).find((p) => p.email === person.email);
    assert.equal(graph.people[node.managerKey]?.email, person.manager, `${person.email} manager`);
  }
});

test('harness: two fresh companies in one session, the seed filled each time', { timeout: 420_000 }, async () => {
  h = await launch({ grantDebugger: false });
  const { app } = await openTabs(h);
  for (const name of ['Session One', 'Session Two']) {
    await createCompany(app, name);
    await startCrawl(app, SEED, { depth: '1', startFrom: 0 });
    const final = await waitFinal(app);
    assert.equal(final.type, 'done', JSON.stringify(final));
    // The next company is created in the same page, with a fresh event log.
    await app.evaluate(() => { window.__events.length = 0; });
  }
  assert.match(await app.locator('#crawl-company').textContent(), /Session Two/);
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
