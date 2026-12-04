/**
 * The companies this machine knows.
 *
 * There is no catalog in the code. The list is whatever is in data/companies/:
 * each user creates theirs when logging in, and the application shows what it
 * found. Two good consequences of that:
 *
 *  - the repository ships with an empty list, so not even the NAMES of clients
 *    get into git -- the project's golden rule extends itself;
 *  - everything about a client fits in two folders (data/companies/<slug> and
 *    .session/<slug>), so "delete what we have on this client" is an operation
 *    that can be proven complete.
 *
 * The <slug> is chosen once, at creation, and never changes. The display name
 * is a separate field and can be edited at will -- so renaming "Contoso" to
 * "Contoso Ltd." is writing one line in a JSON file, not moving folders that
 * hold a Chrome profile.
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  copyFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { DATA_DIR, SESSION_DIR, isInside } from './paths.js';

export const COMPANIES_DIR = resolve(DATA_DIR, 'companies');
const ACTIVE_FILE = resolve(DATA_DIR, 'active-company.json');

/** Where the data lived when there was only one company. See migrateLegacy(). */
export const LEGACY_ORG = resolve(DATA_DIR, 'org.json');
export const LEGACY_BACKUP = resolve(DATA_DIR, 'org-anterior.json');

const MAX_SLUG = 40;

/**
 * The only shape a slug may have: what slugify() produces, plus the "-2",
 * "-3"... that freeSlug() appends to a repeated name. Nothing else becomes a
 * folder -- not '', not '.', not 'acme/..', not 'Acme' -- because each of those
 * either resolves to the root itself or is not a name this code ever made.
 */
const SLUG_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLUG_ON_DISK = MAX_SLUG + 8;

export function isValidSlug(slug) {
  return typeof slug === 'string' && slug.length <= MAX_SLUG_ON_DISK && SLUG_SHAPE.test(slug);
}

/**
 * Turns the typed name into a folder name.
 *
 * Strips accents, lowercases and throws away everything that is not a letter or
 * a digit. The result never contains a slash, a dot or a space, so there is no
 * way for a company name to become a path out of the data area.
 */
export function slugify(name) {
  const clean = String(name ?? '')
    .normalize('NFD')
    // NFD splits the letter from its accent; this range is the loose accents.
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/, '');
  if (!clean) throw new Error('I need a name with at least one letter or digit.');
  return clean;
}

/**
 * Every path of a company, derived from the slug.
 *
 * Throws on any slug that is not of the shape above. The containment check
 * stays as a second lock, and it demands a STRICT child: isInside(root, root)
 * is true, so without `!== root` an empty slug would hand removeCompany the
 * folder of every company, and every login.
 */
export function pathsOf(slug) {
  if (!isValidSlug(slug)) throw new Error(`Invalid company name: ${JSON.stringify(slug)}`);
  const dir = resolve(COMPANIES_DIR, slug);
  const profile = resolve(SESSION_DIR, slug);
  if (
    dir === COMPANIES_DIR ||
    profile === SESSION_DIR ||
    !isInside(COMPANIES_DIR, dir) ||
    !isInside(SESSION_DIR, profile)
  ) {
    throw new Error(`Invalid company name: ${JSON.stringify(slug)}`);
  }
  return {
    slug,
    dir,
    profile,
    company: resolve(dir, 'company.json'),
    org: resolve(dir, 'org.json'),
    backups: resolve(dir, 'backups'),
    selectors: resolve(dir, 'selectors.json'),
    logo: resolve(dir, 'logo.png'),
    csv: resolve(dir, 'org-chart.csv'),
    html: resolve(dir, 'org-chart.html'),
  };
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** How many people there are in a graph file, without blowing up if it is broken. */
export function countPeople(file) {
  const graph = readJson(file);
  return graph?.people ? Object.keys(graph.people).length : undefined;
}

/**
 * The company.json with English keys, whether it comes in the current format or
 * the v0.2 one.
 *
 * Reads the new key and, when it is missing, the old one (nome, criadaEm,
 * ultimaColeta, pessoas). Writers always write the new ones, so an old file
 * becomes a new one on the first update, without both versions left side by
 * side.
 */
function readSaved(file) {
  const raw = readJson(file) ?? {};
  const out = {};
  const pick = (current, old) => raw[current] ?? raw[old];
  if (raw.slug !== undefined) out.slug = raw.slug;
  if (pick('name', 'nome') !== undefined) out.name = pick('name', 'nome');
  if (pick('createdAt', 'criadaEm') !== undefined) out.createdAt = pick('createdAt', 'criadaEm');
  if (pick('lastCrawl', 'ultimaColeta') !== undefined) out.lastCrawl = pick('lastCrawl', 'ultimaColeta');
  if (pick('people', 'pessoas') !== undefined) out.people = pick('people', 'pessoas');
  return out;
}

/**
 * A company the way the screen needs it.
 *
 * The company.json may not exist (folder created by hand) or be corrupted; in
 * both cases a useful card can still be shown, so the slug becomes the name.
 *
 * An invalid slug is undefined, the same as a company that does not exist:
 * listCompanies() reads whatever folders are on disk, and one stray ".git" or
 * "My Notes" folder must not bring the whole list down.
 */
export function readCompany(slug) {
  if (!isValidSlug(slug)) return undefined;
  const paths = pathsOf(slug);
  if (!existsSync(paths.dir)) return undefined;
  const saved = readSaved(paths.company);
  const people = saved.people ?? countPeople(paths.org);
  return {
    slug,
    name: saved.name || slug,
    createdAt: saved.createdAt,
    lastCrawl: saved.lastCrawl,
    people: people ?? 0,
    // There is a real difference between "not collected yet" and "collected and
    // found nobody". Without this distinction both become the same empty card.
    crawled: Boolean(saved.lastCrawl) || existsSync(paths.org),
    hasLogo: existsSync(paths.logo),
    hasSelectors: existsSync(paths.selectors),
  };
}

/** The list is what exists on disk, in alphabetical order of the display name. */
export function listCompanies() {
  if (!existsSync(COMPANIES_DIR)) return [];
  return readdirSync(COMPANIES_DIR)
    .filter((name) => {
      try {
        return statSync(resolve(COMPANIES_DIR, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .map((slug) => readCompany(slug))
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}

function freeSlug(base) {
  let slug = base;
  for (let n = 2; existsSync(resolve(COMPANIES_DIR, slug)); n += 1) slug = `${base}-${n}`;
  return slug;
}

export function createCompany(name) {
  const paths = pathsOf(freeSlug(slugify(name)));
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(
    paths.company,
    JSON.stringify({ slug: paths.slug, name: String(name).trim(), createdAt: new Date().toISOString() }, null, 2),
  );
  return readCompany(paths.slug);
}

/** Writes fields into company.json, keeping what was already there. */
function update(slug, fields) {
  const paths = pathsOf(slug);
  if (!existsSync(paths.dir)) throw new Error(`Unknown company: ${slug}`);
  const saved = { slug, ...readSaved(paths.company) };
  writeFileSync(paths.company, JSON.stringify({ ...saved, ...fields }, null, 2));
  return readCompany(slug);
}

/** Only the label changes. The folder stays the same, with the Chrome profile intact. */
export function renameCompany(slug, name) {
  const clean = String(name ?? '').trim();
  if (!clean) throw new Error('I need a name.');
  return update(slug, { name: clean });
}

export function recordCrawl(slug, { people, when = new Date().toISOString() } = {}) {
  return update(slug, { people, lastCrawl: when });
}

/**
 * Forgets that the company was ever collected, keeping its name and creation
 * date.
 *
 * `npm run clean -- --data` deletes the collected data but keeps company.json;
 * without this, the card would go on saying "58 people, collected" about a
 * company with no org chart left.
 */
export function clearCrawl(slug) {
  const paths = pathsOf(slug);
  if (!existsSync(paths.dir)) throw new Error(`Unknown company: ${slug}`);
  const { lastCrawl, people, ...kept } = { slug, ...readSaved(paths.company) };
  writeFileSync(paths.company, JSON.stringify(kept, null, 2));
  return readCompany(slug);
}

/**
 * Deletes everything of a company: the data and the login.
 *
 * It is exactly the company's two folders, and there is no copy of it anywhere
 * else -- that is the reason the design is one folder per company.
 */
export function removeCompany(slug) {
  // Throws on an invalid slug, before anything is deleted.
  const paths = pathsOf(slug);
  rmSync(paths.dir, { recursive: true, force: true });
  rmSync(paths.profile, { recursive: true, force: true });
  forgetActive(slug);
  return paths;
}

/**
 * Stops pointing at a company as the active one, if it was.
 *
 * Reads the file as it is, without checking that the folder exists, so it
 * still works AFTER the folder is gone -- activeCompany() would no longer
 * recognize the slug by then.
 */
export function forgetActive(slug) {
  if (readJson(ACTIVE_FILE)?.slug !== slug) return false;
  rmSync(ACTIVE_FILE, { force: true });
  return true;
}

/**
 * Which company is in use right now.
 *
 * It lives in a file, not in the server's memory, so that the command-line
 * tools (npm run export:csv, npm run render) work on the same company the
 * screen is showing. The CRAWLER_COMPANY variable takes precedence, to run a
 * command against another company without switching the one on screen.
 *
 * With `fallback: false` it returns only a company someone actually chose, and
 * undefined instead of guessing the first one in the list.
 */
export function activeCompany({ fallback = true } = {}) {
  // Both sources are text from outside: only a valid slug counts. Otherwise
  // CRAWLER_COMPANY=. would name COMPANIES_DIR itself, which does exist.
  const fromEnv = process.env.CRAWLER_COMPANY;
  if (isValidSlug(fromEnv) && existsSync(resolve(COMPANIES_DIR, fromEnv))) return fromEnv;
  const saved = readJson(ACTIVE_FILE)?.slug;
  if (isValidSlug(saved) && existsSync(resolve(COMPANIES_DIR, saved))) return saved;
  if (!fallback) return undefined;
  // The active one may have been deleted from outside. Falling back to the
  // first one is better than returning a slug that points to a folder that no
  // longer exists.
  return listCompanies()[0]?.slug;
}

export function setActiveCompany(slug) {
  if (!existsSync(pathsOf(slug).dir)) throw new Error(`Unknown company: ${slug}`);
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(ACTIVE_FILE, JSON.stringify({ slug }, null, 2));
  return slug;
}

/**
 * The paths of the active company, or null when there is none yet.
 *
 * Returning null instead of throwing is on purpose: on a fresh installation,
 * and before the migration, the server and the commands still have to start.
 * Callers fall back to the legacy path (data/org.json) while there is no
 * company.
 */
export function activePaths() {
  const slug = activeCompany();
  return slug ? pathsOf(slug) : null;
}

/**
 * An output subfolder inside the active company.
 *
 * Everything the tool writes while looking at a client's screen -- CSV, HTML,
 * diagnostic captures -- has to land inside that client's folder. If a single
 * one of those outputs stays in data/, the promise that "deleting this client
 * is deleting two folders" stops being true.
 */
export function companyPath(sub) {
  const active = activePaths();
  return resolve(active ? active.dir : DATA_DIR, sub);
}

/**
 * Lays the company's selectors over the general ones.
 *
 * The Teams UI changes by tenant and by language -- config/selectors.json
 * itself warns about that. A concrete example: orgTabTriggers matches
 * "Organiza" and "Organization", which covers Portuguese and English, but not
 * "Organisation". On a French tenant the collection would fail and look like a
 * defect of the tool.
 *
 * The merge is shallow on purpose. The values are lists of selectors in order
 * of preference; whoever overrides a list wants THEIR list, not theirs added to
 * another tenant's in an unpredictable position.
 */
export function withCompanySelectors(base) {
  const own = activePaths()?.selectors;
  if (!own || !existsSync(own)) return base;
  const extra = readJson(own);
  return extra ? { ...base, ...extra } : base;
}

/**
 * Where migrateLegacy() parks the loose profile for an instant, in v0.3 and in
 * v0.2. If one of them is still there, a migration was interrupted: it holds a
 * Chrome profile (cookies), and nothing here deletes it on its own.
 */
export const MIGRATION_LEFTOVERS = [`${SESSION_DIR}-migrating`, `${SESSION_DIR}-migrando`];

/** Marks of a Chrome profile sitting loose at the root of .session/, from the one-company days. */
const PROFILE_MARKS = ['Local State', 'Default', 'SingletonLock'];

function isOldProfile(dir) {
  return existsSync(dir) && PROFILE_MARKS.some((mark) => existsSync(resolve(dir, mark)));
}

/**
 * Renames only when the destination does not exist yet. Never deletes, never
 * overwrites. Returns true when it moved.
 */
function moveIfFree(from, to) {
  if (!existsSync(from) || existsSync(to)) return false;
  renameSync(from, to);
  return true;
}

/** Names version 0.2 used inside data/ and inside each company, and the current ones. */
const V02_COMPANIES_DIR = 'empresas';
const V02_ACTIVE_FILE = 'empresa-ativa.json';
const V02_COMPANY_FILES = [
  ['empresa.json', 'company.json'],
  ['organograma.csv', 'org-chart.csv'],
  ['organograma.html', 'org-chart.html'],
  ['aplicacao.log', 'app.log'],
  ['aplicacao-anterior.log', 'app-previous.log'],
  ['diagnostico.txt', 'diagnostic-report.txt'],
];

/**
 * Brings the v0.2 disk layout (Portuguese names) to the v0.3 one.
 *
 * It only renames, and only when the new name does not exist yet: if both exist
 * (someone changed things by hand), nothing is moved and the new name wins.
 * Nothing is deleted. Returns how many items were renamed.
 */
export function migrateLayout() {
  let moved = 0;
  try {
    if (moveIfFree(resolve(DATA_DIR, V02_COMPANIES_DIR), COMPANIES_DIR)) moved += 1;
    if (moveIfFree(resolve(DATA_DIR, V02_ACTIVE_FILE), ACTIVE_FILE)) moved += 1;
    if (!existsSync(COMPANIES_DIR)) return moved;
    for (const slug of readdirSync(COMPANIES_DIR)) {
      const dir = resolve(COMPANIES_DIR, slug);
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      for (const [from, to] of V02_COMPANY_FILES) {
        if (moveIfFree(resolve(dir, from), resolve(dir, to))) moved += 1;
      }
    }
  } catch {
    // Migrating is a convenience: if a rename fails, the application starts anyway.
  }
  return moved;
}

/**
 * Brings what exists today -- a loose org.json and .session -- into the first
 * company.
 *
 * Before that, it migrates the v0.2 layout (see migrateLayout).
 *
 * It does not run if there is any company already. It must be called when the
 * server starts, BEFORE any Chrome is opened: moving a profile in use would
 * corrupt the session.
 *
 * The data is COPIED, and the original in data/org.json stays where it is -- if
 * something here is wrong, nothing was lost. The Chrome profile, on the other
 * hand, is MOVED, not copied: it is hundreds of megabytes, and two copies of the
 * same profile are an invitation to log in on one and collect from the other.
 * If the move fails, the only loss is having to log in again once.
 */
export function migrateLegacy({ name = 'My company' } = {}) {
  migrateLayout();
  if (listCompanies().length > 0) return null;
  const hasData = existsSync(LEGACY_ORG);
  const hasProfile = isOldProfile(SESSION_DIR);
  if (!hasData && !hasProfile) return null;

  const company = createCompany(name);
  const paths = pathsOf(company.slug);
  const done = { slug: company.slug, name: company.name, data: false, backup: false, profile: false, error: undefined };

  if (hasData) {
    copyFileSync(LEGACY_ORG, paths.org);
    done.data = true;
    done.people = countPeople(paths.org) ?? 0;
    recordCrawl(company.slug, { people: done.people, when: readJson(paths.org)?.generatedAt });
  }

  if (existsSync(LEGACY_BACKUP)) {
    mkdirSync(paths.backups, { recursive: true });
    copyFileSync(LEGACY_BACKUP, resolve(paths.backups, 'org-legacy.json'));
    done.backup = true;
  }

  if (hasProfile) {
    // Renaming twice on the same partition is instant and does not duplicate
    // bytes: .session -> .session-migrating -> .session/<slug>.
    const intermediate = MIGRATION_LEFTOVERS[0];
    const leftover = MIGRATION_LEFTOVERS.find((path) => existsSync(path));
    if (leftover) {
      // An earlier migration stopped half way and that folder may be the only
      // copy of a login. It is never deleted, and never renamed over.
      done.error = `an interrupted migration left ${leftover}; move it away (it holds a Chrome login) and start again`;
      console.error(`[migration] not moving the login: ${done.error}`);
    } else {
      try {
        renameSync(SESSION_DIR, intermediate);
        mkdirSync(SESSION_DIR, { recursive: true });
        renameSync(intermediate, paths.profile);
        done.profile = true;
      } catch (error) {
        done.error = error?.message ?? String(error);
        restoreProfile(intermediate);
      }
    }
  }

  setActiveCompany(company.slug);
  return done;
}

/**
 * Puts the parked profile back at SESSION_DIR, so collection keeps working
 * without a new login.
 *
 * SESSION_DIR may exist already -- the mkdirSync above ran before the second
 * rename failed. An EMPTY one is just that mkdir and is removed (rmdir, which
 * refuses anything with content); one with content is left alone, and so is
 * the parked profile, with the reason logged.
 */
function restoreProfile(intermediate) {
  if (!existsSync(intermediate)) return;
  try {
    if (existsSync(SESSION_DIR)) {
      if (readdirSync(SESSION_DIR).length > 0) {
        console.error(`[migration] ${SESSION_DIR} is not empty; the login stays at ${intermediate}`);
        return;
      }
      rmdirSync(SESSION_DIR);
    }
    renameSync(intermediate, SESSION_DIR);
  } catch (error) {
    console.error(`[migration] could not put the login back; it stays at ${intermediate} (${error?.message ?? error})`);
  }
}
