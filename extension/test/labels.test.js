import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { readOrgPanel, readPersonDetails, visiblePanel, mapFields, classifyLines } from '../core/scrape.js';
import { makeLabels, resolveLabels, validateOverride, LEGACY_LABELS, LABEL_KEYS, LIMITS } from '../core/labels.js';
import { contentTab, labelDiagnostics, redactLabel } from '../core/crawlDom.js';
import { createRouter } from '../router.js';
import { createStore } from '../core/store.js';
import { makeChrome } from './fakes.js';

const CONFIG = JSON.parse(readFileSync(new URL('../config/selectors.json', import.meta.url), 'utf8'));
const OPTS = { timeout: 10_000 };

/* --- a jsdom page the in-page functions can run against ---------------------- */

const GLOBALS = ['document', 'window', 'Node', 'NodeFilter', 'getComputedStyle'];
const saved = {};
let dom;

function install(html) {
  dom = new JSDOM(`<!doctype html><body>${html}</body>`);
  const w = dom.window;
  w.Element.prototype.getBoundingClientRect = function () {
    return this.closest('[data-hidden]') ? { width: 0, height: 0 } : { width: 100, height: 20 };
  };
  for (const k of GLOBALS) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    const value = k === 'getComputedStyle' ? w.getComputedStyle.bind(w) : w[k];
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  }
}

afterEach(() => {
  for (const k of GLOBALS) {
    if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
    else delete globalThis[k];
    delete saved[k];
  }
  dom?.window.close();
  dom = undefined;
});

/** What chrome.scripting does to an argument: JSON in, JSON out. */
const wire = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

const person = (name, title, viewLabel, extra = '') =>
  `<li><span role="img" aria-label="${name}">XX</span><span>${title}</span>${extra}` +
  `<button aria-label="${viewLabel} ${name}"></button></li>`;

function panel({ managers, focus, reports, peers, view, presence, more }) {
  return (
    `<section aria-label="${managers}"><ul>${person('Dupont, Claire', 'Directrice', view)}</ul></section>` +
    `<section aria-label="${focus}"><span role="img" aria-label="Martin, Luc">LM</span><span>Chef de projet</span></section>` +
    `<section aria-label="${reports}"><ul>` +
    person('Bernard, Anne', 'Analyste', view, `<span>${presence}</span>`) +
    person('Petit, Marc', 'Developpeur', view, '<span>Item 3 de 9</span>') +
    '</ul></section>' +
    `<section aria-label="${peers}"><ul>${person('Roux, Eva', 'Design', view)}</ul>` +
    `<button aria-label="${more} Martin, Luc">+</button></section>`
  );
}

const FR = {
  managers: 'Responsables', focus: 'Personne en focus', reports: 'Subordonnés directs', peers: 'Travaille avec',
  view: 'Afficher le profil de', presence: 'Disponible', more: 'Afficher plus de personnes travaillant avec',
};
const ES = {
  managers: 'Jefes', focus: 'Persona en foco', reports: 'Informes directos', peers: 'Trabaja con',
  view: 'Ver perfil de', presence: 'Disponible', more: 'Mostrar más personas que trabajan con',
};
const PT = {
  managers: 'Gerentes', focus: 'Pessoa em foco', reports: 'Relatórios diretos', peers: 'Trabalha com',
  view: 'Exibir perfil de', presence: 'Disponível', more: 'Mostrar mais pessoas trabalhando com',
};
const EN = {
  managers: 'Managers', focus: 'Person in focus', reports: 'Direct reports', peers: 'Works with',
  view: 'View profile of', presence: 'Available', more: 'Show more people working with',
};

const names = (list) => list.map((p) => p.name);

/* --- the configuration ------------------------------------------------------- */

test('every label key has a list in selectors.json, valid, and nothing of the PT/EN words was lost', OPTS, () => {
  assert.ok(CONFIG.labels && CONFIG._labelsNote, 'labels and _labelsNote exist');
  assert.match(CONFIG._labelsNote, /unverified/i);
  assert.deepEqual(validateOverride({ labels: CONFIG.labels }, CONFIG).warnings, []);
  for (const key of LABEL_KEYS) {
    assert.ok(Array.isArray(CONFIG.labels[key]) && CONFIG.labels[key].length, `${key} is configured`);
    // orgTab and counter fold the old pattern into a wider one, so those two are checked by behavior.
    const folded = { orgTab: 'organiza', counter: 'Item 17 de 25', irrelevantMore: 'Show more apps' };
    for (const source of LEGACY_LABELS[key]) {
      const kept = CONFIG.labels[key].includes(source) || (key in folded && new RegExp(CONFIG.labels[key].join('|'), 'i').test(folded[key]));
      assert.ok(kept, `${key} keeps "${source}"`);
    }
  }
  for (const key of Object.keys(CONFIG.labels)) assert.ok(LABEL_KEYS.includes(key), `${key} is a known key`);
});

test('the sources in LEGACY_LABELS rebuild exactly the patterns the code used to hardcode', OPTS, () => {
  const joined = (key) => new RegExp(LEGACY_LABELS[key].join('|'), 'i');
  for (const [key, old] of Object.entries({
    orgTab: /organiza/i,
    backButton: /voltar ao perfil anterior|back to previous profile/i,
    sectionManagers: /gerente|manager|chefe/i,
    sectionFocus: /foco|focus/i,
    sectionDirectReports: /relat[oó]rios diretos|direct report|subordinad/i,
    sectionPeers: /trabalha com|works with|colega/i,
    irrelevantMore: /aplicativo|app|arquivo|file|mensagem|message|canal|channel|trabalha(ndo|m) com|working with/i,
    // \bfiles?\b instead of the old bare "file": that matched the PROFILE tab, which was then skipped as a chat tab.
    chatTabs: /chat|arquivo|\bfiles?\b|compartilhad|shared|recap|enredo|storyline|adicionar|nota|note|atividade|activity|tarefa|task|reuni[aão]|meeting|m[ií]dia|media|imagen|image/i,
    detailLabels: /telefone|phone|celular|ramal|e-?mail|correio|departamento|department|divis[aã]o|[aá]rea|cargo|t[ií]tulo|title|fun[cç][aã]o|escrit[oó]rio|office|local|endere[cç]o|alias|gerente|manager|empresa|company|fuso|time zone|idioma|language|contrata|hire/i,
  })) {
    assert.equal(joined(key).source.length > 0, true);
    const samples = [
      'Organização', 'Organization', 'Voltar ao perfil anterior', 'Back to previous profile', 'Gerentes',
      'Direct reports', 'Subordinados', 'Trabalha com', 'Works with', 'Show more people working with X',
      'Exibir mais aplicativos', 'Arquivos', 'Mídia', 'Telefone comercial', 'Time zone', 'Visão geral', 'Contato',
      'Pessoa em foco', 'Relatórios diretos', 'Overview', 'Notas', 'Reunião', 'xyz',
    ];
    for (const sample of samples) assert.equal(joined(key).test(sample), old.test(sample), `${key} on "${sample}"`);
  }
});

/* --- readOrgPanel ------------------------------------------------------------ */

test('readOrgPanel parses a French panel with the default labels', OPTS, () => {
  install(panel(FR));
  const out = readOrgPanel(wire(makeLabels(CONFIG.labels).panel));
  assert.equal(out.focus.name, 'Martin, Luc');
  assert.deepEqual(names(out.managers), ['Dupont, Claire']);
  assert.deepEqual(names(out.directReports), ['Bernard, Anne', 'Petit, Marc']);
  assert.deepEqual(names(out.peers), ['Roux, Eva']);
  // "Disponible" and "Item 3 de 9" are interface noise, not job titles; the title is the first real text.
  assert.equal(out.directReports[0].jobTitle, 'Analyste');
  assert.equal(out.directReports[1].jobTitle, 'Developpeur');
  assert.equal(out.directReports[0].openSelector, 'Afficher le profil de Bernard, Anne');
  assert.equal(out.truncated.length, 1, 'the "Afficher plus" button is reported');
  assert.ok(out.sectionsSeen.includes('Subordonnés directs'));
});

test('readOrgPanel parses a Spanish panel with the default labels', OPTS, () => {
  install(panel(ES));
  const out = readOrgPanel(wire(makeLabels(CONFIG.labels).panel));
  assert.equal(out.focus.name, 'Martin, Luc');
  assert.deepEqual(names(out.managers), ['Dupont, Claire']);
  assert.deepEqual(names(out.directReports), ['Bernard, Anne', 'Petit, Marc']);
  assert.deepEqual(names(out.peers), ['Roux, Eva']);
  assert.equal(out.directReports[0].jobTitle, 'Analista' === 'x' ? '' : 'Analyste');
  assert.equal(out.directReports[0].openSelector, 'Ver perfil de Bernard, Anne');
  assert.equal(out.truncated.length, 1);
});

test('PT and EN panels read the same with no argument, with the built-in lists and with the full config', OPTS, () => {
  for (const words of [PT, EN]) {
    install(panel(words));
    const legacy = readOrgPanel();
    const legacyLists = readOrgPanel(wire(makeLabels(undefined).panel));
    const configured = readOrgPanel(wire(makeLabels(CONFIG.labels).panel));
    assert.equal(legacy.focus.name, 'Martin, Luc');
    assert.deepEqual(names(legacy.directReports), ['Bernard, Anne', 'Petit, Marc']);
    assert.equal(legacy.directReports[0].jobTitle, 'Analyste');
    assert.equal(legacy.directReports[1].jobTitle, 'Developpeur');
    assert.deepEqual(legacyLists, legacy);
    assert.deepEqual(configured, legacy);
    dom.window.close();
  }
});

test('the old behavior needs no argument: a French panel is NOT understood by the legacy defaults', OPTS, () => {
  install(panel(FR));
  const out = readOrgPanel();
  assert.equal(out.focus?.name, 'Martin, Luc', 'the focus section matches "focus" in both');
  assert.deepEqual(out.directReports, [], 'but "Subordonnés directs" needs the French labels');
});

test('an override replaces a label list', OPTS, () => {
  const german = panel({ ...EN, reports: 'Mitarbeiter', peers: 'Arbeitet mit' });
  install(german);
  assert.deepEqual(readOrgPanel(wire(makeLabels(CONFIG.labels).panel)).directReports, []);

  const labels = { ...CONFIG.labels, sectionDirectReports: ['mitarbeiter'] };
  const out = readOrgPanel(wire(makeLabels(labels).panel));
  assert.deepEqual(names(out.directReports), ['Bernard, Anne', 'Petit, Marc']);
  // A list that is replaced is REPLACED, not extended.
  install(panel(EN));
  assert.deepEqual(readOrgPanel(wire(makeLabels(labels).panel)).directReports, []);
});

test('a missing, empty or invalid list falls back to the built-in words', OPTS, () => {
  const labels = resolveLabels({ orgTab: [], sectionFocus: ['('], sectionPeers: 'nope', backButton: ['ok pattern', '('] });
  assert.deepEqual(labels.orgTab, LEGACY_LABELS.orgTab);
  assert.deepEqual(labels.sectionFocus, LEGACY_LABELS.sectionFocus);
  assert.deepEqual(labels.sectionPeers, LEGACY_LABELS.sectionPeers);
  assert.deepEqual(labels.backButton, ['ok pattern']);
});

test('visiblePanel and the focus checks follow the labels', OPTS, () => {
  install(panel(FR));
  const lists = wire(makeLabels(CONFIG.labels).ready);
  assert.equal(visiblePanel(lists), true);
  install('<section aria-label="Mitarbeiter"></section>');
  assert.equal(visiblePanel(lists), false);
  assert.equal(visiblePanel({ sectionDirectReports: ['mitarbeiter'] }), true);
});

/* --- readPersonDetails and the field mapping --------------------------------- */

test('readPersonDetails reads a French contact card and mapFields maps its labels', OPTS, () => {
  install(
    '<dialog open><h1>Martin Luc</h1><div role="tablist"><button role="tab">Organisation</button></div>' +
      '<div><span>Téléphone professionnel</span><span>+33 1 23 45 67 89</span></div>' +
      '<div><span>Bureau</span><span>Paris</span></div>' +
      '<div><span>Service</span><span>Finances</span></div>' +
      '<div><span>E-mail</span><span>luc.martin@contoso.com</span></div></dialog>',
  );
  const details = readPersonDetails(wire({ expectedName: 'Martin, Luc', labels: makeLabels(CONFIG.labels).details }));
  assert.equal(details.scope, 'card');
  assert.equal(details.fields['Téléphone professionnel'], '+33 1 23 45 67 89');
  assert.deepEqual(details.emails, ['luc.martin@contoso.com']);
  assert.ok(details.phones.includes('+33 1 23 45 67 89'));

  const mapped = mapFields(details.fields, CONFIG.labels);
  assert.equal(mapped.phone, '+33 1 23 45 67 89');
  assert.equal(mapped.phoneLabel, 'Téléphone professionnel');
  assert.equal(mapped.officeLocation, 'Paris');
  assert.equal(mapped.department, 'Finances');
  assert.deepEqual(mapped.extras, {});
});

test('readPersonDetails: legacy calls (a name, or nothing) still work and read PT/EN as before', OPTS, () => {
  install('<dialog open><h1>Ana Lima</h1><div><span>Telefone comercial</span><span>+55 11 91234-5678</span></div></dialog>');
  for (const arg of [undefined, null, 'Lima, Ana']) {
    const d = readPersonDetails(arg);
    assert.equal(d.fields['Telefone comercial'], '+55 11 91234-5678');
    assert.equal(d.scope, 'card');
  }
  const m = mapFields({ 'Telefone comercial': '+55 11 91234-5678', Cargo: 'Analista', Foo: 'bar' });
  assert.equal(m.phone, '+55 11 91234-5678');
  assert.equal(m.jobTitle, 'Analista');
  assert.deepEqual(m.extras, { Foo: 'bar' });
});

test('mapFields keeps the first phone and stores the second, plus company', OPTS, () => {
  const m = mapFields({
    'Work phone': '+55 11 5550-0101',
    'Mobile phone': '+55 11 9888-0101',
    Office: 'Sao Paulo',
    Company: 'Contoso',
    'E-mail': 'a@contoso.com',
  }, CONFIG.labels);
  assert.equal(m.phone, '+55 11 5550-0101');
  assert.equal(m.phoneLabel, 'Work phone');
  assert.equal(m.officeLocation, 'Sao Paulo');
  assert.equal(m.company, 'Contoso');
  assert.equal(m.extras['Mobile phone'], '+55 11 9888-0101');
  assert.equal(m.extras['E-mail'], undefined);
  assert.equal(mapFields({ Société: 'Contoso' }, CONFIG.labels).company, 'Contoso');
  // The card may list the mobile row above the work number. The work number stays the phone.
  const flipped = mapFields({
    'Mobile phone': '+55 11 9888-0101',
    'Work phone': '+55 11 5550-0101',
  }, CONFIG.labels);
  assert.equal(flipped.phone, '+55 11 5550-0101');
  assert.equal(flipped.phoneLabel, 'Work phone');
  assert.equal(flipped.extras['Mobile phone'], '+55 11 9888-0101');
  const onlyMobile = mapFields({ 'Mobile phone': '+55 11 9888-0101' }, CONFIG.labels);
  assert.equal(onlyMobile.phone, '+55 11 9888-0101');
  assert.equal(onlyMobile.extras['Mobile phone'], undefined);
});

test('classifyLines: counters are noise in three languages, FR/ES areas and places are recognised', OPTS, () => {
  const l = classifyLines(['Élément 3 sur 9', 'Elemento 3 de 9', 'Item 3 of 9', 'Directrice', 'Ventes', 'Siège'], 'X', CONFIG.labels);
  assert.deepEqual(l, { jobTitle: 'Directrice', department: 'Ventes', officeLocation: 'Siège' });
  assert.deepEqual(classifyLines(['Item 17 de 25', 'Analista', 'Dados', 'Sede']), {
    jobTitle: 'Analista', department: 'Dados', officeLocation: 'Sede',
  });
});

test('contentTab and the tab filter treat French and Spanish tab names like the others', OPTS, () => {
  const l = makeLabels(CONFIG.labels);
  for (const keep of ["Vue d'ensemble", 'Contact', 'Vista general', 'Contacto', 'Visão geral', 'Overview']) {
    assert.equal(contentTab(keep) && !l.rx.chatTabs.test(keep) && !l.rx.orgTab.test(keep), true, keep);
  }
  for (const skip of ['Organisation', 'Organización', 'Organização', 'Fichiers', 'Archivos', 'Activité', 'Actividad', 'Réunions']) {
    assert.equal(l.rx.chatTabs.test(skip) || l.rx.orgTab.test(skip), true, skip);
  }
  assert.equal(makeLabels(undefined).rx.orgTab.test('Organisation'), false, 'the old "organiza" never matched "Organisation"');
  assert.equal(l.rx.orgTab.test('Organisation'), true, 'the new default does');
});

/* --- diagnostics ------------------------------------------------------------- */

test('labelDiagnostics prints the labels tried and the tabs and sections on screen, never a person', OPTS, async () => {
  const L = makeLabels(CONFIG.labels);
  const answers = [['Vue d\'ensemble', 'Contact']];
  const page = { evaluate: async () => answers.shift() ?? [] };
  const line = await labelDiagnostics(page, L, { sections: true, seenSections: ['Subordonnés directs', 'Martin Luc'], name: 'Martin, Luc' });
  assert.match(line, /^labels tried: orgTab \[organi\[sz\]a/);
  assert.match(line, /sectionFocus \[/);
  assert.match(line, /seen on screen: tabs \[Vue d'ensemble \| Contact\], sections \[Subordonnés directs \| «…» «…»\]/);
  assert.doesNotMatch(line, /Martin/);
  assert.ok(line.length < 700, `short enough (${line.length})`);
});

/* --- router: GET/PUT /api/companies/<slug>/selectors --------------------------- */

function routerEnv() {
  const chrome = makeChrome({});
  const store = createStore({ area: chrome.storage.local });
  const router = createRouter({
    chromeApi: chrome,
    store,
    loadBaseConfig: async () => structuredClone(CONFIG),
    createPage: () => ({}),
    findTeamsTab: async () => undefined,
    waitForLogin: async () => true,
    crawlOrgDom: async () => ({}),
    setIntervalFn: () => 0,
    clearIntervalFn: () => {},
  });
  return { router, store };
}
const call = (router, method, path, body) =>
  router.handle({ method, path, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
const json = (res) => JSON.parse(res.body);

async function company(env) {
  const res = await call(env.router, 'POST', '/api/companies/new', { name: 'Acme' });
  assert.equal(res.status, 200, res.body);
  return json(res).company.slug;
}

test('selectors route: GET returns { override, effective }; PUT saves and the crawl config sees it', OPTS, async () => {
  const env = routerEnv();
  const slug = await company(env);
  const path = `/api/companies/${slug}/selectors`;

  let res = await call(env.router, 'GET', path);
  assert.equal(res.status, 200);
  assert.deepEqual(json(res).override, {});
  assert.deepEqual(json(res).effective.labels, CONFIG.labels);

  const override = { labels: { orgTab: ['équipe', 'a.b'] }, profileCardTriggers: ['[data-x]'] };
  res = await call(env.router, 'PUT', path, override);
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(json(res).override, override);
  assert.deepEqual(json(res).warnings, []);
  assert.deepEqual(json(res).effective.labels.orgTab, ['équipe', 'a\\.b'], 'plain text, escaped into regex sources');
  assert.deepEqual(json(res).effective.labels.sectionFocus, CONFIG.labels.sectionFocus, 'other lists keep the defaults');
  assert.deepEqual(json(res).effective.profileCardTriggers, ['[data-x]']);

  const effective = await env.store.withCompanySelectors(structuredClone(CONFIG), slug);
  assert.deepEqual(effective.labels.orgTab, ['équipe', 'a\\.b']);
  assert.deepEqual(effective.labels.backButton, CONFIG.labels.backButton);

  for (const clear of [{}, 'null']) {
    await call(env.router, 'PUT', path, override);
    res = await call(env.router, 'PUT', path, clear);
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(json(res).override, {});
    assert.equal(json(res).cleared, true);
    assert.equal(await env.store.getSelectors(slug), undefined);
  }
});

test('selectors route: unknown company, unknown keys', OPTS, async () => {
  const env = routerEnv();
  assert.equal((await call(env.router, 'GET', '/api/companies/nope/selectors')).status, 404);
  assert.equal((await call(env.router, 'PUT', '/api/companies/nope/selectors', { labels: {} })).status, 404);

  const slug = await company(env);
  const res = await call(env.router, 'PUT', `/api/companies/${slug}/selectors`, { lables: {}, labels: { orgtab: ['x'] } });
  assert.equal(res.status, 200);
  assert.equal(json(res).warnings.length, 2);
  assert.match(json(res).warnings.join(' '), /lables/);
  assert.match(json(res).warnings.join(' '), /orgtab/);
});

test('selectors route: PUT validation answers 400 with a clear message', OPTS, async () => {
  const env = routerEnv();
  const slug = await company(env);
  const path = `/api/companies/${slug}/selectors`;
  const bad = async (body, pattern) => {
    const res = await call(env.router, 'PUT', path, body);
    assert.equal(res.status, 400, `${JSON.stringify(body).slice(0, 80)} -> ${res.body}`);
    assert.match(json(res).error, pattern);
    assert.equal(await env.store.getSelectors(slug), undefined, 'nothing saved');
  };
  await bad('{not json', /not valid JSON/);
  await bad([], /must be a JSON object/);
  await bad('"text"', /must be a JSON object/);
  await bad('3', /must be a JSON object/);
  await bad({ labels: [] }, /"labels" must be an object/);
  await bad({ labels: { orgTab: 'organiza' } }, /labels\.orgTab must be a list of strings/);
  await bad({ labels: { orgTab: ['ok', 3] } }, /labels\.orgTab must be a list of strings/);
  await bad({ labels: { orgTab: ['fine', ''] } }, /labels\.orgTab\[1\] must be at least 2 characters/);
  await bad({ labels: { orgTab: [' x '] } }, /labels\.orgTab\[0\] must be at least 2 characters/);
  await bad({ profileCardTriggers: 'x' }, /"profileCardTriggers" must be a list of strings/);
  await bad({ profileCardTriggers: [1] }, /"profileCardTriggers" must be a list of strings/);
  await bad({ teamsUrl: ['x'] }, /"teamsUrl" must be a string/);
  // size caps
  await bad({ labels: { orgTab: ['x'.repeat(LIMITS.entryLength + 1)] } }, /longer than/);
  await bad({ labels: { orgTab: Array.from({ length: LIMITS.entriesPerList + 1 }, (_, i) => `w${i}`) } }, /more than/);
  await bad({ labels: Object.fromEntries(LABEL_KEYS.slice(0, 6).map((k) => [k, Array.from({ length: 50 }, (_, i) => `${'y'.repeat(150)}${i}`)])) }, /larger than/);
  const huge = await call(env.router, 'PUT', path, `{"labels":{"orgTab":["${'z'.repeat(LIMITS.totalBytes * 2)}"]}}`);
  assert.equal(huge.status, 413);
  assert.match(json(huge).error, /too large/);
  assert.equal(
    (await call(env.router, 'PUT', path, { labels: { orgTab: ['organisation'] } })).status,
    200,
    'a good one still saves after the bad ones',
  );
});

test('validateOverride accepts the shipped config as an override', OPTS, () => {
  assert.deepEqual(validateOverride({ ...CONFIG }, CONFIG), { warnings: [] });
});

/* --- review fixes ------------------------------------------------------------ */

test('override entries are plain text: regex syntax is matched literally', OPTS, async () => {
  const env = routerEnv();
  const slug = await company(env);
  const path = `/api/companies/${slug}/selectors`;
  const evil = ['(a|aa)+$', '(?<n>a)|(?<n>b)', '.*', '[a', 'x{2,'];
  const res = await call(env.router, 'PUT', path, { labels: { orgTab: evil } });
  assert.equal(res.status, 200, res.body);
  const effective = await env.store.withCompanySelectors(structuredClone(CONFIG), slug);
  const rx = makeLabels(effective.labels).rx.orgTab;
  assert.equal(rx.test('Team'), false, '.* does not match everything');
  assert.equal(rx.test('aaaaaaaaaaaaaaaaaaaaaaaa!'), false, '(a|aa)+$ is not a pattern');
  assert.equal(rx.test('my (a|aa)+$ tab'), true, 'but the text itself matches');
  assert.equal(rx.test('x (?<n>a)|(?<n>b) y'), true, 'duplicate named groups are just characters');
  assert.equal(rx.test('A.* B'), true);
  assert.equal(rx.test('MY [A TAB'), true, 'case-insensitive substring');
  // and the in-page function builds a RegExp from these without throwing
  install(`<section aria-label="Mitarbeiter (a|aa)+$"><ul>${person('Bernard, Anne', 'X', 'View profile')}</ul></section>`);
  const out = readOrgPanel(wire(makeLabels({ ...effective.labels, sectionDirectReports: effective.labels.orgTab }).panel));
  assert.equal(out.sectionsSeen.length, 1);
});

test('override entries shorter than 2 characters after trimming are refused', OPTS, () => {
  for (const bad of ['', ' ', 'a', ' b ']) {
    assert.match(validateOverride({ labels: { orgTab: [bad] } }, CONFIG).error, /at least 2 characters/);
  }
  assert.deepEqual(validateOverride({ labels: { orgTab: ['ab'] } }, CONFIG), { warnings: [] });
});

test('labelDiagnostics redacts names: first word kept, capitalised words and known names hidden', OPTS, async () => {
  assert.equal(redactLabel('Works with Ana Braga'), 'Works with «…» «…»');
  assert.equal(redactLabel('Subordonnés directs'), 'Subordonnés directs');
  assert.equal(redactLabel('Trabalha com Álvaro Éder'), 'Trabalha com «…» «…»');
  assert.equal(redactLabel('Direct reports of ana', ['ana']), 'Direct reports of «…»');
  assert.equal(redactLabel('x'.repeat(60)).length, 40);
  const L = makeLabels(CONFIG.labels);
  const page = { evaluate: async () => ['Contact'] };
  const line = await labelDiagnostics(page, L, { sections: true, seenSections: ['Works with Ana Braga', 'Subordonnés directs'] });
  assert.match(line, /sections \[Works with «…» «…» \| Subordonnés directs\]/);
  assert.doesNotMatch(line, /Braga/);
});

test('the French direct-reports "show more" is not irrelevant, "Show more apps" still is', OPTS, () => {
  const l = makeLabels(CONFIG.labels);
  assert.equal(l.rx.irrelevantMore.test('Afficher plus de rapports directs'), false);
  assert.equal(l.rx.irrelevantMore.test('Mostrar más informes directos'), false);
  for (const junk of ['Show more apps', 'Exibir mais aplicativos', 'Afficher plus d’applications', 'Mostrar más aplicaciones', 'Show more files']) {
    assert.equal(l.rx.irrelevantMore.test(junk), true, junk);
  }
  assert.equal(makeLabels(undefined).rx.irrelevantMore.test('Show more reports'), false);
});

test('mapFields: "Adresse e-mail" is an e-mail, never the office; Bureau is the office', OPTS, () => {
  const m = mapFields({ 'Adresse e-mail': 'a@b.com', Bureau: 'Paris 3' }, CONFIG.labels);
  assert.equal(m.officeLocation, 'Paris 3');
  assert.deepEqual(m.extras, {});
  assert.equal(mapFields({ 'Adresse e-mail': 'a@b.com' }, CONFIG.labels).officeLocation, undefined);
  assert.equal(mapFields({ 'Correo electrónico': 'a@b.com', 'Dirección de correo': 'a@b.com' }, CONFIG.labels).officeLocation, undefined);
  assert.equal(mapFields({ 'Adresse postale': 'Rue 1' }, CONFIG.labels).officeLocation, 'Rue 1');
});

test('classifyLines: "Chef de bureau d\'études" stays a job title; unité is a location despite the accent', OPTS, () => {
  const l = classifyLines(["Chef de bureau d'études", 'Unité Paris Nord'], 'X', CONFIG.labels);
  assert.equal(l.jobTitle, "Chef de bureau d'études");
  assert.equal(l.officeLocation, 'Unité Paris Nord');
  assert.equal(classifyLines(['Unités mixtes'], 'X', CONFIG.labels).officeLocation, undefined, 'no match inside a longer word');
  assert.equal(classifyLines(['Sede Madrid'], 'X', CONFIG.labels).officeLocation, 'Sede Madrid');
});

test('an empty or invalid list falls back to the shipped labels, so FR/ES survive', OPTS, async () => {
  assert.deepEqual(resolveLabels({ orgTab: [] }, CONFIG.labels).orgTab, CONFIG.labels.orgTab);
  assert.deepEqual(makeLabels({ orgTab: ['('] }, CONFIG.labels).src.orgTab, CONFIG.labels.orgTab);
  const env = routerEnv();
  const slug = await company(env);
  await env.store.setSelectors(slug, { labels: { orgTab: [], sectionFocus: ['  '] } });
  const effective = await env.store.withCompanySelectors(structuredClone(CONFIG), slug);
  assert.deepEqual(effective.labels.orgTab, CONFIG.labels.orgTab);
  assert.equal(makeLabels(effective.labels).rx.orgTab.test('Organisation'), true);
  assert.equal(makeLabels(effective.labels).rx.orgTab.test('Organización'), true);
});

test('PUT selectors answers 409 while a crawl is running; GET still works', OPTS, async () => {
  const chrome = makeChrome({ tabs: [{ id: 1, url: 'https://teams.microsoft.com/v2/', windowId: 1 }] });
  const store = createStore({ area: chrome.storage.local });
  let release;
  const gate = new Promise((r) => { release = r; });
  const router = createRouter({
    chromeApi: chrome, store,
    loadBaseConfig: async () => structuredClone(CONFIG),
    createPage: () => ({ url: () => 'https://teams.microsoft.com/v2/', goto: async () => {}, driver: { detach: async () => {}, setTrustedAvailable() {}, canEscalate: () => false } }),
    findTeamsTab: async (api) => (await api.tabs.query({}))[0],
    waitForLogin: async () => true,
    crawlOrgDom: async () => { await gate; return { total: 1, visited: 1 }; },
    setIntervalFn: () => 0, clearIntervalFn: () => {},
  });
  const env = { router, store };
  const slug = await company(env);
  const path = `/api/companies/${slug}/selectors`;
  const start = await call(router, 'POST', '/api/crawl', { seed: 'a.b@c.com', depth: 1 });
  assert.equal(start.status, 200, start.body);
  const put = await call(router, 'PUT', path, { labels: { orgTab: ['équipe'] } });
  assert.equal(put.status, 409, put.body);
  assert.match(json(put).error, /crawl is in progress/);
  assert.equal(await store.getSelectors(slug), undefined);
  assert.equal((await call(router, 'GET', path)).status, 200);
  release();
  for (let i = 0; i < 50; i += 1) {
    if ((await call(router, 'PUT', path, { labels: { orgTab: ['équipe'] } })).status === 200) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual((await store.getSelectors(slug)).labels.orgTab, ['équipe']);
});

test('"Profile" is a content tab, not a chat tab (it contains "file"); "Files" still is a chat tab', OPTS, async () => {
  const { makeLabels } = await import('../core/labels.js');
  for (const config of [undefined, CONFIG.labels]) {
    const L = makeLabels(config);
    assert.equal(L.rx.chatTabs.test('Profile'), false, 'Profile');
    assert.equal(L.rx.chatTabs.test('Files'), true, 'Files');
    assert.equal(L.rx.chatTabs.test('File'), true, 'File');
    assert.equal(L.rx.chatTabs.test('Chat'), true);
  }
});
