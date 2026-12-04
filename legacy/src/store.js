import { mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { DATA_DIR } from './paths.js';
import { activePaths, countPeople, LEGACY_ORG } from './companies.js';

/**
 * Where the graph is right now.
 *
 * It is a function, not a constant, because the active company changes while
 * the server runs. As a constant, the path would be frozen at import time and
 * switching companies would write over the wrong client.
 *
 * With no company at all -- a fresh installation, or before the migration -- it
 * falls back to the usual data/org.json, so nothing breaks while the migration
 * has not run.
 */
export const orgFile = () => activePaths()?.org ?? LEGACY_ORG;
export const backupsDir = () => activePaths()?.backups ?? resolve(DATA_DIR, 'backups');

/** How many copies to keep. They are files of a few KB; the limit is just hygiene. */
export const MAX_BACKUPS = 10;

const isBackup = (name) => /^org-.+\.json$/.test(name);

/**
 * Deletes the old copies, except two that never go: the most recent and the
 * LARGEST.
 *
 * The largest-copy rule is not a whim. This project's backup used to be a
 * single file that every action overwrote: two clicks in a row on "start from
 * scratch" wrote an empty graph over the only good copy and took away an org
 * chart of 23 people. Keeping only the N most recent would not fix that -- N
 * repetitions of the mistake would push the good copy out of the window just
 * the same.
 */
function rotate(folder) {
  const names = readdirSync(folder).filter(isBackup).sort().reverse();
  if (names.length <= MAX_BACKUPS) return [];

  const keep = new Set(names.slice(0, MAX_BACKUPS));
  let largest;
  let largestSize = -1;
  for (const name of names) {
    const people = countPeople(resolve(folder, name)) ?? 0;
    if (people > largestSize) {
      largestSize = people;
      largest = name;
    }
  }
  if (largest) keep.add(largest);

  const removed = names.filter((name) => !keep.has(name));
  for (const name of removed) rmSync(resolve(folder, name), { force: true });
  return removed;
}

/**
 * Copies the graph before an action that discards it.
 *
 * A crawl with no level limit takes hours. Losing that to a click in the wrong
 * place cannot be irreversible, and the file is small.
 */
export function backupGraph(file = orgFile(), folder = backupsDir()) {
  if (!existsSync(file)) return undefined;
  mkdirSync(folder, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // Two copies in the same millisecond would get the same name, and the second
  // would erase the first -- exactly the behavior this file exists to prevent.
  let copy = resolve(folder, `org-${stamp}.json`);
  for (let n = 2; existsSync(copy); n += 1) copy = resolve(folder, `org-${stamp}-${n}.json`);
  copyFileSync(file, copy);
  rotate(folder);
  return copy;
}

/** The existing copies, from the most recent to the oldest. */
export function listBackups(folder = backupsDir()) {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter(isBackup)
    .sort()
    .reverse()
    .map((name) => ({
      name,
      path: resolve(folder, name),
      people: countPeople(resolve(folder, name)) ?? 0,
    }));
}

const emptyGraph = () => ({
  generatedAt: undefined,
  seed: undefined,
  people: {},
});

export function loadGraph(file = orgFile()) {
  if (!existsSync(file)) return emptyGraph();
  try {
    const graph = JSON.parse(readFileSync(file, 'utf8'));
    return { ...emptyGraph(), ...graph, people: graph.people ?? {} };
  } catch {
    console.warn(`Warning: ${file} is corrupted, starting a new graph.`);
    return emptyGraph();
  }
}

export function saveGraph(graph, file = orgFile()) {
  mkdirSync(dirname(file), { recursive: true });
  // Write alongside and rename. A direct writeFileSync leaves the file half
  // written if the machine sleeps or the process dies in the middle -- and
  // loadGraph above, on seeing broken JSON, returns an EMPTY graph. Together
  // those become "I opened the app, nobody was there, I collected again over
  // it". The rename is atomic on the same partition: either the old file, or
  // the whole new one.
  const partial = `${file}.partial`;
  writeFileSync(partial, JSON.stringify({ ...graph, generatedAt: new Date().toISOString() }, null, 2));
  renameSync(partial, file);
}

/** Inserts or merges a person, keeping the fields already known. */
export function upsertPerson(graph, person) {
  const existing = graph.people[person.key];
  graph.people[person.key] = {
    directReports: [],
    ...existing,
    ...Object.fromEntries(Object.entries(person).filter(([, v]) => v !== undefined && v !== '')),
  };
  return graph.people[person.key];
}

export function applyRelation(graph, { managerKey, reportKey }) {
  const manager = graph.people[managerKey];
  const report = graph.people[reportKey];
  if (!manager || !report) return;

  if (!manager.directReports.includes(reportKey)) manager.directReports.push(reportKey);
  report.managerKey = managerKey;
}
