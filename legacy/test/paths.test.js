import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

/* paths.js reads the environment at import time, so every case is a new
   process. None of them writes anything: importing paths.js only computes. */
const PATHS = pathToFileURL(fileURLToPath(new URL('../src/paths.js', import.meta.url))).href;
const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

function load(env) {
  const script = `const p = await import(${JSON.stringify(PATHS)}); console.log(JSON.stringify({ data: p.DATA_DIR, session: p.SESSION_DIR }));`;
  const clean = { ...process.env };
  delete clean.CRAWLER_DATA_DIR;
  delete clean.CRAWLER_SESSION_DIR;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...clean, ...env },
    encoding: 'utf8',
  });
  return { status: r.status, stderr: r.stderr, ...(r.status === 0 ? JSON.parse(r.stdout) : {}) };
}

test('an empty CRAWLER_DATA_DIR / CRAWLER_SESSION_DIR counts as unset, not as the cwd', () => {
  const r = load({ CRAWLER_DATA_DIR: '', CRAWLER_SESSION_DIR: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.data, resolve(ROOT, 'data'));
  assert.equal(r.session, resolve(ROOT, '.session'));
});

test('a relative root is refused with the absolute path it would have meant', () => {
  for (const name of ['CRAWLER_DATA_DIR', 'CRAWLER_SESSION_DIR']) {
    const r = load({ [name]: 'data' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, new RegExp(`${name} must be an absolute path`));
  }
});

test('the disk root, the home folder and the project are refused as roots', () => {
  const home = mkdtempSync(resolve(tmpdir(), 'crawler-paths-home-'));
  const elsewhere = mkdtempSync(resolve(tmpdir(), 'crawler-paths-ok-'));
  for (const [dir, why] of [['/', /root of the disk/], [home, /home folder/], [resolve(home, '..'), /home folder/], [ROOT, /project folder/], [resolve(ROOT, '..'), /project folder/]]) {
    const r = load({ HOME: home, CRAWLER_DATA_DIR: dir, CRAWLER_SESSION_DIR: resolve(elsewhere, 's') });
    assert.notEqual(r.status, 0, dir);
    assert.match(r.stderr, why, dir);
    const s = load({ HOME: home, CRAWLER_DATA_DIR: resolve(elsewhere, 'd'), CRAWLER_SESSION_DIR: dir });
    assert.notEqual(s.status, 0, dir);
  }
});

test('the two roots may not overlap', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-paths-overlap-'));
  for (const [data, session] of [[base, base], [base, resolve(base, 's')], [resolve(base, 'd'), base]]) {
    const r = load({ CRAWLER_DATA_DIR: data, CRAWLER_SESSION_DIR: session });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /separate folders/);
  }
});

test('absolute, separate roots outside home and project are accepted', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-paths-fine-'));
  const r = load({ CRAWLER_DATA_DIR: resolve(base, 'd'), CRAWLER_SESSION_DIR: resolve(base, 's') });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.data, resolve(base, 'd'));
});

/* APFS and NTFS ignore case: "/tmp/FAKEHOME" IS "/tmp/fakehome" there, and a
   case-sensitive comparison would wave it through. Skipped on a disk that
   tells the two apart, where they really are different folders. */
const probe = mkdtempSync(resolve(tmpdir(), 'crawler-paths-case-'));
const caseInsensitive = existsSync(probe.toUpperCase()) && existsSync(resolve(probe.toUpperCase()));

test('the home folder in another case is still the home folder', { skip: !caseInsensitive && 'case-sensitive disk' }, () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-paths-casehome-'));
  const home = resolve(base, 'fakehome');
  mkdirSync(home);
  for (const dir of [resolve(base, 'FAKEHOME'), resolve(base, 'FakeHome', 'missing', '..', '..')]) {
    const r = load({ HOME: home, CRAWLER_DATA_DIR: dir, CRAWLER_SESSION_DIR: resolve(base, 's') });
    assert.notEqual(r.status, 0, dir);
    assert.match(r.stderr, /home folder/, dir);
  }
});

test('the project folder in upper case is refused as a root', { skip: !caseInsensitive && 'case-sensitive disk' }, () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-paths-caseroot-'));
  const r = load({ CRAWLER_DATA_DIR: resolve(base, 'd'), CRAWLER_SESSION_DIR: ROOT.toUpperCase() });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /project folder/);
});

test('canonical spells a path as the disk does, also below a part that does not exist', { skip: !caseInsensitive && 'case-sensitive disk' }, async () => {
  const { canonical } = await import('../src/paths.js');
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-paths-canon-'));
  mkdirSync(resolve(base, 'Real'));
  assert.equal(canonical(resolve(base.toUpperCase(), 'REAL')), resolve(canonical(base), 'Real'));
  assert.equal(canonical(resolve(base, 'REAL', 'not', 'yet')), resolve(canonical(base), 'Real', 'not', 'yet'));
});
