/**
 * v1.1 "parallel tabs" scheduler (DESIGN section 10).
 *
 * Pure: it knows nothing about Chrome. The caller hands it workers (anything with an
 * `id`), a `crawlTask` that reads one person, and the shared graph. Workers pull
 * depth-1 tasks from one FIFO queue; when a task ends, the focus person's direct
 * reports that have a confirmed e-mail become new tasks.
 *
 * Task shapes:
 *   { email, depthLeft }   normal: crawlTask(worker, { seedEmail: email, maxDepth: 1, ... })
 *   { via, depthLeft }     fallback: crawlTask(worker, { seedEmail: via, maxDepth: depthLeft, ... })
 *
 * Reports WITHOUT an e-mail cannot be deep-linked, so their parent gets exactly one
 * fallback task: plain v1 DFS for that branch, which is why coverage equals v1.
 * (The fallback also reopens the reports that do have an e-mail: they were queued as
 * normal tasks too. Accepted cost, see DESIGN section 10 "Implemented".)
 *
 * The people cap is soft by up to one task per worker: a task that is already running
 * is never cut, and `maxPeople` handed to it is the budget left at the moment it starts.
 */
import { normalizeEmail } from './extract.js';

/** A failed task is tried again once, on another worker when there is one. */
const MAX_ATTEMPTS = 2;
/** This many failures in a row retire a worker. */
const RETIRE_AFTER = 2;
/** Expand (depth-1 tasks) while queued + running is below this many per active worker; then run whole subtrees. */
export const EXPAND_FACTOR = 3;

const SUM_FIELDS = ['namesakes', 'skipped', 'recovered', 'lostBranches', 'unverifiedNamesakes'];
const TIMING_FIELDS = ['details', 'lists', 'photos', 'navigation', 'recovery', 'start'];

/**
 * @param {object} o
 * @param {{ people: object }} o.graph        the shared in-memory graph (crawlTask writes into it)
 * @param {string} o.seedEmail
 * @param {number} o.maxDepth                 Infinity for "no limit"
 * @param {number} o.maxPeople                shared cap
 * @param {{ id: number|string, label?: string }[]} o.workers
 * @param {(worker: object, opts: { seedEmail: string, maxDepth: number, maxPeople: number, shouldStop: () => boolean, isSeed: boolean }) => Promise<object>} o.crawlTask
 * @param {() => boolean} [o.shouldStop]
 * @param {(event: object) => void} [o.onProgress]
 * @param {() => number} [o.now]
 */
export async function runParallelCrawl({
  graph,
  seedEmail,
  maxDepth,
  maxPeople,
  workers,
  crawlTask,
  shouldStop = () => false,
  onProgress = () => {},
  now = () => Date.now(),
}) {
  const seed = normalizeEmail(seedEmail) ?? String(seedEmail).trim().toLowerCase();
  const startDepth = maxDepth >= 1 ? maxDepth : 1;
  const startedAt = now();

  const queue = [];
  const claimed = new Set([seed]);
  const fallbackMarked = new Set();
  const seen = new Set(); // graph keys of everybody who showed up as a focus or a report
  let seenExtra = 0; // people read inside fallback branches that the scheduler did not see
  let running = 0;
  let capReached = false;
  let stopped = false;
  let tasksDone = 0;
  let failedTasks = 0;
  let fallbackBranches = 0;
  let subtreeTasks = 0;
  let expandTasks = 0;
  let droppedTasks = 0;
  let seedError;

  const totals = {
    namesakes: 0,
    skipped: 0,
    recovered: 0,
    lostBranches: 0,
    unverifiedNamesakes: 0,
    truncated: new Set(),
    switches: { ok: 0, msOk: 0, timedOut: 0, msTimedOut: 0 },
    timing: Object.fromEntries(TIMING_FIELDS.map((f) => [f, 0])),
    uselessTriggers: [],
  };
  const errors = [];

  const stats = new Map(
    workers.map((w) => [w.id, { id: w.id, label: w.label ?? `worker ${w.id}`, tasks: 0, failures: 0, busyMs: 0, waitMs: 0, retired: false, consecutive: 0 }]),
  );
  const labelOf = (worker) => stats.get(worker.id).label;
  const log = (message) => onProgress({ type: 'log', message });

  /* Workers that wait for work sleep on this; anything that can change what they
     see (a task ends, a worker retires, the crawl stops) wakes them all. No timers. */
  let waiters = [];
  const changed = () => new Promise((resolve) => waiters.push(resolve));
  const notify = () => {
    const wake = waiters;
    waiters = [];
    for (const resolve of wake) resolve();
  };

  const peopleSoFar = () => seen.size + seenExtra;
  const activeOthers = (worker) => workers.filter((w) => w.id !== worker.id && !stats.get(w.id).retired).length;

  /** The graph person for an e-mail (the graph is keyed by name or e-mail, not always by e-mail). */
  function findByEmail(email) {
    const direct = graph.people[email];
    if (direct && normalizeEmail(direct.email) === email) return direct;
    return Object.values(graph.people).find((p) => normalizeEmail(p?.email) === email);
  }

  const take = (worker) => {
    const alone = activeOthers(worker) === 0;
    const index = queue.findIndex((t) => alone || !t.failedOn?.has(worker.id));
    return index < 0 ? undefined : queue.splice(index, 1)[0];
  };

  const startedIso = new Date(startedAt).toISOString();
  const isKnownLeaf = (person) => Boolean(person.crawledAt) && person.crawledAt >= startedIso && !(person.directReports?.length > 0);

  function enqueueFrom(task, email, summary) {
    const focus = findByEmail(email);
    const focusKey = focus?.key ?? email;
    seen.add(focusKey);

    const reports = (focus?.directReports ?? []).map((k) => ({ key: k, person: graph.people[k] })).filter((r) => r.person);
    for (const r of reports) seen.add(r.key);

    if (task.via || task.subtree) {
      // A fallback or subtree branch read people the scheduler never listed. Count them from the task summary.
      seenExtra += Math.max(0, (summary?.visited ?? 0) - (reports.length + 1));
      return focus;
    }

    let withoutEmail = 0;
    for (const { person } of reports) {
      const child = normalizeEmail(person.email);
      if (!child) {
        withoutEmail++;
        continue;
      }
      if (task.depthLeft <= 1 || claimed.has(child)) continue;
      // Read in this crawl and with nobody reporting to them: a task would pay a page load
      // to learn what the panel already told us. (Same data a re-read would give.)
      if (isKnownLeaf(person)) {
        claimed.add(child);
        continue;
      }
      if (peopleSoFar() >= maxPeople) {
        capReached = true;
        break;
      }
      claimed.add(child);
      queue.push({ email: child, depthLeft: task.depthLeft - 1, level: task.level + 1, attempts: 0 });
    }

    if (withoutEmail && task.depthLeft > 1 && !fallbackMarked.has(email)) {
      fallbackMarked.add(email);
      fallbackBranches++;
      queue.push({ via: email, depthLeft: task.depthLeft, level: task.level, attempts: 0 });
    }
    return focus;
  }

  function merge(summary) {
    for (const f of SUM_FIELDS) totals[f] += summary?.[f] ?? 0;
    for (const t of summary?.truncated ?? []) totals.truncated.add(t);
    for (const f of ['ok', 'msOk', 'timedOut', 'msTimedOut']) totals.switches[f] += summary?.switches?.[f] ?? 0;
    for (const f of TIMING_FIELDS) totals.timing[f] += summary?.timing?.[f] ?? 0;
    totals.uselessTriggers.push(...(summary?.uselessTriggers ?? []));
    if (summary?.limitReached) capReached = true;
  }

  async function runTask(worker, task) {
    const st = stats.get(worker.id);
    const email = task.via ?? task.email;
    const isSeed = task.level === 0 && !task.via && email === seed;
    /* Phase decided now, when the task is dequeued, so it adapts as the queue grows or shrinks.
       "expand": a depth-1 task (one page load, then its reports are queued) while the frontier
       (queued + running, this task counted) is narrower than EXPAND_FACTOR per active worker.
       "subtree": the frontier is wide enough, so this task is the plain v1 DFS of its whole branch
       (one page load, then cheap card clicks) and nothing below it is queued. */
    const active = workers.filter((w) => !stats.get(w.id).retired).length;
    const subtree = !task.via && task.depthLeft > 1 && queue.length + running >= EXPAND_FACTOR * active;
    task.subtree = subtree;
    if (subtree) subtreeTasks++;
    else if (!task.via) expandTasks++;
    const wide = task.via || subtree;
    // The focus person is already counted (as somebody's report) unless this is the seed.
    const budget = isSeed ? maxPeople : Math.max(1, maxPeople - peopleSoFar()) + 1 + (wide ? (findByEmail(email)?.directReports?.length ?? 0) : 0);
    const t0 = now();
    try {
      const summary = await crawlTask(worker, {
        seedEmail: email,
        maxDepth: wide ? task.depthLeft : 1,
        maxPeople: budget,
        shouldStop,
        isSeed,
      });
      st.busyMs += now() - t0;
      if (summary?.error) throw new Error(summary.error);

      st.tasks++;
      st.consecutive = 0;
      tasksDone++;
      merge(summary);
      const focus = enqueueFrom(task, email, summary);
      onProgress({
        type: 'visit',
        visited: peopleSoFar(),
        maxPeople,
        depth: task.level,
        label: `${st.label}: ${focus?.displayName ?? focus?.name ?? email}`,
      });
    } catch (error) {
      st.busyMs += now() - t0;
      st.failures++;
      st.consecutive++;
      const message = error?.message ?? String(error);
      errors.push(`${st.label}: ${email}: ${message}`);
      log(`${st.label}: could not read ${email} (${message})`);

      task.attempts++;
      (task.failedOn ??= new Set()).add(worker.id);
      if (task.attempts < MAX_ATTEMPTS) {
        queue.push(task);
      } else {
        failedTasks++;
        droppedTasks++;
        if (isSeed) seedError = message;
        log(`${st.label}: gave up on ${email} after ${task.attempts} tries; its branch is left unexplored.`);
      }

      if (st.consecutive >= RETIRE_AFTER) {
        st.retired = true;
        log(`${st.label} retired after ${RETIRE_AFTER} failures in a row; the other tabs carry on.`);
      }
    }
  }

  async function loop(worker) {
    const st = stats.get(worker.id);
    try {
      while (!st.retired) {
        if (shouldStop()) {
          stopped = true;
          return;
        }
        if (capReached || peopleSoFar() >= maxPeople) {
          capReached = true;
          return;
        }
        const task = take(worker);
        if (!task) {
          // Nothing for this worker. Done only if nothing can ever arrive for it.
          if (running === 0) return;
          const t0 = now();
          await changed();
          st.waitMs += now() - t0;
          continue;
        }
        running++;
        try {
          await runTask(worker, task);
        } finally {
          running--;
          notify();
        }
      }
    } finally {
      notify();
    }
  }

  queue.push({ email: seed, depthLeft: startDepth, level: 0, attempts: 0 });
  await Promise.all(workers.map(loop));

  // Whatever never ran: reported, never silent.
  const unexplored = queue.length + droppedTasks;
  if (fallbackBranches) {
    log(
      `${fallbackBranches} branch(es) had direct reports without a confirmed e-mail, so they were crawled one tab at a time ` +
        '(same coverage as a single tab, less speed-up).',
    );
  }

  const queueWaitMs = [...stats.values()].reduce((sum, s) => sum + s.waitMs, 0);
  const wallMs = now() - startedAt;
  return {
    visited: peopleSoFar(),
    tasks: tasksDone,
    failedTasks,
    fallbackBranches,
    subtreeTasks,
    expandTasks,
    unexplored,
    limitReached: capReached,
    stopped: stopped || shouldStop(),
    error: seedError && tasksDone === 0 ? seedError : undefined,
    errors,
    namesakes: totals.namesakes,
    skipped: totals.skipped,
    recovered: totals.recovered,
    lostBranches: totals.lostBranches,
    unverifiedNamesakes: totals.unverifiedNamesakes,
    truncated: [...totals.truncated],
    switches: totals.switches,
    timing: { ...totals.timing, total: wallMs },
    uselessTriggers: totals.uselessTriggers,
    queueWaitMs,
    wallMs,
    workers: [...stats.values()].map(({ consecutive, ...rest }) => rest),
  };
}
