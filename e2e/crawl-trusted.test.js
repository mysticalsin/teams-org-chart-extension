/**
 * Run 2: trusted mode. The extension is copied with "debugger" moved to the required
 * permissions, and the fake Teams' profile-card avatar ignores synthetic clicks. Trusted
 * first (DESIGN section 4): the router attaches the debugger before the first click, so no
 * synthetic click is ever tried.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import {
  createCompany, events, exportCsv, launch, leftoverProcesses, lockHeld, openTabs, readOrg, startCrawl, trustedCopy, waitFinal,
} from './helpers.js';
import { assertCsv, assertWholeOrg } from './scenarios.js';
import { PEOPLE, SEED } from './teams-fixture/index.js';

let h;
let tabs;
let copy;

before(async () => {
  copy = trustedCopy();
  h = await launch({ extensionDir: copy, grantDebugger: true, teams: { trustedCardOnly: true } });
  tabs = await openTabs(h);
});

after(async () => {
  await h?.close();
  assert.deepEqual(await leftoverProcesses(h?.browserPid), [], 'no Chromium left behind');
  if (copy) rmSync(copy, { recursive: true, force: true });
});

test('trusted mode: attaches chrome.debugger before the first click and maps the whole org', { timeout: 420_000 }, async () => {
  const { app } = tabs;
  // Playwright itself is attached to the Teams tab over CDP, so measure against that baseline.
  const attachedToTeams = () =>
    app.evaluate(async () => (await chrome.debugger.getTargets()).filter((t) => t.attached && /teams\.microsoft/.test(t.url)).length);
  const baseline = await attachedToTeams();
  await createCompany(app, 'Contoso Trusted');
  await startCrawl(app, SEED);
  const final = await waitFinal(app, 400_000);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.equal(final.lostBranches, 0);

  const log = (await events(app)).map((e) => e.message ?? '').join('\n');
  assert.match(log, /Debugger permission granted: clicks go through chrome\.debugger/, 'trusted from the start');
  assert.doesNotMatch(log, /switching to trusted clicks/, 'no mid-crawl escalation: it was already trusted');
  assert.equal(h.fake.stats['avatar-synthetic'] ?? 0, 0, 'no synthetic click was ever tried');
  assert.ok((h.fake.stats['avatar-trusted'] ?? 0) >= 1, 'a trusted click opened the card');
  assert.ok((h.fake.stats['view-trusted'] ?? 0) >= 1, 'trusted mode stayed on for the descents');

  // The debugger is detached again and the lock released.
  assert.equal(await attachedToTeams(), baseline, 'extension debugger detached after the crawl');
  assert.equal(await lockHeld(app), false);

  const graph = await readOrg(app);
  assertWholeOrg(graph);
  assertCsv(await exportCsv(app), graph);
});
