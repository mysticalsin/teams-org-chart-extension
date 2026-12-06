import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPackage, EXTENSION_DIR } from '../scripts/package.js';
import { readZip } from '../scripts/zip.js';

const temp = () => mkdtempSync(join(tmpdir(), 'pkg-test-'));
const copyExtension = () => {
  const dir = temp();
  cpSync(EXTENSION_DIR, join(dir, 'extension'), { recursive: true });
  return join(dir, 'extension');
};

test('zip has manifest.json at the root and reads back intact', () => {
  const out = temp();
  try {
    const r = buildPackage({ outDir: out });
    const entries = readZip(readFileSync(r.zipPath));
    const names = entries.map((e) => e.name);
    assert.ok(names.includes('manifest.json'), 'manifest.json at zip root');
    assert.ok(names.every((n) => !n.startsWith('extension/')), 'no wrapping folder');
    const manifest = JSON.parse(entries.find((e) => e.name === 'manifest.json').content);
    assert.equal(r.zipPath.endsWith(`teams-org-chart-extension-v${manifest.version}.zip`), true);
    for (const icon of Object.values(manifest.icons)) assert.ok(names.includes(icon), `icon ${icon}`);
    assert.ok(names.includes(manifest.background.service_worker));
    assert.ok(names.includes(manifest.side_panel.default_path));
    // the unzipped folder matches the zip
    for (const e of entries) assert.deepEqual(readFileSync(join(r.folder, e.name)), e.content, e.name);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('inclusion list is respected: no test/ or tools/, nothing unlisted', () => {
  const src = copyExtension();
  const out = temp();
  try {
    writeFileSync(join(src, 'stray-notes.txt'), 'not on the list');
    writeFileSync(join(src, 'core', 'notes.md'), 'not on the list');
    const r = buildPackage({ srcDir: src, outDir: out });
    const names = r.files.map((f) => f.name);
    assert.ok(names.length > 10);
    assert.ok(names.every((n) => !/^(test|tools)\//.test(n)));
    assert.ok(!names.includes('stray-notes.txt'));
    assert.ok(!names.includes('core/notes.md'));
    assert.ok(names.includes('config/selectors.json'));
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test('personal-data guard refuses a planted org.json (and csv, log, data/)', () => {
  for (const planted of ['org.json', 'core/export.csv', 'run.log', 'data/x.txt']) {
    const src = copyExtension();
    const out = temp();
    try {
      if (planted.startsWith('data/')) mkdirSync(join(src, 'data'));
      writeFileSync(join(src, planted), 'x');
      assert.throws(() => buildPackage({ srcDir: src, outDir: out }), /cannot go in the package/, planted);
      assert.equal(existsSync(join(out, 'teams-org-chart-extension-v0.4.0.zip')), false);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  }
});

test('symlinks are refused', () => {
  const src = copyExtension();
  const out = temp();
  try {
    symlinkSync('/etc/hosts', join(src, 'core', 'link.js'));
    assert.throws(() => buildPackage({ srcDir: src, outDir: out }), /Symbolic links/);
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test('a referenced file missing from the package fails loudly', () => {
  const src = copyExtension();
  const out = temp();
  try {
    writeFileSync(join(src, 'router.js'), readFileSync(join(src, 'router.js'), 'utf8') + "\nimport('./extra/unlisted.js');\n");
    assert.throws(() => buildPackage({ srcDir: src, outDir: out }), /router\.js references \.\/extra\/unlisted\.js/);
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test('an icon whose pixels do not match the manifest size fails', () => {
  const src = copyExtension();
  const out = temp();
  try {
    writeFileSync(join(src, 'icons', 'icon-128.png'), readFileSync(join(src, 'icons', 'icon-16.png')));
    assert.throws(() => buildPackage({ srcDir: src, outDir: out }), /icon icons\/icon-128\.png is 16x16, manifest declares 128x128/);
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test('manifest rules: long description, bad version, inline script', () => {
  const cases = [
    ['description', (m) => { m.description = 'x'.repeat(133); }, /133 chars/],
    ['version', (m) => { m.version = 'abc'; }, /not semver-like/],
  ];
  for (const [label, change, expected] of cases) {
    const src = copyExtension();
    const out = temp();
    try {
      const path = join(src, 'manifest.json');
      const m = JSON.parse(readFileSync(path, 'utf8'));
      change(m);
      writeFileSync(path, JSON.stringify(m));
      assert.throws(() => buildPackage({ srcDir: src, outDir: out }), expected, label);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  }
  const src = copyExtension();
  const out = temp();
  try {
    const path = join(src, 'app.html');
    writeFileSync(path, readFileSync(path, 'utf8').replace('</body>', '<script>alert(1)</script></body>'));
    assert.throws(() => buildPackage({ srcDir: src, outDir: out }), /inline <script>/);
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});
