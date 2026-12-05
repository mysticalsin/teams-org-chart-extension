/**
 * "Start from": the pure rules behind climbing the manager chain (DESIGN section 11).
 * The browser-driving part, climbFrom(), lives in crawlDom.js next to the helpers
 * it shares with the descent; nothing here touches a page.
 */

/** What the "Start from" field accepts: 0 = this person, N = N levels up, 'top'. */
export const START_FROM_VALUES = [0, 1, 2, 3, 'top'];

/**
 * Validates the `startFrom` of POST /api/crawl. Missing means 0 (this person, the
 * behavior before the climb existed). Numeric text is accepted ("2"), because a
 * form field sends text; anything else is refused rather than guessed.
 * @returns {{ value: 0|1|2|3|'top' } | { error: string }}
 */
export function resolveStartFrom(raw) {
  if (raw === undefined || raw === null || raw === '') return { value: 0 };
  const value = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  if (START_FROM_VALUES.includes(value)) return { value };
  return { error: 'startFrom must be 0 (this person), 1, 2, 3 or "top"' };
}

/**
 * Which entry of the managers list to climb to.
 *
 * Teams lists the chain from the TOP of the company down to the direct manager, so
 * 'top' is the first item and N levels up is the item N from the end. A chain
 * shorter than N lands on the top, with a note so the log says why.
 *
 * @param {Array} managers  readOrgPanel().managers, top-down
 * @param {number|'top'} levels
 * @returns {{ index: number, note?: string }}  index -1 = nobody above (already the top)
 */
export function pickClimbTarget(managers, levels) {
  const list = managers ?? [];
  if (list.length === 0) return { index: -1, note: 'nobody is listed above this person, so they are already the top of the chain' };
  if (levels === 'top') return { index: 0 };

  const n = Math.floor(Number(levels));
  if (!Number.isFinite(n) || n < 1) return { index: -1, note: `"${levels}" is not a number of levels to climb` };
  if (n > list.length) {
    return {
      index: 0,
      note: `the chain has only ${list.length} manager(s) above, not ${n}; climbing to the top of it instead`,
    };
  }
  return { index: list.length - n };
}

/**
 * The seed is a person with nobody below. Teams still shows their managers, so a
 * crawl "down" from here only ever finds that chain, which is almost never what
 * the person who pressed Start meant. True only for a crawl that began at the
 * typed person (startFrom 0), whose card was really read (crawledAt) and shows no
 * direct reports.
 */
export function hasNoReportsToCrawl({ startFrom, graph, seedEmail }) {
  if (startFrom !== 0 || !seedEmail) return false;
  const wanted = String(seedEmail).toLowerCase();
  const seed = Object.values(graph?.people ?? {}).find(
    (p) => String(p.email ?? '').toLowerCase() === wanted && p.crawledAt,
  );
  return Boolean(seed) && (seed.directReports ?? []).length === 0;
}

export const NO_REPORTS_WARNING =
  'This person has no direct reports in Teams, so going down finds nobody. ' +
  'Choose Start from: the top of the organization to map the whole company, or a manager.';
