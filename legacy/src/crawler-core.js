/**
 * Crawler core, shared by the CLI (src/crawl.js) and the web server
 * (src/server.js). It receives the page and the capture already built so that
 * the caller controls the browser lifecycle.
 */
import { extractOrgData, normalizeEmail } from './extract.js';
import { searchPeople } from './navigate.js';

const fold = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();

/** Scores search candidates by name. Zero means discard. */
export function scoreMatch(person, query) {
  const name = fold(person.displayName);
  const wanted = fold(query);
  if (!name || !wanted) return 0;

  if (name === wanted) return 4;
  if (name.startsWith(wanted)) return 3;

  const tokens = wanted.split(/\s+/).filter(Boolean);
  if (tokens.every((token) => name.includes(token))) return 2;
  if (fold(person.email).includes(wanted)) return 1;
  return 0;
}

const rank = (people, query) =>
  people
    .map((person) => ({ person, score: scoreMatch(person, query) }))
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => b.score - a.score);

/**
 * Converts what the user typed into a person key.
 *
 * In order of reliability: an e-mail resolves right away; a name tries what is
 * already in the graph first (it does not depend on the UI) and only then the
 * Teams search.
 */
export async function resolveSeed({ page, config, capture, query, graph, onProgress = () => {} }) {
  const email = normalizeEmail(query);
  if (email) return { key: email };

  const local = rank(Object.values(graph?.people ?? {}), query);
  if (local[0]?.score >= 3) {
    const person = local[0].person;
    onProgress({ type: 'log', message: `"${query}" was already in the graph: ${person.displayName ?? person.key}.` });
    return { key: person.key, person };
  }

  onProgress({ type: 'log', message: `Searching for "${query}" in Teams...` });

  capture.clear();
  const search = await searchPeople(page, config, query);
  if (!search.ok) {
    return {
      error: `${search.reason} As an alternative, give the person's full e-mail: that path skips the search.`,
      diagnostic: search.diagnostic,
    };
  }

  const { people } = extractOrgData(await capture.settle());
  const ranked = rank([...people.values()], query);

  if (ranked.length === 0) {
    return {
      error: `the Teams search opened, but no person named "${query}" appeared in the responses. Try the full e-mail.`,
    };
  }

  const best = ranked[0].person;
  onProgress({
    type: 'log',
    message: `Found ${best.displayName ?? best.key}${best.email ? ` (${best.email})` : ''}.`,
  });

  return { key: best.key, person: best, alternatives: ranked.slice(1, 4).map((c) => c.person) };
}

/**
 * Cap on people per crawl.
 *
 * The limit exists so that a wrongly chosen starting person does not turn into
 * a crawl of hours. But it never cuts silently: crawlOrgDom returns
 * `limitReached` and the caller warns on screen.
 */
export const DEFAULT_LIMIT = 300;
export const UNBOUNDED_LIMIT = 1000;

/** How many levels the "Levels" field accepts when a number is chosen. */
const MAX_LEVELS = 12;

/**
 * Translates the interface's "Levels" field into a crawl scope.
 *
 * "unlimited" descends while there are direct reports -- the case of starting
 * at the top of the company and wanting everyone below. Since the crawl can
 * then pass a thousand people, the safety cap goes up with it.
 */
export function resolveScope(depth) {
  if (depth === 'unlimited' || depth === Infinity) {
    return { maxDepth: Infinity, maxPeople: UNBOUNDED_LIMIT, unlimited: true };
  }

  const n = Number(depth);
  const maxDepth = Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), MAX_LEVELS) : 2;
  return { maxDepth, maxPeople: DEFAULT_LIMIT, unlimited: false };
}

/** Formats a progress event as a line of text, for stdout. */
export function formatProgress(event) {
  switch (event.type) {
    case 'visit':
      return `[${event.visited}/${event.maxPeople}] level ${event.depth}: ${event.label}`;
    case 'found':
      return `   ${event.people} people in the response, ${event.reports} direct reports`;
    case 'step':
      return `   . ${event.message}`;
    case 'skip':
      return `   skipped: ${event.reason}${event.diagnostic ? `\n   diagnostic: ${event.diagnostic}` : ''}`;
    case 'done':
      return `Done: ${event.total} people in the graph${event.remaining ? `, ${event.remaining} in the queue` : ''}.`;
    case 'error':
      return `ERROR: ${event.message}`;
    default:
      return event.message ?? '';
  }
}
