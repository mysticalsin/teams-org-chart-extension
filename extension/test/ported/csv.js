// Copied from legacy/test/csv.test.js, retargeted at extension/core. Only import paths and the app.js path changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { toCsv, totalsBelow, depthAndRoot, COLUMNS } from '../../core/csv.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const p = (extra = {}) => ({ directReports: [], ...extra });

const graph = () => ({
  people: {
    'braga, helena': p({
      displayName: 'Braga, Helena',
      email: 'helena@example.com',
      // A Brazilian phone number: it starts with "+", which Excel reads as a formula.
      phone: '+55 11 99999-0000',
      directReports: ['duarte, camila'],
      crawledAt: '2026-07-30T10:00:00.000Z',
    }),
    'duarte, camila': p({
      displayName: 'Duarte, Camila',
      email: 'camila@example.com',
      managerKey: 'braga, helena',
      directReports: ['pacheco, diego'],
    }),
    // managerKey on both sides, the way applyRelation writes it in a real crawl.
    'pacheco, diego': p({
      displayName: 'Pacheco, Diego',
      email: 'diego@example.com',
      managerKey: 'duarte, camila',
    }),
  },
});

const lines = (csv) => csv.replace(/^﻿/, '').trim().split('\r\n');

test('the header has the columns in the declared order', () => {
  assert.equal(lines(toCsv(graph()))[0], COLUMNS.map(([name]) => name).join(';'));
});

// The bug: "+55 11 99999-0000" reached Excel as a formula and the column came
// out broken. The apostrophe makes the cell text and does not show in the sheet.
test('a phone number starting with + comes out protected from Excel formulas', () => {
  const row = lines(toCsv(graph())).find((l) => l.startsWith('Braga'));
  assert.match(row, /;'\+55 11 99999-0000;/);
});

test('a cell with a semicolon or quotes comes out quoted', () => {
  const g = graph();
  g.people['braga, helena'].jobTitle = 'Director; "Operations"';
  const row = lines(toCsv(g)).find((l) => l.startsWith('Braga'));
  assert.ok(row.includes('"Director; ""Operations"""'));
});

test('BOM and CRLF, which is what Excel in pt-BR expects', () => {
  const csv = toCsv(graph());
  assert.ok(csv.startsWith('﻿'));
  assert.ok(csv.includes('\r\n'));
});

test('total_below adds up every level, not only the direct ones', () => {
  const totals = totalsBelow(graph());
  assert.equal(totals['braga, helena'], 2);
  assert.equal(totals['duarte, camila'], 1);
  assert.equal(totals['pacheco, diego'], 0);
});

test('a cycle in the graph does not hang the count', () => {
  const g = graph();
  g.people['pacheco, diego'].directReports = ['braga, helena'];
  assert.doesNotThrow(() => totalsBelow(g));
});

test('levels_to_top counts the steps up to whoever has no manager', () => {
  const { depth, root } = depthAndRoot(graph());
  assert.equal(depth['braga, helena'], 0);
  assert.equal(depth['duarte, camila'], 1);
  assert.equal(depth['pacheco, diego'], 2);
  // Everyone in this tree reports, in the end, to the same person.
  assert.equal(root['pacheco, diego'], 'braga, helena');
});

// Not the same thing as the person's `depth`: that one measures the distance to
// the crawl's SEED and changes with who it started from. This one measures the
// structure.
test('the height does not depend on who the crawl started from', () => {
  const g = graph();
  g.people['braga, helena'].depth = 0;
  g.people['duarte, camila'].depth = 1;
  const fromTheBottom = { people: { ...g.people } };
  fromTheBottom.people['pacheco, diego'] = { ...g.people['pacheco, diego'], depth: 0 };
  fromTheBottom.people['duarte, camila'] = { ...g.people['duarte, camila'], depth: 1 };

  assert.equal(depthAndRoot(g).depth['pacheco, diego'], 2);
  assert.equal(depthAndRoot(fromTheBottom).depth['pacheco, diego'], 2);
});

test('someone whose manager is outside the graph counts as a top', () => {
  const g = graph();
  g.people['duarte, camila'].managerKey = 'someone, we did not collect';
  const { depth, root } = depthAndRoot(g);
  assert.equal(depth['duarte, camila'], 0);
  assert.equal(root['duarte, camila'], 'duarte, camila');
});

test('a cycle in the chain of managers does not hang the climb', () => {
  const g = graph();
  g.people['braga, helena'].managerKey = 'pacheco, diego';
  assert.doesNotThrow(() => depthAndRoot(g));
});

test('manager_span carries the number of direct reports of the person\'s manager', () => {
  const csv = lines(toCsv(graph()));
  const header = csv[0].split(';');
  const row = csv.find((l) => l.startsWith('Duarte')).split(';');
  assert.equal(row[header.indexOf('manager_span')], '1');
  assert.equal(row[header.indexOf('levels_to_top')], '1');
  assert.equal(row[header.indexOf('top_leader')], 'Braga, Helena');
});

// The bug: the old "gestor" column promised an e-mail and fell back to the
// internal identifier -- the name in lowercase -- when the manager's profile had
// not been opened. The spreadsheet ended up with an e-mail column that
// sometimes repeated the name.
test('a manager with no e-mail leaves the e-mail column empty, not the name repeated', () => {
  const g = graph();
  delete g.people['braga, helena'].email;

  const csv = lines(toCsv(g));
  const header = csv[0].split(';');
  const row = csv.find((l) => l.startsWith('Duarte')).split(';');

  assert.equal(row[header.indexOf('manager_email')], '');
  // The link is not lost: it stays in the name and in the key.
  assert.equal(row[header.indexOf('manager_name')], 'Braga, Helena');
  assert.equal(row[header.indexOf('manager_key')], 'braga, helena');
});

// With no e-mail and a namesake, the key is the only column that links one row
// to another without ambiguity -- that is why it exists.
test('key and manager_key close the hierarchy in the spreadsheet', () => {
  const csv = lines(toCsv(graph()));
  const header = csv[0].split(';');
  const column = (row, name) => row.split(';')[header.indexOf(name)];

  const camila = csv.find((l) => l.startsWith('Duarte'));
  const helena = csv.find((l) => l.startsWith('Braga'));

  assert.equal(column(camila, 'manager_key'), column(helena, 'key'));
  assert.equal(column(helena, 'manager_key'), '');
});

test('an empty graph produces only the header', () => {
  assert.equal(lines(toCsv({ people: {} })).length, 1);
});

// The columns exist twice: in src/csv.js (server and CLI) and in the browser
// code, src/public/app.js (standalone HTML, no server). If the two lists
// diverge, the same button hands out different spreadsheets depending on the
// mode.
test('the browser\'s column list is the same as the server\'s', () => {
  const view = readFileSync(resolve(ROOT, 'app.js'), 'utf8');
  const block = view.slice(view.indexOf('var COLUMNS = ['), view.indexOf('function csvCell'));
  const inBrowser = [...block.matchAll(/\[\s*'([a-z_]+)'\s*,/g)].map((m) => m[1]);

  assert.deepEqual(inBrowser, COLUMNS.map(([name]) => name));
});

test('the header uses the English column names, in the contract\'s order', () => {
  assert.deepEqual(
    COLUMNS.map(([name]) => name),
    [
      'name', 'email', 'key', 'job_title', 'phone', 'phone_type', 'department', 'office', 'company',
      'manager_name', 'manager_email', 'manager_key', 'direct_reports', 'total_below',
      'levels_to_top', 'top_leader', 'manager_span', 'profile_opened', 'duplicate_name',
      'crawl_level', 'collected_at', 'error', 'extra_fields',
    ],
  );
});

test('the old sim/nao columns become yes/no', () => {
  const csv = lines(toCsv(graph()));
  const header = csv[0].split(';');
  const row = csv.find((l) => l.startsWith('Braga')).split(';');
  assert.match(row[header.indexOf('profile_opened')], /^(yes|no)$/);
  assert.match(row[header.indexOf('duplicate_name')], /^(yes|no)$/);
});
