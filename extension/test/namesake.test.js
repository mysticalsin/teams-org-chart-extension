import test from 'node:test';
import assert from 'node:assert/strict';
import { reassignReport } from '../core/identity.js';
import { wasReadBefore, recordReading, restoreOwnerManager } from '../core/crawlDom.js';

const graphWith = (person) => ({ people: { 'ferraz, aline': { key: 'ferraz, aline', directReports: [], ...person } } });

test('a profile read in a previous crawl may skip its tabs', () => {
  const g = graphWith({ email: 'a@x.com', crawledAt: '2026-01-01' });
  assert.equal(wasReadBefore(g, new Set(), 'ferraz, aline'), true);
});

test('a name already read in THIS crawl is reopened (namesake check needs the e-mail)', () => {
  const g = graphWith({ email: 'a@x.com', crawledAt: '2026-01-01' });
  assert.equal(wasReadBefore(g, new Set(['ferraz, aline']), 'ferraz, aline'), false);
});

test('a known ambiguous name never skips the tabs', () => {
  const g = graphWith({ email: 'a@x.com', crawledAt: '2026-01-01' });
  g.homonimos = { 'ferraz, aline': { 'a@x.com': 'ferraz, aline' } };
  assert.equal(wasReadBefore(g, new Set(), 'ferraz, aline'), false);
});

test('a list entry does not overwrite the job title read from a profile', () => {
  const g = graphWith({ email: 'a@x.com', crawledAt: '2026-01-01', jobTitle: 'Quality Engineer', displayName: 'Ferraz, Aline' });
  g.people['duarte, camila'] = { key: 'duarte, camila', directReports: [] };
  recordReading(g, {
    focus: { name: 'Duarte, Camila', jobTitle: 'Product Manager' },
    managers: [],
    directReports: [{ name: 'Ferraz, Aline', jobTitle: 'Product Designer' }],
  }, 'duarte, camila');
  assert.equal(g.people['ferraz, aline'].jobTitle, 'Quality Engineer');
  assert.equal(g.people['duarte, camila'].jobTitle, 'Product Manager');
});

test('splitting a namesake gives the name key owner its original manager back', () => {
  const g = {
    people: {
      rafael: { key: 'rafael', directReports: ['ferraz, aline'] },
      camila: { key: 'camila', directReports: ['ferraz, aline'] },
      'ferraz, aline': { key: 'ferraz, aline', directReports: [], managerKey: 'camila' }, // overwritten by Camila's list
      'ferraz, aline#b@x.com': { key: 'ferraz, aline#b@x.com', directReports: [] },
    },
  };
  const origin = { managerKey: 'camila', exclusive: true, previousManagerKey: 'rafael' };
  reassignReport(g, { managerKey: 'camila', from: 'ferraz, aline', to: 'ferraz, aline#b@x.com', exclusive: true });
  assert.equal(g.people['ferraz, aline'].managerKey, undefined);
  restoreOwnerManager(g, origin, 'ferraz, aline');
  assert.equal(g.people['ferraz, aline'].managerKey, 'rafael');
  assert.equal(g.people['ferraz, aline#b@x.com'].managerKey, 'camila');
  assert.deepEqual(g.people.camila.directReports, ['ferraz, aline#b@x.com']);
});

test('restoreOwnerManager leaves a manager that is already set', () => {
  const g = { people: { rafael: { key: 'rafael' }, a: { key: 'a', managerKey: 'camila' } } };
  restoreOwnerManager(g, { managerKey: 'camila', previousManagerKey: 'rafael' }, 'a');
  assert.equal(g.people.a.managerKey, 'camila');
});

// Parallel tabs run one crawlOrgDom per task, each with an empty `visited`. A
// name another worker read earlier in the SAME crawl must still be reopened, or
// the second namesake is merged into the first (seen in the 3-tab e2e run).
test('a name read earlier in this crawl by ANOTHER task is reopened (crawl start time)', () => {
  const crawlStartedAt = Date.parse('2026-12-05T10:00:00.000Z');
  const g = graphWith({ email: 'a@x.com', crawledAt: '2026-12-05T10:00:03.000Z' });
  assert.equal(wasReadBefore(g, new Set(), 'ferraz, aline', crawlStartedAt), false);
});

test('a name read before this crawl started may still skip its tabs', () => {
  const crawlStartedAt = Date.parse('2026-12-05T10:00:00.000Z');
  const g = graphWith({ email: 'a@x.com', crawledAt: '2026-12-04T18:00:00.000Z' });
  assert.equal(wasReadBefore(g, new Set(), 'ferraz, aline', crawlStartedAt), true);
});
