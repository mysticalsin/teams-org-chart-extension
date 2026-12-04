// Copied from legacy/test/scope.test.js, retargeted at extension/core. Only import paths changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveScope, DEFAULT_LIMIT, UNBOUNDED_LIMIT } from '../../core/crawler-core.js';

test('"unlimited" descends with no level limit and raises the people cap', () => {
  const scope = resolveScope('unlimited');
  assert.equal(scope.maxDepth, Infinity);
  assert.equal(scope.maxPeople, UNBOUNDED_LIMIT);
  assert.equal(scope.unlimited, true);
});

test('a number becomes a fixed depth with the normal cap', () => {
  const scope = resolveScope(3);
  assert.equal(scope.maxDepth, 3);
  assert.equal(scope.maxPeople, DEFAULT_LIMIT);
  assert.equal(scope.unlimited, false);
});

test('a number as text works too: the form sends a string', () => {
  assert.equal(resolveScope('4').maxDepth, 4);
});

// The bug that motivated this function: Number('unlimited') is NaN, and a NaN
// going through `depth < maxDepth` makes the crawl stop at the starting person
// without warning anyone.
test('a nonsensical value falls back to the default instead of becoming NaN', () => {
  for (const bad of [undefined, null, '', 'abc', NaN, 0, -5]) {
    assert.equal(resolveScope(bad).maxDepth, 2, `failed for ${String(bad)}`);
  }
});

test('an absurd depth is capped: no org chart has 999 levels', () => {
  assert.equal(resolveScope(999).maxDepth, 12);
});

test('a fraction is rounded down to an integer', () => {
  assert.equal(resolveScope(2.9).maxDepth, 2);
});
