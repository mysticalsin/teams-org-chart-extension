/**
 * Pagination: the org panel only has a window of direct reports in the DOM.
 * "Show more" has to be followed until the list stops growing, or the people
 * past the first page never enter the graph.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { crawlOrgDom } from '../core/crawlDom.js';
import { createPage } from '../driver/page.js';
import { createStore, bindStore } from '../core/store.js';
import { makeArea } from './fakes.js';

const PAGE_JS = readFileSync(new URL('../../e2e/teams-fixture/page.js', import.meta.url), 'utf8');
const CONFIG = JSON.parse(readFileSync(new URL('../config/selectors.json', import.meta.url), 'utf8'));
const GLOBALS = ['document', 'window', 'Node', 'NodeFilter', 'getComputedStyle'];

function cast(reports) {
  // The surname has to differ per person: a one-letter token is ignored, so
  // "Tester, N1" and "Tester, N2" look like the same card and the crawl never
  // walks back. The address has to contain the name, or the card rejects it.
  const named = (i) => {
    const first = `Member${String.fromCharCode(97 + i)}`;
    return { first, last: 'Ledger', email: `${first.toLowerCase()}.ledger@contoso.test` };
  };
  const chief = named(0);
  const people = [{
    ...chief, title: 'Chief', dept: 'Office',
    phone: '+55 11 5550-1000', mobile: '+55 11 9888-1000', office: 'Sao Paulo', company: 'Contoso', manager: null,
  }];
  for (let i = 1; i <= reports; i += 1) {
    const phone = i % 5 === 0 ? undefined : `+55 11 5550-${String(2000 + i)}`;
    people.push({
      ...named(i), title: 'Engineer', dept: 'Platform',
      phone, mobile: phone ? phone.replace('5550-', '9888-') : undefined,
      office: i % 4 === 0 ? undefined : 'Recife', company: 'Contoso', manager: chief.email,
    });
  }
  return people;
}

test('virtualised direct reports are all captured, and a missing phone stays missing', { timeout: 180000 }, async () => {
  const people = cast(16);
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://teams.microsoft.com/v2/', runScripts: 'outside-only' });
  const w = dom.window;
  w.Element.prototype.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 20, right: 110, bottom: 40, x: 10, y: 20, toJSON() { return {}; } });
  w.Element.prototype.scrollIntoView = () => {};
  w.__FIXTURE = { people, peers: [], me: 'me.crawler@contoso.test', options: { delayMs: 0, reportPage: 5 } };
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
      page, config: CONFIG, graph, seedEmail: people[0].email, maxDepth: Infinity, maxPeople: 1000, full: true,
    });
    assert.equal(summary.error, undefined, summary.error);
    assert.equal(summary.visited, people.length);
    assert.equal(summary.lostBranches, 0);
    const emails = Object.values(graph.people).map((person) => person.email).sort();
    assert.deepEqual(emails, people.map((person) => person.email).sort());
    const chief = Object.values(graph.people).find((person) => person.email === people[0].email);
    assert.equal(chief.directReports.length, 16);
    assert.equal(chief.phone, '+55 11 5550-1000');
    assert.equal(chief.officeLocation, 'Sao Paulo');
    assert.equal(chief.company, 'Contoso');
    const gapPerson = people.find((person) => person.phone === undefined);
    const gap = Object.values(graph.people).find((person) => person.email === gapPerson.email);
    assert.equal(gap.phone, undefined);
    assert.equal(gap.officeLocation, 'Recife');
    assert.equal(Object.values(graph.people).some((person) => person.email === 'me.crawler@contoso.test'), false);
  } finally {
    for (const key of GLOBALS) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else delete globalThis[key];
    }
    w.close();
  }
});
