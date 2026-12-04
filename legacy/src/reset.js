/**
 * Deletes what belongs to ONE company -- or, when asked plainly, to every
 * company -- so the tool can go back to the state of a fresh copy.
 *
 *   npm run clean                       # the active company: data + login (asks first)
 *   npm run clean -- --company <slug>   # that company instead of the active one
 *   npm run clean -- --session          # only the login (log in again next time)
 *   npm run clean -- --data             # only the collected data (the company stays)
 *   npm run clean -- --all              # EVERY company: the whole data/ and .session/
 *   npm run clean -- --yes              # without asking
 *
 * The `--` matters. Without it npm keeps the flags for itself: `npm run clean
 * --session` reaches this script as no flag at all (npm sets
 * npm_config_session=true instead), which would widen "only the login" into
 * "the login and the data". So the command refuses to run when it sees those
 * npm_config_* variables, and refuses any loose word on the command line.
 *
 * It serves two situations: handing the machine/folder to someone else, and
 * switching the Teams user of a company (the old session has to go first).
 *
 * The command lists what it will delete, with sizes, before asking, because
 * deleting a session means logging in again with MFA, and deleting the data of
 * an unbounded collection throws away hours of work.
 *
 * Before this fix the command deleted the whole data/ and .session/ -- every
 * company's collection and login -- while the docs promised one company. That
 * is now `--all`, and only `--all`.
 */
import { rmSync, existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { SESSION_DIR, DATA_DIR, ROOT, isInside, isInsideAny, canonical, dangerousReason, rootsProblem } from './paths.js';
import {
  listCompanies,
  activeCompany,
  pathsOf,
  clearCrawl,
  forgetActive,
  MIGRATION_LEFTOVERS,
} from './companies.js';

/** What `--data` keeps, so the company stays in the list with its settings. */
export const KEEP_ON_DATA_CLEAN = ['company.json', 'selectors.json', 'logo.png'];

/** The only options clean accepts. */
const KNOWN_FLAGS = ['session', 'data', 'company', 'all', 'yes'];
const BOOLEAN_FLAGS = ['session', 'data', 'all', 'yes'];

/**
 * The command line, read strictly.
 *
 * prompt.js's parseArgs is shared with the crawl, where `--full false` is a
 * normal thing to type; here every leniency is a wider delete. So: a loose
 * word is refused instead of dropped (`npm run clean --company contoso`
 * delivers just "contoso", and dropping it would clean the ACTIVE company),
 * and an on/off flag is only bare or `=true` (`--yes=no` must not mean yes).
 *
 * @returns {{flags: object} | {error: string}}
 */
export function parseCleanArgs(argv = process.argv.slice(2), env = process.env) {
  const fromNpm = KNOWN_FLAGS.filter((name) => env[`npm_config_${name}`] !== undefined && env[`npm_config_${name}`] !== '');
  if (fromNpm.length) {
    const example = fromNpm.map((name) => (name === 'company' ? '--company <slug>' : `--${name}`)).join(' ');
    return {
      error: `npm took ${fromNpm.map((name) => `--${name}`).join(', ')} for itself, so this script never saw it. Put "--" before the options: npm run clean -- ${example}`,
    };
  }

  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--') || token === '--') {
      return { error: `Unexpected argument: "${token}". Options go after "--", e.g. npm run clean -- --company <slug>` };
    }
    const eq = token.indexOf('=');
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const value = eq === -1 ? undefined : token.slice(eq + 1);
    if (name in flags) return { error: `--${name} was given twice.` };

    if (name === 'company') {
      if (value !== undefined) {
        flags.company = value;
      } else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
        flags.company = argv[++i];
      } else {
        flags.company = true; // planClean explains that a slug is missing
      }
      continue;
    }
    if (BOOLEAN_FLAGS.includes(name)) {
      if (value !== undefined && value !== 'true') return { error: `--${name} takes no value (got "${value}").` };
      flags[name] = true;
      continue;
    }
    // Unknown: kept, so planClean refuses it by name.
    flags[name] = value ?? true;
  }
  return { flags };
}

/**
 * Files Chrome keeps inside a profile while it has it open: SingletonLock
 * (a symbolic link, on macOS and Linux) and lockfile (on Windows).
 */
export const CHROME_LOCKS = ['SingletonLock', 'lockfile'];

/** The lock that shows a profile is in use, or undefined. lstat: SingletonLock is a link to nowhere. */
export function profileLock(dir) {
  for (const name of CHROME_LOCKS) {
    try {
      lstatSync(join(dir, name));
      return join(dir, name);
    } catch {
      // not there
    }
  }
  return undefined;
}

/** What the project itself is made of. No delete may be, hold or sit inside any of it. */
const PROJECT_ENTRIES = [
  'src', 'test', 'config', 'examples', 'dist', 'node_modules', '.git',
  'package.json', 'package-lock.json', 'README.md', 'READ-ME-FIRST.txt', 'TOOL.md',
  'start.command', 'start.bat',
];

/**
 * Why a target is a place no clean may delete, whatever the roots say.
 *
 * The disk, the home folder and the project (or anything holding them) come
 * from paths.js. On top of that, a part of the project: with CRAWLER_SESSION_DIR
 * set to the project folder, the "login of company src" would be the code.
 */
export function forbiddenReason(path, options) {
  const danger = dangerousReason(path, options);
  if (danger) return danger;
  // Canonical forms on both sides: on a case-insensitive disk, ROOT typed in
  // capitals is still ROOT, and ROOT/SRC is still the code.
  const root = canonical(options?.root ?? ROOT);
  for (const entry of PROJECT_ENTRIES) {
    const part = resolve(root, entry);
    if (isInsideAny(part, path) || isInsideAny(path, part)) return `is part of the project (${part})`;
  }
  return undefined;
}

/** The word that has to be typed to go ahead. */
export const CONFIRM_WORD = 'delete';

/**
 * Adds up the size of a directory tree, so the warning is concrete.
 *
 * Uses lstat and does not follow links, just like rmSync recursive does not:
 * the number shown is the number of bytes that will actually go.
 */
export function sizeOf(path) {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    return 0;
  }
  if (!info.isDirectory()) return info.size;

  let total = 0;
  for (const item of readdirSync(path)) {
    try {
      total += sizeOf(join(path, item));
    } catch {
      // A broken link or a file removed in the middle of the walk: it does not
      // matter for a number that only serves as a warning.
    }
  }
  return total;
}

export const humanSize = (bytes) => {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
};

/**
 * Decides WHAT to clean, without touching the disk.
 *
 * @param {object} input
 * @param {string[]} input.companies  slugs of the companies that exist
 * @param {string|undefined} input.active  the explicitly chosen active company
 * @param {object} input.flags  parsed CLI flags (session, data, company, all)
 * @returns {{error:string, companies:string[]} |
 *           {scope:'all', session:boolean, data:boolean} |
 *           {scope:'company', slug:string, session:boolean, data:boolean}}
 */
export function planClean({ companies = [], active, flags = {} } = {}) {
  const onlySession = Boolean(flags.session);
  const onlyData = Boolean(flags.data);
  // No kind flag, or both of them, means both kinds.
  const both = onlySession === onlyData;
  const session = both || onlySession;
  const data = both || onlyData;

  const fail = (error) => ({ error, companies: [...companies] });

  // An unknown flag is refused, not ignored. v0.2 spelled these --sessao,
  // --dados and --sim: ignoring "--sessao" would turn "only the login" into
  // "the login AND the data".
  const unknown = Object.keys(flags).filter((name) => !KNOWN_FLAGS.includes(name));
  if (unknown.length) {
    return fail(`Unknown option: ${unknown.map((name) => `--${name}`).join(', ')}. Known: ${KNOWN_FLAGS.map((name) => `--${name}`).join(', ')}.`);
  }

  if (flags.all !== undefined && flags.all !== true) {
    return fail('--all takes no value.');
  }
  if (flags.all && flags.company !== undefined) {
    return fail('--all and --company cannot be used together: --all is already every company.');
  }
  if (flags.all) return { scope: 'all', session, data };

  if (flags.company !== undefined) {
    if (flags.company === true || String(flags.company).trim() === '') {
      return fail('--company needs the slug of a company, e.g. --company contoso.');
    }
    const slug = String(flags.company).trim();
    // Only a slug that exists on disk. A typo must never become a path.
    if (!companies.includes(slug)) return fail(`There is no company "${slug}".`);
    return { scope: 'company', slug, session, data };
  }

  if (!active || !companies.includes(active)) {
    return fail('There is no active company, so it is not clear which one to clean.');
  }
  return { scope: 'company', slug: active, session, data };
}

/**
 * How a path appears in the preview and in the report: the real absolute path.
 *
 * It used to say "data/..." whatever the roots were, so the typed "delete"
 * could confirm a folder the user never saw named. A folder ends in a slash.
 */
function labelOf(path) {
  try {
    if (lstatSync(path).isDirectory()) return path.endsWith(sep) ? path : path + sep;
  } catch {
    // gone: the plain path
  }
  return path;
}

/**
 * Why a path must NOT be deleted, or undefined when it is safe.
 *
 * Two locks. A symbolic link is refused outright: whoever made it pointed
 * somewhere on purpose, and "clean" is not the place to guess what they meant.
 * And the real path, with every link along the way resolved, has to stay inside
 * the real root -- a company folder that is a link to another disk would pass
 * the plain text check and fail this one.
 */
export function unsafeReason(path, root) {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    return undefined; // gone already: nothing to delete, nothing to protect
  }
  if (info.isSymbolicLink()) return 'is a symbolic link';
  const forbidden = forbiddenReason(path);
  if (forbidden) return forbidden;
  if (!isInside(root, path)) return `is outside ${root}`;
  try {
    if (!isInside(realpathSync.native(root), realpathSync.native(path))) return `resolves outside ${root}`;
  } catch {
    return 'could not be resolved';
  }
  return undefined;
}

/**
 * Reads the disk to turn a plan into the concrete paths to delete.
 *
 * Returns only what exists. `refused` lists the paths that failed a safety
 * check; when it is not empty, nothing at all may be deleted. `warnings` names
 * what this clean leaves alone but the user should know about.
 */
export function collectTargets(plan) {
  const targets = [];
  const refused = [];
  const warnings = [];

  const refuse = (path, reason) => refused.push({ path, label: labelOf(path), reason });
  const add = (path, root, kind) => {
    if (!existsSync(path) && !isSymlink(path)) return;
    const reason = unsafeReason(path, root);
    if (reason) refuse(path, reason);
    else targets.push({ path, label: labelOf(path), kind, size: sizeOf(path) });
  };
  /** A login that Chrome has open cannot be deleted whole, and should not be. */
  const checkLock = (dir) => {
    const lock = profileLock(dir);
    if (lock) refuse(dir, `is in use by Chrome (${lock}); close the app and Chrome first. If none is open, that file is left over from a crash: delete it by hand`);
  };

  // The roots themselves, checked again here even though paths.js refuses to
  // load with bad ones: this is the command that deletes them.
  const problem = rootsProblem();
  if (problem) {
    refuse(plan.scope === 'all' ? DATA_DIR : SESSION_DIR, problem);
    return { targets, refused, warnings };
  }

  const leftovers = MIGRATION_LEFTOVERS.filter((path) => existsSync(path) || isSymlink(path));

  if (plan.scope === 'all') {
    if (plan.data) add(DATA_DIR, DATA_DIR, 'all-data');
    if (plan.session) {
      add(SESSION_DIR, SESSION_DIR, 'all-session');
      checkLock(SESSION_DIR); // a loose profile from the one-company days
      for (const name of safeList(SESSION_DIR)) checkLock(join(SESSION_DIR, name));
      for (const leftover of leftovers) {
        add(leftover, leftover, 'leftover');
        checkLock(leftover);
      }
    } else {
      for (const leftover of leftovers) warnings.push(leftoverWarning(leftover));
    }
    return { targets, refused, warnings };
  }

  for (const leftover of leftovers) warnings.push(leftoverWarning(leftover));

  const paths = pathsOf(plan.slug);
  if (plan.session && !isSymlink(paths.profile)) checkLock(paths.profile);

  if (plan.data && plan.session) {
    add(paths.dir, DATA_DIR, 'company');
    add(paths.profile, SESSION_DIR, 'session');
    return { targets, refused, warnings };
  }

  if (plan.data) {
    // The folder itself stays, but it is what gets read: it has to pass too.
    const reason = unsafeReason(paths.dir, DATA_DIR);
    if (reason) {
      refuse(paths.dir, reason);
    } else if (existsSync(paths.dir)) {
      for (const name of readdirSync(paths.dir).sort()) {
        if (KEEP_ON_DATA_CLEAN.includes(name)) continue;
        add(join(paths.dir, name), DATA_DIR, 'data');
      }
    }
  }
  if (plan.session) add(paths.profile, SESSION_DIR, 'session');
  return { targets, refused, warnings };
}

function leftoverWarning(path) {
  return `${path} is left over from an interrupted migration and may hold a Teams login (cookies). Only --all deletes it; or move it away by hand.`;
}

function safeList(dir) {
  try {
    return lstatSync(dir).isDirectory() ? readdirSync(dir) : [];
  } catch {
    return [];
  }
}

function isSymlink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Deletes what the plan names. Collects the targets again right before acting,
 * so a link created between the preview and the confirmation is still caught.
 *
 * Throws, deleting nothing, when any target fails a safety check. Otherwise it
 * goes target by target: a file Chrome holds (EBUSY) stops that target, not
 * the report, so the user learns exactly what is gone and what is left.
 *
 * @returns {{deleted: string[], failed: {label: string, error: string}[]}}
 */
export function executeClean(plan, { remove = (path) => rmSync(path, { recursive: true, force: true, maxRetries: 2 }) } = {}) {
  const { targets, refused } = collectTargets(plan);
  if (refused.length) {
    const list = refused.map((r) => `${r.label} ${r.reason}`).join('; ');
    throw new Error(`Refusing to delete anything: ${list}`);
  }
  const deleted = [];
  const failed = [];

  // rmSync recursive deletes a link inside a folder, never what it points to.
  for (const target of targets) {
    try {
      remove(target.path);
      deleted.push(target.label);
    } catch (error) {
      failed.push({ label: target.label, error: error?.code ?? error?.message ?? String(error) });
    }
  }

  if (plan.scope === 'company' && failed.length === 0) {
    // Both kinds of one company is removing the company, exactly as the screen
    // does it -- including forgetting it as the active one. Only --data keeps
    // the company, and only a COMPLETE --data may say "not collected".
    if (plan.data && plan.session) forgetActive(plan.slug);
    else if (plan.data && deleted.length) clearCrawl(plan.slug);
  }
  return { deleted, failed };
}

/** What happens after each kind is gone, in the words the preview uses. */
function consequences(plan) {
  const name = plan.slug ? `"${plan.slug}"` : '';
  return {
    'all-data': 'EVERY company: collected org charts, CSV, HTML, logs, diagnostics and the company list -> every collection starts from zero',
    'all-session': 'EVERY company\'s Teams login (session cookies) -> every company needs a new login, with MFA',
    company: `everything of company ${name}: data, selectors and logo -> it disappears from the list`,
    data: `the collected data of company ${name} -> its collection starts from zero (the company, its selectors and logo stay)`,
    session: `the Teams login of company ${name} (session cookies) -> logging in again, with MFA`,
    leftover: 'a Teams login parked by an interrupted migration (session cookies)',
  };
}

function printCompanies(slugs) {
  if (slugs.length === 0) {
    console.log('  No company exists yet. To delete everything anyway: npm run clean -- --all');
    return;
  }
  console.log('  Companies on this machine:');
  for (const slug of slugs) console.log(`    ${slug}`);
  console.log('\n  Choose one: npm run clean -- --company <slug>');
  console.log('  Or every company at once: npm run clean -- --all');
}

async function main() {
  const parsed = parseCleanArgs();
  if (parsed.error) {
    console.error(`\n  ${parsed.error}\n\n  Nothing was deleted.\n`);
    process.exit(1);
  }
  const { flags } = parsed;
  const companies = listCompanies().map((c) => c.slug);
  // Only an active company someone actually chose. activeCompany() falls back
  // to the first one in the list, and a guess is no basis for a delete.
  const active = activeCompany({ fallback: false });
  const plan = planClean({ companies, active, flags });

  if (plan.error) {
    console.error(`\n  ${plan.error}\n`);
    printCompanies(plan.companies);
    console.log('');
    process.exit(1);
  }

  const { targets, refused, warnings } = collectTargets(plan);
  for (const warning of warnings) console.log(`\n  Note: ${warning}`);

  if (refused.length) {
    console.error('\n  Refusing to delete anything. These paths are not safe to delete:\n');
    for (const r of refused) console.error(`    ${r.label}  ${r.reason}`);
    console.error('\n  Nothing was deleted.\n');
    process.exit(1);
  }

  if (targets.length === 0) {
    console.log('\nNothing to delete: it is already clean.\n');
    process.exit(0);
  }

  console.log(plan.scope === 'all' ? '\nI will delete EVERY company on this machine:\n' : `\nI will delete, from company "${plan.slug}":\n`);
  const text = consequences(plan);
  for (const kind of [...new Set(targets.map((t) => t.kind))]) {
    for (const target of targets.filter((t) => t.kind === kind)) {
      console.log(`  ${humanSize(target.size).padStart(8)}  ${target.label}`);
    }
    console.log(`            -> ${text[kind]}\n`);
  }

  if (!flags.yes) {
    const rl = createInterface({ input: stdin, output: stdout });
    // Input that ends with no answer (Ctrl-D, a closed pipe) is a "no", not a
    // process left hanging on a question nobody can answer.
    const answer = await new Promise((done) => {
      rl.once('close', () => done(''));
      rl.question(`Confirm? type "${CONFIRM_WORD}" to go ahead: `).then(done, () => done(''));
    });
    rl.close();

    if (answer.trim().toLowerCase() !== CONFIRM_WORD) {
      console.log('\nCanceled. Nothing was deleted.\n');
      process.exit(0);
    }
  }

  let result;
  try {
    result = executeClean(plan);
  } catch (error) {
    console.error(`\n  ${error.message}\n`);
    process.exit(1);
  }
  for (const label of result.deleted) console.log(`  deleted: ${label}`);
  if (result.failed.length) {
    console.error('\n  These could not be deleted (all or part of them is still on disk):\n');
    for (const f of result.failed) console.error(`    ${f.label}  ${f.error}`);
    console.error('\n  Close the app and Chrome, then run the same command again.\n');
    process.exit(1);
  }

  console.log(
    plan.scope === 'all'
      ? '\nDone. The next run starts as a fresh installation.\n'
      : '\nDone.\n',
  );
}

// Only runs from the command line: the tests import the functions above, and
// importing must never delete anything.
const runningAsCli =
  process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (runningAsCli) await main();
