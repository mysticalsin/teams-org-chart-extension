import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { buildZip, crc32, dosTimestamp } from '../src/zip.js';
import { listFiles, checkPaths, buildBundle, BUNDLE_FOLDER } from '../src/bundle.js';
import { ROOT } from '../src/paths.js';

const BASE = mkdtempSync(resolve(tmpdir(), 'crawler-bundle-'));
let n = 0;
const newFolder = () => {
  const dir = resolve(BASE, `case-${(n += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

function write(dir, rel, content = 'content') {
  const target = resolve(dir, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

/**
 * Reads the ZIP through the central directory, which is where every extractor
 * goes in.
 *
 * Written here, and not borrowed from src/, on purpose: a symmetric bug in the
 * writer and the reader would go unnoticed if both were the same code.
 */
function readZip(bytes) {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.notEqual(end, -1, 'ZIP with no end marker');
  const count = bytes.readUInt16LE(end + 10);
  let p = bytes.readUInt32LE(end + 16);

  const entries = [];
  for (let i = 0; i < count; i += 1) {
    assert.equal(bytes.readUInt32LE(p), 0x02014b50, 'central header out of place');
    const method = bytes.readUInt16LE(p + 10);
    const sum = bytes.readUInt32LE(p + 16);
    const compressed = bytes.readUInt32LE(p + 20);
    const raw = bytes.readUInt32LE(p + 24);
    const nameLength = bytes.readUInt16LE(p + 28);
    const mode = bytes.readUInt32LE(p + 38) >>> 16;
    const start = bytes.readUInt32LE(p + 42);
    const name = bytes.subarray(p + 46, p + 46 + nameLength).toString('utf8');

    const localName = bytes.readUInt16LE(start + 26);
    const localExtra = bytes.readUInt16LE(start + 28);
    const data = bytes.subarray(
      start + 30 + localName + localExtra,
      start + 30 + localName + localExtra + compressed,
    );
    const content = method === 8 ? inflateRawSync(data) : Buffer.from(data);

    assert.equal(content.length, raw, `wrong size in ${name}`);
    assert.equal(crc32(content), sum, `wrong crc in ${name}`);

    entries.push({ name, mode, content });
    p += 46 + nameLength + bytes.readUInt16LE(p + 30) + bytes.readUInt16LE(p + 32);
  }
  return entries;
}

test('the zip comes back byte for byte equal to what went in', () => {
  const large = Buffer.from('a'.repeat(10_000));
  const zip = buildZip([
    { name: 'p/one.txt', content: Buffer.from('hi'), mode: 0o644 },
    { name: 'p/large.txt', content: large, mode: 0o644 },
    // An accented name on purpose: it checks the UTF-8 flag.
    { name: 'p/accented-caõ.txt', content: Buffer.from('heart', 'utf8'), mode: 0o644 },
  ]);

  const read = readZip(zip);
  assert.equal(read.length, 3);
  assert.equal(read[0].content.toString(), 'hi');
  assert.deepEqual(read[1].content, large);
});

test('the executable arrives with execute permission, and the rest does not', () => {
  const zip = buildZip([
    { name: 'p/start.command', content: Buffer.from('#!/bin/bash\n'), mode: 0o755 },
    { name: 'p/README.md', content: Buffer.from('# hi\n'), mode: 0o644 },
  ]);

  const [executable, regular] = readZip(zip);
  // 0o100000 is the "this is a regular file". Without those bits the Mac's own
  // Finder extractor ignores the permission and hands everything back as
  // 0o644 -- that is how start.command arrived unable to run in the first version.
  assert.equal(executable.mode, 0o100755);
  assert.equal(regular.mode, 0o100644);
});

test('a clock before 1980 does not produce an invalid date', () => {
  // The ZIP format counts years from 1980 and has no way to represent anything
  // before that. A machine with a zeroed clock must not produce a bundle that
  // extractors refuse.
  const { date } = dosTimestamp(new Date('1971-01-02T03:04:05'));
  assert.equal(date >>> 9, 0, 'the year should have been brought to 1980');
});

test('only what is on the inclusion list goes into the bundle', () => {
  const dir = newFolder();
  write(dir, 'src/server.js');
  write(dir, 'package.json', '{}');
  write(dir, 'data/org.json', '{"people":{}}');
  write(dir, '.session/Default/Cookies', 'secret');
  write(dir, 'node_modules/playwright/index.js');
  write(dir, 'src/.DS_Store');

  const found = listFiles(dir).map((f) => f.relative);
  assert.deepEqual(found, ['package.json', 'src/server.js']);
});

test('the check blocks personal data and lets the fictional sample through', () => {
  const blocked = checkPaths([
    'data/companies/client/org.json',
    '.session/client/Default/Cookies',
    'data/companies/client/app.log',
    'src/server.js',
    'examples/sample-people.csv',
    'org-chart.csv',
  ]);

  assert.deepEqual(
    blocked.map((b) => b.path),
    [
      'data/companies/client/org.json',
      '.session/client/Default/Cookies',
      'data/companies/client/app.log',
      'org-chart.csv',
    ],
  );
});

test('bundling builds the bundle without taking a collection or a session along', () => {
  const dir = newFolder();
  write(dir, 'package.json', '{"version":"9.9.9"}');
  write(dir, 'src/server.js', 'server');
  write(dir, 'config/selectors.json', '{}');
  const launcher = write(dir, 'start.command', '#!/bin/bash\n');
  chmodSync(launcher, 0o755);
  write(dir, 'start.bat', '@echo off\n');
  write(dir, 'examples/sample-people.csv', 'name\nJohn Doe\n');
  // What must not travel under any circumstances:
  write(dir, 'data/companies/client/org.json', '{"people":{"1":{"name":"John Doe"}}}');
  write(dir, '.session/client/Default/Cookies', 'secret');

  const destination = resolve(dir, 'output.zip');
  const r = buildBundle({ root: dir, version: '9.9.9', destination });
  const entries = readZip(readFileSync(destination));
  const names = entries.map((e) => e.name);

  assert.equal(r.files, entries.length);
  assert.ok(names.includes(`${BUNDLE_FOLDER}/src/server.js`));
  assert.ok(names.includes(`${BUNDLE_FOLDER}/examples/sample-people.csv`));
  assert.equal(names.some((n) => n.includes('/data/')), false, 'the collections folder leaked');
  assert.equal(names.some((n) => n.includes('.session')), false, 'the Chrome profile leaked');
  assert.equal(
    entries.find((e) => e.name.endsWith('start.command')).mode,
    0o100755,
  );
});

test('bundling refuses a bundle without what makes the application run', () => {
  const dir = newFolder();
  write(dir, 'package.json', '{}');

  assert.throws(() => buildBundle({ root: dir, destination: resolve(dir, 'x.zip') }), /essential/i);
});

test('the check also blocks the new English names (company.json, org-chart.*)', () => {
  const blocked = checkPaths([
    'data/companies/client/company.json',
    'data/companies/client/org-chart.csv',
    'org-chart.html',
    'data/companies/client/app.log',
    'examples/sample-people.csv',
  ]).map((b) => b.path);

  assert.ok(blocked.includes('data/companies/client/company.json'));
  assert.ok(blocked.includes('data/companies/client/org-chart.csv'));
  assert.ok(blocked.includes('org-chart.html'));
  assert.ok(blocked.includes('data/companies/client/app.log'));
  assert.ok(!blocked.includes('examples/sample-people.csv'));
});

test('the ZIP uses the English folder and name', () => {
  const dir = newFolder();
  write(dir, 'package.json', '{}');
  write(dir, 'src/server.js', 'server');
  write(dir, 'config/selectors.json', '{}');
  write(dir, 'start.command', '#!/bin/bash\n');
  write(dir, 'start.bat', '@echo off\n');
  const r = buildBundle({ root: dir, version: '0.3.0' });
  assert.equal(BUNDLE_FOLDER, 'teams-org-chart');
  assert.equal(r.output, resolve(dir, 'dist', 'teams-org-chart-v0.3.0.zip'));
});

test('a symlink inside an included folder refuses the whole bundle', () => {
  const dir = newFolder();
  write(dir, 'package.json', '{}');
  write(dir, 'data/companies/x/org.json', '{}');
  mkdirSync(resolve(dir, 'src'), { recursive: true });
  symlinkSync(resolve(dir, 'data/companies/x'), resolve(dir, 'src/escape'));

  assert.throws(() => listFiles(dir), /symbolic link.*\n\s+src\/escape/i);
  assert.throws(() => buildBundle({ root: dir, destination: resolve(dir, 'x.zip') }), /symbolic link/i);
});

test('a symlinked file is refused too', () => {
  const dir = newFolder();
  write(dir, 'data/secret.txt', 'x');
  mkdirSync(resolve(dir, 'config'), { recursive: true });
  symlinkSync(resolve(dir, 'data/secret.txt'), resolve(dir, 'config/selectors.json'));

  assert.throws(() => listFiles(dir), /symbolic link/i);
});

test('each client-specific name is refused by checkPaths', () => {
  const names = [
    'src/org-2026-10-01.json',
    'config/backups/x.txt',
    'test/discovery/org-tab.json',
    'examples/diagnostics/search-1.json',
    'src/logo.png',
    'src/diagnostic-report.txt',
    'src/diagnostico.txt',
    'src/responses.json',
    'src/aplicacao.log',
    'src/aplicacao-2026.log',
  ];
  const blocked = checkPaths(names).map((b) => b.path);
  assert.deepEqual(blocked, names);
});

test("the project's own file list passes the checks (no zip built)", () => {
  const files = listFiles(ROOT).map((f) => f.relative);
  assert.ok(files.includes('package.json'));
  assert.deepEqual(checkPaths(files), []);
});

test('the rules are case-insensitive', () => {
  const names = ['test/Data/a', 'src/Org.json', 'src/LOGO.PNG', 'src/Company.json', 'src/App.LOG', 'src/.SESSION/x', 'src/Backups/x'];
  assert.deepEqual(checkPaths(names).map((b) => b.path), names);
});
