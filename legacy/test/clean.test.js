import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/* `npm run clean` deletes recursively, so every test here runs on temporary
   roots set BEFORE the modules load -- paths.js reads them at import time. The
   real data/ and .session/ are never touched. */
const BASE = mkdtempSync(resolve(tmpdir(), 'crawler-clean-'));
process.env.CRAWLER_DATA_DIR = resolve(BASE, 'data');
process.env.CRAWLER_SESSION_DIR = resolve(BASE, '.session');
delete process.env.CRAWLER_COMPANY;

const { planClean, collectTargets, executeClean, KEEP_ON_DATA_CLEAN } = await import('../src/reset.js');
const { createCompany, pathsOf, setActiveCompany, recordCrawl, listCompanies, readCompany, activeCompany } =
  await import('../src/companies.js');
const { DATA_DIR, SESSION_DIR } = await import('../src/paths.js');

const SCRIPT = fileURLToPath(new URL('../src/reset.js', import.meta.url));

/** Starts each case from empty roots. They are temporary: safe to wipe. */
function freshRoots() {
  assert.ok(DATA_DIR.startsWith(BASE) && SESSION_DIR.startsWith(BASE), 'the roots must be temporary');
  rmSync(DATA_DIR, { recursive: true, force: true });
  rmSync(SESSION_DIR, { recursive: true, force: true });
}

/** A company with everything a real one has: data, outputs, settings and a login. */
function fullCompany(name) {
  const company = createCompany(name);
  const paths = pathsOf(company.slug);
  writeFileSync(paths.org, JSON.stringify({ people: { a: {}, b: {} } }));
  writeFileSync(paths.csv, 'name;email\n');
  writeFileSync(paths.html, '<html></html>');
  writeFileSync(resolve(paths.dir, 'app.log'), 'log with names');
  mkdirSync(paths.backups, { recursive: true });
  writeFileSync(resolve(paths.backups, 'org-1.json'), '{}');
  writeFileSync(paths.selectors, '{}');
  writeFileSync(paths.logo, 'png');
  mkdirSync(resolve(paths.profile, 'Default'), { recursive: true });
  writeFileSync(resolve(paths.profile, 'Default', 'Cookies'), 'cookies');
  recordCrawl(company.slug, { people: 2 });
  return paths;
}

const slugs = () => listCompanies().map((c) => c.slug);

/* --- the decision, without the disk --- */

test('with no flag the plan is the active company only, both kinds', () => {
  assert.deepEqual(planClean({ companies: ['contoso', 'fabrikam'], active: 'contoso', flags: {} }), {
    scope: 'company',
    slug: 'contoso',
    session: true,
    data: true,
  });
});

test('--session and --data pick one kind; both together mean both', () => {
  const base = { companies: ['contoso'], active: 'contoso' };
  assert.deepEqual(
    planClean({ ...base, flags: { session: true } }),
    { scope: 'company', slug: 'contoso', session: true, data: false },
  );
  assert.deepEqual(
    planClean({ ...base, flags: { data: true } }),
    { scope: 'company', slug: 'contoso', session: false, data: true },
  );
  assert.deepEqual(
    planClean({ ...base, flags: { session: true, data: true } }),
    { scope: 'company', slug: 'contoso', session: true, data: true },
  );
});

test('--company picks that company instead of the active one', () => {
  const plan = planClean({ companies: ['contoso', 'fabrikam'], active: 'contoso', flags: { company: 'fabrikam' } });
  assert.equal(plan.slug, 'fabrikam');
});

test('an unknown slug is an error that lists the companies that exist', () => {
  const plan = planClean({ companies: ['contoso', 'fabrikam'], active: 'contoso', flags: { company: '../..' } });
  assert.match(plan.error, /no company/);
  assert.deepEqual(plan.companies, ['contoso', 'fabrikam']);
  assert.equal(plan.slug, undefined);
});

test('--company with no slug is an error', () => {
  assert.ok(planClean({ companies: ['contoso'], active: 'contoso', flags: { company: true } }).error);
});

test('with no active company and no --company, the plan asks instead of guessing', () => {
  const plan = planClean({ companies: ['contoso', 'fabrikam'], active: undefined, flags: {} });
  assert.match(plan.error, /no active company/);
  assert.deepEqual(plan.companies, ['contoso', 'fabrikam']);
});

test('--all with --company is rejected', () => {
  const plan = planClean({ companies: ['contoso'], active: 'contoso', flags: { all: true, company: 'contoso' } });
  assert.match(plan.error, /cannot be used together/);
});

/* v0.2 spelled the kind flags in Portuguese. Ignoring "--sessao" would quietly
   turn "only the login" into "the login and the data". */
test('an unknown flag is refused instead of ignored', () => {
  const plan = planClean({ companies: ['contoso'], active: 'contoso', flags: { sessao: true } });
  assert.match(plan.error, /Unknown option: --sessao/);
});

test('--all is every company, whatever the active one is', () => {
  assert.deepEqual(planClean({ companies: [], active: undefined, flags: { all: true } }), {
    scope: 'all',
    session: true,
    data: true,
  });
});

/* --- the deletion, on temporary roots --- */

test('by default only the active company goes, and the other one is untouched', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  const fabrikam = fullCompany('Fabrikam');
  setActiveCompany(contoso.slug);

  const plan = planClean({ companies: slugs(), active: activeCompany({ fallback: false }), flags: {} });
  executeClean(plan);

  assert.ok(!existsSync(contoso.dir));
  assert.ok(!existsSync(contoso.profile));
  assert.ok(existsSync(fabrikam.org));
  assert.ok(existsSync(resolve(fabrikam.profile, 'Default', 'Cookies')));
  assert.deepEqual(slugs(), [fabrikam.slug]);
  // removeCompany forgets the active one: the file does not point at a ghost.
  assert.ok(!existsSync(resolve(DATA_DIR, 'active-company.json')));
});

test('--company deletes that company and not the active one', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  const fabrikam = fullCompany('Fabrikam');
  setActiveCompany(contoso.slug);

  executeClean(planClean({ companies: slugs(), active: contoso.slug, flags: { company: fabrikam.slug } }));

  assert.ok(!existsSync(fabrikam.dir));
  assert.ok(!existsSync(fabrikam.profile));
  assert.ok(existsSync(contoso.org));
  assert.ok(existsSync(contoso.profile));
  assert.equal(activeCompany({ fallback: false }), contoso.slug);
});

test('--data keeps company.json, selectors.json and logo.png, and the login', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  setActiveCompany(contoso.slug);

  const plan = planClean({ companies: slugs(), active: contoso.slug, flags: { data: true } });
  const { deleted, failed } = executeClean(plan);

  assert.deepEqual(failed, []);
  assert.deepEqual(readdirSync(contoso.dir).sort(), [...KEEP_ON_DATA_CLEAN].sort());
  assert.ok(deleted.includes(contoso.org), 'the report names the real absolute path');
  assert.ok(existsSync(resolve(contoso.profile, 'Default', 'Cookies')), 'the login stays');
  // The company stays in the list, and starts its collection from zero.
  assert.deepEqual(slugs(), [contoso.slug]);
  const card = readCompany(contoso.slug);
  assert.equal(card.name, 'Contoso');
  assert.equal(card.crawled, false);
  assert.equal(card.people, 0);
  assert.equal(activeCompany({ fallback: false }), contoso.slug);
});

test('--session deletes only the login', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  setActiveCompany(contoso.slug);

  executeClean(planClean({ companies: slugs(), active: contoso.slug, flags: { session: true } }));

  assert.ok(!existsSync(contoso.profile));
  assert.ok(existsSync(contoso.org));
  assert.ok(existsSync(contoso.company));
});

test('--all deletes the whole data/ and .session/', () => {
  freshRoots();
  fullCompany('Contoso');
  fullCompany('Fabrikam');

  const plan = planClean({ companies: slugs(), active: undefined, flags: { all: true } });
  const { targets } = collectTargets(plan);
  // The real paths, not "data/" whatever the roots are: what is typed "delete"
  // for is what is shown.
  assert.deepEqual(targets.map((t) => t.label), [DATA_DIR + sep, SESSION_DIR + sep]);
  executeClean(plan);

  assert.ok(!existsSync(DATA_DIR));
  assert.ok(!existsSync(SESSION_DIR));
});

test('nothing to delete gives an empty list, not an error', () => {
  freshRoots();
  const contoso = createCompany('Contoso');
  const plan = planClean({ companies: slugs(), active: contoso.slug, flags: { session: true } });
  assert.deepEqual(collectTargets(plan).targets, []);
  assert.deepEqual(executeClean(plan), { deleted: [], failed: [] });
});

/* A link inside a company's folder, or a company folder that is itself a link,
   points somewhere the user chose. Cleaning must refuse and delete NOTHING --
   not even the targets that were safe. */
test('a symbolic link among the targets makes the whole clean refuse', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  const outside = mkdtempSync(resolve(tmpdir(), 'crawler-clean-outside-'));
  writeFileSync(resolve(outside, 'precious.txt'), 'must survive');
  rmSync(contoso.backups, { recursive: true, force: true });
  symlinkSync(outside, contoso.backups);

  const plan = planClean({ companies: slugs(), active: contoso.slug, flags: { data: true } });
  const { refused } = collectTargets(plan);
  assert.equal(refused.length, 1);
  assert.match(refused[0].reason, /symbolic link/);

  assert.throws(() => executeClean(plan), /Refusing to delete anything/);
  assert.ok(existsSync(resolve(outside, 'precious.txt')));
  assert.ok(existsSync(contoso.org), 'the safe targets were not deleted either');
});

test('a company folder that is a link to elsewhere is refused', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  const outside = mkdtempSync(resolve(tmpdir(), 'crawler-clean-elsewhere-'));
  writeFileSync(resolve(outside, 'org.json'), '{}');
  rmSync(contoso.dir, { recursive: true, force: true });
  symlinkSync(outside, contoso.dir);

  for (const flags of [{}, { data: true }]) {
    const plan = planClean({ companies: slugs(), active: contoso.slug, flags });
    assert.throws(() => executeClean(plan), /Refusing/);
  }
  assert.ok(existsSync(resolve(outside, 'org.json')));
  assert.ok(existsSync(contoso.profile));
});

test('a login folder that is a link is refused', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  const outside = mkdtempSync(resolve(tmpdir(), 'crawler-clean-profile-'));
  rmSync(contoso.profile, { recursive: true, force: true });
  symlinkSync(outside, contoso.profile);

  const plan = planClean({ companies: slugs(), active: contoso.slug, flags: { session: true } });
  assert.throws(() => executeClean(plan), /Refusing/);
  assert.ok(existsSync(outside));
});

/* --- end to end, as `npm run clean` runs it --- */

function runClean(args, roots, input = '') {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, CRAWLER_DATA_DIR: roots.data, CRAWLER_SESSION_DIR: roots.session, CRAWLER_COMPANY: '' },
    encoding: 'utf8',
    input,
  });
}

/** Two companies on roots of their own, written by hand: the child process reads them fresh. */
function childRoots() {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-clean-cli-'));
  const roots = { data: resolve(base, 'data'), session: resolve(base, '.session') };
  for (const slug of ['contoso', 'fabrikam']) {
    const dir = resolve(roots.data, 'companies', slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, 'company.json'), JSON.stringify({ slug, name: slug }));
    writeFileSync(resolve(dir, 'org.json'), '{"people":{}}');
    mkdirSync(resolve(roots.session, slug), { recursive: true });
    writeFileSync(resolve(roots.session, slug, 'Cookies'), 'c');
  }
  return roots;
}

test('end to end: --company <slug> --yes deletes that company only', () => {
  const roots = childRoots();
  const r = runClean(['--company', 'fabrikam', '--yes'], roots);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`deleted: ${resolve(roots.data, 'companies', 'fabrikam')}${sep}`), r.stdout);
  assert.ok(!existsSync(resolve(roots.data, 'companies', 'fabrikam')));
  assert.ok(!existsSync(resolve(roots.session, 'fabrikam')));
  assert.ok(existsSync(resolve(roots.data, 'companies', 'contoso', 'org.json')));
  assert.ok(existsSync(resolve(roots.session, 'contoso', 'Cookies')));
});

test('end to end: with no active company it lists the companies, exits 1 and deletes nothing', () => {
  const roots = childRoots();
  const r = runClean(['--yes'], roots);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /contoso/);
  assert.match(r.stdout, /fabrikam/);
  assert.match(r.stdout, /--company <slug>/);
  assert.ok(existsSync(resolve(roots.data, 'companies', 'contoso', 'org.json')));
  assert.ok(existsSync(resolve(roots.data, 'companies', 'fabrikam', 'org.json')));
});

test('end to end: an unknown slug exits 1 and deletes nothing', () => {
  const roots = childRoots();
  const r = runClean(['--company', 'northwind', '--yes'], roots);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no company "northwind"/);
  assert.equal(readdirSync(resolve(roots.data, 'companies')).length, 2);
});

test('end to end: --all with --company exits 1 and deletes nothing', () => {
  const roots = childRoots();
  const r = runClean(['--all', '--company', 'contoso', '--yes'], roots);
  assert.equal(r.status, 1);
  assert.ok(existsSync(roots.data));
  assert.ok(existsSync(roots.session));
});

test('end to end: without --yes, an answer other than "delete" cancels', () => {
  const roots = childRoots();
  writeFileSync(resolve(roots.data, 'active-company.json'), JSON.stringify({ slug: 'contoso' }));
  const r = runClean([], roots, 'no\n');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /type "delete"/);
  assert.match(r.stdout, /Canceled/);
  assert.ok(existsSync(resolve(roots.data, 'companies', 'contoso', 'org.json')));
});

test('end to end: --all says plainly that it is every company', () => {
  const roots = childRoots();
  const r = runClean(['--all', '--yes'], roots);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /EVERY company/);
  assert.ok(!existsSync(roots.data));
  assert.ok(!existsSync(roots.session));
});

/* --- the command line, read strictly (npm eats flags given without "--") --- */

const { parseCleanArgs, forbiddenReason, profileLock } = await import('../src/reset.js');
const { MIGRATION_LEFTOVERS } = await import('../src/companies.js');

/** Every file under a root, so "deleted nothing" is checked byte for byte, not by one sample. */
function inventory(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const full = resolve(d, name.name);
      out.push(full);
      if (name.isDirectory()) walk(full);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}
const snapshot = (roots) => [...inventory(roots.data), ...inventory(roots.session)];

test('parseCleanArgs: a loose word is refused, not dropped', () => {
  assert.match(parseCleanArgs(['contoso'], {}).error, /Unexpected argument: "contoso"/);
  assert.match(parseCleanArgs(['--session', 'extra'], {}).error, /Unexpected argument/);
  assert.match(parseCleanArgs(['--'], {}).error, /Unexpected argument/);
});

test('parseCleanArgs: an on/off flag is only bare or =true', () => {
  assert.deepEqual(parseCleanArgs(['--yes', '--session=true'], {}), { flags: { yes: true, session: true } });
  for (const bad of ['--yes=no', '--yes=false', '--all=1', '--data=', '--session=yes']) {
    assert.match(parseCleanArgs([bad], {}).error, /takes no value/, bad);
  }
});

test('parseCleanArgs: --company takes the next word or =value', () => {
  assert.deepEqual(parseCleanArgs(['--company', 'contoso'], {}).flags, { company: 'contoso' });
  assert.deepEqual(parseCleanArgs(['--company=contoso'], {}).flags, { company: 'contoso' });
  assert.equal(parseCleanArgs(['--company', '--yes'], {}).flags.company, true);
  assert.match(parseCleanArgs(['--company', 'a', '--company', 'b'], {}).error, /twice/);
});

test('parseCleanArgs: npm_config_* of a clean flag means npm ate it', () => {
  for (const name of ['session', 'data', 'company', 'all', 'yes']) {
    const { error } = parseCleanArgs([], { [`npm_config_${name}`]: 'true' });
    assert.match(error, /npm run clean -- /, name);
  }
  assert.deepEqual(parseCleanArgs([], { npm_config_session: '' }), { flags: {} });
});

test('end to end: a positional slug exits 1 and deletes nothing (not even the active company)', () => {
  const roots = childRoots();
  writeFileSync(resolve(roots.data, 'active-company.json'), JSON.stringify({ slug: 'contoso' }));
  const before = snapshot(roots);
  const r = runClean(['fabrikam', '--yes'], roots);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unexpected argument/);
  assert.deepEqual(snapshot(roots), before);
});

test('end to end: npm_config_session=true (npm run clean --session) exits 1 and deletes nothing', () => {
  const roots = childRoots();
  writeFileSync(resolve(roots.data, 'active-company.json'), JSON.stringify({ slug: 'contoso' }));
  const before = snapshot(roots);
  const r = spawnSync(process.execPath, [SCRIPT, '--yes'], {
    env: { ...process.env, CRAWLER_DATA_DIR: roots.data, CRAWLER_SESSION_DIR: roots.session, CRAWLER_COMPANY: '', npm_config_session: 'true' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /npm run clean -- --session/);
  assert.deepEqual(snapshot(roots), before);
});

test('end to end: --yes=no exits 1 and deletes nothing', () => {
  const roots = childRoots();
  writeFileSync(resolve(roots.data, 'active-company.json'), JSON.stringify({ slug: 'contoso' }));
  const before = snapshot(roots);
  const r = runClean(['--yes=no'], roots);
  assert.equal(r.status, 1);
  assert.deepEqual(snapshot(roots), before);
});

/* --- the places no clean may delete --- */

test('forbiddenReason: the disk, the home, the project and its parts', () => {
  const home = mkdtempSync(resolve(tmpdir(), 'crawler-clean-home-'));
  const root = resolve(home, 'tools', 'crawler');
  const options = { home, root };
  assert.match(forbiddenReason('/', options), /root of the disk/);
  assert.match(forbiddenReason(home, options), /home folder/);
  assert.match(forbiddenReason(resolve(home, '..'), options), /home folder/);
  assert.match(forbiddenReason(root, options), /project folder/);
  assert.match(forbiddenReason(resolve(root, '..'), options), /project folder/);
  assert.match(forbiddenReason(resolve(root, 'src'), options), /part of the project/);
  assert.match(forbiddenReason(resolve(root, 'node_modules', 'x'), options), /part of the project/);
  assert.equal(forbiddenReason(resolve(root, 'data'), options), undefined);
  assert.equal(forbiddenReason(resolve(root, '.session', 'contoso'), options), undefined);
  assert.equal(forbiddenReason(resolve(home, 'elsewhere', 'data'), options), undefined);
});

test('end to end: CRAWLER_DATA_DIR = HOME with --all --yes exits 1 and deletes nothing', () => {
  const home = mkdtempSync(resolve(tmpdir(), 'crawler-clean-fakehome-'));
  writeFileSync(resolve(home, 'precious.txt'), 'must survive');
  mkdirSync(resolve(home, 'Documents'));
  writeFileSync(resolve(home, 'Documents', 'thesis.txt'), 'must survive');
  const before = inventory(home);
  const r = spawnSync(process.execPath, [SCRIPT, '--all', '--yes'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CRAWLER_DATA_DIR: home, CRAWLER_SESSION_DIR: resolve(home, 'sessions-elsewhere'), CRAWLER_COMPANY: '' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /home folder/);
  assert.deepEqual(inventory(home), before);
});

test('end to end: the preview names the real absolute paths', () => {
  const roots = childRoots();
  const r = runClean(['--all'], roots, 'no\n');
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes(roots.data + sep), r.stdout);
  assert.ok(r.stdout.includes(roots.session + sep), r.stdout);
});

/* --- a login Chrome has open --- */

test('a profile with a Chrome SingletonLock is refused, and so is --all', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  // On macOS and Linux it is a link to "<host>-<pid>", which does not exist.
  symlinkSync('somehost-12345', resolve(contoso.profile, 'SingletonLock'));
  assert.ok(profileLock(contoso.profile));

  for (const flags of [{}, { session: true }, { all: true }]) {
    const plan = planClean({ companies: slugs(), active: contoso.slug, flags });
    assert.match(collectTargets(plan).refused.map((r) => r.reason).join(), /in use by Chrome/, JSON.stringify(flags));
    assert.throws(() => executeClean(plan), /Refusing/);
  }
  assert.ok(existsSync(contoso.org));
  assert.ok(existsSync(resolve(contoso.profile, 'Default', 'Cookies')));

  // --data does not touch the login, so the lock does not stop it.
  const plan = planClean({ companies: slugs(), active: contoso.slug, flags: { data: true } });
  assert.deepEqual(collectTargets(plan).refused, []);
});

test('the Windows lockfile counts too', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  writeFileSync(resolve(contoso.profile, 'lockfile'), '');
  const plan = planClean({ companies: slugs(), active: contoso.slug, flags: { session: true } });
  assert.throws(() => executeClean(plan), /in use by Chrome/);
  assert.ok(existsSync(contoso.profile));
});

/* --- a delete that fails half way is reported, not hidden --- */

test('a target that fails is reported, the others still go, and --data does not claim success', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  const plan = planClean({ companies: slugs(), active: contoso.slug, flags: { data: true } });
  const remove = (path) => {
    if (path === contoso.org) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    rmSync(path, { recursive: true, force: true });
  };
  const { deleted, failed } = executeClean(plan, { remove });

  assert.deepEqual(failed, [{ label: contoso.org, error: 'EBUSY' }]);
  assert.ok(deleted.includes(contoso.csv));
  assert.ok(!existsSync(contoso.csv));
  assert.ok(existsSync(contoso.org));
  // clearCrawl did not run: the card does not say "not collected" over data still there.
  assert.equal(readCompany(contoso.slug).crawled, true);
});

test('a company whose login fails to delete stays the active one', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  setActiveCompany(contoso.slug);
  const plan = planClean({ companies: slugs(), active: contoso.slug, flags: {} });
  const remove = (path) => {
    if (path === contoso.profile) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    rmSync(path, { recursive: true, force: true });
  };
  const { failed } = executeClean(plan, { remove });
  assert.equal(failed.length, 1);
  assert.ok(existsSync(resolve(DATA_DIR, 'active-company.json')));
});

/* --- what an interrupted migration left behind --- */

test('a migration leftover is a warning for one company and a target for --all', () => {
  freshRoots();
  const contoso = fullCompany('Contoso');
  const [migrating, migrando] = MIGRATION_LEFTOVERS;
  for (const dir of [migrating, migrando]) {
    mkdirSync(resolve(dir, 'Default'), { recursive: true });
    writeFileSync(resolve(dir, 'Default', 'Cookies'), 'old cookies');
  }
  try {
    const one = collectTargets(planClean({ companies: slugs(), active: contoso.slug, flags: { session: true } }));
    assert.equal(one.warnings.length, 2);
    assert.ok(one.warnings[0].includes(migrating));
    assert.ok(!one.targets.some((t) => t.kind === 'leftover'));

    const all = planClean({ companies: slugs(), active: undefined, flags: { all: true } });
    const { targets } = collectTargets(all);
    assert.deepEqual(targets.filter((t) => t.kind === 'leftover').map((t) => t.path), [migrating, migrando]);
    executeClean(all);
    assert.ok(!existsSync(migrating));
    assert.ok(!existsSync(migrando));
  } finally {
    rmSync(migrating, { recursive: true, force: true });
    rmSync(migrando, { recursive: true, force: true });
  }
});

test('a migration leftover that is a link is refused by --all', () => {
  freshRoots();
  fullCompany('Contoso');
  const outside = mkdtempSync(resolve(tmpdir(), 'crawler-clean-leftover-'));
  writeFileSync(resolve(outside, 'precious.txt'), 'must survive');
  const [migrating] = MIGRATION_LEFTOVERS;
  symlinkSync(outside, migrating);
  try {
    const plan = planClean({ companies: slugs(), active: undefined, flags: { all: true } });
    assert.throws(() => executeClean(plan), /symbolic link/);
    assert.ok(existsSync(resolve(outside, 'precious.txt')));
    assert.ok(existsSync(DATA_DIR));
  } finally {
    rmSync(migrating, { force: true });
  }
});

/* --- a disk that ignores case (APFS, NTFS) --- */

const caseBlind = existsSync(BASE.toUpperCase());

test('forbiddenReason: home and project in another case are still refused', { skip: !caseBlind && 'case-sensitive disk' }, () => {
  const home = mkdtempSync(resolve(tmpdir(), 'crawler-clean-casehome-'));
  const root = resolve(home, 'tools', 'crawler');
  mkdirSync(resolve(root, 'src'), { recursive: true });
  const options = { home, root };
  assert.match(forbiddenReason(home.toUpperCase(), options), /home folder/);
  assert.match(forbiddenReason(root.toUpperCase(), options), /project folder/);
  assert.match(forbiddenReason(resolve(root.toUpperCase(), 'SRC'), options), /part of the project/);
  assert.match(forbiddenReason(resolve(root.toUpperCase(), 'Src', 'new-file'), options), /part of the project/);
  assert.equal(forbiddenReason(resolve(root.toUpperCase(), 'data'), options), undefined);
});

test('end to end: CRAWLER_DATA_DIR = HOME in other letters exits 1 and deletes nothing', { skip: !caseBlind && 'case-sensitive disk' }, () => {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-clean-casefake-'));
  const home = resolve(base, 'fakehome');
  mkdirSync(home);
  writeFileSync(resolve(home, 'precious.txt'), 'must survive');
  const before = inventory(home);
  const r = spawnSync(process.execPath, [SCRIPT, '--all', '--yes'], {
    env: { ...process.env, HOME: home, CRAWLER_DATA_DIR: resolve(base, 'FAKEHOME'), CRAWLER_SESSION_DIR: resolve(base, 's'), CRAWLER_COMPANY: '' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /home folder/);
  assert.deepEqual(inventory(home), before);
});

test('end to end: CRAWLER_SESSION_DIR = the project in upper case exits 1 and leaves src/ alone', { skip: !caseBlind && 'case-sensitive disk' }, () => {
  const roots = childRoots();
  const project = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
  writeFileSync(resolve(roots.data, 'companies', 'contoso', 'company.json'), '{}');
  mkdirSync(resolve(roots.data, 'companies', 'src'));
  writeFileSync(resolve(roots.data, 'active-company.json'), JSON.stringify({ slug: 'src' }));
  const r = spawnSync(process.execPath, [SCRIPT, '--session', '--yes'], {
    env: { ...process.env, CRAWLER_DATA_DIR: roots.data, CRAWLER_SESSION_DIR: project.toUpperCase(), CRAWLER_COMPANY: '' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /project folder/);
  assert.ok(existsSync(resolve(project, 'src', 'reset.js')));
});

test('collectTargets refuses --all when HOME is the data root in other letters', { skip: !caseBlind && 'case-sensitive disk' }, () => {
  freshRoots();
  fullCompany('Contoso');
  const before = process.env.HOME;
  process.env.HOME = DATA_DIR.toUpperCase();
  try {
    const { targets, refused } = collectTargets(planClean({ companies: slugs(), active: undefined, flags: { all: true } }));
    assert.deepEqual(targets, []);
    assert.match(refused.map((r) => r.reason).join(), /home folder/);
  } finally {
    process.env.HOME = before;
  }
  assert.ok(existsSync(DATA_DIR));
});
