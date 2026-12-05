/** Run 1: DOM mode (debugger permission denied, so clicks stay synthetic). */
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, clickStop, createCompany, events,   exportCheatSheet, exportCsv, exportXlsx, launch, leftoverProcesses, lockHeld, openTabs, readOrg, startCrawl, waitFinal,
} from './helpers.js';
import { readZip } from '../scripts/zip.js';
import { assertCsv, assertWholeOrg } from './scenarios.js';
import { displayName, ME, PEERS, PEOPLE, SEED } from './teams-fixture/index.js';

let h;
let tabs;

// A fresh browser profile per test: no state shared between them.
beforeEach(async () => {
  h = await launch({ grantDebugger: false });
  tabs = await openTabs(h);
  assert.equal(await tabs.app.evaluate(() => window.__permissionStub?.installed), true, 'permission stub active');
});

afterEach(async () => {
  await h?.close();
  assert.deepEqual(await leftoverProcesses(h?.browserPid), [], 'no Chromium left behind');
});

test('DOM mode: full crawl, second Start refused, graph, CSV', { timeout: 300_000 }, async () => {
  const { app } = tabs;
  await createCompany(app, 'Contoso Fixture');
  await startCrawl(app, SEED);

  // A second Start while the first runs is refused: same page, and a second view (its own router).
  await app.waitForFunction(() => window.__events.some((e) => e.type === 'found'), undefined, { timeout: 120_000 });
  const again = await api(app, 'POST', '/api/crawl', { seed: SEED, depth: 1 });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /already in progress/);
  const second = await h.context.newPage();
  await second.goto(h.appUrl);
  const fromOtherView = await api(second, 'POST', '/api/crawl', { seed: SEED, depth: 1 });
  assert.equal(fromOtherView.status, 409);
  await second.close();
  assert.equal(await lockHeld(app), true, 'lock held while crawling');

  const final = await waitFinal(app);
  assert.equal(final.type, 'done', JSON.stringify(final));
  assert.equal(final.lostBranches, 0);
  assert.equal(final.visited, PEOPLE.length);

  const log = (await events(app)).map((e) => e.message ?? '').join('\n');
  assert.doesNotMatch(log, /switching to trusted clicks/, 'DOM mode must not escalate');
  assert.match(log, /Debugger permission not granted/);
  assert.equal(h.fake.stats['avatar-trusted'] ?? 0, 0);
  assert.ok((h.fake.stats['avatar-synthetic'] ?? 0) >= 1);
  assert.equal(await lockHeld(app), false, 'lock released at the end');

  const graph = await readOrg(app);
  assertWholeOrg(graph);
  assertCsv(await exportCsv(app), graph);

  const html = await exportCheatSheet(app);
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /data-view="map"/);
  for (const person of PEOPLE) {
    assert.ok(html.includes(person.email), person.email);
    assert.ok(html.includes(person.phone), `${person.email} phone`);
    assert.ok(html.includes(person.office), `${person.email} location`);
    assert.ok(html.includes(person.company), `${person.email} company`);
    assert.ok(html.includes(displayName(person)), person.email);
  }
  for (const other of [...PEERS, { email: ME }]) assert.equal(html.includes(other.email), false);
  assert.doesNotMatch(html, /l['’]or[eé]al/i);

  const packed = readZip(await exportXlsx(app));
  const sheet = packed.find((entry) => entry.name === 'xl/worksheets/sheet1.xml').content.toString('utf8');
  const links = packed.find((entry) => entry.name === 'xl/worksheets/sheet2.xml').content.toString('utf8');
  for (const person of PEOPLE) {
    assert.ok(sheet.includes(person.email), person.email);
    assert.ok(sheet.includes(person.phone), `${person.email} phone`);
    assert.ok(sheet.includes(person.office));
    assert.ok(links.includes(person.email));
  }
  assert.equal(sheet.includes(ME), false);
});

test('DOM mode: Stop mid-crawl ends cleanly with partial data saved', { timeout: 300_000 }, async () => {
  const { app } = tabs;
  await createCompany(app, 'Stop Test');
  await startCrawl(app, SEED);
  await app.waitForFunction(() => window.__events.filter((e) => e.type === 'found').length >= 3, undefined, { timeout: 120_000 });
  await clickStop(app);
  const final = await waitFinal(app);
  assert.equal(final.type, 'done', JSON.stringify(final));

  const saved = await app.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const key = Object.keys(all).find((k) => k.startsWith('org:') && k.includes('stop-test'));
    return key ? Object.keys(all[key].people).length : -1;
  });
  assert.ok(saved >= 3 && saved < PEOPLE.length, `partial graph saved (${saved} of ${PEOPLE.length})`);
  assert.equal(await lockHeld(app), false, 'lock released after Stop');
  const again = await api(app, 'POST', '/api/crawl', { seed: SEED, depth: 1 });
  assert.equal(again.status, 200, 'a new Start is accepted once stopped');
  await api(app, 'POST', '/api/stop');
  await waitFinal(app).catch(() => {});
});
