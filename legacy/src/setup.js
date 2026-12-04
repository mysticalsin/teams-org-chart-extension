/**
 * Environment check, written for people who do not program.
 *
 *   npm run check
 *
 * It installs nothing and changes nothing: it only looks at what has to exist
 * and, when something is missing, says the exact sentence that fixes it. It is
 * the step that turns a generic "it gave an error" into an instruction you can
 * act on.
 */
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { platform } from 'node:process';
import { CHROME_PATHS } from './placement.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const OK = '  [ok]  ';
const MISSING = '  [!!]  ';

// Where Chrome is installed on each system: one list, shared with the server.
const CHROME = CHROME_PATHS;

const HOW_TO_INSTALL_CHROME = 'download it from https://www.google.com/chrome/ and install it as usual';

/** Each check returns { ok, title, fix }. */
function checkNode() {
  const major = Number(process.versions.node.split('.')[0]);
  return {
    ok: major >= 20,
    title: `Node.js ${process.versions.node}`,
    fix:
      'install the LTS version from https://nodejs.org (the button on the left) and open the terminal again',
  };
}

function checkDependencies() {
  const installed = existsSync(resolve(ROOT, 'node_modules', 'playwright'));
  return {
    ok: installed,
    title: installed ? 'Dependencies installed' : 'Dependencies not installed yet',
    fix: 'run: npm install',
  };
}

function checkChrome() {
  const paths = CHROME[platform] ?? [];
  const found = paths.find((path) => existsSync(path));
  return {
    ok: Boolean(found),
    title: found ? `Google Chrome found (${found})` : 'Google Chrome not found',
    fix: HOW_TO_INSTALL_CHROME,
  };
}

export function checkEnvironment() {
  return [checkNode(), checkDependencies(), checkChrome()];
}

const results = checkEnvironment();

console.log('\nChecking what the application needs:\n');
for (const r of results) {
  console.log(`${r.ok ? OK : MISSING}${r.title}`);
  if (!r.ok) console.log(`        to fix it: ${r.fix}`);
}

const pending = results.filter((r) => !r.ok);

if (pending.length === 0) {
  console.log('\nAll set. Now run:\n\n    npm start\n');
  console.log('That opens the application at http://localhost:4173\n');
} else {
  console.log(
    `\n${pending.length} ${pending.length === 1 ? 'issue' : 'issues'} above. ` +
      'Fix them and run "npm run check" again.\n',
  );
  process.exitCode = 1;
}
