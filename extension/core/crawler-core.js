/**
 * Crawler core helpers shared by the router and the crawler: seed scoring, scope
 * and progress formatting. resolveSeed (name search through network capture) is
 * not ported: the extension seed is always an e-mail (DESIGN section 6).
 */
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
