/**
 * Builds the ZIP that goes to the team.
 *
 *   npm run bundle
 *
 * It exists for one reason only, and it is a serious one: zipping the project
 * folder by hand would send along data/ -- the collected org chart, with the
 * name, e-mail and phone of real colleagues -- and .session/, which is the
 * Teams login cookies of whoever made the bundle. Whoever received that ZIP
 * would be holding someone else's account. It is one right-click away, and no
 * one's memory can be trusted not to make that click.
 *
 * That is why the list here is of INCLUSION, not exclusion. A new file in the
 * project only goes into the bundle if someone says explicitly that it does;
 * while an exclusion list errs on the side of leaking, this one errs on the side
 * of missing something -- and a missing file shows up right away, when the
 * bundle is opened for a test.
 *
 * Once the list is built, there is still a second lock: checkPaths refuses the
 * whole bundle if any path looks like personal data, even if someone added it
 * to the inclusion list by mistake.
 */
import { readdirSync, lstatSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, join, basename } from 'node:path';
import { ROOT } from './paths.js';
import { VERSION } from './version.js';
import { buildZip } from './zip.js';

/* The folder that appears when the person extracts. No version number on
   purpose: that way whoever already uses the tool extracts over the old folder
   and keeps the collected companies and the login, instead of starting from
   scratch at every update. The number goes in the ZIP's name, which is what
   gets passed around. */
export const BUNDLE_FOLDER = 'teams-org-chart';

/** What goes in. A directory goes in whole (except what HIDDEN filters out). */
export const INCLUDE = [
  'src',
  'config',
  'examples',
  'test',
  'package.json',
  'package-lock.json',
  'README.md',
  'READ-ME-FIRST.txt',
  'start.command',
  'start.bat',
];

/**
 * Has to arrive on the other side with execute permission.
 *
 * Without it, double-clicking start.command opens the file in TextEdit instead
 * of running it -- the ZIP keeps the permission, but only if we say what it is.
 */
export const EXECUTABLES = new Set(['start.command']);

/** System and editor junk, which has no reason to travel. */
const HIDDEN = /^\.|^node_modules$|^dist$/;

/**
 * The second lock. Each rule exists because of a real file in the project:
 * data/ is the collection, .session/ is the login, a .log has people's names on
 * every line, a .csv is an exported spreadsheet. The fictional sample in
 * examples/ is the only spreadsheet allowed to travel, and that is why it is
 * named.
 */
export const FORBIDDEN = [
  { rule: /(^|\/)data(\/|$)/i, reason: 'is the collections folder (data about real people)' },
  { rule: /(^|\/)\.session(\/|$)/i, reason: 'is the Chrome profile with the Teams login' },
  { rule: /(^|\/)node_modules(\/|$)/i, reason: 'can be reinstalled and weighs hundreds of MB' },
  { rule: /\.log$/i, reason: 'is a run log, with colleagues\' names on every line' },
  { rule: /\.env/i, reason: 'holds environment variables, which may contain secrets' },
  // org-anterior.json is the v0.2 name of the previous graph; it can still be on disk.
  { rule: /(^|\/)org(-anterior)?\.json$/i, reason: 'is a collected org chart' },
  { rule: /(^|\/)org-[^/]*\.json$/i, reason: 'is a backup of a collected org chart' },
  { rule: /(^|\/)(backups|discovery|diagnostics)(\/|$)/i, reason: 'holds backups or screen captures of a client' },
  { rule: /(^|\/)logo\.png$/i, reason: 'is a client\'s logo' },
  { rule: /(^|\/)(diagnostic-report|diagnostico)\.txt$/i, reason: 'is a diagnostic report (names and counts of a client)' },
  { rule: /(^|\/)responses\.json$/i, reason: 'is a record of network responses' },
  { rule: /(^|\/)aplicacao[^/]*\.log$/i, reason: 'is a v0.2 run log, with colleagues\' names' },
  { rule: /(^|\/)(company|empresa)\.json$/i, reason: 'identifies a client' },
  { rule: /(^|\/)(org-chart|organograma)\.(csv|html)$/i, reason: 'is an exported org chart' },
  {
    rule: /\.(csv|xlsx)$/i,
    exception: /^examples\//i,
    reason: 'is a spreadsheet (only the fictional sample in examples/ may travel)',
  },
];

/** Lists, in a stable order, the files INCLUDE selects. */
export function listFiles(root = ROOT, include = INCLUDE) {
  const found = [];
  const symlinks = [];

  const walk = (rel) => {
    const abs = resolve(root, rel);
    let info;
    try {
      // lstat, not stat: a symlink must not be followed out of the project
      // (src/x -> data/companies/y would slip past the `data` segment rule).
      info = lstatSync(abs);
    } catch {
      // Named in INCLUDE but missing from disk: bundling does not stop for
      // that, and the final check is what demands the essential files.
      return;
    }
    if (info.isSymbolicLink()) {
      symlinks.push(rel);
      return;
    }
    if (info.isFile()) {
      found.push({ relative: rel, absolute: abs, size: info.size, date: info.mtime });
      return;
    }
    if (!info.isDirectory()) return;
    for (const name of readdirSync(abs).sort()) {
      if (HIDDEN.test(name)) continue;
      walk(join(rel, name));
    }
  };

  for (const target of include) walk(target);
  if (symlinks.length) {
    const list = symlinks.map((p) => `  ${p.replaceAll('\\', '/')}`).join('\n');
    throw new Error(`Symbolic links cannot go in the bundle (they could point into data/):\n${list}`);
  }
  return found.sort((a, b) => a.relative.localeCompare(b.relative));
}

/** Returns the paths that may never leave this machine. Empty = OK to bundle. */
export function checkPaths(paths) {
  const blocked = [];
  for (const path of paths) {
    const target = path.replaceAll('\\', '/');
    for (const { rule, exception, reason } of FORBIDDEN) {
      if (!rule.test(target)) continue;
      if (exception?.test(target)) continue;
      blocked.push({ path: target, reason });
      break;
    }
  }
  return blocked;
}

/** What has to be inside, or the bundle runs on nobody's machine. */
const ESSENTIALS = [
  'package.json',
  'src/server.js',
  'config/selectors.json',
  'start.command',
  'start.bat',
];

export function buildBundle({ root = ROOT, version = VERSION, destination } = {}) {
  const files = listFiles(root);

  const blocked = checkPaths(files.map((f) => f.relative));
  if (blocked.length) {
    const list = blocked.map((b) => `  ${b.path} -- ${b.reason}`).join('\n');
    throw new Error(`These files cannot go in the bundle:\n${list}`);
  }

  const missing = ESSENTIALS.filter((e) => !files.some((f) => f.relative === e));
  if (missing.length) {
    throw new Error(`Essential files are missing from the bundle: ${missing.join(', ')}`);
  }

  const entries = files.map((file) => ({
    name: `${BUNDLE_FOLDER}/${file.relative.replaceAll('\\', '/')}`,
    content: readFileSync(file.absolute),
    mode: EXECUTABLES.has(basename(file.relative)) ? 0o755 : 0o644,
    date: file.date,
  }));

  const zip = buildZip(entries);
  const output = destination ?? resolve(root, 'dist', `teams-org-chart-v${version}.zip`);
  mkdirSync(resolve(output, '..'), { recursive: true });
  /* Write alongside and rename: a Ctrl+C in the middle does not leave a
     truncated ZIP that looks like a bundle ready to send. */
  const partial = `${output}.partial`;
  writeFileSync(partial, zip);
  rmSync(output, { force: true });
  writeFileSync(output, readFileSync(partial));
  rmSync(partial, { force: true });

  return { output, files: entries.length, bytes: zip.length, version };
}

/* Run directly (npm run bundle), not imported by a test. */
if (process.argv[1] && resolve(process.argv[1]) === resolve(ROOT, 'src', 'bundle.js')) {
  try {
    const r = buildBundle();
    const mb = (r.bytes / 1024 / 1024).toFixed(1);
    console.log(`\n  Bundle for version ${r.version} ready.\n`);
    console.log(`  File: ${r.output}`);
    console.log(`  Contents: ${r.files} files, ${mb} MB`);
    console.log('\n  Nothing from data/ or .session/ went in -- checked file by file.');
    console.log('  Whoever receives it extracts and clicks start.command (Mac) or start.bat (Windows).');
    console.log('  Whoever already uses the tool can extract over the old folder: the');
    console.log('  collected companies and the login stay where they are. Coming from v0.2');
    console.log('  (folder organograma-teams)? Move data/ and .session/ into teams-org-chart once.\n');
  } catch (error) {
    console.error(`\n  [STOP] ${error.message}\n`);
    process.exit(1);
  }
}
