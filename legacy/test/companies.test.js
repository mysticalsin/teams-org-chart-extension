import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

/* Each test file runs in its own process, so the roots can point at a
   temporary directory BEFORE the module is imported -- paths.js constants are
   read at load time. No test touches the real data. */
const BASE = mkdtempSync(resolve(tmpdir(), 'crawler-companies-'));
process.env.CRAWLER_DATA_DIR = resolve(BASE, 'data');
process.env.CRAWLER_SESSION_DIR = resolve(BASE, '.session');

const {
  slugify,
  pathsOf,
  createCompany,
  readCompany,
  listCompanies,
  renameCompany,
  recordCrawl,
  removeCompany,
  clearCrawl,
  activeCompany,
  setActiveCompany,
  activePaths,
  migrateLegacy,
  COMPANIES_DIR,
  LEGACY_ORG,
} = await import('../src/companies.js');

const { SESSION_DIR, DATA_DIR } = await import('../src/paths.js');

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/**
 * Runs a snippet in a new process, with other data roots.
 *
 * The migration and the "fresh installation" case only exist before any
 * company has been created -- a state this process is already past. A new
 * process is the only honest way to test them.
 */
function runIsolated(body, roots) {
  const script = [
    'const companies = await import(process.env.MOD_COMPANIES);',
    'const store = await import(process.env.MOD_STORE);',
    body,
  ].join('\n');
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      MOD_COMPANIES: pathToFileURL(resolve(SRC, 'companies.js')).href,
      MOD_STORE: pathToFileURL(resolve(SRC, 'store.js')).href,
      ...roots,
    },
  });
  return JSON.parse(String(output));
}

test('slugify makes a folder name with no accent, space or capital letter', () => {
  assert.equal(slugify('Contoso Ltd'), 'contoso-ltd');
  assert.equal(slugify('  Fábrica & Cia  '), 'fabrica-cia');
  assert.equal(slugify('FABRIKAM'), 'fabrikam');
});

/* The name is typed in the browser and becomes a file path. Without this, a
   company called "../../.." would write outside the data area. */
test('a name with directory traversal does not produce a path outside', () => {
  assert.equal(slugify('../../etc'), 'etc');
  assert.equal(slugify('a/b/c'), 'a-b-c');
  for (const name of ['../../etc', 'a/b/c', '..\\..\\windows', 'C:\\data']) {
    const { dir, profile } = pathsOf(slugify(name));
    assert.ok(dir.startsWith(COMPANIES_DIR), `${dir} escaped ${COMPANIES_DIR}`);
    assert.ok(profile.startsWith(SESSION_DIR), `${profile} escaped ${SESSION_DIR}`);
  }
});

test('a name made only of symbols is refused instead of becoming a nameless folder', () => {
  assert.throws(() => slugify('///'), /at least one letter/);
  assert.throws(() => slugify('..'), /at least one letter/);
  assert.throws(() => slugify(''), /at least one letter/);
});

/* The second lock: even if an invalid slug arrives ready-made, pathsOf stops
   before returning a usable path. */
test('pathsOf refuses a slug that climbs out of the directory', () => {
  assert.throws(() => pathsOf('../outside'), /Invalid/);
  assert.throws(() => pathsOf('a/../../b'), /Invalid/);
});

test('each company has its own data folder and Chrome profile', () => {
  const one = createCompany('Client One');
  const other = createCompany('Client Two');
  const c1 = pathsOf(one.slug);
  const c2 = pathsOf(other.slug);

  assert.notEqual(c1.dir, c2.dir);
  // The point of the design: one client never sees the other's cookies.
  assert.notEqual(c1.profile, c2.profile);
  assert.ok(existsSync(c1.dir));
});

test('two clients with the same name do not share the same folder', () => {
  const first = createCompany('Repeated');
  const second = createCompany('Repeated');
  assert.notEqual(first.slug, second.slug);
});

test('the list comes from the disk, not from a catalog in the code', () => {
  const names = listCompanies().map((c) => c.name);
  assert.ok(names.includes('Client One'));
  assert.ok(names.includes('Client Two'));
});

/* Renaming has to be cheap: if it touched folders, it would touch the Chrome
   profile with the logged-in session inside. */
test('renaming changes the label and keeps the folder and the profile', () => {
  const before = createCompany('Contoso');
  const after = renameCompany(before.slug, 'Contoso Ltd.');
  assert.equal(after.name, 'Contoso Ltd.');
  assert.equal(after.slug, before.slug);
  assert.deepEqual(pathsOf(after.slug), pathsOf(before.slug));
});

test('the active company survives between calls because it lives in a file', () => {
  const company = createCompany('Active');
  setActiveCompany(company.slug);
  assert.equal(activeCompany(), company.slug);
  assert.equal(activePaths().org, pathsOf(company.slug).org);
});

test('switching the active one changes where the graph would be written', async () => {
  const a = createCompany('Target A');
  const b = createCompany('Target B');
  const { orgFile } = await import('../src/store.js');

  setActiveCompany(a.slug);
  const pathA = orgFile();
  setActiveCompany(b.slug);
  const pathB = orgFile();

  // If orgFile were a module constant, both would be equal and one client's
  // crawl would land on top of the other's.
  assert.notEqual(pathA, pathB);
  assert.ok(pathA.includes(a.slug));
  assert.ok(pathB.includes(b.slug));
});

test('pointing at a company that does not exist is an error, not a new folder', () => {
  assert.throws(() => setActiveCompany('never-created'), /Unknown company/);
});

test('removing deletes both of the client\'s folders', () => {
  const company = createCompany('Gone Entirely');
  const paths = pathsOf(company.slug);
  mkdirSync(paths.profile, { recursive: true });
  writeFileSync(paths.org, JSON.stringify({ people: {} }));

  removeCompany(company.slug);

  assert.ok(!existsSync(paths.dir));
  assert.ok(!existsSync(paths.profile));
});

/* Before the fix, removeCompany checked activeCompany() AFTER deleting the
   folder, when it no longer recognized the slug -- so active-company.json kept
   pointing at a company that was gone. */
test('removing the active company also forgets it as the active one', () => {
  const company = createCompany('Active Then Gone');
  setActiveCompany(company.slug);
  removeCompany(company.slug);
  assert.notEqual(activeCompany({ fallback: false }), company.slug);
  assert.ok(!existsSync(resolve(DATA_DIR, 'active-company.json')));
});

test('without fallback, activeCompany does not guess the first company in the list', () => {
  createCompany('Some Company');
  assert.ok(!existsSync(resolve(DATA_DIR, 'active-company.json')));
  assert.equal(activeCompany({ fallback: false }), undefined);
  assert.ok(activeCompany(), 'with the default fallback it still picks one');
});

test('the people count lives in company.json so the card does not read the whole graph', () => {
  const company = createCompany('With Crawl');
  const updated = recordCrawl(company.slug, { people: 58 });
  assert.equal(updated.people, 58);
  assert.ok(updated.lastCrawl);
  assert.equal(updated.crawled, true);
});

/* "Not collected yet" and "collected and found nobody" must not become the same
   empty card -- the second case is a problem to investigate. */
test('a newly created company shows as not collected', () => {
  const company = createCompany('Only Logged In');
  assert.equal(company.crawled, false);
  assert.equal(company.people, 0);
});

test('a folder without company.json still becomes a usable card', () => {
  mkdirSync(resolve(COMPANIES_DIR, 'by-hand'), { recursive: true });
  const found = listCompanies().find((c) => c.slug === 'by-hand');
  assert.equal(found.name, 'by-hand');
});

test('a corrupted company.json does not bring the listing down', () => {
  const dir = resolve(COMPANIES_DIR, 'broken');
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'company.json'), '{ this is not json');
  const found = listCompanies().find((c) => c.slug === 'broken');
  assert.equal(found.name, 'broken');
});

/* The migration runs once, at startup, and must not happen again later -- there
   are companies already, and recreating from the legacy data would duplicate it. */
test('migrating does nothing when a company already exists', () => {
  writeFileSync(LEGACY_ORG, JSON.stringify({ people: { a: {} } }));
  assert.equal(migrateLegacy(), null);
});

test('each company\'s CSV and HTML go to different folders', () => {
  const a = pathsOf(createCompany('Export A').slug);
  const b = pathsOf(createCompany('Export B').slug);
  assert.notEqual(a.csv, b.csv);
  assert.notEqual(a.html, b.html);
  assert.ok(a.csv.startsWith(a.dir));
});

test('with no company at all, the paths fall back to the old data/', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-empty-'));
  const { active, org } = runIsolated(
    'console.log(JSON.stringify({ active: companies.activeCompany() ?? null, org: store.orgFile() }));',
    { CRAWLER_DATA_DIR: resolve(base, 'data'), CRAWLER_SESSION_DIR: resolve(base, '.session') },
  );
  assert.equal(active, null);
  assert.equal(org, resolve(base, 'data', 'org.json'));
});

test('the migration copies the old graph and leaves the original where it was', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-migrate-'));
  const data = resolve(base, 'data');
  mkdirSync(data, { recursive: true });
  writeFileSync(resolve(data, 'org.json'), JSON.stringify({ people: { a: {}, b: {} } }));

  const done = runIsolated('console.log(JSON.stringify(companies.migrateLegacy()));', {
    CRAWLER_DATA_DIR: data,
    CRAWLER_SESSION_DIR: resolve(base, '.session'),
  });

  assert.equal(done.data, true);
  assert.equal(done.people, 2);
  // The original stays: if the migration is wrong, nothing was lost.
  assert.ok(existsSync(resolve(data, 'org.json')));
  const copied = JSON.parse(readFileSync(resolve(data, 'companies', done.slug, 'org.json'), 'utf8'));
  assert.equal(Object.keys(copied.people).length, 2);
});

test('the migration moves the Chrome profile into the company', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-profile-'));
  const session = resolve(base, '.session');
  mkdirSync(resolve(session, 'Default'), { recursive: true });
  // Mark of a Chrome profile loose at the root, the way it used to be.
  writeFileSync(resolve(session, 'Local State'), '{}');

  const done = runIsolated('console.log(JSON.stringify(companies.migrateLegacy()));', {
    CRAWLER_DATA_DIR: resolve(base, 'data'),
    CRAWLER_SESSION_DIR: session,
  });

  assert.equal(done.profile, true);
  assert.equal(done.error, undefined);
  // The login still exists, now addressed to a company.
  assert.ok(existsSync(resolve(session, done.slug, 'Local State')));
  assert.ok(!existsSync(resolve(session, 'Local State')));
});

test('with nothing legacy, the migration does not invent a company', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-clean-'));
  const { done, count } = runIsolated(
    'console.log(JSON.stringify({ done: companies.migrateLegacy(), count: companies.listCompanies().length }));',
    { CRAWLER_DATA_DIR: resolve(base, 'data'), CRAWLER_SESSION_DIR: resolve(base, '.session') },
  );
  assert.equal(done, null);
  assert.equal(count, 0);
});

test('DATA_DIR and SESSION_DIR follow the environment, otherwise the tests would touch the real data', () => {
  assert.equal(DATA_DIR, resolve(BASE, 'data'));
  assert.equal(SESSION_DIR, resolve(BASE, '.session'));
});

/* The Teams UI varies by tenant and language. Without an override, the same
   selectors.json would have to serve every client -- and "Organisation", in
   French, matches none of the patterns calibrated here. */
test('without a file of its own, the selectors are the general ones', async () => {
  const { withCompanySelectors } = await import('../src/companies.js');
  const company = createCompany('No Selectors');
  setActiveCompany(company.slug);
  const base = { orgTabTriggers: ['a'], teamsUrl: 'https://x' };
  assert.deepEqual(withCompanySelectors(base), base);
});

test('the company\'s file replaces the whole list, and does not add to it', async () => {
  const { withCompanySelectors } = await import('../src/companies.js');
  const company = createCompany('With Selectors');
  setActiveCompany(company.slug);
  writeFileSync(
    pathsOf(company.slug).selectors,
    JSON.stringify({ orgTabTriggers: ['[role="tab"]:has-text("Organisation")'] }),
  );

  const merged = withCompanySelectors({ orgTabTriggers: ['a', 'b'], teamsUrl: 'https://x' });
  assert.deepEqual(merged.orgTabTriggers, ['[role="tab"]:has-text("Organisation")']);
  // What the company did not mention still comes from the general file.
  assert.equal(merged.teamsUrl, 'https://x');
  assert.equal(readCompany(company.slug).hasSelectors, true);
});

test('a broken company selectors.json does not bring the crawl down', async () => {
  const { withCompanySelectors } = await import('../src/companies.js');
  const company = createCompany('Broken Selectors');
  setActiveCompany(company.slug);
  writeFileSync(pathsOf(company.slug).selectors, 'this is not json');
  const base = { orgTabTriggers: ['a'] };
  assert.deepEqual(withCompanySelectors(base), base);
});

/* --- migration of the v0.2 layout (Portuguese names) to v0.3 --- */

function oldLayout(base) {
  const data = resolve(base, 'data');
  const dir = resolve(data, 'empresas', 'acme');
  mkdirSync(dir, { recursive: true });
  // The v0.2 file and key names are the point of these fixtures, so they stay in Portuguese.
  writeFileSync(
    resolve(dir, 'empresa.json'),
    JSON.stringify({ slug: 'acme', nome: 'Acme SA', criadaEm: '2026-01-02T00:00:00.000Z', pessoas: 7, ultimaColeta: '2026-02-03T00:00:00.000Z' }),
  );
  writeFileSync(resolve(dir, 'org.json'), JSON.stringify({ people: { a: {} } }));
  writeFileSync(resolve(dir, 'organograma.csv'), 'old csv');
  writeFileSync(resolve(dir, 'organograma.html'), 'old html');
  writeFileSync(resolve(dir, 'aplicacao.log'), 'old log');
  writeFileSync(resolve(dir, 'aplicacao-anterior.log'), 'previous log');
  writeFileSync(resolve(dir, 'diagnostico.txt'), 'old report');
  writeFileSync(resolve(data, 'empresa-ativa.json'), JSON.stringify({ slug: 'acme' }));
  return { data, dir };
}

test('the v0.2 migration renames the folder and files and reads the old empresa.json keys', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-v02-'));
  const { data } = oldLayout(base);

  const { migrated, company, active } = runIsolated(
    [
      'const migrated = companies.migrateLayout();',
      'console.log(JSON.stringify({ migrated, company: companies.readCompany("acme"), active: companies.activeCompany() }));',
    ].join('\n'),
    { CRAWLER_DATA_DIR: data, CRAWLER_SESSION_DIR: resolve(base, '.session') },
  );

  const current = resolve(data, 'companies', 'acme');
  assert.equal(migrated, 8, 'folder + active file + 6 company files');
  assert.ok(!existsSync(resolve(data, 'empresas')));
  assert.ok(!existsSync(resolve(data, 'empresa-ativa.json')));
  assert.ok(existsSync(resolve(data, 'active-company.json')));
  for (const name of ['company.json', 'org-chart.csv', 'org-chart.html', 'app.log', 'app-previous.log', 'diagnostic-report.txt', 'org.json']) {
    assert.ok(existsSync(resolve(current, name)), `missing ${name}`);
  }
  assert.equal(readFileSync(resolve(current, 'app.log'), 'utf8'), 'old log');
  for (const name of ['empresa.json', 'organograma.csv', 'organograma.html', 'aplicacao.log', 'aplicacao-anterior.log', 'diagnostico.txt']) {
    assert.ok(!existsSync(resolve(current, name)), `left over ${name}`);
  }

  // The old keys (nome, pessoas, ultimaColeta, criadaEm) are still readable.
  assert.equal(company.name, 'Acme SA');
  assert.equal(company.people, 7);
  assert.equal(company.lastCrawl, '2026-02-03T00:00:00.000Z');
  assert.equal(company.createdAt, '2026-01-02T00:00:00.000Z');
  assert.equal(company.crawled, true);
  assert.equal(active, 'acme');
});

test('the v0.2 migration never overwrites or deletes: if the new name exists, the old one stays', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-v02-conflict-'));
  const { data, dir } = oldLayout(base);
  // Someone had already created the new folder and an app.log by hand.
  const current = resolve(data, 'companies', 'acme');
  mkdirSync(current, { recursive: true });
  writeFileSync(resolve(current, 'app.log'), 'new log');
  writeFileSync(resolve(data, 'active-company.json'), JSON.stringify({ slug: 'other' }));

  const { migrated } = runIsolated(
    'console.log(JSON.stringify({ migrated: companies.migrateLayout() }));',
    { CRAWLER_DATA_DIR: data, CRAWLER_SESSION_DIR: resolve(base, '.session') },
  );

  // The old folder (empresas/) was not moved because companies/ already existed.
  assert.equal(migrated, 0);
  assert.ok(existsSync(resolve(dir, 'aplicacao.log')), 'the old one does not disappear');
  assert.equal(readFileSync(resolve(current, 'app.log'), 'utf8'), 'new log', 'the new one is not overwritten');
  assert.equal(JSON.parse(readFileSync(resolve(data, 'active-company.json'), 'utf8')).slug, 'other');
  assert.ok(existsSync(resolve(data, 'empresa-ativa.json')));
});

test('the v0.2 migration is idempotent: running it again moves nothing', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-v02-idem-'));
  const { data } = oldLayout(base);
  const roots = { CRAWLER_DATA_DIR: data, CRAWLER_SESSION_DIR: resolve(base, '.session') };
  const script = 'console.log(JSON.stringify({ migrated: companies.migrateLayout() }));';

  assert.equal(runIsolated(script, roots).migrated, 8);
  assert.equal(runIsolated(script, roots).migrated, 0);
});

test('migrateLegacy also migrates the v0.2 layout and does not create a new company on top', () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-v02-legacy-'));
  const { data } = oldLayout(base);

  const { done, list } = runIsolated(
    'console.log(JSON.stringify({ done: companies.migrateLegacy(), list: companies.listCompanies().map((c) => c.slug) }));',
    { CRAWLER_DATA_DIR: data, CRAWLER_SESSION_DIR: resolve(base, '.session') },
  );
  assert.equal(done, null);
  assert.deepEqual(list, ['acme']);
});

test('a new company.json is written with English keys, without the old ones', () => {
  const company = createCompany('New Keys');
  recordCrawl(company.slug, { people: 3, when: '2026-03-04T00:00:00.000Z' });
  const saved = JSON.parse(readFileSync(pathsOf(company.slug).company, 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['createdAt', 'lastCrawl', 'name', 'people', 'slug']);
  assert.equal(saved.name, 'New Keys');
  assert.equal(saved.people, 3);
});

test('updating an old company.json writes only the new keys', () => {
  const dir = resolve(COMPANIES_DIR, 'old-one');
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'company.json'), JSON.stringify({ slug: 'old-one', nome: 'Old One', pessoas: 1 }));
  renameCompany('old-one', 'Old One Renamed');
  const saved = JSON.parse(readFileSync(resolve(dir, 'company.json'), 'utf8'));
  assert.equal(saved.name, 'Old One Renamed');
  assert.equal(saved.people, 1);
  assert.equal(saved.nome, undefined);
  assert.equal(saved.pessoas, undefined);
});

test('clearCrawl forgets the crawl but keeps the name and the creation date', () => {
  const company = createCompany('Recollect');
  recordCrawl(company.slug, { people: 12 });
  const cleared = clearCrawl(company.slug);
  assert.equal(cleared.name, 'Recollect');
  assert.equal(cleared.lastCrawl, undefined);
  assert.equal(cleared.crawled, false);
  assert.equal(cleared.people, 0);
  assert.ok(cleared.createdAt);
});

/* --- the slug shape: isInside(root, root) is true, so '' or '.' used to BE the root --- */

test('pathsOf refuses every slug that is not of the shape slugify makes', () => {
  for (const slug of ['', '.', '..', 'acme/..', 'acme/.', 'A', 'Acme', 'a b', '-a', 'a-', 'a--b', 'a.b', '/abs', undefined, null, 7, 'a'.repeat(49)]) {
    assert.throws(() => pathsOf(slug), /Invalid company name/, String(slug));
  }
  assert.equal(pathsOf('contoso-2').slug, 'contoso-2');
  assert.equal(pathsOf(slugify('x'.repeat(100))).slug.length, 40);
  assert.equal(pathsOf(`${'x'.repeat(40)}-99`).slug.length, 43, 'room for the -N of a repeated long name');
});

test('removeCompany with an invalid slug throws and deletes nothing', () => {
  const company = createCompany('Must Survive');
  const paths = pathsOf(company.slug);
  mkdirSync(paths.profile, { recursive: true });
  for (const slug of ['', '.', 'acme/..']) {
    assert.throws(() => removeCompany(slug), /Invalid company name/);
  }
  assert.ok(existsSync(paths.dir));
  assert.ok(existsSync(paths.profile));
  assert.ok(existsSync(COMPANIES_DIR));
  assert.ok(existsSync(SESSION_DIR));
});

test('readCompany of an invalid slug is undefined, like an unknown one', () => {
  for (const slug of ['', '.', 'acme/..', 'A']) assert.equal(readCompany(slug), undefined);
});

test('a stray folder with a name slugify never makes does not bring the listing down', () => {
  mkdirSync(resolve(COMPANIES_DIR, 'My Notes'), { recursive: true });
  mkdirSync(resolve(COMPANIES_DIR, '.hidden'), { recursive: true });
  const slugs = listCompanies().map((c) => c.slug);
  assert.ok(!slugs.includes('My Notes'));
  assert.ok(!slugs.includes('.hidden'));
});

test('CRAWLER_COMPANY=. does not become the active company', () => {
  const before = process.env.CRAWLER_COMPANY;
  process.env.CRAWLER_COMPANY = '.';
  try {
    assert.notEqual(activeCompany(), '.');
  } finally {
    if (before === undefined) delete process.env.CRAWLER_COMPANY;
    else process.env.CRAWLER_COMPANY = before;
  }
});

/* --- the migration's parking folder: never deleted, never renamed over --- */

for (const name of ['.session-migrating', '.session-migrando']) {
  test(`the migration refuses to move the login when ${name} exists, and deletes nothing`, () => {
    const base = mkdtempSync(resolve(tmpdir(), 'crawler-leftover-'));
    const session = resolve(base, '.session');
    mkdirSync(resolve(session, 'Default'), { recursive: true });
    writeFileSync(resolve(session, 'Local State'), '{}');
    const leftover = resolve(base, name);
    mkdirSync(resolve(leftover, 'Default'), { recursive: true });
    writeFileSync(resolve(leftover, 'Default', 'Cookies'), 'the only copy');

    const done = runIsolated('console.log(JSON.stringify(companies.migrateLegacy()));', {
      CRAWLER_DATA_DIR: resolve(base, 'data'),
      CRAWLER_SESSION_DIR: session,
    });

    assert.equal(done.profile, false);
    assert.ok(done.error.includes(leftover), done.error);
    assert.equal(readFileSync(resolve(leftover, 'Default', 'Cookies'), 'utf8'), 'the only copy');
    assert.ok(existsSync(resolve(session, 'Local State')), 'the loose profile stays where it was');
  });
}
