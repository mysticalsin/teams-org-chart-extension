/**
 * The version running on this machine.
 *
 * It exists because the tool is distributed as a ZIP, not through a single
 * server: each person on the team runs the copy they downloaded, when they
 * downloaded it. Without a visible number, "that does not happen here" and "it
 * happens here" become a debate with no way to decide who has the newer code.
 *
 * Read from package.json, which is already the source of truth -- so there is
 * no second place to forget to update.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from './paths.js';

function read() {
  try {
    return JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).version || null;
  } catch {
    // A missing or corrupted package.json must not bring the application down
    // over a cosmetic number.
    return null;
  }
}

export const VERSION = read() ?? 'unknown';

/* Run directly, it prints only the number.
 *
 *   node src/version.js  ->  0.3.0
 *
 * That is how the start.command and start.bat launchers find out the version. A
 * `node -p "require('./package.json').version"` would do the same, but the
 * single quotes inside the Windows cmd for /f break the whole line -- and the
 * Windows launcher is exactly the one that cannot be tested from here.
 */
if (process.argv[1] && resolve(process.argv[1]) === resolve(ROOT, 'src', 'version.js')) {
  console.log(VERSION);
}
