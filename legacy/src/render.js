/**
 * Generates a self-contained HTML file from data/org.json.
 *
 *   npm run render -- --out data/org-chart.html
 *
 * The file needs no network and no server: you can open it with a double click
 * or send it as an attachment to whoever asked for the POC. It is the same UI
 * as the web mode, without the crawl panel.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { loadGraph } from './store.js';
import { DATA_DIR } from './browser.js';
import { activePaths } from './companies.js';
import { buildHtml } from './view.js';
import { parseArgs } from './prompt.js';

const args = parseArgs();
const outFile = resolve(args.out ? String(args.out) : activePaths()?.html ?? resolve(DATA_DIR, 'org-chart.html'));

const graph = loadGraph();
const total = Object.keys(graph.people ?? {}).length;

if (total === 0) {
  console.error('data/org.json is empty. Run npm run serve, npm run crawl or npm run import:csv first.');
  process.exit(1);
}

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, buildHtml({ mode: 'static', graph }));

console.log(`${total} people -> ${outFile}`);
