import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { readOpenCard } from '../core/pageCard.js';
import { armWorkspace, bootPopup, captureRequest } from '../popup.js';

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
  const request = captureRequest({ seed: ' helena.braga@contoso.com ', depth: 'unlimited', startFrom: 'top', full: false });
  assert.equal(request.seed, 'helena.braga@contoso.com');
  assert.equal(request.depth, 'unlimited');
  assert.equal(request.startFrom, 'top');
  assert.equal(request.full, false);
  assert.equal(captureRequest({ seed: 'ada@contoso.test' }).startFrom, '0');
});

test('the side panel opens in the click, before storage finishes writing', async () => {
  const order = [];
  let releaseSet;
  const setGate = new Promise((resolve) => { releaseSet = resolve; });
  const dom = new JSDOM(`<!doctype html><body>
    <p id="status"></p>
    <form id="capture-form">
      <input id="seed">
      <select id="depth"><option value="2" selected>2</option></select>
      <select id="startfrom"><option value="0">This person</option><option value="top">Top</option></select>
      <input id="full" type="checkbox" checked>
    </form>
    <button id="open-workspace" type="button"></button>
    <button id="download-xlsx" type="button"></button>
    <button id="download-html" type="button"></button>
  </body>`);
  const doc = dom.window.document;
  const chromeApi = {
    tabs: {
      query(query) {
        if (query && query.url) return Promise.resolve([]);
        return Promise.resolve([{ id: 4, active: true }]);
      },
      sendMessage: async () => ({ card: { open: false } }),
    },
    storage: {
      session: {
        set(payload) {
          order.push(['set', payload['pending-capture'].startFrom]);
          return setGate;
        },
      },
      local: { get: async () => ({}) },
    },
    sidePanel: {
      open(options) {
        order.push(['open', options]);
        return Promise.resolve();
      },
    },
    runtime: {
      sendMessage() {
        order.push('message');
        return Promise.resolve();
      },
    },
  };
  bootPopup(doc, chromeApi);
  await new Promise((resolve) => setTimeout(resolve, 30));
  doc.getElementById('seed').value = 'ada@contoso.test';
  doc.getElementById('startfrom').value = 'top';
  doc.getElementById('capture-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  assert.deepEqual(order[0], ['open', { tabId: 4 }]);
  assert.deepEqual(order[1], ['set', 'top']);
  releaseSet();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(order.includes('message'));
  assert.match(doc.getElementById('status').textContent, /workspace is opening/);
  await assert.rejects(() => armWorkspace({}), /side panel/);
  dom.window.close();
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
