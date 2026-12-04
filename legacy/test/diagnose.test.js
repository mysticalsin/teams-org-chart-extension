import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestSelectors, redactSnapshot, redactSuggestions } from '../src/diagnose.js';

const snapshot = {
  url: 'https://teams.microsoft.com/v2/',
  title: 'Microsoft Teams',
  inputs: [
    { tag: 'input', type: 'text', placeholder: 'Pesquisar (Ctrl+E)', tid: 'search-box-input' },
    { tag: 'input', type: 'text', placeholder: 'Digite uma mensagem' },
  ],
  tabs: [
    { text: 'Chat', tid: 'pcChatTab' },
    { text: 'Organização', tid: 'pcOrgTab', selected: false },
    { text: 'Arquivos', tid: 'pcFilesTab' },
  ],
  tids: [
    { tid: 'app-bar', tag: 'div' },
    { tid: 'personCardHeaderV2', tag: 'div', text: 'Helena Braga' },
    { tid: 'message-list', tag: 'div' },
  ],
  buttons: [],
};

test('recognizes the search box by its placeholder', () => {
  const { searchBoxTriggers } = suggestSelectors(snapshot);
  assert.deepEqual(searchBoxTriggers, ['[data-tid="search-box-input"]']);
});

test('recognizes the Organização tab even with the accent', () => {
  const { orgTabTriggers } = suggestSelectors(snapshot);
  assert.deepEqual(orgTabTriggers, ['[data-tid="pcOrgTab"]']);
});

test('recognizes the profile card header and ignores the rest', () => {
  const { profileCardTriggers } = suggestSelectors(snapshot);
  assert.deepEqual(profileCardTriggers, ['[data-tid="personCardHeaderV2"]']);
});

test('falls back to :has-text when the tab has no data-tid', () => {
  const noTid = { ...snapshot, tabs: [{ text: 'Organization' }] };
  assert.deepEqual(suggestSelectors(noTid).orgTabTriggers, ['[role="tab"]:has-text("Organization")']);
});

test('uses the placeholder when the field has no data-tid', () => {
  const noTid = { ...snapshot, inputs: [{ tag: 'input', placeholder: 'Search' }] };
  assert.deepEqual(suggestSelectors(noTid).searchBoxTriggers, ['input[placeholder="Search"]']);
});

test('a screen with nothing recognizable returns empty lists, does not break', () => {
  const empty = { url: '', title: '', inputs: [], tabs: [], tids: [], buttons: [] };
  const result = suggestSelectors(empty);
  assert.deepEqual(result.searchBoxTriggers, []);
  assert.deepEqual(result.orgTabTriggers, []);
  assert.deepEqual(result.profileCardTriggers, []);
});

test('a missing snapshot does not break', () => {
  assert.deepEqual(suggestSelectors(undefined).orgTabTriggers, []);
  assert.deepEqual(suggestSelectors({ error: 'failed' }).searchBoxTriggers, []);
});

test('the snapshot written to disk has no visible text or aria-label, but keeps structure', () => {
  const raw = {
    ...snapshot,
    tids: [{ tid: 'personCardHeaderV2', tag: 'div', role: 'heading', label: 'Chat com Helena Braga', text: 'Helena Braga' }],
    tabs: [{ text: 'Organização', tid: 'pcOrgTab', label: 'Organização de Helena', selected: true }],
    buttons: [{ text: 'Helena Braga', tid: 'b1', label: 'Ligar para Helena' }],
  };
  const out = JSON.stringify(redactSnapshot(raw));
  assert.ok(!/Helena|Braga|Organização/.test(out));
  assert.ok(out.includes('personCardHeaderV2') && out.includes('pcOrgTab') && out.includes('"role":"heading"'));
  assert.ok(out.includes('«text»') && out.includes('«name»'));
  // the in-memory snapshot is untouched, so suggestions still see the text
  assert.equal(raw.tids[0].text, 'Helena Braga');
  assert.deepEqual(suggestSelectors(raw).orgTabTriggers, ['[data-tid="pcOrgTab"]']);
});

test('label- and text-based selectors are redacted in the file', () => {
  const out = redactSuggestions({
    a: ['[aria-label="Pesquisar Helena"]', '[role="tab"]:has-text("Helena")', '[data-tid="x"]'],
  });
  assert.deepEqual(out.a, [
    '[aria-label="«name»"]',
    '[role="tab"]:has-text("«text»")',
    '[data-tid="x"]',
  ]);
});

test('the url loses its query/fragment and the title is not kept on disk', () => {
  const raw = {
    ...snapshot,
    url: 'https://teams.microsoft.com/v2/_#/l/chat/0/0?users=a@b.c',
    title: 'Chat | Helena Braga',
  };
  const out = JSON.stringify(redactSnapshot(raw));
  assert.ok(!/a@b\.c|users=|Helena|Braga/.test(out));
  assert.ok(out.includes('https://teams.microsoft.com/v2/_'));
});
