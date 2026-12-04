import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const BASE = mkdtempSync(resolve(tmpdir(), 'crawler-backup-'));
process.env.CRAWLER_DATA_DIR = resolve(BASE, 'data');
process.env.CRAWLER_SESSION_DIR = resolve(BASE, '.session');

const { backupGraph, listBackups, saveGraph, loadGraph, MAX_BACKUPS } = await import('../src/store.js');

let n = 0;
function newFolder() {
  const dir = resolve(BASE, `case-${(n += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const graphWith = (count) => ({
  people: Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, { name: `P${i}`, directReports: [] }])),
});

function write(file, count) {
  writeFileSync(file, JSON.stringify(graphWith(count), null, 2));
}

test('each backup is a new file, not the same one overwritten', () => {
  const dir = newFolder();
  const org = resolve(dir, 'org.json');
  const backups = resolve(dir, 'backups');

  write(org, 5);
  const first = backupGraph(org, backups);
  write(org, 7);
  const second = backupGraph(org, backups);

  assert.notEqual(first, second);
  assert.equal(listBackups(backups).length, 2);
});

/* This is the test for the damage that already happened: an org chart of 23
   people vanished because two clicks in a row on "start from scratch" wrote an
   empty graph over the only copy there was. */
test('resetting twice in a row does not take away the good copy', () => {
  const dir = newFolder();
  const org = resolve(dir, 'org.json');
  const backups = resolve(dir, 'backups');

  write(org, 23);
  backupGraph(org, backups); // first "start from scratch"
  saveGraph({ people: {} }, org);
  backupGraph(org, backups); // second, with the graph already empty
  saveGraph({ people: {} }, org);

  const copies = listBackups(backups);
  const largest = Math.max(...copies.map((c) => c.people));
  assert.equal(largest, 23);
  const good = copies.find((c) => c.people === 23);
  assert.equal(Object.keys(JSON.parse(readFileSync(good.path, 'utf8')).people).length, 23);
});

test('the number of copies does not grow without limit', () => {
  const dir = newFolder();
  const org = resolve(dir, 'org.json');
  const backups = resolve(dir, 'backups');

  for (let i = 1; i <= MAX_BACKUPS + 5; i += 1) {
    write(org, i);
    backupGraph(org, backups);
  }

  const copies = readdirSync(backups);
  assert.ok(copies.length <= MAX_BACKUPS + 1, `${copies.length} copies were left`);
});

/* Keeping only the N most recent would not be enough: N repetitions of the
   mistake push the good copy out of the window just like the single file did. */
test('the largest copy is never discarded by the rotation, however old it is', () => {
  const dir = newFolder();
  const org = resolve(dir, 'org.json');
  const backups = resolve(dir, 'backups');

  write(org, 58);
  backupGraph(org, backups);

  for (let i = 0; i < MAX_BACKUPS + 4; i += 1) {
    write(org, 0);
    backupGraph(org, backups);
  }

  const copies = listBackups(backups);
  assert.ok(
    copies.some((c) => c.people === 58),
    'the copy with 58 people was rotated out',
  );
});

test('there is nothing to copy when the graph does not exist yet', () => {
  const dir = newFolder();
  assert.equal(backupGraph(resolve(dir, 'does-not-exist.json'), resolve(dir, 'backups')), undefined);
});

/* A direct writeFileSync left the file half written if the process died in the
   middle; loadGraph, on seeing broken JSON, returns an EMPTY graph -- and the
   next crawl would write over it. The rename closes that pair. */
test('saving does not leave a partial file behind', () => {
  const dir = newFolder();
  const org = resolve(dir, 'org.json');

  saveGraph(graphWith(3), org);

  assert.ok(!existsSync(`${org}.partial`));
  assert.equal(Object.keys(loadGraph(org).people).length, 3);
});

test('saving creates the company folder when it does not exist yet', () => {
  const org = resolve(newFolder(), 'companies', 'new-one', 'org.json');
  saveGraph(graphWith(2), org);
  assert.equal(Object.keys(loadGraph(org).people).length, 2);
});

test('two copies at the same instant do not become one', () => {
  const dir = newFolder();
  const org = resolve(dir, 'org.json');
  const backups = resolve(dir, 'backups');

  write(org, 4);
  const a = backupGraph(org, backups);
  const b = backupGraph(org, backups);
  const c = backupGraph(org, backups);

  assert.equal(new Set([a, b, c]).size, 3);
});
