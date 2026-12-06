/**
 * Toolbar popup. Starts a capture and downloads the files already stored in
 * this browser. The crawl runs in the side panel, which stays open; this
 * popup closes when it loses focus and cannot host a long crawl.
 */
import { createStore } from './core/store.js';
import { toCheatSheet } from './core/cheatsheet.js';
import { toWorkbookBytes } from './core/xlsx.js';

const TEAMS_URLS = ['https://teams.microsoft.com/*', 'https://teams.cloud.microsoft/*'];

/** The capture the side panel should start. An address is required. */
export function captureRequest({ seed, depth = '2', startFrom = '0', full = true } = {}) {
  const email = String(seed || '').trim();
  if (!email.includes('@')) {
    return { error: 'Type the e-mail of the person whose card is open.' };
  }
  return {
    seed: email,
    depth: String(depth || '2'),
    startFrom: String(startFrom || '0'),
    full: full !== false,
  };
}

function say(doc, text) {
  const node = doc.getElementById('status');
  if (node) node.textContent = text;
}

/**
 * Opens the side panel in the same turn as the click. Chrome forgets the user
 * gesture after the first await, and sidePanel.open is then rejected.
 * @param {{ sidePanel?: { open?: Function } }} chromeApi
 * @param {number | undefined} tabId
 */
export function armWorkspace(chromeApi, tabId) {
  const open = chromeApi?.sidePanel?.open;
  if (typeof open !== 'function') {
    return Promise.reject(new Error('This browser cannot open the side panel.'));
  }
  const options = tabId === undefined || tabId === null ? {} : { tabId };
  return Promise.resolve(open.call(chromeApi.sidePanel, options));
}

function download(doc, filename, blob) {
  const url = URL.createObjectURL(blob);
  const link = doc.createElement('a');
  link.href = url;
  link.download = filename;
  doc.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

async function teamsTab(chromeApi) {
  const tabs = await chromeApi.tabs.query({ url: TEAMS_URLS });
  const active = tabs.find((tab) => tab.active) || tabs[0];
  return active;
}

async function showCard(doc, chromeApi) {
  const tab = await teamsTab(chromeApi);
  if (!tab) {
    say(doc, 'Open Teams on the web and a profile card, then click the icon again.');
    return;
  }
  let card;
  try {
    const reply = await chromeApi.tabs.sendMessage(tab.id, { type: 'toc-read-card' });
    card = reply?.card;
  } catch {
    card = undefined;
  }
  const seed = doc.getElementById('seed');
  if (!card?.open) {
    say(doc, 'Teams is open. Open a profile card, or type an e-mail below.');
    return;
  }
  const email = card.emails?.[0];
  if (email && seed && !seed.value) seed.value = email;
  const bits = [card.name, email, card.reports?.length ? `${card.reports.length} reports on screen` : ''].filter(Boolean);
  say(doc, bits.join(' · ') || 'A profile card is open.');
}

async function storedGraph(chromeApi) {
  const store = createStore({ area: chromeApi.storage.local });
  const slug = await store.activeCompany();
  if (!slug) return { error: 'No company yet. Open the workspace and add one.' };
  const graph = await store.loadGraph(slug);
  if (!Object.keys(graph.people ?? {}).length) return { error: 'Nothing captured yet.' };
  const companies = await store.listCompanies();
  const name = companies.find((item) => item.slug === slug)?.name || 'Organigram';
  return { slug, graph, name };
}

const hostTabs = new WeakMap();

function watchHost(doc, chromeApi) {
  const query = chromeApi.tabs?.query;
  if (typeof query !== 'function') return;
  Promise.resolve(query.call(chromeApi.tabs, { active: true, currentWindow: true }))
    .then((tabs) => {
      const id = tabs?.[0]?.id;
      if (id !== undefined) hostTabs.set(doc, id);
    })
    .catch(() => {});
}

export function bootPopup(doc = document, chromeApi = globalThis.chrome) {
  const form = doc.getElementById('capture-form');
  if (!form || bootPopup.booted?.has(doc)) return;
  if (!bootPopup.booted) bootPopup.booted = new WeakSet();
  bootPopup.booted.add(doc);
  watchHost(doc, chromeApi);

  showCard(doc, chromeApi)
    .catch((error) => say(doc, error?.message || 'Could not read the Teams tab.'))
    .then(() => noteCompany(doc, chromeApi));

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const request = captureRequest({
      seed: doc.getElementById('seed').value,
      depth: doc.getElementById('depth').value,
      startFrom: doc.getElementById('startfrom')?.value,
      full: doc.getElementById('full').checked,
    });
    if (request.error) {
      say(doc, request.error);
      return;
    }
    // Both calls start in this turn. Awaiting the tab query first makes Chrome
    // reject sidePanel.open because the click gesture has already ended.
    const opened = armWorkspace(chromeApi, hostTabs.get(doc));
    const saved = chromeApi.storage.session.set({ 'pending-capture': request });
    Promise.all([opened, saved])
      .then(() => chromeApi.runtime.sendMessage({ type: 'toc-pending-capture', capture: request }).catch(() => {}))
      .then(() => say(doc, 'The workspace is opening and the capture is starting. Leave the Teams tab open.'))
      .catch((error) => say(doc, error?.message || 'Could not open the workspace.'));
  });

  doc.getElementById('open-workspace').addEventListener('click', () => {
    armWorkspace(chromeApi, hostTabs.get(doc)).catch((error) => {
      say(doc, error?.message || 'Could not open the workspace.');
    });
  });

  doc.getElementById('download-xlsx').addEventListener('click', async () => {
    const stored = await storedGraph(chromeApi);
    if (stored.error) {
      say(doc, stored.error);
      return;
    }
    download(
      doc,
      `organigram-${stored.slug}.xlsx`,
      new Blob([toWorkbookBytes(stored.graph)], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
    );
    const count = Object.keys(stored.graph.people).length;
    say(doc, `Excel downloaded for ${count} ${count === 1 ? 'person' : 'people'}.`);
  });

  doc.getElementById('download-html').addEventListener('click', async () => {
    const stored = await storedGraph(chromeApi);
    if (stored.error) {
      say(doc, stored.error);
      return;
    }
    download(
      doc,
      `organigram-${stored.slug}.html`,
      new Blob([toCheatSheet(stored.graph, { title: stored.name })], { type: 'text/html;charset=utf-8' }),
    );
    const count = Object.keys(stored.graph.people).length;
    say(doc, `Organigram downloaded for ${count} ${count === 1 ? 'person' : 'people'}.`);
  });
}

async function noteCompany(doc, chromeApi) {
  const area = chromeApi.storage?.local;
  if (!area || typeof area.get !== 'function') return;
  try {
    const store = createStore({ area, onError: () => {} });
    const companies = await store.listCompanies();
    if (companies.length) return;
    const node = doc.getElementById('status');
    if (!node || node.textContent.includes('Create a company')) return;
    const extra = 'Create a company in the workspace before the first capture.';
    node.textContent = node.textContent ? `${node.textContent} ${extra}` : extra;
  } catch {
    // Storage can be missing in a page that only renders the popup markup.
  }
}

if (typeof document !== 'undefined' && document.getElementById('capture-form')) bootPopup();
