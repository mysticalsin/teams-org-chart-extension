/**
 * Pure redaction helpers for scripts/live-discover.mjs.
 *
 * Rule of this module: values never leave it. Shapes keep key names and value
 * TYPES only; strings that look like ids, emails or collected names are masked.
 */
import { createHash } from 'node:crypto';

export const EMAIL_RX = /[A-Za-z0-9._%+'-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
export const GUID_RX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
export const HIERARCHY_KEY_RX = /manager|directReports|reports|organization|orgChart|hierarchy|reportsTo|peers|workingWith/i;

const ID = '«id»';
const STOP_WORDS = new Set([
  'profile', 'picture', 'photo', 'image', 'imagem', 'perfil', 'foto', 'avatar', 'de', 'of', 'da', 'do', 'para',
  'for', 'the', 'del', 'des', 'du', 'la', 'le', 'el', 'and', 'e', 'y', 'et',
]);

/** Short stable hash, so two focus names can be compared without ever printing one. */
export const hash = (value) =>
  value == null || value === '' ? 'none' : createHash('sha1').update(String(value)).digest('hex').slice(0, 8);

/** One path segment or object key: ids, emails, long hex or base64 become «id». */
export function maskSegment(seg) {
  let s = String(seg);
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep raw */
  }
  if (/@/.test(s)) return ID;
  if (/^\d+:orgid:/i.test(s) || /^\d+:[0-9a-f-]{20,}/i.test(s)) return ID;
  if (new RegExp(`^${GUID_RX.source}$`, 'i').test(s)) return ID;
  if (/^[0-9a-f]{12,}$/i.test(s)) return ID;
  if (/^[A-Za-z0-9_\-+/=]{20,}$/.test(s) && /\d/.test(s)) return ID;
  return s.replace(GUID_RX, ID).replace(EMAIL_RX, ID);
}

/** host + path of a URL with every id-like segment masked; the query string is dropped. */
export function maskUrl(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.split('/').map((seg) => (seg ? maskSegment(seg) : seg)).join('/');
    return `${u.host}${path}`;
  } catch {
    return '«unparsable-url»';
  }
}

/** Mask ids inside free text (data-tid values, error messages). */
export function maskIds(text) {
  return String(text ?? '')
    .replace(EMAIL_RX, '«email»')
    .replace(GUID_RX, ID)
    .replace(/\b\d+:orgid:[^\s"')\]]+/gi, ID);
}

/** Same rule as extension/core/crawlDom.js redactLabel: capitalised words after the first are masked. */
export function redactLabel(label, nameWords = []) {
  const known = new Set(nameWords.map((w) => w.toLowerCase()));
  return String(label ?? '')
    .slice(0, 40)
    .split(/\s+/)
    .filter(Boolean)
    .map((word, i) =>
      known.has(word.toLowerCase().replace(/[^\p{L}]/gu, '')) || (i > 0 && /^\p{Lu}/u.test(word)) ? '«…»' : word,
    )
    .join(' ');
}

/** Name words (>= 3 letters, no label filler) out of the aria-labels of avatars. */
export function nameWordsOf(labels) {
  const out = new Set();
  for (const label of labels) {
    for (const w of String(label ?? '').split(/[^\p{L}'-]+/u)) {
      if (w.length >= 3 && !STOP_WORDS.has(w.toLowerCase())) out.add(w);
    }
  }
  return [...out];
}

/** An aria-label turned into a pattern: ids gone, names gone, capitalised words after the first gone. */
export function ariaPattern(label, nameWords = []) {
  return redactLabel(maskIds(label), nameWords).replace(/«…»(\s*«…»)+/g, '«name»').replace(/«…»/g, '«name»');
}

/** A tab's textContent is doubled in Teams ("ChatChat"): halve it when it is exactly twice itself. */
export function undouble(text) {
  const t = String(text ?? '').trim();
  const half = t.length / 2;
  return Number.isInteger(half) && half > 0 && t.slice(0, half) === t.slice(half) ? t.slice(0, half) : t;
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Keys tree to `depth`, arrays as {$array:n,$of:shape}, values as TYPES only. */
export function shapeOf(value, depth = 6) {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (depth <= 0) return { $array: value.length };
    const objs = value.slice(0, 5).filter(isPlain);
    let of;
    if (objs.length > 1) {
      const merged = {};
      for (const o of objs) for (const [k, v] of Object.entries(o)) if (!(k in merged)) merged[k] = v;
      of = shapeOf(merged, depth - 1);
    } else {
      of = value.length ? shapeOf(value[0], depth - 1) : 'empty';
    }
    return { $array: value.length, $of: of };
  }
  if (isPlain(value)) {
    const keys = Object.keys(value);
    if (depth <= 0) return { $object: keys.length };
    const out = {};
    for (const k of keys.slice(0, 60)) {
      const mk = maskSegment(k);
      if (!(mk in out)) out[mk] = shapeOf(value[k], depth - 1);
    }
    if (keys.length > 60) out.$moreKeys = keys.length - 60;
    return out;
  }
  return typeof value;
}

const MAIL_KEYS = ['mail', 'userPrincipalName', 'email', 'emailAddress', 'upn'];
const hasKey = (o, k) => Object.keys(o).some((x) => x.toLowerCase() === k.toLowerCase());

/**
 * Counters for one parsed body. Values are inspected but never returned.
 * { emails, persons, hierarchyPaths }
 */
export function inspectBody(root, { maxNodes = 300_000 } = {}) {
  let emails = 0;
  let persons = 0;
  let nodes = 0;
  const paths = new Set();
  const walk = (v, path, depth) => {
    if (++nodes > maxNodes || depth > 40) return;
    if (typeof v === 'string') {
      const m = v.length < 5000 ? v.match(EMAIL_RX) : null;
      if (m) emails += m.length;
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, `${path}[]`, depth + 1);
      return;
    }
    if (!isPlain(v)) return;
    if (hasKey(v, 'displayName') && MAIL_KEYS.some((k) => hasKey(v, k))) persons += 1;
    for (const [k, x] of Object.entries(v)) {
      const p = `${path}.${maskSegment(k)}`;
      if (HIERARCHY_KEY_RX.test(k) && paths.size < 40) paths.add(p.replace(/^\./, ''));
      walk(x, p, depth + 1);
    }
  };
  walk(root, '', 0);
  return { emails, persons, hierarchyPaths: [...paths] };
}

const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Final scrub of one string: emails, GUIDs, then every collected name (case-insensitive, longest first). */
export function scrubString(text, names = []) {
  let s = String(text).replace(EMAIL_RX, '«email»').replace(GUID_RX, ID);
  for (const n of [...names].filter((x) => x && x.length >= 3).sort((a, b) => b.length - a.length)) {
    s = s.replace(new RegExp(escapeRx(n), 'giu'), '«name»');
  }
  return s;
}

/** Deep copy with every string (and key) scrubbed. */
export function scrubDeep(value, names) {
  if (typeof value === 'string') return scrubString(value, names);
  if (Array.isArray(value)) return value.map((x) => scrubDeep(x, names));
  if (isPlain(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[scrubString(k, names)] = scrubDeep(v, names);
    return out;
  }
  return value;
}

/** Throws if anything personal survived: a collected name, an email or a GUID. */
export function assertClean(text, names = [], label = 'output') {
  const low = String(text).toLowerCase();
  for (const n of names) {
    if (n && n.length >= 3 && low.includes(n.toLowerCase())) {
      throw new Error(`privacy assertion failed: a collected name survives in ${label}`);
    }
  }
  if (new RegExp(EMAIL_RX.source).test(text)) throw new Error(`privacy assertion failed: an email survives in ${label}`);
  if (new RegExp(GUID_RX.source, 'i').test(text)) throw new Error(`privacy assertion failed: a GUID survives in ${label}`);
}
