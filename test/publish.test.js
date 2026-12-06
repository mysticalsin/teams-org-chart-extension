import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

function pngInfo(path) {
  const buf = readFileSync(join(ROOT, path));
  assert.equal(buf.toString('ascii', 1, 4), 'PNG', path);
  assert.equal(buf.toString('ascii', 12, 16), 'IHDR', path);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), colorType: buf[25] };
}

function jpegSize(path) {
  const buf = readFileSync(join(ROOT, path));
  assert.equal(buf[0], 0xff);
  assert.equal(buf[1], 0xd8);
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0xd9) {
      i += 2;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc2) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  assert.fail(`${path} has no JPEG size marker`);
}

test('the Pages home is a clickable organigram', () => {
  const home = read('docs/index.html');
  const app = read('docs/app.html');
  assert.match(home, /src="app\.html"/);
  assert.match(home, /Open full screen/);
  assert.match(app, /<title>Contoso organigram<\/title>/);
  assert.match(app, /id="org-data"/);
  assert.match(app, /data-view="map"/);
  assert.equal(app, read('samples/contoso-organigram.html'));
});

test('the privacy page says the same thing as PRIVACY.md', () => {
  const md = read('PRIVACY.md');
  const html = read('docs/privacy.html');
  const lines = [
    'Last updated: 2026-12-06',
    'What it reads',
    'Where it goes',
    'The extension does not send this data anywhere.',
    'Removing the extension erases everything it stored.',
    'Questions about this policy go to the publisher named on the Chrome Web Store or Edge Add-ons install page.',
  ];
  for (const line of lines) {
    assert.ok(md.includes(line), `PRIVACY.md missing: ${line}`);
    assert.ok(html.includes(line), `docs/privacy.html missing: ${line}`);
  }
});

test('the listing is public and the short description matches the manifest', () => {
  const manifest = JSON.parse(read('extension/manifest.json'));
  assert.ok(manifest.description.length <= 132, manifest.description.length);
  assert.equal(manifest.description.length, 113);
  const listing = read('STORE-LISTING.md');
  const install = read('INSTALL.md');
  const publish = read('PUBLISH.md');
  assert.ok(listing.includes(manifest.description));
  assert.match(listing, /Do not set it to Unlisted/);
  assert.match(install, /set visibility to \*\*Public\*\*/);
  assert.match(publish, /Visibility: \*\*Public\*\*/);
  assert.match(publish, /mysticalsin\.github\.io\/teams-org-chart-extension\/privacy\.html/);
  const long = listing.split('## Long description')[1].split('## Visibility')[0];
  assert.ok(long.trim().length >= 250, `Edge wants at least 250 characters, got ${long.trim().length}`);
});

test('store images are the sizes Chrome and Edge ask to upload', () => {
  const png = (path, width, height, colorType) => {
    const info = pngInfo(path);
    assert.deepEqual({ width: info.width, height: info.height }, { width, height }, path);
    assert.equal(info.colorType, colorType, path);
  };
  const jpeg = (path, width, height) => {
    assert.deepEqual(jpegSize(path), { width, height }, path);
  };
  jpeg('store/screenshot-popup-1280x800.jpg', 1280, 800);
  jpeg('store/screenshot-organigram-1280x800.jpg', 1280, 800);
  jpeg('store/screenshot-graph-1280x800.jpg', 1280, 800);
  jpeg('store/screenshot-capture-1280x800.jpg', 1280, 800);
  png('store/promo-small-440x280.png', 440, 280, 2);
  png('store/promo-marquee-1400x560.png', 1400, 560, 2);
  png('store/icon-128.png', 128, 128, 6);
  png('store/logo-300.png', 300, 300, 6);
});
