import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { engine } from '../driver/engine.js';

const FIXTURE = `
<body>
  <button id="a" role="tab">Visão geral</button>
  <button id="b" role="tab" aria-selected="false">Organização</button>
  <div id="c" role="tab">Organization chart</div>
  <button id="d" data-tid="x,y">comma tid</button>
  <button id="e" aria-label="Exibir perfil de Ana">Ana</button>
  <button id="f" aria-label="Exibir perfil de Ana Maria">Ana Maria</button>
  <button id="g" aria-label="Exibir perfil de Ana" data-hidden>hidden Ana</button>
  <span id="lbl">Search box</span>
  <input id="i1" aria-labelledby="lbl">
  <label for="i2">Email field</label><input id="i2">
  <ul><li id="l1">one</li><li id="l2">two</li><li id="l3">three</li></ul>
  <div id="wrap" data-hidden><button id="inner">inner</button></div>
</body>`;

let dom;
const saved = {};
const GLOBALS = ['document', 'window', 'Node'];

function install(html = FIXTURE) {
  dom = new JSDOM(`<!doctype html>${html}`);
  const w = dom.window;
  // jsdom has no layout: every element is 100x20 unless it (or an ancestor) is data-hidden.
  w.Element.prototype.getBoundingClientRect = function () {
    const hidden = this.closest('[data-hidden]');
    return hidden
      ? { left: 0, top: 0, width: 0, height: 0 }
      : { left: 10, top: 20, width: 100, height: 20 };
  };
  w.Element.prototype.scrollIntoView = function () {
    this.ownerDocument.defaultView.__scrolled = this.id;
  };
  for (const k of GLOBALS) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true });
  }
  return w;
}

beforeEach(() => install());
afterEach(() => {
  for (const k of GLOBALS) {
    if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
    else delete globalThis[k];
  }
  dom.window.close();
});

const ids = (sel, extra = {}) => {
  const n = engine('count', { selector: sel, ...extra });
  const out = [];
  for (let i = 0; i < n; i++) {
    engine('scroll', { selector: sel, ...extra, index: i });
    out.push(dom.window.__scrolled);
  }
  return out;
};

test('comma list is a union in document order, deduped', () => {
  assert.deepEqual(ids('#d, #a, button#a'), ['a', 'd']);
});

test(':has-text is case-insensitive and accent-preserving', () => {
  assert.deepEqual(ids('button:has-text("organiza")'), ['b']);
  assert.deepEqual(ids('[role="tab"]:has-text("ORGANIZAÇÃO")'), ['b']);
  // Substring "Organiza" matches PT and EN heads of the label.
  assert.deepEqual(ids('[role="tab"]:has-text("Organiza")'), ['b', 'c']);
});

test(':has-text works after a compound and as a bare pseudo', () => {
  assert.deepEqual(ids('button[role="tab"]:has-text("Organiza")'), ['b']);
  assert.deepEqual(ids(':has-text("Visão geral")').slice(-1), ['a']);
});

test('commas inside quotes and :has-text do not split the list', () => {
  assert.deepEqual(ids('[data-tid="x,y"]'), ['d']);
  assert.deepEqual(ids('button:has-text("comma, tid"), #a'), ['a']);
  assert.deepEqual(ids("button:has-text('comma tid')"), ['d']);
});

test('getByLabel: exact vs substring, aria-labelledby and <label for>', () => {
  assert.equal(engine('count', { label: 'Exibir perfil de Ana', exact: true }), 2); // e and hidden g
  assert.equal(engine('count', { label: 'Exibir perfil de Ana' }), 3); // plus "Ana Maria"
  assert.equal(engine('count', { label: 'exibir perfil de ana', exact: true }), 0); // exact is case-sensitive
  assert.equal(engine('count', { label: 'search box', exact: false }), 1);
  assert.equal(engine('count', { label: 'Email field', exact: true }), 1);
  assert.equal(engine('count', { label: { source: 'perfil de ana$', flags: 'i' } }), 2);
});

test('filter hasText (string and regex) and visible', () => {
  const tabs = { selector: '[role="tab"]' };
  assert.equal(engine('count', { ...tabs, filters: [{ hasText: 'organiza' }] }), 2);
  assert.equal(engine('count', { ...tabs, filters: [{ hasText: { source: 'organiza', flags: 'i' } }] }), 2);
  assert.equal(engine('count', { ...tabs, filters: [{ hasText: 'zzz' }] }), 0);
  const btn = { label: 'Exibir perfil de Ana', exact: true };
  assert.equal(engine('count', { ...btn, filters: [{ visible: true }] }), 1);
  assert.equal(engine('count', { ...btn, filters: [{ visible: false }] }), 1);
});

test('index first / nth / last picks from the filtered list', () => {
  const base = { selector: 'li' };
  const text = (index) => engine('text', { ...base, index }).value;
  assert.equal(text('first'), 'one');
  assert.equal(text(1), 'two');
  assert.equal(text('last'), 'three');
  assert.equal(engine('count', { ...base, index: 5 }), 0);
  assert.deepEqual(engine('text', { ...base, index: 5 }), { found: false });
});

test('count, isVisible and state', () => {
  assert.equal(engine('count', { selector: 'li' }), 3);
  assert.equal(engine('isVisible', { selector: '#a' }), true);
  assert.equal(engine('isVisible', { selector: '#inner' }), false); // ancestor is hidden
  assert.equal(engine('isVisible', { selector: '#nope' }), false);
  assert.equal(engine('state', { selector: '#inner', state: 'attached' }), true);
  assert.equal(engine('state', { selector: '#inner', state: 'visible' }), false);
  assert.equal(engine('state', { selector: '#inner', state: 'hidden' }), true);
  assert.equal(engine('state', { selector: '#nope', state: 'hidden' }), true);
  assert.equal(engine('state', { selector: '#nope', state: 'detached' }), true);
  assert.equal(engine('state', { selector: '#a', state: 'detached' }), false);
  dom.window.document.getElementById('a').style.visibility = 'hidden';
  assert.equal(engine('isVisible', { selector: '#a' }), false); // computed visibility
});

test('attr and text report found:false instead of throwing', () => {
  assert.deepEqual(engine('attr', { selector: '#b', name: 'aria-selected' }), { found: true, value: 'false' });
  assert.deepEqual(engine('attr', { selector: '#b', name: 'nope' }), { found: true, value: null });
  assert.deepEqual(engine('attr', { selector: '#zzz', name: 'x' }), { found: false });
});

test('click dispatches the full event sequence at the element center', () => {
  const el = dom.window.document.getElementById('a');
  const seen = [];
  for (const t of [
    'pointerover', 'pointerenter', 'mouseover', 'pointermove', 'mousemove',
    'pointerdown', 'mousedown', 'focus', 'pointerup', 'mouseup', 'click',
  ]) {
    el.addEventListener(t, (e) => seen.push([e.type, e.clientX, e.clientY]));
  }
  const res = engine('click', { selector: '#a' });
  assert.deepEqual(res, { found: true, visible: true });
  assert.deepEqual(
    seen.map((s) => s[0]),
    ['pointerover', 'pointerenter', 'mouseover', 'pointermove', 'mousemove',
      'pointerdown', 'mousedown', 'focus', 'pointerup', 'mouseup', 'click'],
  );
  assert.deepEqual(seen[0].slice(1), [60, 30]); // 10 + 100/2, 20 + 20/2
  assert.equal(dom.window.__scrolled, 'a');
});

test('click on a hidden or missing element does not fire anything', () => {
  let clicks = 0;
  dom.window.document.getElementById('inner').addEventListener('click', () => clicks++);
  assert.deepEqual(engine('click', { selector: '#inner' }), { found: true, visible: false });
  assert.deepEqual(engine('click', { selector: '#nope' }), { found: false });
  assert.equal(clicks, 0);
});

test('hover fires the over/enter/move events but no press or click', () => {
  const el = dom.window.document.getElementById('a');
  const seen = [];
  for (const t of ['pointerover', 'mouseover', 'mousemove', 'mousedown', 'click']) {
    el.addEventListener(t, (e) => seen.push(e.type));
  }
  engine('hover', { selector: '#a' });
  assert.deepEqual(seen, ['pointerover', 'mouseover', 'mousemove']);
});

test('point returns the center for trusted mode', () => {
  assert.deepEqual(engine('point', { selector: '#a' }), { found: true, visible: true, x: 60, y: 30 });
  assert.deepEqual(engine('point', { selector: '#inner' }), { found: true, visible: false });
});

test('keyDom Escape closes an open <dialog> when nothing handled it', () => {
  install('<body><dialog open id="d"><button id="b">x</button></dialog></body>');
  const d = dom.window.document.getElementById('d');
  dom.window.document.getElementById('b').focus();
  engine('keyDom', { key: 'Escape', code: 'Escape' });
  assert.equal(d.hasAttribute('open'), false);
});

test('keyDom Escape leaves the dialog open if the page handled the key', () => {
  install('<body><dialog open id="d"><button id="b">x</button></dialog></body>');
  const d = dom.window.document.getElementById('d');
  const b = dom.window.document.getElementById('b');
  b.focus();
  b.addEventListener('keydown', (e) => e.preventDefault());
  engine('keyDom', { key: 'Escape', code: 'Escape' });
  assert.equal(d.hasAttribute('open'), true);
});

test('keyDom sends modifiers on the synthetic event', () => {
  const seen = [];
  dom.window.document.body.addEventListener('keydown', (e) => seen.push([e.key, e.ctrlKey, e.altKey, e.metaKey]));
  engine('keyDom', { key: 'E', code: 'KeyE', alt: true, meta: true });
  assert.deepEqual(seen, [['E', false, true, true]]);
});

test('typeDom appends to the focused input and fires input', () => {
  install('<body><input id="i" value="ab"></body>');
  const i = dom.window.document.getElementById('i');
  i.focus();
  let inputs = 0;
  i.addEventListener('input', () => inputs++);
  assert.equal(engine('typeDom', { text: 'cd' }), true);
  assert.equal(i.value, 'abcd');
  assert.equal(inputs, 1);
});

test('stash sets data-toc-handle and handleFree removes it', () => {
  assert.deepEqual(engine('stash', { selector: '#b', id: 'h1' }), { found: true });
  const b = dom.window.document.getElementById('b');
  assert.equal(b.getAttribute('data-toc-handle'), 'h1');
  assert.equal(dom.window.document.querySelector('[data-toc-handle="h1"]'), b);
  engine('handleFree', { id: 'h1' });
  assert.equal(b.hasAttribute('data-toc-handle'), false);
  assert.deepEqual(engine('stash', { selector: '#zzz', id: 'h2' }), { found: false });
});

test('unknown op throws', () => {
  assert.throws(() => engine('bogus', { selector: 'a' }), /unknown op/);
});
