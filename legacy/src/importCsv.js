/**
 * Offline path: builds the same graph from a CSV exported from HR/AD.
 *
 * It serves as plan B for the demo (it does not depend on Teams being
 * reachable) and as a way to check whether what the crawler found matches the
 * official source.
 *
 *   npm run import:csv -- --file people.csv
 *
 * Accepted columns (free naming, matched loosely; the Portuguese names are the
 * ones v0.2 and HR exports in pt-BR use, and stay accepted on purpose):
 *   email | mail | userprincipalname     -> the person's key
 *   name | displayname | nome            -> display name
 *   title | jobtitle | cargo             -> job title
 *   department | area | departamento     -> department
 *   manager | manageremail | gestor      -> the manager's email
 */
import { readFileSync } from 'node:fs';
import { loadGraph, saveGraph, upsertPerson, applyRelation, orgFile } from './store.js';
import { normalizeEmail } from './extract.js';
import { parseArgs } from './prompt.js';

const COLUMNS = {
  email: ['email', 'mail', 'userprincipalname', 'upn', 'e-mail'],
  displayName: ['displayname', 'nome', 'name', 'fullname', 'nomecompleto'],
  jobTitle: ['jobtitle', 'cargo', 'title', 'titulo', 'funcao'],
  department: ['department', 'departamento', 'area', 'setor'],
  managerKey: ['manageremail', 'manager', 'gestor', 'gestoremail', 'lider', 'chefe'],
};

/** CSV parser that supports quotes and line breaks inside a field. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += char;
      continue;
    }

    if (char === '"') quoted = true;
    else if (char === ',' || char === ';') { row.push(field); field = ''; }
    else if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (char !== '\r') field += char;
  }

  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((cell) => cell.trim()));
}

const slug = (value) => value.toLowerCase().replace(/[^a-z]/g, '');

const args = parseArgs();
if (!args.file) {
  console.error('Name the file: npm run import:csv -- --file people.csv');
  process.exit(1);
}

const rows = parseCsv(readFileSync(args.file, 'utf8'));
if (rows.length < 2) {
  console.error('The CSV needs a header and at least one row.');
  process.exit(1);
}

const header = rows[0].map(slug);
const indexOf = (candidates) => header.findIndex((column) => candidates.includes(column));
const columnIndex = Object.fromEntries(
  Object.entries(COLUMNS).map(([field, candidates]) => [field, indexOf(candidates)]),
);

if (columnIndex.email === -1) {
  console.error(`I could not find the email column. Header read: ${rows[0].join(', ')}`);
  process.exit(1);
}

const graph = loadGraph();
const pending = [];

for (const row of rows.slice(1)) {
  const read = (field) => {
    const index = columnIndex[field];
    if (index === -1) return undefined;
    // The leading apostrophe is ours: it is what keeps Excel from reading
    // "+55 11..." as a formula. It goes on reading so the phone comes back as
    // it was collected.
    return row[index]?.trim().replace(/^'(?=[=+\-@])/, '') || undefined;
  };

  const email = normalizeEmail(read('email'));
  if (!email) continue;

  upsertPerson(graph, {
    key: email,
    email,
    displayName: read('displayName'),
    jobTitle: read('jobTitle'),
    department: read('department'),
    source: 'csv',
  });

  const managerKey = normalizeEmail(read('managerKey'));
  if (managerKey) pending.push({ managerKey, reportKey: email });
}

// Relations only after every person exists in the graph.
let linked = 0;
for (const relation of pending) {
  if (!graph.people[relation.managerKey]) {
    upsertPerson(graph, { key: relation.managerKey, email: relation.managerKey, source: 'csv' });
  }
  applyRelation(graph, relation);
  linked++;
}

graph.seed ??= Object.keys(graph.people).find((key) => !graph.people[key].managerKey);
saveGraph(graph);

console.log(`${Object.keys(graph.people).length} people and ${linked} links in ${orgFile()}`);
console.log('To view it: npm run render');
