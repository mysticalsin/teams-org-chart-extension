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

export function bootPopup(doc = document, chromeApi = globalThis.chrome) {
  const form = doc.getElementById('capture-form');
  if (!form || bootPopup.started) return;
  bootPopup.started = true;

  showCard(doc, chromeApi).catch((error) => say(doc, error?.message || 'Could not read the Teams tab.'));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const request = captureRequest({
      seed: doc.getElementById('seed').value,
      depth: doc.getElementById('depth').value,
      full: doc.getElementById('full').checked,
    });
    if (request.error) {
      say(doc, request.error);
      return;
    }
    await chromeApi.storage.session.set({ 'pending-capture': request });
    const [here] = await chromeApi.tabs.query({ active: true, currentWindow: true });
    if (here?.id !== undefined) await chromeApi.sidePanel.open({ tabId: here.id });
    chromeApi.runtime.sendMessage({ type: 'toc-pending-capture', capture: request }).catch(() => {});
    say(doc, 'The workspace is opening and the capture is starting. Leave the Teams tab open.');
  });

  doc.getElementById('open-workspace').addEventListener('click', async () => {
    const [here] = await chromeApi.tabs.query({ active: true, currentWindow: true });
    if (here?.id !== undefined) await chromeApi.sidePanel.open({ tabId: here.id });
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
  });
}

if (typeof document !== 'undefined' && document.getElementById('capture-form')) bootPopup();
