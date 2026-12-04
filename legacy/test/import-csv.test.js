import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../src/importCsv.js', import.meta.url));
const EXAMPLE = fileURLToPath(new URL('../examples/sample-people.csv', import.meta.url));

/** Runs the importer in a new process, with temporary data/ and .session/. */
function runImport(csv, { file: given } = {}) {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-import-'));
  const file = given ?? resolve(base, 'people.csv');
  if (!given) writeFileSync(file, csv);
  execFileSync(process.execPath, [SCRIPT, '--file', file], {
    env: {
      ...process.env,
      CRAWLER_DATA_DIR: resolve(base, 'data'),
      CRAWLER_SESSION_DIR: resolve(base, '.session'),
    },
    stdio: 'pipe',
  });
  return JSON.parse(readFileSync(resolve(base, 'data', 'org.json'), 'utf8'));
}

const check = (graph) => {
  const helena = graph.people['helena@x.com'];
  const rafael = graph.people['rafael@x.com'];
  assert.equal(helena.displayName, 'Helena Braga');
  assert.equal(helena.jobTitle, 'Director');
  assert.equal(helena.department, 'Technology');
  assert.equal(rafael.displayName, 'Rafael Nunes');
  assert.equal(rafael.managerKey, 'helena@x.com');
  assert.deepEqual(helena.directReports, ['rafael@x.com']);
};

const ROWS = ['Helena Braga,helena@x.com,Director,Technology,', 'Rafael Nunes,rafael@x.com,Manager,Platform,helena@x.com'];

test('the importer reads the new English header', () => {
  check(runImport(['Name,Email,Title,Department,Manager', ...ROWS].join('\n')));
});

test('the importer still reads the old Portuguese header', () => {
  check(runImport(['Nome,Email,Cargo,Departamento,Gestor', ...ROWS].join('\n')));
});

test('the importer reads the columns of the CSV exported by csv.js itself (new names)', () => {
  const csv = [
    'name;email;key;job_title;department;manager_email',
    'Helena Braga;helena@x.com;helena;Director;Technology;',
    'Rafael Nunes;rafael@x.com;rafael;Manager;Platform;helena@x.com',
  ].join('\n');
  const graph = runImport(csv);
  assert.equal(graph.people['rafael@x.com'].jobTitle, 'Manager');
  assert.equal(graph.people['rafael@x.com'].managerKey, 'helena@x.com');
});

test('the importer reads the columns of the CSV exported by v0.2 (old names)', () => {
  const csv = [
    'nome;email;chave;cargo;departamento;gestor_email',
    'Helena Braga;helena@x.com;helena;Director;Technology;',
    'Rafael Nunes;rafael@x.com;rafael;Manager;Platform;helena@x.com',
  ].join('\n');
  check(runImport(csv));
});

test('the versioned sample (sample-people.csv) imports whole', () => {
  const graph = runImport('', { file: EXAMPLE });
  assert.equal(graph.people['helena.braga@contoso.com'].jobTitle, 'Chief Technology Officer');
  assert.equal(Object.keys(graph.people).length, 10);
  assert.equal(graph.people['helena.braga@contoso.com'].displayName, 'Helena Braga');
  assert.equal(graph.people['rafael.nunes@contoso.com'].managerKey, 'helena.braga@contoso.com');
});
