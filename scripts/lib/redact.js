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

/* ------------------------------------------------------------------------------------------------
 * Helpers of scripts/live-discover-fields.mjs (card field map). Same rule: raw values never leave
 * this module; callers get a TYPE, a verified UI label, a path pattern, a location.
 * ---------------------------------------------------------------------------------------------- */

export const PHONE_RX = /\+?\d[\d\s().-]{7,}\d/;
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// Words that make a Title Case phrase a UI label ("Work Phone"), not a person name. EN, PT, FR, ES.
const LABEL_VOCAB =
  /phone|mobile|email|e-mail|mail|office|department|title|company|manager|location|work|business|contact|city|country|alias|address|time|zone|language|hire|birth|status|about|overview|details|organi[sz]|report|team|role|skype|chat|call|copy|more|show|telefone|celular|ramal|correio|escrit[oó]rio|departamento|cargo|empresa|gerente|local|endere[cç]o|fuso|idioma|contato|vis[aã]o|geral|t[eé]l[eé]phone|courriel|bureau|service|soci[eé]t[eé]|responsable|poste|ville|pays|adresse|fuseau|langue|[aà] propos|tel[eé]fono|correo|oficina|puesto|ciudad|pa[ií]s|direcci[oó]n|zona|idioma|resumen|equipo/i;

/** Type of a value: email | phone | url | date | time | name-like | text(n chars) | none. Never the value. */
export function classifyValue(value, names = []) {
  const v = norm(value);
  if (!v) return 'none';
  if (/^mailto:/i.test(v) || new RegExp(EMAIL_RX.source).test(v)) return 'email';
  if (/^tel:/i.test(v)) return 'phone';
  if (/^(https?:\/\/|www\.)/i.test(v)) return 'url';
  if (
    /^\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}$/.test(v) ||
    /^\d{1,2}\s+\p{L}{3,9}\.?,?\s+\d{4}$/u.test(v) ||
    /^\p{L}{3,9}\.?\s+\d{1,2},?\s+\d{4}$/u.test(v)
  ) return 'date';
  if (/^\d{1,2}:\d{2}(:\d{2})?\s*([ap]\.?m\.?)?$/i.test(v)) return 'time';
  const bare = v.replace(/^(tel|phone|ph|cell|mobile|fone)[:.\s]+/i, '').replace(/\s*(ext\.?|x|ramal)\s*\d+$/i, '');
  const digits = bare.replace(/\D/g, '');
  if (/^[+\d\s().-]+$/.test(bare) && digits.length >= 7 && digits.length <= 15) return 'phone';
  const known = new Set(names.map((n) => String(n).toLowerCase()));
  const words = v.split(/\s+/);
  const wordKey = (w) => w.toLowerCase().replace(/[^\p{L}'-]/gu, '');
  if (words.some((w) => wordKey(w).length >= 3 && known.has(wordKey(w)))) return 'name-like';
  if (words.length >= 2 && words.length <= 4 && !/\d/.test(v) && words.every((w) => /^\p{Lu}[\p{L}'’.-]*,?$/u.test(w))) {
    return 'name-like';
  }
  return `text(${v.length} chars)`;
}

/** A UI label that is safe to print, or a marker. Short, not name-like, no email/phone shape. */
export function fieldLabel(label, names = []) {
  const l = norm(label).replace(/:$/, '');
  if (!l) return '';
  if (l.length > 40) return '«long»';
  if (new RegExp(EMAIL_RX.source).test(l) || PHONE_RX.test(l)) return '«masked»';
  const known = new Set(names.map((n) => String(n).toLowerCase()));
  const words = l.split(/\s+/);
  const key = (w) => w.toLowerCase().replace(/[^\p{L}'-]/gu, '');
  if (words.some((w) => key(w).length >= 3 && known.has(key(w)))) return '«name-like»';
  const titleCase = words.length >= 2 && words.length <= 4 && words.every((w) => /^\p{Lu}[\p{L}'’.-]*,?$/u.test(w));
  if (titleCase && !LABEL_VOCAB.test(l)) return '«name-like»';
  return maskIds(l);
}

/** Chain [{t,r,d}] (root to value, at most 6 nearest ancestors) as 'tag[role]{data-tid}' joined by ' > '. */
export function pathPattern(chain = []) {
  return chain
    .slice(-6)
    .map(({ t, r, d }) => `${String(t || '?').toLowerCase()}${r ? `[${maskIds(r)}]` : ''}${d ? `{${maskSegment(maskIds(d))}}` : ''}`)
    .join(' > ');
}

const SCHEME_OF = (href) => (/^mailto:/i.test(href || '') ? 'mailto:' : /^tel:/i.test(href || '') ? 'tel:' : /^https?:/i.test(href || '') ? 'https:' : '');
const normValue = (type, v) => (type === 'phone' ? String(v).replace(/\D/g, '') : norm(v).toLowerCase().replace(/^mailto:/, ''));

/**
 * Raw in-page entries -> printable entries. Raw: {source,label,value,href,loc,path,vis,where}.
 * Returns { entries (deduped, no values), distinct:{email,phone}, actions:{email,phone}, learnedNames }.
 */
export function processEntries(raw, names = []) {
  const seen = new Set();
  const entries = [];
  const distinct = { email: new Set(), phone: new Set() };
  const actions = { email: 0, phone: 0 };
  const learned = new Set();
  for (const r of raw) {
    const valueText = r.href && /^(mailto|tel):/i.test(r.href) ? decodeURIComponentSafe(r.href).replace(/^(mailto|tel):/i, '').split('?')[0] : r.value;
    let type = classifyValue(r.href && /^(mailto|tel):/i.test(r.href) ? r.href : valueText, names);
    if (type === 'name-like') for (const w of nameWordsOf([valueText])) if (!LABEL_VOCAB.test(w)) learned.add(w);
    const label = fieldLabel(r.label, names);
    if (label === '«name-like»') for (const w of nameWordsOf([r.label])) if (!LABEL_VOCAB.test(w)) learned.add(w);
    if (type === 'email' || type === 'phone') {
      const key = normValue(type, type === 'email' ? (valueText.match(new RegExp(EMAIL_RX.source))?.[0] ?? valueText) : valueText);
      if (key) distinct[type].add(key);
    }
    if (type === 'none') {
      const act = String(r.label || '');
      if (/e-?mail|mail|courriel|correo|correio/i.test(act)) actions.email += 1;
      if (/phone|call|tel|ligar|appeler|llamar|fone|celular/i.test(act)) actions.phone += 1;
    }
    const e = {
      label,
      type,
      loc: r.loc,
      scheme: SCHEME_OF(r.href),
      source: r.source,
      path: pathPattern(r.path),
      visible: r.vis || 'visible',
      where: r.where,
    };
    const k = JSON.stringify(e);
    if (seen.has(k)) continue;
    seen.add(k);
    entries.push(e);
  }
  return {
    entries,
    distinct: { email: distinct.email.size, phone: distinct.phone.size },
    actions,
    learnedNames: [...learned],
  };
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return String(s);
  }
}

const locWord = (e) => (e.loc.startsWith('href') && e.scheme ? e.scheme : e.loc === 'aria' ? 'aria-label' : e.loc);

/** Sentences comparing what the card shows with what the extension's reader found, for one tab. */
export function diffTab(tab) {
  const out = [];
  for (const type of ['email', 'phone']) {
    const shown = tab.entries.filter((e) => e.type === type);
    const n = tab.card[type];
    const found = tab.reader?.[`${type}s`];
    if (found === undefined) {
      out.push(`reader did not run on tab ${tab.tab}`);
      continue;
    }
    const locs = [...new Set(shown.map(locWord))].join(', ');
    if (n > found) out.push(`card shows ${type} (${locs || 'unknown location'}) in tab ${tab.tab}; reader found ${found} ${type}s`);
    else if (n > 0) out.push(`card shows ${n} ${type}(s) (${locs}) in tab ${tab.tab}; reader found ${found}: match`);
    else if (tab.actions[type] > 0) {
      out.push(`card has a ${type} action button but no ${type} value in tab ${tab.tab}; reader found ${found}`);
    } else if (found > 0) out.push(`reader found ${found} ${type}s in tab ${tab.tab} but the card map shows none`);
  }
  const readerLabels = new Set((tab.reader?.fields ?? []).map((f) => f.label.toLowerCase()));
  const cardLabels = [...new Set(tab.entries.filter((e) => e.label && !e.label.startsWith('«') && e.type !== 'none').map((e) => e.label))];
  const missing = cardLabels.filter((l) => !readerLabels.has(l.toLowerCase())).slice(0, 25);
  if (missing.length) out.push(`labels on the card not in reader fields (tab ${tab.tab}): ${missing.join(' | ')}`);
  return out;
}

/** SUMMARY.md from the fields object. Everything in it is already redacted. */
export function renderSummary(fields) {
  const L = ['# Card field discovery', '', `Run: ${fields.meta.startedAt}. People are P1..P4 (no names). Values are types only.`, ''];
  L.push(`Steps: ${fields.steps.map((s) => `${s.tag}=${s.ok ? 'ok' : 'FAILED'}`).join(', ')}`, '');
  for (const p of fields.people) {
    L.push(`## ${p.id} (${p.role})`, '', `focus hash ${p.focusHash}; tabs: ${p.tabs.map((t) => t.tab).join(' | ') || 'none'}`, '');
    for (const t of p.tabs) {
      L.push(`### ${p.id} / tab ${t.tab}`, '');
      L.push(`selected confirmed: ${t.selected}; expanders clicked: ${t.expanders}; card: ${t.card.email} distinct emails, ${t.card.phone} distinct phones; scope ${t.scope}`);
      L.push(`reader: ${t.reader ? `${t.reader.emails} emails, ${t.reader.phones} phones, scope ${t.reader.scope}, fields [${t.reader.fields.map((f) => `${f.label}=${f.type}`).join('; ')}]` : 'not run'}`, '');
      if (t.entries.length) {
        L.push('| label | type | location | source | visible | where | path |', '|---|---|---|---|---|---|---|');
        for (const e of t.entries) {
          L.push(`| ${e.label || '(none)'} | ${e.type} | ${locWord(e)} | ${e.source} | ${e.visible} | ${e.where} | ${e.path.replace(/\|/g, '/')} |`);
        }
        L.push('');
      }
      if (t.tids.length) L.push(`data-tid hints: ${t.tids.join(', ')}`, '');
      L.push('Diff:', ...(t.diff.length ? t.diff.map((d) => `- ${d}`) : ['- nothing to compare']), '');
    }
  }
  return `${L.join('\n')}\n`;
}

/** Phone-shaped number in an output (ISO dates ignored). */
export function assertNoPhone(text, label = 'output') {
  if (PHONE_RX.test(String(text).replace(/\d{4}-\d{2}-\d{2}/g, ''))) {
    throw new Error(`privacy assertion failed: a phone-like number survives in ${label}`);
  }
}

/** The final gate of the field discovery: names, seed pieces, emails, GUIDs and phones all absent. */
export function assertOutputsClean(texts, names, seed) {
  const all = [...names, seed, ...String(seed).split('@')];
  for (const [label, text] of Object.entries(texts)) {
    assertClean(text, all, label);
    assertNoPhone(text, label);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Helpers of scripts/live-discover-descent.mjs (why opening a direct report fails).
 * ---------------------------------------------------------------------------------------------- */

/** "Direct reports (13)" / "Relatórios diretos: 13" -> 13; null when the text carries no count. */
export function declaredCount(...texts) {
  for (const t of texts) {
    const m = /\((\d{1,4})\)|[:\s](\d{1,4})\s*$/.exec(String(t ?? '').trim().slice(0, 160));
    if (m) return Number(m[1] ?? m[2]);
  }
  return null;
}

/** Playwright click error text -> a coarse class, so a run says WHY a click failed without any locator text. */
export function classifyClickError(message) {
  const m = String(message ?? '');
  if (!m) return 'none';
  if (/detach|not attached|removed|no longer|not stable|element is not visible|outside of the viewport/i.test(m)) return 'vanished';
  if (/intercept|subtree intercepts|pointer events/i.test(m)) return 'intercepted';
  if (/timeout|waiting for/i.test(m)) return 'timeout';
  if (/strict mode/i.test(m)) return 'ambiguous';
  return 'other';
}
