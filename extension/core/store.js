/**
 * Persistence for the extension: the legacy store.js (graph + backups) and the
 * parts of companies.js that matter here (company list, selectors override), on
 * top of chrome.storage.local instead of files.
 *
 * Keys (DESIGN section 5):
 *   companies          [{ slug, name, createdAt, lastCrawl?, people? }]
 *   active-company     slug
 *   org:<slug>         graph { generatedAt, seed, people, homonimos }
 *   backups:<slug>     up to MAX_BACKUPS of { at, people, graph }, newest first
 *   selectors:<slug>   optional shallow override of config/selectors.json
 *   log:<slug>         ring buffer of the last LOG_LINES lines
 *
 * Why a serial queue per key: chrome.storage is asynchronous, so two
 * read-modify-write cycles on the same key (two saves, a backup in the middle of
 * a save) would interleave and lose data. Each key gets a promise chain; every
 * operation on that key runs after the previous one finished.
 *
 * Why saveGraph stays synchronous for callers: crawlDom calls saveGraph(graph)
 * after every person and never awaits it (same as legacy, where the call was
 * synchronous). Here it only queues the write; flush() is awaited at crawl end.
 */

import { mergeLabelOverride } from './labels.js';

/** How many copies to keep. Same limit as legacy. */
export const MAX_BACKUPS = 10;
/** Lines kept in the ring buffer that replaces app.log. */
export const LOG_LINES = 5000;

const MAX_SLUG = 40;
// Same shape rules as legacy companies.js: what slugify() produces, plus the
// "-2", "-3"... freeSlug() appends. Nothing else is ever used as a key suffix,
// so a company can never name another company's key (e.g. "x/../y").
const SLUG_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLUG_ON_DISK = MAX_SLUG + 8;

export function isValidSlug(slug) {
  return typeof slug === 'string' && slug.length <= MAX_SLUG_ON_DISK && SLUG_SHAPE.test(slug);
}

/** Turns the typed name into a slug: no accents, lowercase, only [a-z0-9-]. */
export function slugify(name) {
  const clean = String(name ?? '')
    .normalize('NFD')
    // NFD splits the letter from its accent; this range is the loose accents.
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/, '');
  if (!clean) throw new Error('I need a name with at least one letter or digit.');
  return clean;
}

const emptyGraph = () => ({
  generatedAt: undefined,
  seed: undefined,
  people: {},
});

const countPeople = (graph) => (graph?.people ? Object.keys(graph.people).length : undefined);

/** Inserts or merges a person, keeping the fields already known. (Identical to legacy.) */
export function upsertPerson(graph, person) {
  const existing = graph.people[person.key];
  graph.people[person.key] = {
    directReports: [],
    ...existing,
    ...Object.fromEntries(Object.entries(person).filter(([, v]) => v !== undefined && v !== '')),
  };
  return graph.people[person.key];
}

/** Links a report to a manager. (Identical to legacy.) */
export function applyRelation(graph, { managerKey, reportKey }) {
  const manager = graph.people[managerKey];
  const report = graph.people[reportKey];
  if (!manager || !report) return;

  if (!manager.directReports.includes(reportKey)) manager.directReports.push(reportKey);
  report.managerKey = managerKey;
}

/**
 * Keeps the newest MAX_BACKUPS copies, plus one that never goes: the LARGEST.
 *
 * Same rule and same reason as legacy rotate(): the backup used to be a single
 * file that every action overwrote, and two clicks on "start from scratch"
 * wrote an empty graph over the only good copy. Keeping only the N most recent
 * would not fix that, since N repetitions of the mistake push the good copy out
 * of the window just the same. `copies` is newest first; on a tie the newest wins.
 */
export function rotateBackups(copies) {
  if (copies.length <= MAX_BACKUPS) return copies;

  const keep = new Set(copies.slice(0, MAX_BACKUPS));
  let largest;
  let largestSize = -1;
  for (const copy of copies) {
    if (copy.people > largestSize) {
      largestSize = copy.people;
      largest = copy;
    }
  }
  if (largest) keep.add(largest);
  return copies.filter((copy) => keep.has(copy));
}

/**
 * @param {{ area: { get(keys): Promise<object>, set(items): Promise<void>, remove(keys): Promise<void> },
 *           onError?: (error: Error) => void }} options
 *   `area` is chrome.storage.local in production and an in-memory fake in tests.
 */
export function createStore({ area, onError: initialOnError = (error) => console.warn(`store: ${error?.message ?? error}`) }) {
  let onError = initialOnError;

  /* --- per-key serial queue --- */
  const tails = new Map();
  /** Graph saves running (or about to run again) per key; see saveGraph. */
  const savers = new Map();

  /** Runs `job` after everything already queued on `key`. A failed job does not block the next one. */
  function enqueue(key, job) {
    const previous = tails.get(key) ?? Promise.resolve();
    const run = previous.then(job);
    const tail = run.catch(() => {});
    tails.set(key, tail);
    // Drop the entry once idle so the map does not grow with every key ever used.
    tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  }

  /** Resolves when every write queued so far (and any queued meanwhile) has finished. */
  async function flush() {
    while (tails.size > 0 || savers.size > 0) await Promise.all([...tails.values(), ...savers.values()]);
  }

  const rawGet = async (key) => (await area.get(key))?.[key];
  const read = (key) => enqueue(key, () => rawGet(key));
  const write = (key, value) => enqueue(key, () => area.set({ [key]: value }));
  const remove = (key) => enqueue(key, () => area.remove(key));
  /** Read-modify-write as ONE queued job, so nothing slips in between. */
  const update = (key, change) =>
    enqueue(key, async () => {
      const next = await change(await rawGet(key));
      await area.set({ [key]: next });
      return next;
    });

  const keys = {
    companies: 'companies',
    active: 'active-company',
    org: (slug) => `org:${slug}`,
    backups: (slug) => `backups:${slug}`,
    selectors: (slug) => `selectors:${slug}`,
    log: (slug) => `log:${slug}`,
  };

  /** A slug becomes part of a key, so an invalid one is refused before anything is touched. */
  const need = (slug) => {
    if (!isValidSlug(slug)) throw new Error(`Invalid company name: ${JSON.stringify(slug)}`);
    return slug;
  };

  /* --- graph --- */

  async function loadGraph(slug) {
    const graph = await read(keys.org(need(slug)));
    // A missing or damaged value is an empty graph, like legacy loadGraph.
    if (!graph || typeof graph !== 'object') return emptyGraph();
    return { ...emptyGraph(), ...graph, people: graph.people ?? {} };
  }

  /**
   * Saves the graph and returns at once.
   *
   * The crawler calls this after every person, and each write is the whole graph
   * (photos included), so queueing one write per call would cost O(n^2) bytes and
   * an unbounded queue. Saves to one key are coalesced instead: at most one write
   * in flight plus one "dirty" flag. A save that arrives while a write is running
   * only remembers the newest graph; when the write ends, one more write follows.
   *
   * The snapshot is taken when the write RUNS, not when it was asked for: the
   * crawler keeps mutating the same graph object, so the write persists the newest
   * state. generatedAt is stamped at that moment, as legacy did on each write.
   * The returned promise resolves when the write that covers this call has ended.
   */
  function saveGraph(slug, graph) {
    const key = keys.org(need(slug));
    const running = savers.get(key);
    if (running) {
      running.graph = graph;
      running.dirty = true;
      return running.done;
    }
    const saver = { graph, dirty: false, done: undefined };
    saver.done = (async () => {
      try {
        do {
          saver.dirty = false;
          // Through the key's queue, so a backup or a read never sees a half-ordered state.
          await enqueue(key, () => area.set({ [key]: { ...saver.graph, generatedAt: new Date().toISOString() } })).catch(
            (error) => onError(error),
          );
        } while (saver.dirty);
      } finally {
        savers.delete(key);
      }
    })();
    savers.set(key, saver);
    return saver.done;
  }

  /* --- backups --- */

  /**
   * Copies the current graph before an action that discards it.
   * Returns the copy's id (its timestamp), or undefined when there was nothing to copy.
   */
  async function backupGraph(slug) {
    const orgKey = keys.org(need(slug));
    return enqueue(keys.backups(slug), async () => {
      // Read through the org key's queue so queued saves land first.
      const graph = await read(orgKey);
      if (!graph) return undefined;
      const existing = (await rawGet(keys.backups(slug))) ?? [];
      // Two copies in the same millisecond would share an id, and the second
      // would be indistinguishable from the first -- the exact kind of
      // overwrite this module exists to prevent (same fix as legacy).
      const stamp = new Date().toISOString();
      let at = stamp;
      for (let n = 2; existing.some((c) => c.at === at); n += 1) at = `${stamp}-${n}`;
      const copy = { at, people: countPeople(graph) ?? 0, graph: structuredClone(graph) };
      await area.set({ [keys.backups(slug)]: rotateBackups([copy, ...existing]) });
      return at;
    });
  }

  /** The existing copies, from the most recent to the oldest. */
  async function listBackups(slug) {
    const copies = (await read(keys.backups(need(slug)))) ?? [];
    return copies.map(({ at, people }) => ({ name: at, at, people }));
  }

  /** Puts a backup back as the active graph. Not used by the UI yet; here so the copies are usable. */
  async function restoreBackup(slug, at) {
    const copies = (await read(keys.backups(need(slug)))) ?? [];
    const found = copies.find((copy) => copy.at === at);
    if (!found) throw new Error(`Unknown backup: ${at}`);
    await write(keys.org(slug), structuredClone(found.graph));
  }

  /* --- companies --- */

  const listRaw = async () => (await read(keys.companies)) ?? [];

  async function readCompany(slug) {
    if (!isValidSlug(slug)) return undefined;
    const saved = (await listRaw()).find((c) => c.slug === slug);
    if (!saved) return undefined;
    const graph = saved.people === undefined || saved.lastCrawl === undefined ? await read(keys.org(slug)) : undefined;
    return {
      slug,
      name: saved.name || slug,
      createdAt: saved.createdAt,
      lastCrawl: saved.lastCrawl,
      people: saved.people ?? countPeople(graph) ?? 0,
      // "Not collected yet" and "collected and found nobody" are different cases.
      crawled: Boolean(saved.lastCrawl) || graph !== undefined,
      // Logo capture is not part of v1: the UI falls back to the initials.
      hasLogo: false,
      hasSelectors: (await read(keys.selectors(slug))) !== undefined,
    };
  }

  /** Alphabetical by display name, like legacy. */
  async function listCompanies() {
    const out = [];
    for (const { slug } of await listRaw()) {
      const company = await readCompany(slug);
      if (company) out.push(company);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  }

  async function createCompany(name) {
    const base = slugify(name);
    let created;
    await update(keys.companies, (list = []) => {
      // The free slug is chosen inside the queued job: two creations of "Acme"
      // in a row must not both claim "acme".
      let slug = base;
      for (let n = 2; list.some((c) => c.slug === slug); n += 1) slug = `${base}-${n}`;
      created = { slug, name: String(name).trim(), createdAt: new Date().toISOString() };
      return [...list, created];
    });
    return readCompany(created.slug);
  }

  async function changeCompany(slug, fields) {
    need(slug);
    let found = false;
    await update(keys.companies, (list = []) =>
      list.map((c) => {
        if (c.slug !== slug) return c;
        found = true;
        return { ...c, ...fields };
      }),
    );
    if (!found) throw new Error(`Unknown company: ${slug}`);
    return readCompany(slug);
  }

  /** Only the label changes: the slug (and every key built on it) stays. */
  async function renameCompany(slug, name) {
    const clean = String(name ?? '').trim();
    if (!clean) throw new Error('I need a name.');
    return changeCompany(slug, { name: clean });
  }

  function recordCrawl(slug, { people, when = new Date().toISOString() } = {}) {
    return changeCompany(slug, { people, lastCrawl: when });
  }

  /** Deletes everything of a company: list entry, graph, backups, selectors, log. No trash. */
  async function removeCompany(slug) {
    need(slug);
    await update(keys.companies, (list = []) => list.filter((c) => c.slug !== slug));
    await Promise.all([keys.org, keys.backups, keys.selectors, keys.log].map((k) => remove(k(slug))));
    logBuffers.delete(slug);
    // Forget it as the active one too, if it was.
    if ((await read(keys.active)) === slug) await remove(keys.active);
  }

  /**
   * Which company is in use. With `fallback: false` only a company someone
   * actually chose counts; otherwise the first of the list stands in, so the
   * screen always has one when any exists.
   */
  async function activeCompany({ fallback = true } = {}) {
    const saved = await read(keys.active);
    const list = await listRaw();
    if (isValidSlug(saved) && list.some((c) => c.slug === saved)) return saved;
    if (!fallback) return undefined;
    return (await listCompanies())[0]?.slug;
  }

  async function setActiveCompany(slug) {
    need(slug);
    if (!(await listRaw()).some((c) => c.slug === slug)) throw new Error(`Unknown company: ${slug}`);
    await write(keys.active, slug);
    return slug;
  }

  /* --- selectors --- */

  const getSelectors = (slug) => read(keys.selectors(need(slug)));
  const setSelectors = (slug, override) =>
    override === undefined ? remove(keys.selectors(need(slug))) : write(keys.selectors(need(slug)), override);

  /**
   * Lays the company's selectors over the general ones. Shallow on purpose, as in
   * legacy: the values are ordered lists of selectors, and whoever overrides a
   * list wants THEIR list, not theirs spliced into another tenant's.
   */
  async function withCompanySelectors(base, slug) {
    if (!slug) return base;
    const extra = await getSelectors(slug);
    if (!extra || typeof extra !== 'object') return base;
    const merged = { ...base, ...extra };
    // Override label entries are plain words, escaped here into regex sources.
    // `labels` is one level deeper: an override of one list (orgTab) must not
    // throw away the other lists, which would silently turn them back into
    // the built-in Portuguese/English words.
    const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
    if (isObject(base.labels) && isObject(extra.labels)) merged.labels = mergeLabelOverride(base.labels, extra.labels);
    return merged;
  }

  /* --- log ring buffer (app.log equivalent) --- */

  const logBuffers = new Map();

  /**
   * Lines wait in memory and one queued job drains them, so a burst of progress
   * events costs one read-modify-write of the (up to 5000 line) array, not one each.
   */
  function appendLog(slug, line) {
    need(slug);
    const pending = logBuffers.get(slug);
    if (pending) {
      pending.push(line);
      return;
    }
    logBuffers.set(slug, [line]);
    enqueue(keys.log(slug), async () => {
      const lines = logBuffers.get(slug) ?? [];
      logBuffers.delete(slug);
      if (lines.length === 0) return;
      const existing = (await rawGet(keys.log(slug))) ?? [];
      await area.set({ [keys.log(slug)]: [...existing, ...lines].slice(-LOG_LINES) });
    }).catch(onError);
  }

  const readLog = async (slug) => (await read(keys.log(need(slug)))) ?? [];

  return {
    keys,
    flush,
    /** Replaces the write-error handler (the router uses it to show errors on screen). */
    setOnError: (handler) => {
      onError = handler;
    },
    loadGraph,
    saveGraph,
    backupGraph,
    listBackups,
    restoreBackup,
    listCompanies,
    readCompany,
    createCompany,
    renameCompany,
    recordCrawl,
    removeCompany,
    activeCompany,
    setActiveCompany,
    getSelectors,
    setSelectors,
    withCompanySelectors,
    appendLog,
    readLog,
  };
}

/* --- module-level API, same names as legacy store.js ---------------------
   crawlDom.js imports saveGraph(graph) with no company argument. The router
   binds the store and the company being crawled before it starts the crawl. */

let bound;

/** Points the module-level functions at a store and a company. */
export function bindStore(store, slug) {
  bound = { store, slug };
}

const current = () => {
  if (!bound) throw new Error('store is not bound: call bindStore(store, slug) first');
  return bound;
};

/** Synchronous for callers: it queues the write. Await flush() to know it landed. */
export function saveGraph(graph) {
  const { store, slug } = current();
  store.saveGraph(slug, graph);
}

export const loadGraph = () => current().store.loadGraph(current().slug);
export const backupGraph = () => current().store.backupGraph(current().slug);
export const listBackups = () => current().store.listBackups(current().slug);
export const flush = () => current().store.flush();
