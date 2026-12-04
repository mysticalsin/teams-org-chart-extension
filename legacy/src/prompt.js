import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

export async function waitForEnter(message) {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    await rl.question(`\n${message}\n> `);
  } finally {
    rl.close();
  }
}

/** Minimal parser of --key=value / --key value / --flag. */
export function parseArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;

    const eq = token.indexOf('=');
    if (eq !== -1) {
      args[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }

    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[token.slice(2)] = next;
      i++;
    } else {
      args[token.slice(2)] = true;
    }
  }
  return args;
}
