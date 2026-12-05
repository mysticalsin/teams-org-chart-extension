/**
 * The Teams UI words the crawler looks for, as data.
 *
 * The crawler finds the org tab, the sections of the org chart panel and a few
 * buttons by their visible text or aria-label, and those words depend on the
 * language Teams runs in. They live in config/selectors.json under `labels`
 * (case-insensitive regex SOURCES, so they are JSON and can travel to the page as
 * an executeScript argument), and a company's selectors override can replace any
 * list. This module is the Node-side half: turning those lists into RegExps,
 * falling back to the Portuguese/English words the crawler always had, and
 * validating an override before it is saved.
 *
 * The in-page functions (scrape.js, crawlDom.js) cannot import this file, so
 * they carry the same Portuguese/English defaults inline.
 */

/** Today's Portuguese + English words. Used when the configuration has no entry for a key. */
export const LEGACY_LABELS = {
  orgTab: ['organiza'],
  backButton: ['voltar ao perfil anterior', 'back to previous profile'],
  sectionManagers: ['gerente', 'manager', 'chefe'],
  sectionFocus: ['foco', 'focus'],
  sectionDirectReports: ['relat[oó]rios diretos', 'direct report', 'subordinad'],
  sectionPeers: ['trabalha com', 'works with', 'colega'],
  viewProfile: ['exibir perfil', 'view profile'],
  menuProfile: ['perfil', 'profile'],
  showMore: ['mostrar mais', 'exibir mais', 'show more'],
  irrelevantMore: [
    'aplicativo', '\\bapp(s|lications?)?\\b', 'arquivo', 'file', 'mensagem', 'message', 'canal', 'channel',
    'trabalha(ndo|m) com', 'working with',
  ],
  peersMore: ['trabalha(ndo|m) com', 'working with'],
  truncatedPeople: ['gerente', 'pessoa'],
  chatTabs: [
    // \bfiles?\b, not "file": the Profile tab contains it, and was skipped as a chat tab.
    'chat', 'arquivo', '\\bfiles?\\b', 'compartilhad', 'shared', 'recap', 'enredo', 'storyline', 'adicionar',
    'nota', 'note', 'atividade', 'activity', 'tarefa', 'task', 'reuni[aão]', 'meeting', 'm[ií]dia',
    'media', 'imagen', 'image',
  ],
  presence: ['dispon[ií]vel', 'ausente', 'ocupado', 'available', 'away', 'busy', 'offline', 'no escrit[oó]rio'],
  actionWords: [
    'selecione', 'select', 'exibir', 'iniciar', 'abrir', 'ver', 'mostrar', 'navegar', 'enviar', 'chamar',
    'adicionar',
  ],
  counter: ['^(item\\s+)?\\d+\\s+(de|of)\\s+\\d+$'],
  detailLabels: [
    'telefone', 'phone', 'celular', 'ramal', 'e-?mail', 'correio', 'departamento', 'department',
    'divis[aã]o', '[aá]rea', 'cargo', 't[ií]tulo', 'title', 'fun[cç][aã]o', 'escrit[oó]rio', 'office',
    'local', 'endere[cç]o', 'alias', 'gerente', 'manager', 'empresa', 'company', 'fuso', 'time zone',
    'idioma', 'language', 'contrata', 'hire',
  ],
  phoneLabels: ['telefone', 'phone', 'celular', 'ramal'],
  phoneHints: ['tel', 'fone', 'phone', 'celular', 'ramal'],
  emailLabels: ['e-?mail', 'correio'],
  departmentLabels: ['departamento', 'department', 'divis[aã]o', '[aá]rea'],
  officeLabels: ['escrit[oó]rio', 'office', 'local', 'endere[cç]o'],
  titleLabels: ['cargo', 't[ií]tulo', 'title', 'fun[cç][aã]o'],
  companyLabels: ['empresa', 'company'],
  locationWords: ['brasil', 'brazil', 's[aã]o paulo', 'rio', 'office', 'andar', 'floor', 'sede', 'hq', 'unidade'],
  areaWords: [
    'global', 'corp', 'tech', 'ti', 'it', 'dados', 'data', 'rh', 'hr', 'finan', 'market', 'vendas',
    'supply', 'log[ií]stica',
  ],
};

export const LABEL_KEYS = Object.keys(LEGACY_LABELS);

/** Limits for what a user may save: generous for real labels, small enough to stay cheap and safe. */
export const LIMITS = { entryLength: 200, entriesPerList: 150, totalBytes: 40_000 };

const isString = (v) => typeof v === 'string';

/**
 * Is this a usable regex SOURCE? Only for trusted lists (the shipped config): a
 * company override is plain text and goes through escapeText() instead.
 */
function entryProblem(source) {
  if (!isString(source)) return 'must be a string';
  if (!source.trim()) return 'must not be empty (an empty pattern matches everything)';
  if (source.length > LIMITS.entryLength) return `is longer than ${LIMITS.entryLength} characters`;
  try {
    new RegExp(source, 'i');
  } catch (error) {
    return `is not a valid regular expression (${error.message.replace(/^Invalid regular expression: /, '')})`;
  }
  return undefined;
}

/** A plain-text override entry as a regex source: every character literal. */
export const escapeText = (text) => String(text).trim().replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');

/** Why this plain-text entry is refused, or undefined. */
function textProblem(text) {
  if (!isString(text)) return 'must be a string';
  if (text.trim().length < 2) return 'must be at least 2 characters long after trimming';
  if (text.length > LIMITS.entryLength) return `is longer than ${LIMITS.entryLength} characters`;
  return undefined;
}

/**
 * A company's label override (plain words) laid over the shipped labels: entries
 * are trimmed and escaped, and a list that ends up empty keeps the shipped one.
 */
export function mergeLabelOverride(baseLabels, overrideLabels) {
  const merged = { ...baseLabels };
  for (const key of LABEL_KEYS) {
    const list = overrideLabels?.[key];
    if (!Array.isArray(list)) continue;
    const sources = list.filter((t) => isString(t) && !textProblem(t)).map(escapeText);
    if (sources.length) merged[key] = sources;
  }
  return merged;
}

/**
 * Checks a company's selectors override.
 * @param {*} override  what the user typed (already JSON.parsed)
 * @param {object} base config/selectors.json, to know which keys exist and their types
 * @returns {{ error: string } | { warnings: string[] }}
 */
export function validateOverride(override, base = {}) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return { error: 'the override must be a JSON object, for example {"labels": {"orgTab": ["Organisation"]}}' };
  }
  if (JSON.stringify(override).length > LIMITS.totalBytes) {
    return { error: `the override is larger than ${LIMITS.totalBytes} characters` };
  }
  const warnings = [];

  for (const [key, value] of Object.entries(override)) {
    if (key.startsWith('_')) continue; // notes
    if (key === 'labels') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { error: '"labels" must be an object whose values are lists of words' };
      }
      for (const [name, list] of Object.entries(value)) {
        if (name.startsWith('_')) continue;
        if (!LABEL_KEYS.includes(name)) {
          warnings.push(`labels.${name} is not a known label and will be ignored (known: ${LABEL_KEYS.join(', ')})`);
          continue;
        }
        if (!Array.isArray(list) || !list.every(isString)) {
          return { error: `labels.${name} must be a list of strings` };
        }
        if (list.length > LIMITS.entriesPerList) {
          return { error: `labels.${name} has more than ${LIMITS.entriesPerList} entries` };
        }
        for (const [i, source] of list.entries()) {
          const problem = textProblem(source);
          if (problem) return { error: `labels.${name}[${i}] ${problem}` };
        }
        if (list.length === 0) warnings.push(`labels.${name} is empty, so the built-in list is used`);
      }
      continue;
    }

    const known = base[key];
    if (known === undefined) {
      warnings.push(`"${key}" is not a known setting and will be ignored`);
    } else if (Array.isArray(known)) {
      if (!Array.isArray(value) || !value.every(isString)) return { error: `"${key}" must be a list of strings` };
      if (value.length > LIMITS.entriesPerList) return { error: `"${key}" has more than ${LIMITS.entriesPerList} entries` };
      if (value.some((s) => s.length > LIMITS.entryLength)) {
        return { error: `an entry of "${key}" is longer than ${LIMITS.entryLength} characters` };
      }
    } else if (typeof known === 'string') {
      if (!isString(value)) return { error: `"${key}" must be a string` };
      if (value.length > LIMITS.entryLength * 2) return { error: `"${key}" is too long` };
    }
  }
  return { warnings };
}

/**
 * The label lists to use: configured entries (invalid ones dropped), the
 * Portuguese/English words for any key that is missing or ends up empty.
 */
export function resolveLabels(labels, fallback = undefined) {
  const out = {};
  for (const key of LABEL_KEYS) {
    const configured = Array.isArray(labels?.[key]) ? labels[key].filter((s) => !entryProblem(s)) : [];
    const shipped = Array.isArray(fallback?.[key]) ? fallback[key].filter((s) => !entryProblem(s)) : [];
    out[key] = configured.length ? configured : shipped.length ? shipped : [...LEGACY_LABELS[key]];
  }
  return out;
}

/**
 * One case-insensitive RegExp from a list of sources. `shape` mirrors how the
 * in-page code builds them: plain substring match, `whole` (^...$) or `word`
 * (\b...\b). An empty list matches nothing.
 */
export function labelRx(sources, shape = 'plain') {
  const list = (sources ?? []).filter((s) => isString(s) && s);
  if (!list.length) return /(?!)/;
  const body = list.map((s) => `(?:${s})`).join('|');
  // JS \b only knows ASCII letters, so "unité" would never end on a boundary:
  // a word is delimited by "no letter or digit next to it" (needs the u flag).
  if (shape === 'word') return new RegExp(`(?<![\\p{L}\\d_])(?:${body})(?![\\p{L}\\d_])`, 'iu');
  return new RegExp(shape === 'whole' ? `^(?:${body})$` : body, 'i');
}

const pick = (src, keys) => Object.fromEntries(keys.map((k) => [k, src[k]]));

/**
 * Everything the crawler needs from a configuration: the resolved sources, the
 * ready RegExps for Node-side use and the small JSON argument for each in-page function.
 */
export function makeLabels(rawLabels, fallback = undefined) {
  const src = resolveLabels(rawLabels, fallback);
  return {
    src,
    rx: {
      orgTab: labelRx(src.orgTab),
      backButton: labelRx(src.backButton),
      menuProfile: labelRx(src.menuProfile),
      irrelevantMore: labelRx(src.irrelevantMore),
      peersMore: labelRx(src.peersMore),
      truncatedPeople: labelRx(src.truncatedPeople),
      chatTabs: labelRx(src.chatTabs),
    },
    // In-page arguments (JSON only).
    panel: pick(src, [
      'sectionManagers', 'sectionFocus', 'sectionDirectReports', 'sectionPeers', 'viewProfile', 'showMore',
      'presence', 'actionWords', 'counter',
    ]),
    focus: pick(src, ['sectionFocus']),
    ready: pick(src, ['sectionFocus', 'sectionDirectReports']),
    focusChange: pick(src, ['sectionFocus', 'orgTab']),
    more: pick(src, ['showMore']),
    details: pick(src, ['orgTab', 'detailLabels', 'phoneLabels', 'phoneHints', 'emailLabels']),
  };
}
