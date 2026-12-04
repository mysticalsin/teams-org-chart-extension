// Copied from legacy/test/match.test.js, retargeted at extension/core. Only import paths changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreMatch } from '../../core/crawler-core.js';

const helena = { displayName: 'Helena Braga', email: 'helena.braga@contoso.com' };
const helenaMartins = { displayName: 'Helena Martins', email: 'helena.martins@contoso.com' };

const best = (people, query) =>
  people
    .map((person) => ({ person, score: scoreMatch(person, query) }))
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score)[0]?.person;

test('an exact name beats a partial namesake', () => {
  assert.equal(best([helenaMartins, helena], 'Helena Braga'), helena);
});

test('accents and case do not get in the way', () => {
  const tatiane = { displayName: 'Tatiane Lopes Assunção' };
  assert.ok(scoreMatch(tatiane, 'tatiane lopes assuncao') > 0);
  assert.ok(scoreMatch(tatiane, 'TATIANE') > 0);
});

test('terms out of order still match', () => {
  assert.ok(scoreMatch(helena, 'braga helena') > 0);
});

test('a surname alone matches, but is worth less than the full name', () => {
  assert.ok(scoreMatch(helena, 'Braga') > 0);
  assert.ok(scoreMatch(helena, 'Helena Braga') > scoreMatch(helena, 'Braga'));
});

test('a person with no relation at all is discarded', () => {
  assert.equal(scoreMatch(helena, 'Rafael Nunes'), 0);
  assert.equal(best([helena, helenaMartins], 'Rafael Nunes'), undefined);
});

test('an e-mail fragment resolves when the name does not match', () => {
  assert.ok(scoreMatch(helena, 'helena.braga@contoso.com') > 0);
});

test('a person without displayName does not break the scoring', () => {
  assert.equal(scoreMatch({ email: 'x@y.com' }, 'anything'), 0);
  assert.equal(scoreMatch({}, ''), 0);
});
