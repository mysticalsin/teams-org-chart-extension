/**
 * A file record of what the application did.
 *
 * Until now the progress only existed in two volatile places: the browser tab
 * and the black terminal window. Whoever runs this on their own machine closes
 * both and, when something goes wrong, nothing is left to tell the story. A
 * colleague saying "it did not work" cannot be investigated.
 *
 * Each run writes to the active company's `app.log`, with the time on every
 * line (in `data/` while there is no company at all). The file is cumulative
 * on purpose -- the problem is usually "it worked yesterday and not today", and
 * that only shows by comparing two runs.
 *
 * WARNING: this file has PEOPLE'S NAMES, because the progress says whose
 * profile is being opened. It does not leave the machine as it is: `npm run
 * diagnostics` produces a copy with the names swapped for "«person 7»", and
 * that copy is what gets sent to whoever is going to help.
 */
import { appendFileSync, mkdirSync, existsSync, statSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { companyPath } from './companies.js';
import { VERSION } from './version.js';

/**
 * The log lives INSIDE the active company's folder.
 *
 * As this file's header warns, it has people's names. A single log would mix
 * colleagues of different clients in the same file, and the promise that
 * deleting a client is deleting their folder would stop being true.
 * They are functions, not constants, because the active company changes while
 * the server is running.
 */
export const logFile = () => companyPath('app.log');
export const previousLogFile = () => companyPath('app-previous.log');

// Above this the file becomes the "previous" one and a new one starts. Two files
// are enough: today's problem is in the current one, and "it used to work" is
// in the other.
const MAX_BYTES = 5 * 1024 * 1024;

const twoDigits = (n) => String(n).padStart(2, '0');

/** Local time, which is what the person will compare with "it was around 3". */
export function timeOf(date) {
  return `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}:${twoDigits(date.getSeconds())}`;
}

function rotate(file) {
  if (!existsSync(file)) return;
  try {
    if (statSync(file).size < MAX_BYTES) return;
    renameSync(file, previousLogFile());
  } catch {
    // The log is support: if the file cannot be rotated, we keep writing to it.
  }
}

/**
 * Opens the log and marks the start of a run.
 *
 * The header carries the environment because half of the reported problems are
 * about the environment -- an old Node, no Chrome, a folder without write
 * permission -- and asking about that by message, one item at a time, costs a
 * day.
 */
export function startLog(extra = {}) {
  const file = logFile();
  try {
    mkdirSync(dirname(file), { recursive: true });
    rotate(file);
    const now = new Date();
    const header = [
      '',
      '='.repeat(72),
      `run started at ${now.toLocaleString('pt-BR')}`,
      /* The version comes first because the tool is distributed as a ZIP: each
         person runs the copy they downloaded. Without it, the first step of
         every investigation is finding out which code the log is talking
         about. */
      `  version ${VERSION}`,
      `  node ${process.version} | ${process.platform} ${process.arch}`,
      `  folder ${process.cwd()}`,
      ...Object.entries(extra).map(([key, value]) => `  ${key} ${value}`),
      '='.repeat(72),
    ].join('\n');
    appendFileSync(file, `${header}\n`);
  } catch {
    // Without a log on disk the application keeps working. It does not stop for that.
  }
  return file;
}

/** One line in the log, with the time. Never throws: the log must not bring down the crawl. */
export function logLine(text) {
  try {
    appendFileSync(logFile(), `[${timeOf(new Date())}] ${text}\n`);
  } catch {
    // same as above
  }
}
