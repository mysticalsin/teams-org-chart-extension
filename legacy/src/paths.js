/**
 * Where things live on disk.
 *
 * This module is separate from browser.js for two reasons. The first is that
 * computing a path does not need Playwright: whoever only wants to know where
 * org.json lives should not load a whole browser along with it. The second is
 * that store.js and companies.js need these constants, and browser.js needs
 * companies.js -- without this file in the middle, the imports would form a
 * cycle.
 *
 * Both roots can be overridden by an environment variable. That serves the
 * tests, which point at a temporary directory instead of touching the real
 * data, and serves anyone who wants to keep the data outside the project.
 */
import { resolve, dirname, basename, sep, isAbsolute, parse } from 'node:path';
import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * A root taken from the environment, or the default inside the project.
 *
 * An empty value counts as unset: `??` alone would let CRAWLER_DATA_DIR=''
 * through, and resolve('') is the current directory -- wherever the command
 * happened to be started. A relative value is refused for the same reason: it
 * would mean a different folder depending on the cwd, and these folders get
 * deleted recursively by `npm run clean`.
 */
export function rootFromEnv(name, fallback, env = process.env) {
  const value = env[name];
  if (value === undefined || value === '') return resolve(fallback);
  if (!isAbsolute(value)) {
    throw new Error(`${name} must be an absolute path, and "${value}" is relative. Use the full path, e.g. ${resolve(value)}`);
  }
  return resolve(value);
}

/**
 * The path as the disk spells it: every link resolved and, on a disk that
 * ignores case (APFS, NTFS), the letters as they really are. realpathSync
 * keeps the case it was given -- "/USERS/x" stays "/USERS/x" and would not
 * equal "/Users/x" -- while realpathSync.native asks the system. A path that
 * does not exist yet is its nearest existing ancestor, canonical, plus the rest.
 */
export function canonical(path) {
  let head = resolve(path);
  const tail = [];
  for (;;) {
    try {
      return resolve(realpathSync.native(head), ...tail);
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      tail.unshift(basename(head));
      head = parent;
    }
  }
}

/** The path as typed and as the disk spells it. Comparisons are made across both. */
export function bothForms(path) {
  const forms = [resolve(path)];
  const real = canonical(path);
  if (!forms.includes(real)) forms.push(real);
  return forms;
}

/** isInside on any form of either path: true when one spelling of `path` sits in one of `root`. */
export function isInsideAny(root, path) {
  const roots = bothForms(root);
  return bothForms(path).some((p) => roots.some((r) => isInside(r, p)));
}

/**
 * Why a folder must never be one of the roots -- or the target of a recursive
 * delete -- or undefined when it is fine.
 *
 * isInside(root, root) is true, so "stay inside the root" does not protect
 * anything when the root itself is the user's home, the disk, or the project:
 * deleting "everything inside" is deleting all of it. This is the check that
 * does.
 */
export function dangerousReason(path, { home = homedir(), root = ROOT } = {}) {
  for (const target of bothForms(path)) {
    if (parse(target).root === target) return 'is the root of the disk';
    for (const h of home ? bothForms(home) : []) {
      if (target === h) return 'is your home folder';
      if (isInside(target, h)) return 'contains your home folder';
    }
    for (const r of bothForms(root)) {
      if (target === r) return 'is the project folder';
      if (isInside(target, r)) return 'contains the project folder';
    }
  }
  return undefined;
}

/** Everything the crawl produces. Ignored by git as a whole. */
export const DATA_DIR = rootFromEnv('CRAWLER_DATA_DIR', resolve(ROOT, 'data'));

/**
 * Root of the Chrome profiles -- one per company, in .session/<slug>/.
 * Each profile keeps the cookies of ONE login. They are sibling folders
 * precisely so that one client's session never sees another's.
 */
export const SESSION_DIR = rootFromEnv('CRAWLER_SESSION_DIR', resolve(ROOT, '.session'));

/**
 * Why this pair of roots is unusable, or undefined.
 *
 * Besides the dangerous places above, the two roots must not overlap: with
 * SESSION_DIR equal to DATA_DIR, the login folder of a company called
 * "companies" would be the folder that holds every company.
 */
export function rootsProblem(data = DATA_DIR, session = SESSION_DIR, options) {
  for (const [name, dir] of [['CRAWLER_DATA_DIR', data], ['CRAWLER_SESSION_DIR', session]]) {
    const reason = dangerousReason(dir, options);
    if (reason) return `${name} points at ${dir}, which ${reason}.`;
  }
  if (isInsideAny(data, session) || isInsideAny(session, data)) {
    return `CRAWLER_DATA_DIR (${data}) and CRAWLER_SESSION_DIR (${session}) must be separate folders, neither inside the other.`;
  }
  return undefined;
}

// Refuse to start at all on roots like these: the server deletes companies and
// `npm run clean` deletes whole roots, so a wrong root is a wrong delete.
{
  const problem = rootsProblem();
  if (problem) throw new Error(`Unsafe data location: ${problem}`);
}

export const CONFIG_DIR = resolve(ROOT, 'config');

/**
 * Checks that a path really stayed inside the expected root.
 *
 * The company name is typed by the user, in the browser, and becomes a folder
 * name. A name like "../../.." would escape the data area and write anywhere on
 * the disk. slugify() already strips everything that is not a letter or a
 * digit, so this is the second lock: if slugify ever changes and lets something
 * through, the write stops here instead of happening in the wrong place.
 */
export function isInside(root, path) {
  const target = resolve(path);
  const base = resolve(root);
  return target === base || target.startsWith(base + sep);
}
