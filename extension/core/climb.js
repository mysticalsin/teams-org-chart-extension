/**
 * "Start from": the pure rules behind climbing the manager chain (DESIGN section 11).
 * The browser-driving part, climbFrom(), lives in crawlDom.js next to the helpers
 * it shares with the descent; nothing here touches a page.
 */

/** Waits before each retry of the startup (deep link + card): the first load of a fresh tab is the slowest. */
export const STARTUP_BACKOFF_MS = [2000, 4000, 6000];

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
 * The next hop of the climb: ALWAYS the nearest manager, i.e. the LAST item of the
 * managers list (Teams lists the chain top-down, ending at the direct manager).
 *
 * The climb goes hop by hop instead of jumping to the Nth item: on the real tenant the
 * nearest manager's entry switches the card reliably, other entries did not. After each
 * hop the new card's own managers list is read, and its last item is the next hop.
 *
 * @param {Array} managers  readOrgPanel().managers of the card the climb is on, top-down
 * @param {number|'top'} levels  how many hops are wanted ('top' = until nobody is above)
 * @param {number} [hopsDone]
 * @returns {{ index: number, note?: string }}  index -1 = stop here (done, or nobody above)
 */
export function pickClimbTarget(managers, levels, hopsDone = 0) {
  const list = managers ?? [];
  const wanted = levels === 'top' ? Infinity : Math.floor(Number(levels));
  if (!(wanted >= 1)) return { index: -1, note: `"${levels}" is not a number of levels to climb` };
  if (hopsDone >= wanted) return { index: -1 };
  if (list.length === 0) {
    return {
      index: -1,
      note:
        hopsDone === 0
          ? 'nobody is listed above this person, so they are already the top of the chain'
          : levels === 'top'
            ? undefined
            : `the chain has only ${hopsDone} manager(s) above, not ${wanted}; stopped at the top of it`,
    };
  }
  return { index: list.length - 1 };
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
