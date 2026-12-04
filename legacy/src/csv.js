/**
 * Export of the graph to CSV.
 *
 *   npm run export:csv -- --out data/org-chart.csv
 *
 * ';' separator and a BOM because Excel in pt-BR opens it like that without
 * asking anything. src/importCsv.js accepts ';' and ',', so the file comes back
 * into the project with no conversion. The interface's CSV export button
 * produces the same format, right in the browser.
 */
import { writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGraph } from './store.js';
import { DATA_DIR } from './browser.js';
import { activePaths } from './companies.js';
import { parseArgs } from './prompt.js';

export const COLUMNS = [
  ['name', (person) => person.displayName],
  ['email', (person) => person.email],
  // The person's identifier inside the graph. It is the only field that is
  // unique AND always filled in: a name repeats (namesake) and the e-mail only
  // exists when the profile was opened. It is what links someone's row to their
  // manager's row.
  ['key', (person, graph, key) => key],
  ['job_title', (person) => person.jobTitle],
  ['phone', (person) => person.phone],
  ['phone_type', (person) => person.phoneLabel],
  ['department', (person) => person.department],
  ['office', (person) => person.officeLocation],
  // Three columns for the manager, each with ONE kind of data in it.
  //
  // There used to be a single one, called "gestor", that carried the e-mail
  // when there was one and fell back to the internal identifier when there was
  // not -- and the identifier is the name in lowercase. In the spreadsheet that
  // showed up as an e-mail column that "sometimes repeats the name", and any
  // pivot table on top of it counted both things as if they were the same. An
  // empty column tells the truth; a column with the wrong kind of data does not.
  ['manager_name', (person, graph) => graph.people[person.managerKey]?.displayName],
  ['manager_email', (person, graph) => graph.people[person.managerKey]?.email],
  ['manager_key', (person) => person.managerKey],
  ['direct_reports', (person) => (person.directReports ?? []).length],
  ['total_below', (person, graph, key, calc) => calc.below[key] ?? 0],
  // Columns for spreadsheet analysis. The idea is to answer in the pivot table,
  // without needing a dashboard of its own:
  //   levels_to_top       -> compare depth between areas
  //   top_leader          -> group the organization by first-level leadership
  //   manager_span        -> find who hangs from an overloaded manager
  ['levels_to_top', (person, graph, key, calc) => calc.height[key] ?? 0],
  ['top_leader', (person, graph, key, calc) => {
    const top = graph.people[calc.root[key]];
    return top ? (top.displayName ?? calc.root[key]) : '';
  }],
  ['manager_span', (person, graph) => {
    const manager = graph.people[person.managerKey];
    return manager ? (manager.directReports ?? []).length : '';
  }],
  ['profile_opened', (person) => (person.crawledAt ? 'yes' : 'no')],
  ['duplicate_name', (person) => ((person.homonimos ?? []).length ? 'yes' : 'no')],
  // Distance to the crawl's SEED, not to the top of the company. The old name
  // was just "nivel" and invited using it as a hierarchy level, which is
  // something else.
  ['crawl_level', (person) => person.depth],
  ['collected_at', (person) => person.crawledAt],
  ['error', (person) => person.error],
  ['extra_fields', (person) =>
    Object.entries(person.campos ?? {})
      .map(([label, value]) => `${label}=${value}`)
      .join(' | ')],
];

// Excel evaluates as a formula every cell that starts with = + - @, and a
// Brazilian phone number starts with "+55": the column arrived broken in the
// spreadsheet. The apostrophe forces text and does not show in the cell;
// importCsv.js strips it on reading.
const FORMULA = /^[=+\-@\t\r]/;

const cell = (value) => {
  const text = value == null ? '' : String(value);
  const safe = FORMULA.test(text) ? `'${text}` : text;
  return /[";\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/**
 * How many steps separate each person from the top of their chain, and who that
 * top is.
 *
 * Not to be confused with `depth`, which is the distance to the person where
 * the CRAWL started -- it changes with who the seed was and says nothing about
 * the structure. This one climbs the chain of managers up to whoever has no
 * known manager, and is what makes it possible to compare depth between areas.
 */
export function depthAndRoot(graph) {
  const people = graph.people ?? {};
  const height = {};
  const root = {};
  const climbing = new Set();

  const climb = (key) => {
    if (height[key] !== undefined) return height[key];
    const manager = people[key]?.managerKey;

    // No known manager means the top. A cycle (A manages B who manages A) also
    // stops here: we prefer cutting it to spinning forever.
    if (!manager || !people[manager] || climbing.has(manager)) {
      height[key] = 0;
      root[key] = key;
      return 0;
    }

    climbing.add(key);
    const aboveManager = climb(manager);
    climbing.delete(key);
    height[key] = aboveManager + 1;
    root[key] = root[manager];
    return height[key];
  };

  for (const key of Object.keys(people)) climb(key);
  return { depth: height, root };
}

/** How many people there are below each one, adding up every level. */
export function totalsBelow(graph) {
  const people = graph.people ?? {};
  const total = {};
  const counting = new Set();

  const count = (key) => {
    if (total[key] !== undefined) return total[key];
    // Guard against a cycle: a graph read from the screen can have A->B->A.
    if (counting.has(key)) return 0;
    counting.add(key);
    let sum = 0;
    for (const child of people[key].directReports ?? []) {
      if (people[child]) sum += 1 + count(child);
    }
    counting.delete(key);
    total[key] = sum;
    return sum;
  };

  for (const key of Object.keys(people)) count(key);
  return total;
}

export function toCsv(graph) {
  const people = graph.people ?? {};
  const { depth, root } = depthAndRoot(graph);
  const calc = { below: totalsBelow(graph), height: depth, root };
  const lines = [COLUMNS.map(([name]) => name).join(';')];

  for (const key of Object.keys(people).sort()) {
    lines.push(COLUMNS.map(([, read]) => cell(read(people[key], graph, key, calc))).join(';'));
  }

  return `﻿${lines.join('\r\n')}\r\n`;
}

const runningAsCli =
  process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (runningAsCli) {
  const args = parseArgs();
  // Without the company in the path, the CSV of two clients becomes the same file.
  const outFile = resolve(args.out ? String(args.out) : activePaths()?.csv ?? resolve(DATA_DIR, 'org-chart.csv'));

  const graph = loadGraph();
  const total = Object.keys(graph.people ?? {}).length;

  if (total === 0) {
    console.error('data/org.json is empty. Run npm run serve, npm run crawl or npm run import:csv first.');
    process.exit(1);
  }

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, toCsv(graph));
  console.log(`${total} people -> ${outFile}`);
}
