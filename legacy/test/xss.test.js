import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { buildHtml, embedJson } from '../src/view.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// A display name anyone can set on their own Teams profile.
const PAYLOAD = '</script><img src=x onerror=alert(1)>';
const SEPARATORS = 'before middle after';

const graph = () => ({
  seed: 'eve@example.com',
  people: {
    eve: {
      displayName: PAYLOAD,
      jobTitle: '<!-- comment <script>alert(2)</script>',
      email: 'eve@example.com',
      directReports: [],
      depth: 0,
      campos: { [PAYLOAD]: SEPARATORS, note: 'a & b > c' },
    },
  },
});

/** The text of the inline script that sets window.__ORG__. */
function embedded(html) {
  const match = html.match(/<script>window\.__ORG__ = ([\s\S]*?);<\/script>/);
  assert.ok(match, 'the page embeds the graph');
  return match[1];
}

test('the static page never carries the payload unescaped', () => {
  const html = buildHtml({ mode: 'static', graph: graph() });
  assert.equal(html.includes(PAYLOAD), false);
  assert.equal(html.includes('<img src=x'), false);
  assert.equal(html.includes('<!-- comment'), false);
  assert.equal(html.includes(' '), false);
  assert.equal(html.includes(' '), false);
  // Exactly the two script blocks the page owns: none was opened or closed by data.
  assert.equal(html.match(/<script>/g).length, 2);
  assert.equal(html.match(/<\/script>/g).length, 2);
});

test('the embedded JSON parses back to the original strings', () => {
  const source = graph();
  const html = buildHtml({ mode: 'static', graph: source });
  const literal = embedded(html);
  assert.deepEqual(JSON.parse(literal), source);
  // And as JavaScript, which is how the browser reads it.
  assert.deepEqual(new Function(`return ${literal};`)(), source);
  assert.equal(JSON.parse(literal).people.eve.campos[PAYLOAD], SEPARATORS);
});

test('embedJson escapes every character that can bend an inline script', () => {
  const out = embedJson({ v: '<>&  ' });
  assert.equal(out, '{"v":"\\u003c\\u003e\\u0026\\u2028\\u2029"}');
});

test('the live page embeds no data and refuses an unknown mode', () => {
  const html = buildHtml({ mode: 'live' });
  assert.match(html, /<script>window\.__ORG__ = null;<\/script>/);
  assert.match(html, /<body data-mode="live">/);
  assert.throws(() => buildHtml({ mode: '"><script>alert(1)</script>' }), /unknown mode/);
});

/* app.js is a browser IIFE with no exports. Its pure helpers are lifted out of the
   real file by name, so the test runs the shipped code without a DOM. */
function helper(name) {
  const source = readFileSync(resolve(ROOT, 'src/public/app.js'), 'utf8');
  const start = source.indexOf(`  function ${name}(`);
  assert.ok(start !== -1, `app.js defines ${name}`);
  const end = source.indexOf('\n  }\n', start);
  return new Function(`${source.slice(start, end + 4)}\nreturn ${name};`)();
}

test('esc turns every HTML-significant character into an entity', () => {
  const esc = helper('esc');
  assert.equal(esc(PAYLOAD), '&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;');
  assert.equal(esc(`"a" & 'b'`), '&quot;a&quot; &amp; &#39;b&#39;');
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(42), '42');
});

test('safePhoto keeps only base64 image data URIs', () => {
  const safePhoto = helper('safePhoto');
  const jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  assert.equal(safePhoto(jpeg), jpeg);
  assert.equal(safePhoto('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=');
  for (const bad of [
    'javascript:alert(1)',
    'https://evil.example/track.png',
    'data:text/html;base64,PHNjcmlwdD4=',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/jpeg;base64,AAAA") ; background:url("https://evil.example',
    'data:image/jpeg;base64,AA AA',
    '',
    null,
    undefined,
  ]) {
    assert.equal(safePhoto(bad), '', String(bad));
  }
});
