import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { readOpenCard } from '../core/pageCard.js';
import { captureRequest } from '../popup.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));

test('the package is a Manifest V3 extension with a popup and a Teams content script', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.action.default_popup, 'popup.html');
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.side_panel.default_path, 'app.html');
  const script = manifest.content_scripts[0];
  assert.deepEqual(script.js, ['content.js']);
  assert.ok(script.matches.includes('https://teams.microsoft.com/*'));
  assert.ok(script.matches.includes('https://teams.cloud.microsoft/*'));
  assert.ok(!manifest.permissions.includes('tabs'));
  for (const file of ['popup.html', 'popup.js', 'content.js', 'core/pageCard.js']) {
    assert.ok(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').length > 0, file);
  }
});

test('capture starts from an e-mail and refuses a bare name', () => {
  assert.match(captureRequest({ seed: 'Helena' }).error, /e-mail/);
  const request = captureRequest({ seed: ' helena.braga@contoso.com ', depth: 'unlimited', full: false });
  assert.equal(request.seed, 'helena.braga@contoso.com');
  assert.equal(request.depth, 'unlimited');
  assert.equal(request.full, false);
  assert.equal(request.startFrom, '0');
});

test('the content-script reader reports the open card and leaves a closed page empty', () => {
  const empty = new JSDOM('<body></body>');
  assert.deepEqual(readOpenCard(empty.window.document), { open: false });

  const dom = new JSDOM(`<!doctype html><body>
    <dialog open>
      <h1>Helena Braga</h1>
      <div role="tablist">
        <button role="tab" aria-selected="true">Overview</button>
        <button role="tab">Organization</button>
      </div>
      <div class="row"><span>Email</span><a href="mailto:helena.braga@contoso.com">helena.braga@contoso.com</a></div>
      <div class="row"><span>Mobile</span><span>+55 11 5550-0101</span></div>
      <div class="row"><span>Company</span><span>Contoso</span></div>
      <section aria-label="Direct reports">
        <span role="img" aria-label="Nunes, Rafael"></span>
        <span role="img" aria-label="Duarte, Camila"></span>
      </section>
    </dialog>
  </body>`);
  const card = readOpenCard(dom.window.document);
  assert.equal(card.open, true);
  assert.equal(card.name, 'Helena Braga');
  assert.deepEqual(card.emails, ['helena.braga@contoso.com']);
  assert.deepEqual(card.phones, ['+55 11 5550-0101']);
  assert.equal(card.org, true);
  assert.deepEqual(card.reports, ['Nunes, Rafael', 'Duarte, Camila']);
  assert.equal(card.fields.find((field) => field.label === 'Company').value, 'Contoso');
});
