/**
 * The cheat sheet is a real page: the script inside it has to draw the tree.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { toCheatSheet } from '../core/cheatsheet.js';

const graph = {
  seed: 'ada@contoso.test',
  people: {
    'ada@contoso.test': {
      key: 'ada@contoso.test', displayName: 'Tester, Ada', email: 'ada@contoso.test',
      jobTitle: 'Chief', department: 'Office', officeLocation: 'Sao Paulo', company: 'Contoso',
      phone: '+55 11 5550-0100', directReports: ['bea@contoso.test'], source: 'dom',
    },
    'bea@contoso.test': {
      key: 'bea@contoso.test', displayName: 'Tester, Bea', email: 'bea@contoso.test',
      jobTitle: 'Engineer', department: 'Platform', managerKey: 'ada@contoso.test',
      directReports: [], source: 'dom',
      campos: { 'Mobile phone': '+55 11 9888-0101' },
    },
  },
};

test('the cheat sheet script draws a top-down card and leaves a missing phone blank', async () => {
  const html = toCheatSheet(graph, { title: 'Contoso' });
  const dom = new JSDOM(html, { url: 'https://example.test/organigram.html', runScripts: 'dangerously' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const doc = dom.window.document;
  assert.equal(doc.body.dataset.ready, '1');
  const names = [...doc.querySelectorAll('.nm')].map((node) => node.textContent);
  assert.ok(names.includes('Tester, Ada'), names.join(' | '));
  assert.ok(names.includes('Tester, Bea'));
  const edges = doc.querySelectorAll('svg.edges path');
  assert.ok(edges.length >= 1, 'a reporting line is drawn');
  const cardNamed = (name) => [...doc.querySelectorAll('.node')].find((node) => node.querySelector('.nm')?.textContent === name);
  const ada = cardNamed('Tester, Ada');
  assert.match(ada.textContent, /ada@contoso\.test/);
  assert.match(ada.textContent, /\+55 11 5550-0100/);
  assert.match(ada.textContent, /Sao Paulo/);
  assert.match(ada.textContent, /Chief/);
  assert.match(ada.textContent, /Office/);
  assert.match(ada.textContent, /1 reports/);
  const beaCard = cardNamed('Tester, Bea');
  assert.match(beaCard.textContent, /bea@contoso\.test/);
  assert.match(beaCard.textContent, /Engineer/);
  assert.match(beaCard.textContent, /Platform/);
  assert.match(beaCard.textContent, /9888-0101/);
  assert.match(beaCard.textContent, /Reports to Tester, Ada/);
  assert.doesNotMatch(beaCard.textContent, /undefined|null|Missing/);
  ada.click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const drawer = doc.getElementById('drawer').textContent;
  assert.match(drawer, /ada@contoso\.test/);
  assert.match(drawer, /\+55 11 5550-0100/);
  assert.match(drawer, /Sao Paulo/);
  assert.match(drawer, /Tester, Bea/);
  const bea = [...doc.querySelectorAll('.node')].find((node) => node.textContent.includes('Tester, Bea'));
  bea.click();
  const beaText = doc.getElementById('drawer').textContent;
  assert.match(beaText, /9888-0101/);
  assert.match(beaText, /Not on the card: phone/);
  assert.doesNotMatch(beaText, /5550-0101/);
  dom.window.close();
});
