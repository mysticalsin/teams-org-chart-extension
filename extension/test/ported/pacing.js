// Copied from legacy/test/pacing.test.js, retargeted at extension/core. Only import paths changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptivePace, contentTab, recoveryAnchors } from '../../core/crawlDom.js';

/* --- which card tabs are worth opening ---
   A real crawl opened 33 tabs across 11 profiles, and a third of them were the
   tab bar's overflow button ("+1"): no content, never gets selected, and the
   wait ran to the ceiling on all of them. */
test("the tab bar's overflow button is not content", () => {
  assert.equal(contentTab('+1'), false);
  assert.equal(contentTab('+ 3'), false);
  assert.equal(contentTab('+12'), false);
});

test('a real tab is recognized, with accents and surrounding whitespace', () => {
  assert.equal(contentTab('Visão geral'), true);
  assert.equal(contentTab('  Contato \n'), true);
  assert.equal(contentTab('Organização'), true);
});

test('an empty label or one without a word is not a content tab', () => {
  assert.equal(contentTab(''), false);
  assert.equal(contentTab('   '), false);
  assert.equal(contentTab(undefined), false);
  assert.equal(contentTab('...'), false);
  assert.equal(contentTab('X'), false);
});

/* --- wait ceiling that calibrates itself --- */
test('without enough samples, the ceiling applies', () => {
  const r = adaptivePace({ floor: 3000, ceiling: 12000 });
  assert.equal(r.limit(), 12000);
  r.record(500);
  r.record(500);
  assert.equal(r.limit(), 12000, 'two samples are still not enough');
});

test('a fast machine tightens the ceiling down to the floor', () => {
  const r = adaptivePace({ floor: 3000, ceiling: 12000, factor: 4 });
  for (const ms of [400, 500, 450, 520]) r.record(ms);
  // 4 x 500ms = 2s, below the floor: the floor wins.
  assert.equal(r.limit(), 3000);
});

test('an average machine stays between the floor and the ceiling', () => {
  const r = adaptivePace({ floor: 3000, ceiling: 12000, factor: 4 });
  for (const ms of [1500, 1600, 1400]) r.record(ms);
  assert.equal(r.limit(), 6000);
});

// The point of the idea: on a slow machine the ceiling does NOT drop, otherwise
// we would abandon waits that were going to succeed.
test('a slow machine keeps the full ceiling', () => {
  const r = adaptivePace({ floor: 3000, ceiling: 12000, factor: 4 });
  for (const ms of [5000, 6000, 5500]) r.record(ms);
  assert.equal(r.limit(), 12000);
});

test('the window is short: slowing down mid-crawl raises the ceiling again', () => {
  const r = adaptivePace({ floor: 3000, ceiling: 12000, factor: 4 });
  for (let i = 0; i < 12; i++) r.record(400);
  assert.equal(r.limit(), 3000);
  for (let i = 0; i < 12; i++) r.record(4000);
  assert.equal(r.limit(), 12000, 'the old samples leave the window');
});

/* --- where to resume when Teams loses "back" ---
   Reopening only the seed dropped every branch below level 0: a crawl from
   the top of a large org ended with 51 people. The deepest person whose
   e-mail we read is reopened first, so only the hops below it are replayed. */
test('the deepest person with an e-mail is tried first, the seed last', () => {
  const path = [
    { name: 'Seed', email: 'seed@x' },
    { name: 'A', email: 'a@x' },
    { name: 'B' },
    { name: 'C', email: 'c@x' },
    { name: 'D' },
  ];
  assert.deepEqual(recoveryAnchors(path), [3, 1, 0]);
});

test('without any e-mail on the path, the seed is the only anchor', () => {
  assert.deepEqual(recoveryAnchors([{ name: 'Seed', email: 's@x' }, { name: 'A' }, { name: 'B' }]), [0]);
  assert.deepEqual(recoveryAnchors([{ name: 'Seed', email: 's@x' }]), [0]);
});

test('the attempts are capped and the seed always closes the list', () => {
  const path = [{ name: 'Seed', email: 's@x' }];
  for (let i = 1; i <= 6; i++) path.push({ name: `P${i}`, email: `p${i}@x` });
  assert.deepEqual(recoveryAnchors(path), [6, 5, 0]);
  assert.deepEqual(recoveryAnchors(path, 1), [0]);
});
