/**
 * Builds the installable package of the extension.
 *
 *   npm run package
 *
 * Output (in dist/):
 *   teams-org-chart-extension-v<version>.zip    manifest.json at the ZIP ROOT. This is
 *                                               what the Chrome Web Store wants, and
 *                                               what colleagues unzip for "Load unpacked".
 *   teams-org-chart-extension-v<version>/       the same files, already unzipped.
 *
 * Same approach as the v0.3.1 bundler (legacy/src/bundle.js): an INCLUSION list. A new
 * file only travels if someone names it here. An exclusion list errs on the side of
 * leaking; this one errs on the side of missing a file, and a missing file is caught
 * below (every import and <script>/<link> reference must resolve inside the package).
 *
 * Second lock: the whole extension folder (except test/ and tools/) is scanned, and the
 * build is refused if anything looks like personal data (org.json, *.csv, data/,
 * .session/, logs...) or is a symlink, even if it was not in the inclusion list.
 */
import { readdirSync, lstatSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildZip } from './zip.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, '..');
export const EXTENSION_DIR = join(REPO, 'extension');

/** What goes in. Exact files, or "dir/*.ext" (one level, no recursion). */
export const INCLUDE = [
  'manifest.json',
  'background.js',
  'content.js',
  'popup.html',
  'popup.js',
  'popup.css',
  'app.html',
  'app.js',
  'app.css',
  'api-shim.js',
  'router.js',
  'core/*.js',
  'driver/*.js',
  'config/selectors.json',
  'icons/*.png',
];

/** Folders that never travel and are not even scanned by the guard. */
const NOT_SHIPPED_DIRS = new Set(['test', 'tools']);
const HIDDEN = /^\.|^node_modules$|^dist$/;

/** The second lock, carried over from v0.3.1 (legacy/src/bundle.js). */
export const FORBIDDEN = [
  { rule: /(^|\/)data(\/|$)/i, reason: 'is a collections folder (data about real people)' },
  { rule: /(^|\/)\.session(\/|$)/i, reason: 'is a browser profile with a Teams login' },
  { rule: /(^|\/)node_modules(\/|$)/i, reason: 'can be reinstalled and is huge' },
  { rule: /\.log$/i, reason: "is a run log, with colleagues' names on every line" },
  { rule: /\.env/i, reason: 'holds environment variables, which may contain secrets' },
  { rule: /(^|\/)org(-anterior)?\.json$/i, reason: 'is a collected org chart' },
  { rule: /(^|\/)org-[^/]*\.json$/i, reason: 'is a backup of a collected org chart' },
  { rule: /(^|\/)(backups|discovery|diagnostics)(\/|$)/i, reason: 'holds backups or screen captures of a client' },
  { rule: /(^|\/)logo\.png$/i, reason: "is a client's logo" },
  { rule: /(^|\/)(diagnostic-report|diagnostico)\.txt$/i, reason: 'is a diagnostic report' },
  { rule: /(^|\/)responses\.json$/i, reason: 'is a record of network responses' },
  { rule: /(^|\/)(company|empresa)\.json$/i, reason: 'identifies a client' },
  { rule: /(^|\/)(org-chart|organograma)\.(csv|html)$/i, reason: 'is an exported org chart' },
  { rule: /\.(csv|xlsx)$/i, reason: 'is a spreadsheet' },
];

/** Returns the paths that may never leave this machine. Empty = OK. */
export function checkPaths(paths) {
  const blocked = [];
  for (const path of paths) {
    const target = path.replaceAll('\\', '/');
    for (const { rule, reason } of FORBIDDEN) {
      if (rule.test(target)) {
        blocked.push({ path: target, reason });
        break;
      }
    }
  }
  return blocked;
}

/** Walks the extension folder (skipping test/, tools/ and hidden files). Refuses symlinks. */
function scan(root) {
  const files = [];
  const symlinks = [];
  const walk = (rel) => {
    const abs = resolve(root, rel);
    const info = lstatSync(abs);
    if (info.isSymbolicLink()) return symlinks.push(rel);
    if (info.isFile()) return files.push({ relative: rel.replaceAll('\\', '/'), absolute: abs, size: info.size, date: info.mtime });
    if (!info.isDirectory()) return;
    for (const name of readdirSync(abs).sort()) {
      if (HIDDEN.test(name)) continue;
      if (!rel && NOT_SHIPPED_DIRS.has(name)) continue;
      walk(rel ? join(rel, name) : name);
    }
  };
  walk('');
  return { files, symlinks };
}

/** Applies the inclusion list to the scanned files. */
function select(files) {
  const matches = (pattern, rel) => {
    if (!pattern.includes('*')) return pattern === rel;
    const dir = posix.dirname(pattern);
    const ext = posix.basename(pattern).slice(1); // "*.js" -> ".js"
    return posix.dirname(rel) === dir && rel.endsWith(ext);
  };
  return files.filter((f) => INCLUDE.some((p) => matches(p, f.relative)));
}

/** Local files a source file points at: static/dynamic imports, <script src>, <link href>, getURL(). */
export function referencesOf(relative, text) {
  const refs = new Set();
  if (relative.endsWith('.js')) {
    for (const m of text.matchAll(/\b(?:import|export)\b[^'"`;()]*?\bfrom\s*['"]([^'"]+)['"]/g)) refs.add(m[1]);
    for (const m of text.matchAll(/\bimport\s*['"]([^'"]+)['"]/g)) refs.add(m[1]);
    for (const m of text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) refs.add(m[1]);
    for (const m of text.matchAll(/getURL\(\s*['"]([^'"]+)['"]\s*\)/g)) refs.add(`/${m[1]}`);
  } else if (relative.endsWith('.html')) {
    for (const m of text.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) refs.add(m[1]);
    for (const m of text.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)) refs.add(m[1]);
  }
  return [...refs].filter((r) => !/^(https?:|data:|chrome:|chrome-extension:|#)/.test(r));
}

/** Width and height from a PNG IHDR, or null when the bytes are not a PNG. */
function pngDimensions(buffer) {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 26 || !buffer.subarray(0, 8).equals(png) || buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function validate(files) {
  const byName = new Map(files.map((f) => [f.relative, f]));
  const problems = [];

  // manifest
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(byName.get('manifest.json').absolute, 'utf8'));
  } catch (error) {
    throw new Error(`manifest.json is missing or does not parse: ${error.message}`);
  }
  if (manifest.manifest_version !== 3) problems.push('manifest_version must be 3');
  if (!manifest.name) problems.push('manifest has no name');
  if (!/^\d+(\.\d+){1,3}$/.test(String(manifest.version))) problems.push(`version "${manifest.version}" is not semver-like (1.2.3)`);
  const description = String(manifest.description ?? '');
  if (!description) problems.push('manifest has no description');
  if (description.length > 132) problems.push(`description is ${description.length} chars, the Web Store limit is 132`);
  for (const [declared, iconPath] of Object.entries(manifest.icons ?? {})) {
    const file = byName.get(iconPath);
    if (!file) continue;
    const dim = pngDimensions(readFileSync(file.absolute));
    const expected = Number(declared);
    if (!dim || dim.width !== expected || dim.height !== expected) {
      const actual = dim ? `${dim.width}x${dim.height}` : 'not a PNG';
      problems.push(`icon ${iconPath} is ${actual}, manifest declares ${declared}x${declared}`);
    }
  }

  const manifestPaths = [
    manifest.background?.service_worker,
    manifest.side_panel?.default_path,
    manifest.action?.default_popup,
    manifest.options_page,
    ...Object.values(manifest.icons ?? {}),
    ...Object.values(manifest.action?.default_icon ?? {}),
    ...(manifest.content_scripts ?? []).flatMap((block) => [...(block.js ?? []), ...(block.css ?? [])]),
    ...(manifest.web_accessible_resources ?? []).flatMap((block) => (block.resources ?? []).filter((file) => !file.includes('*'))),
  ].filter(Boolean);
  for (const p of manifestPaths) if (!byName.has(p)) problems.push(`manifest references ${p}, which is not in the package`);

  // references from the source files, followed until nothing new shows up
  const queue = files.filter((f) => /\.(js|html)$/.test(f.relative));
  for (const file of queue) {
    const text = readFileSync(file.absolute, 'utf8');
    for (const ref of referencesOf(file.relative, text)) {
      const target = ref.startsWith('/') ? ref.slice(1) : posix.normalize(posix.join(posix.dirname(file.relative), ref));
      if (!byName.has(target)) problems.push(`${file.relative} references ${ref}, which is not in the package`);
    }
    if (file.relative === 'app.html') {
      if (/<script\b(?![^>]*\bsrc\s*=)[^>]*>/i.test(text)) problems.push('app.html has an inline <script> (blocked by the MV3 CSP)');
      if (/\son[a-z]+\s*=\s*["']/i.test(text)) problems.push('app.html has an inline event handler (blocked by the MV3 CSP)');
      if (/javascript:/i.test(text)) problems.push('app.html has a javascript: URL (blocked by the MV3 CSP)');
    }
  }
  if (problems.length) throw new Error(`Package validation failed:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  return manifest;
}

/**
 * Builds the zip and the unzipped folder.
 * @param {{ srcDir?: string, outDir?: string }} options
 */
export function buildPackage({ srcDir = EXTENSION_DIR, outDir = join(REPO, 'dist') } = {}) {
  const { files: all, symlinks } = scan(srcDir);
  if (symlinks.length) {
    throw new Error(`Symbolic links cannot go in the package (they could point at personal data):\n${symlinks.map((p) => `  ${p}`).join('\n')}`);
  }
  // Second lock first, on EVERYTHING in the folder, not just the inclusion list.
  const blocked = checkPaths(all.map((f) => f.relative));
  if (blocked.length) {
    throw new Error(`These files cannot go in the package:\n${blocked.map((b) => `  ${b.path} -- ${b.reason}`).join('\n')}`);
  }

  const files = select(all);
  if (!files.some((f) => f.relative === 'manifest.json')) throw new Error('manifest.json is missing from the package');
  const manifest = validate(files);

  const base = `teams-org-chart-extension-v${manifest.version}`;
  const zipPath = join(outDir, `${base}.zip`);
  const folder = join(outDir, base);
  const entries = files.map((f) => ({ name: f.relative, content: readFileSync(f.absolute), mode: 0o644, date: f.date }));
  const zip = buildZip(entries);

  mkdirSync(outDir, { recursive: true });
  rmSync(zipPath, { force: true });
  rmSync(folder, { recursive: true, force: true });
  writeFileSync(zipPath, zip);
  for (const entry of entries) {
    const target = join(folder, entry.name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, entry.content);
  }
  return { version: manifest.version, zipPath, folder, files: files.map((f) => ({ name: f.relative, size: f.size })), bytes: zip.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const r = buildPackage();
    console.log(`\n  Package for version ${r.version}\n`);
    for (const f of r.files) console.log(`  ${String(f.size).padStart(8)}  ${f.name}`);
    console.log(`\n  ${r.files.length} files, zip ${(r.bytes / 1024).toFixed(1)} KB`);
    console.log(`  Zip:    ${r.zipPath}`);
    console.log(`  Folder: ${r.folder}   (for "Load unpacked")`);
    console.log('  Checked: manifest, icons, imports, no inline scripts, no personal-data paths.\n');
  } catch (error) {
    console.error(`\n  [STOP] ${error.message}\n`);
    process.exit(1);
  }
}
