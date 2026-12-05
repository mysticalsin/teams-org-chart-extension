/**
 * Locator engine: the only code that touches the Teams DOM for the driver.
 *
 * `chrome.scripting.executeScript({ target, func: engine, args: [op, payload] })`
 * serializes this function with toString() and runs it inside the page. That is
 * why it is ONE function with no imports and no reference to anything outside
 * of its own body: every helper below lives inside it.
 *
 * It re-implements the slice of Playwright's selector engine that crawlDom.js
 * uses: CSS lists, `:has-text("...")`, getByLabel, filter({hasText, visible})
 * and first/nth/last. Every call re-resolves the elements from scratch, like a
 * Playwright locator does, so a React re-render between two calls is harmless.
 *
 * Payload shape (the "chain"):
 *   { selector | label, exact?, filters?: [{ hasText?, visible? }], index?: 'first' | 'last' | number }
 * `label` and `hasText` are a string or `{ source, flags }` (a serialized RegExp,
 * since functions arguments go through structured clone).
 *
 * Returns plain JSON-able values; a missing element is `{ found: false }`, never
 * an exception, so the caller decides whether to keep polling.
 */
export function engine(op, payload = {}) {
  const win = document.defaultView || window;
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

  // ---- selector parsing ---------------------------------------------------

  // Split on commas that are not inside quotes, parentheses or brackets, so
  // `[data-tid^="a,b"], button` is two parts and `:is(a, b)` stays whole.
  const splitTopLevel = (sel) => {
    const parts = [];
    let depth = 0;
    let quote = '';
    let cur = '';
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (quote) {
        cur += ch;
        if (ch === '\\') cur += sel[++i] ?? '';
        else if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
      else if (ch === ',' && depth === 0) {
        parts.push(cur);
        cur = '';
        continue;
      }
      cur += ch;
    }
    parts.push(cur);
    return parts.map((p) => p.trim()).filter(Boolean);
  };

  const HAS_TEXT = /:has-text\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*\)/g;

  // One comma part -> a CSS selector plus the text requirements stripped out of it.
  const parsePart = (part) => {
    const texts = [];
    const css = part
      .replace(HAS_TEXT, (_m, dq, sq) => {
        texts.push((dq ?? sq).replace(/\\(.)/g, '$1').toLowerCase());
        return '';
      })
      .trim();
    return { css: css || '*', texts };
  };

  // ---- matching helpers ---------------------------------------------------

  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    return win.getComputedStyle(el).visibility !== 'hidden';
  };

  // A string means case-insensitive substring; a serialized RegExp is tested as-is.
  const textMatches = (haystack, needle) => {
    if (needle && typeof needle === 'object') return new RegExp(needle.source, needle.flags).test(haystack);
    return haystack.toLowerCase().includes(String(needle).toLowerCase());
  };

  const inDocumentOrder = (set) =>
    [...set].sort((a, b) => {
      if (a === b) return 0;
      return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });

  // ---- resolving a chain to elements --------------------------------------

  const bySelector = (selector) => {
    const found = new Set();
    for (const part of splitTopLevel(selector)) {
      const { css, texts } = parsePart(part);
      for (const el of document.querySelectorAll(css)) {
        if (texts.length === 0) {
          found.add(el);
          continue;
        }
        const text = norm(el.textContent).toLowerCase();
        if (texts.every((t) => text.includes(t))) found.add(el);
      }
    }
    return inDocumentOrder(found);
  };

  // getByLabel: aria-label, aria-labelledby text, or an associated <label>.
  const labelsOf = (el) => {
    const out = [];
    const own = el.getAttribute('aria-label');
    if (own) out.push(own);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const text = by
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
      if (norm(text)) out.push(text);
    }
    return out;
  };

  const byLabel = (label, exact) => {
    const matches = (text) => {
      const t = norm(text);
      if (label && typeof label === 'object') return new RegExp(label.source, label.flags).test(t);
      return exact ? t === norm(label) : t.toLowerCase().includes(norm(label).toLowerCase());
    };
    const found = new Set();
    for (const el of document.querySelectorAll('[aria-label], [aria-labelledby]')) {
      if (labelsOf(el).some(matches)) found.add(el);
    }
    for (const lab of document.querySelectorAll('label')) {
      const control = lab.control || (lab.htmlFor ? document.getElementById(lab.htmlFor) : null);
      if (control && matches(lab.textContent)) found.add(control);
    }
    return inDocumentOrder(found);
  };

  const resolve = (chain) => {
    let els = chain.label !== undefined ? byLabel(chain.label, chain.exact) : bySelector(chain.selector);
    for (const f of chain.filters ?? []) {
      if (f.hasText !== undefined) els = els.filter((el) => textMatches(norm(el.textContent), f.hasText));
      if (f.visible !== undefined) els = els.filter((el) => isVisible(el) === f.visible);
    }
    const { index } = chain;
    if (index === 'first') return els.slice(0, 1);
    if (index === 'last') return els.slice(-1);
    if (typeof index === 'number') return els.slice(index, index + 1);
    return els;
  };

  // ---- synthetic input ----------------------------------------------------

  const center = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };

  // React listens to these events and does not check isTrusted, so dispatching
  // the full sequence at the element's center is enough for most buttons.
  const fire = (el, type, { x, y }, extra = {}) => {
    const Ctor = /^pointer/.test(type) && win.PointerEvent ? win.PointerEvent : win.MouseEvent;
    const enterLeave = type === 'pointerenter' || type === 'mouseenter';
    el.dispatchEvent(
      new Ctor(type, {
        bubbles: !enterLeave,
        cancelable: true,
        composed: true,
        view: win,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type.endsWith('down') ? 1 : 0,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        ...extra,
      }),
    );
  };

  const HOVER_EVENTS = ['pointerover', 'pointerenter', 'mouseover', 'pointermove', 'mousemove'];
  const PRESS_EVENTS = ['pointerdown', 'mousedown'];
  const RELEASE_EVENTS = ['pointerup', 'mouseup', 'click'];

  const key = (target, type, k) =>
    target.dispatchEvent(
      new win.KeyboardEvent(type, {
        key: k.key,
        code: k.code,
        ctrlKey: !!k.ctrl,
        altKey: !!k.alt,
        shiftKey: !!k.shift,
        metaKey: !!k.meta,
        bubbles: true,
        cancelable: true,
        composed: true,
      }),
    );

  // ---- ops ----------------------------------------------------------------

  // Handles let crawlDom keep "this exact element" across calls (elementHandle).
  const handles = (win.__tocHandles ??= new Map());

  if (op === 'keyDom') {
    const target = document.activeElement || document.body;
    const down = key(target, 'keydown', payload);
    key(target, 'keyup', payload);
    // A native <dialog> closes itself on Escape only for trusted keys, so close
    // it by hand when nothing handled the synthetic one.
    if (payload.key === 'Escape' && down) {
      const dialogs = document.querySelectorAll('dialog[open]');
      const top = dialogs[dialogs.length - 1];
      if (top) {
        if (typeof top.close === 'function') top.close();
        else top.removeAttribute('open');
      }
    }
    return true;
  }

  if (op === 'typeDom') {
    const el = document.activeElement;
    if (!el) return false;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      // React tracks the value through the prototype setter; assigning
      // el.value directly would not make it notice the change.
      const proto = el.tagName === 'INPUT' ? win.HTMLInputElement.prototype : win.HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, el.value + payload.text);
    } else if (el.isContentEditable) {
      el.textContent = (el.textContent ?? '') + payload.text;
    } else {
      return false;
    }
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
    return true;
  }

  if (op === 'handleFree') {
    handles.get(payload.id)?.removeAttribute('data-toc-handle');
    return handles.delete(payload.id);
  }

  const els = resolve(payload);
  const el = els[0];

  switch (op) {
    case 'count':
      return els.length;
    case 'isVisible':
      return !!el && isVisible(el);
    case 'state':
      if (payload.state === 'attached') return !!el;
      if (payload.state === 'detached') return !el;
      if (payload.state === 'visible') return !!el && isVisible(el);
      return !el || !isVisible(el); // hidden
    case 'attr':
      return el ? { found: true, value: el.getAttribute(payload.name) } : { found: false };
    case 'text':
      return el ? { found: true, value: el.textContent } : { found: false };
    case 'scroll':
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      return { found: true };
    case 'point': {
      // Trusted mode: where to send the real mouse. Only meaningful if visible.
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      return isVisible(el) ? { found: true, visible: true, ...center(el) } : { found: true, visible: false };
    }
    case 'hover':
    case 'click': {
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      if (!isVisible(el)) return { found: true, visible: false };
      const p = center(el);
      for (const t of HOVER_EVENTS) fire(el, t, p);
      if (op === 'click') {
        for (const t of PRESS_EVENTS) fire(el, t, p);
        if (typeof el.focus === 'function') el.focus();
        for (const t of RELEASE_EVENTS) fire(el, t, p, { buttons: 0, detail: t === 'click' ? 1 : 0 });
      }
      return { found: true, visible: true };
    }
    case 'focus': {
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      if (typeof el.focus === 'function') el.focus();
      return { found: true, visible: isVisible(el) };
    }
    case 'dblclick': {
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      if (!isVisible(el)) return { found: true, visible: false };
      const p = center(el);
      for (const t of HOVER_EVENTS) fire(el, t, p);
      for (const detail of [1, 2]) {
        for (const t of PRESS_EVENTS) fire(el, t, p, { detail });
        if (typeof el.focus === 'function') el.focus();
        for (const t of RELEASE_EVENTS) fire(el, t, p, { buttons: 0, detail: t === 'click' ? detail : 0 });
      }
      fire(el, 'dblclick', p, { buttons: 0, detail: 2 });
      return { found: true, visible: true };
    }
    case 'stash': {
      if (!el) return { found: false };
      // The attribute lets the caller re-find this element with a plain CSS
      // selector, since MV3 CSP forbids shipping functions by source (no eval).
      el.setAttribute('data-toc-handle', payload.id);
      handles.set(payload.id, el);
      return { found: true };
    }
    default:
      throw new Error(`engine: unknown op "${op}"`);
  }
}
