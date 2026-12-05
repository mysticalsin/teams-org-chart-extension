/**
 * Run 3: Teams in French. The fake Teams shows "Organisation", "Subordonnés directs",
 * "Responsables", "Personne en focus", "Travaille avec", "Afficher le profil de X" and
 * "Revenir au profil précédent". Same assertions as the English DOM-mode run: the
 * built-in French labels in config/selectors.json must find everything.
 */
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCompany, events, exportCsv, launch, leftoverProcesses, lockHeld, openTabs, readOrg, startCrawl, waitFinal,
} from './helpers.js';
import { assertCsv, assertWholeOrg } from './scenarios.js';
import { PEOPLE, SEED } from './teams-fixture/index.js';

let h;
let tabs;

beforeEach(async () => {
  h = await launch({ grantDebugger: false, teams: { lang: 'fr' } });
  tabs = await openTabs(h);
});

afterEach(async () => {
  await h?.close();
  assert.deepEqual(await leftoverProcesses(h?.browserPid), [], 'no Chromium left behind');
});

test('French Teams, DOM mode: full crawl, graph, CSV', { timeout: 300_000 }, async () => {
  const { app } = tabs;
  await createCompany(app, 'Contoso Fixture FR');
  await startCrawl(app, SEED);

  const final = await waitFinal(app);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.equal(final.lostBranches, 0);
  assert.equal(final.visited, PEOPLE.length);

  const log = (await events(app)).map((e) => e.message ?? '').join('\n');
  assert.doesNotMatch(log, /switching to trusted clicks/, 'DOM mode must not escalate');
  assert.doesNotMatch(log, /labels tried/, 'nothing was missing, so no label diagnostics');
  assert.equal(h.fake.stats['avatar-trusted'] ?? 0, 0);
  assert.ok((h.fake.stats['avatar-synthetic'] ?? 0) >= 1);
  assert.equal(await lockHeld(app), false, 'lock released at the end');

  const graph = await readOrg(app);
  assertWholeOrg(graph);
  assertCsv(await exportCsv(app), graph);
});
