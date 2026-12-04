/**
 * Prepares the log to be sent to whoever is going to help.
 *
 *   npm run diagnostics
 *
 * The application's log has people's names: it says whose profile was opened.
 * Sending that file by chat is the same as sending an HR spreadsheet, and the
 * rule here is that nothing that identifies a person leaves the machine.
 * Without a ready alternative, though, what happens in practice is the person
 * sending the whole file anyway -- so the alternative has to be a single
 * command.
 *
 * Swapping the names is not guesswork: the names come from the collected org
 * chart itself (`data/org.json`), so the replacement is exact. Each person
 * becomes "«person 12»" in a stable way, and whoever reads the report can still
 * follow the sequence -- "«person 12» shows up, disappears, and comes back three
 * times" is exactly the kind of pattern that solves a problem like this.
 *
 * What stays in the file: times, Teams interface selectors, error messages, the
 * Node version, the operating system. None of that identifies anyone.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGraph } from './store.js';
import { companyPath } from './companies.js';
import { logFile, previousLogFile } from './log.js';
import { parseArgs } from './prompt.js';

/** Names from inside the graph, from the longest to the shortest. */
export function namesInGraph(graph) {
  const names = new Set();
  for (const [key, person] of Object.entries(graph.people ?? {})) {
    if (person?.displayName) names.add(person.displayName);
    // The key is the normalized name, and it is what shows up in some messages.
    if (!key.includes('@')) names.add(key);
  }
  // From the longest to the shortest: otherwise "Silva" would be replaced inside
  // "Silva, Joao" and the first name would be left loose in the file.
  return [...names].sort((a, b) => b.length - a.length);
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Swaps names and e-mails for stable pseudonyms.
 *
 * @returns {{text:string, replacements:number, people:number}}
 */
export function anonymize(text, names) {
  const pseudonym = new Map();
  let replacements = 0;

  const pseudonymFor = (key, prefix) => {
    if (!pseudonym.has(key)) pseudonym.set(key, `«${prefix} ${pseudonym.size + 1}»`);
    return pseudonym.get(key);
  };

  let out = text;

  for (const name of names) {
    if (name.length < 3) continue;
    const mark = pseudonymFor(name.toLowerCase(), 'person');
    const regex = new RegExp(escapeRegex(name), 'gi');
    out = out.replace(regex, () => { replacements++; return mark; });
  }

  // Safety net: an e-mail that never got into the graph (a mistyped seed, for
  // example) would stay readable. The domain stays, because telling "company
  // account" from "personal account" helps and identifies no one.
  out = out.replace(/[\w.+-]+@([\w-]+\.[\w.-]+)/g, (address, domain) => {
    replacements++;
    return `${pseudonymFor(address.toLowerCase(), 'address')}@${domain}`;
  });

  return { text: out, replacements, people: pseudonym.size };
}

// Only runs when called from the command line: the tests import the functions
// above, and importing must not create a file or end the process.
const calledDirectly =
  process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (calledDirectly) {
  const args = parseArgs();
  const outFile = resolve(args.out ? String(args.out) : companyPath('diagnostic-report.txt'));
  const currentLog = logFile();

  if (!existsSync(currentLog)) {
    console.error(`I could not find ${currentLog}. Run the application at least once first.`);
    process.exit(1);
  }

  const parts = [];
  for (const file of [previousLogFile(), currentLog]) {
    if (existsSync(file)) parts.push(readFileSync(file, 'utf8'));
  }

  const graph = loadGraph();
  const { text, replacements, people } = anonymize(parts.join('\n'), namesInGraph(graph));

  const header = [
    'ORG CHART APPLICATION DIAGNOSTIC REPORT',
    `generated at ${new Date().toLocaleString('pt-BR')}`,
    `node ${process.version} | ${process.platform} ${process.arch}`,
    `${Object.keys(graph.people ?? {}).length} people in the current org chart`,
    '',
    `Names and e-mails were swapped for pseudonyms: ${replacements} occurrence(s), ${people} person(s).`,
    'The same pseudonym is always the same person, so the sequence can be followed.',
    'This file can be sent; data/companies/<slug>/app.log can NOT, because it has the names.',
    '='.repeat(72),
    '',
  ].join('\n');

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${header}${text}`);

  console.log(`\n  Diagnostic report ready: ${outFile}`);
  console.log(`  ${replacements} name(s)/e-mail(s) swapped for pseudonyms, from ${people} person(s).`);
  console.log('  This is the file you can send. The data/companies/<slug>/app.log is not.\n');
}
