/**
 * Two captures of the same fixture must download as the same workbook and the
 * same organigram: same people, same managers, same profile fields. A missing
 * field stays missing, and the clock must not make the files differ.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { crawlOrgDom } from '../core/crawlDom.js';
import { createPage } from '../driver/page.js';
import { createStore, bindStore } from '../core/store.js';
import { makeArea } from './fakes.js';
import { toCheatSheet } from '../core/cheatsheet.js';
import { toWorkbookBytes } from '../core/xlsx.js';
import { ME, PEERS, PEOPLE, SEED } from '../../e2e/teams-fixture/org.js';

const PAGE_JS = readFileSync(new URL('../../e2e/teams-fixture/page.js', import.meta.url), 'utf8');
const CONFIG = JSON.parse(readFileSync(new URL('../config/selectors.json', import.meta.url), 'utf8'));
const GLOBALS = ['document', 'window', 'Node', 'NodeFilter', 'getComputedStyle'];

async function capture() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://teams.microsoft.com/v2/', runScripts: 'outside-only' });
  const w = dom.window;
  w.Element.prototype.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 20, right: 110, bottom: 40, x: 10, y: 20, toJSON() { return {}; } });
  w.Element.prototype.scrollIntoView = () => {};
  w.__FIXTURE = { people: PEOPLE, peers: PEERS, me: ME, options: { delayMs: 0, switchMs: 0, tabMs: 0, loadMs: 0 } };
  w.eval(PAGE_JS);
  const saved = {};
  for (const key of GLOBALS) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {
      value: typeof w[key] === 'function' && key === 'getComputedStyle' ? w[key].bind(w) : w[key],
      configurable: true,
      writable: true,
    });
  }
  try {
    const chromeApi = {
      scripting: { executeScript: async ({ func, args = [] }) => [{ frameId: 0, result: await func(...args) }] },
      tabs: { get: async () => ({ id: 7, url: 'https://teams.microsoft.com/v2/', status: 'complete' }) },
    };
    const page = createPage(7, { chromeApi, platform: 'MacIntel' });
    page.goto = async (url) => {
      const hash = url.slice(url.indexOf('#'));
      if (w.location.hash === hash) w.location.hash = '#/';
      w.location.hash = hash;
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    bindStore(createStore({ area: makeArea() }), 'acme');
    const graph = { people: {} };
    const summary = await crawlOrgDom({
      page, config: CONFIG, graph, seedEmail: SEED, maxDepth: Infinity, maxPeople: 1000, full: true,
    });
    return { summary, graph };
  } finally {
    for (const key of GLOBALS) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else delete globalThis[key];
    }
    w.close();
  }
}

function profile(graph) {
  return Object.values(graph.people).map((person) => ({
    name: person.displayName,
    email: person.email,
    phone: person.phone ?? null,
    location: person.officeLocation ?? null,
    title: person.jobTitle ?? null,
    department: person.department ?? null,
    company: person.company ?? null,
    manager: person.managerKey ?? null,
    reports: [...(person.directReports ?? [])].sort(),
  })).sort((a, b) => (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));
}

test('two captures of the fixture export the same Excel and the same organigram', { timeout: 180000 }, async () => {
  const first = await capture();
  const second = await capture();
  assert.equal(first.summary.visited, PEOPLE.length);
  assert.equal(second.summary.visited, PEOPLE.length);
  assert.equal(first.summary.lostBranches, 0);
  assert.equal(second.summary.lostBranches, 0);
  assert.deepEqual(profile(second.graph), profile(first.graph));

  for (const person of PEOPLE) {
    const stored = Object.values(first.graph.people).find((row) => row.email === person.email);
    assert.ok(stored, person.email);
    assert.equal(stored.phone, person.phone);
    assert.equal(stored.officeLocation, person.office);
    assert.equal(stored.jobTitle, person.title);
    assert.equal(stored.department, person.dept);
    assert.equal(stored.company, person.company);
  }
  for (const other of [...PEERS, { email: ME }]) {
    assert.equal(Object.values(first.graph.people).some((row) => row.email === other.email), false);
  }

  const htmlA = toCheatSheet(first.graph, { title: 'Contoso' });
  const htmlB = toCheatSheet(second.graph, { title: 'Contoso' });
  assert.equal(htmlB, htmlA);
  assert.equal(
    Buffer.from(toWorkbookBytes(second.graph)).toString('base64'),
    Buffer.from(toWorkbookBytes(first.graph)).toString('base64'),
  );
  assert.doesNotMatch(htmlA, /\d{4}-\d{2}-\d{2}T\d{2}:/);
  for (const person of PEOPLE) {
    assert.ok(htmlA.includes(person.email), person.email);
    assert.ok(htmlA.includes(person.phone), person.email);
    assert.ok(htmlA.includes(person.office), person.email);
  }
});
