import test from 'node:test';
import assert from 'node:assert/strict';
import { describeResponse, shapeOf, stripQuery } from '../src/shape.js';

test('the URL loses its query string, fragment and userinfo', () => {
  assert.equal(
    stripQuery('https://u:p@teams.example.com/api/people/search?q=helena&token=abc#x'),
    'https://teams.example.com/api/people/search',
  );
});

test('an object body keeps only its keys', () => {
  const shape = shapeOf({ displayName: 'Helena Braga', mail: 'h@x.com', n: 3 });
  assert.deepEqual(shape, { type: 'object', keys: ['displayName', 'mail', 'n'] });
});

test('an array body keeps the length and the first element keys', () => {
  const shape = shapeOf([{ id: 1, name: 'Helena' }, { other: 2 }]);
  assert.deepEqual(shape, { type: 'array', length: 2, itemKeys: ['id', 'name'] });
});

test('keys that are identifiers are not kept', () => {
  const shape = shapeOf({ 'helena@x.com': {}, '123e4567-e89b-12d3-a456-426614174000': {}, ok: 1 });
  assert.deepEqual(shape.keys, ['«key»', '«key»', 'ok']);
});

test('a stored record never carries a value, a token or a query', () => {
  const record = {
    url: 'https://x.test/a?access_token=SECRET',
    status: 200,
    body: { items: [{ name: 'Helena Braga' }], jwt: 'SECRET-TOKEN' },
  };
  const text = JSON.stringify(describeResponse(record));
  assert.ok(!/SECRET|Helena/.test(text));
  assert.equal(describeResponse(record).status, 200);
});

test('scalars and null have a shape too', () => {
  assert.deepEqual(shapeOf(null), { type: 'null' });
  assert.deepEqual(shapeOf('x'), { type: 'string' });
  assert.deepEqual(shapeOf([]), { type: 'array', length: 0, itemKeys: [] });
});

test('path segments that identify someone become «id»', () => {
  assert.equal(
    stripQuery('https://g.test/v1/users/helena%40x.com/photo'),
    'https://g.test/v1/users/«id»/photo',
  );
  assert.equal(
    stripQuery('https://g.test/v1/users/123e4567-e89b-12d3-a456-426614174000/x'),
    'https://g.test/v1/users/«id»/x',
  );
  assert.equal(stripQuery('https://g.test/api/8:orgid:abc/threads'), 'https://g.test/api/«id»/threads');
  assert.equal(stripQuery('https://g.test/api/v1/people'), 'https://g.test/api/v1/people');
});
