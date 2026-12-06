/**
 * Builds the Chrome Web Store and Edge Add-ons images in store/.
 *
 *   npm run store-assets
 *
 * Screenshots are the real extension pages (popup and workspace) and the
 * fictional Contoso organigram in samples/contoso-organigram.html. People in
 * the pictures are that sample, not a live tenant. Promotional tiles and the
 * store icons are the same three-node mark as extension/icons, drawn here.
 *
 * Nothing in store/ is packed into the zip. Listing images are uploaded
 * separately in each store's dashboard.
 */
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { chromium } from 'playwright';
import { drawIcon, encodePng } from '../extension/tools/make-icons.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION = join(REPO, 'extension');
const SAMPLES = join(REPO, 'samples');
const OUT = join(REPO, 'store');

const INDIGO = [0x5b, 0x5f, 0xc7];
const ORANGE = [0xc2, 0x60, 0x1a];
const LINE = [0x8f, 0x8d, 0xaa];
const BG = [0x1b, 0x1a, 0x2e];

const FRAME = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; width: 1280px; height: 800px; overflow: hidden; background: #f5f4fa; }
  .row { display: flex; width: 1280px; height: 800px; }
  iframe { border: 0; height: 800px; background: #f5f4fa; }
  iframe[name=popup] { width: 360px; border-right: 1px solid #d8d5ea; }
  iframe[name=app] { width: 920px; }
</style>
</head>
<body>
<div class="row">
  <iframe name="popup" src="/popup.html"></iframe>
  <iframe name="app" src="/app.html"></iframe>
</div>
</body>
</html>`;

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

/** Opaque RGB PNG. Promotional tiles must fill the frame, so they have no alpha. */
function encodeRgbPng(width, height, rgb) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function paddedIcon(canvas, art) {
  const pixels = Buffer.alloc(canvas * canvas * 4);
  const icon = drawIcon(art);
  const offset = Math.floor((canvas - art) / 2);
  for (let y = 0; y < art; y += 1) {
    icon.copy(pixels, ((offset + y) * canvas + offset) * 4, y * art * 4, (y + 1) * art * 4);
  }
  return encodePng(canvas, pixels);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const x = x1 + t * dx;
  const y = y1 + t * dy;
  return Math.hypot(px - x, py - y);
}

/** The icon's reporting tree, scaled to a rectangle. No words: the stores ask promo tiles to lead with the mark. */
function paintTree(width, height, wide) {
  const nodes = wide
    ? [
      { x: 0.5, y: 0.22, r: 0.078, color: INDIGO },
      { x: 0.28, y: 0.5, r: 0.062, color: ORANGE },
      { x: 0.72, y: 0.5, r: 0.062, color: INDIGO },
      { x: 0.14, y: 0.8, r: 0.048, color: INDIGO },
      { x: 0.36, y: 0.8, r: 0.048, color: ORANGE },
      { x: 0.64, y: 0.8, r: 0.048, color: INDIGO },
      { x: 0.86, y: 0.8, r: 0.048, color: ORANGE },
    ]
    : [
      { x: 0.5, y: 0.3, r: 0.12, color: INDIGO },
      { x: 0.27, y: 0.72, r: 0.12, color: ORANGE },
      { x: 0.73, y: 0.72, r: 0.12, color: INDIGO },
    ];
  const edges = wide ? [[0, 1], [0, 2], [1, 3], [1, 4], [2, 5], [2, 6]] : [[0, 1], [0, 2]];
  const unit = Math.min(width, height);
  const placed = nodes.map((node) => ({
    x: node.x * width,
    y: node.y * height,
    r: node.r * unit,
    color: node.color,
  }));
  const thickness = Math.max(5, unit * 0.02);
  const rgb = Buffer.alloc(width * height * 3);
  const samples = 3;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const px = x + (sx + 0.5) / samples;
          const py = y + (sy + 0.5) / samples;
          let color = BG;
          for (const [a, b] of edges) {
            const left = placed[a];
            const right = placed[b];
            if (distToSegment(px, py, left.x, left.y, right.x, right.y) <= thickness / 2) color = LINE;
          }
          for (const node of placed) {
            if ((px - node.x) ** 2 + (py - node.y) ** 2 <= node.r ** 2) color = node.color;
          }
          r += color[0];
          g += color[1];
          b += color[2];
        }
      }
      const i = (y * width + x) * 3;
      const n = samples * samples;
      rgb[i] = Math.round(r / n);
      rgb[i + 1] = Math.round(g / n);
      rgb[i + 2] = Math.round(b / n);
    }
  }
  return encodeRgbPng(width, height, rgb);
}

function sampleGraph() {
  const html = readFileSync(join(SAMPLES, 'contoso-organigram.html'), 'utf8');
  const match = html.match(/<script type="application\/json" id="org-data">([\s\S]*?)<\/script>/);
  if (!match) throw new Error('samples/contoso-organigram.html has no org-data JSON');
  const sample = JSON.parse(match[1]);
  const byId = Object.fromEntries(sample.people.map((person) => [person.id, person]));
  const emailOf = (id) => byId[id]?.email;
  const people = {};
  for (const person of sample.people) {
    const record = {
      key: person.email,
      displayName: person.name,
      email: person.email,
      jobTitle: person.title,
      department: person.department,
      officeLocation: person.location,
      phone: person.phone,
      phoneLabel: person.phoneLabel,
      company: person.company,
      directReports: (person.reports || []).map(emailOf).filter(Boolean),
      crawledAt: '2026-12-05T12:00:00.000Z',
      depth: person.depth,
    };
    const manager = person.managerId ? emailOf(person.managerId) : '';
    if (manager) record.managerKey = manager;
    if (person.mobile) record.campos = { Mobile: person.mobile };
    people[person.email] = record;
  }
  return {
    generatedAt: '2026-12-05T12:00:00.000Z',
    seed: 'helena.braga@contoso.com',
    people,
  };
}

function chromeSeed() {
  const graph = sampleGraph();
  return {
    companies: [{
      slug: 'contoso',
      name: 'Contoso',
      createdAt: '2026-12-05T12:00:00.000Z',
      lastCrawl: '2026-12-05T12:00:00.000Z',
      people: Object.keys(graph.people).length,
    }],
    'active-company': 'contoso',
    'org:contoso': graph,
  };
}

function installChrome(seed) {
  const memory = new Map(Object.entries(seed));
  const area = () => ({
    get(keys) {
      const list = keys == null ? [...memory.keys()] : Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) if (memory.has(key)) out[key] = structuredClone(memory.get(key));
      return Promise.resolve(out);
    },
    set(items) {
      for (const [key, value] of Object.entries(items)) memory.set(key, structuredClone(value));
      return Promise.resolve();
    },
    remove(keys) {
      for (const key of [].concat(keys)) memory.delete(key);
      return Promise.resolve();
    },
  });
  // session is a separate map; local keeps the seeded graph.
  const local = area();
  const sessionData = new Map();
  const session = {
    get(keys) {
      const list = keys == null ? [...sessionData.keys()] : Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) if (sessionData.has(key)) out[key] = structuredClone(sessionData.get(key));
      return Promise.resolve(out);
    },
    set(items) {
      for (const [key, value] of Object.entries(items)) sessionData.set(key, structuredClone(value));
      return Promise.resolve();
    },
    remove(keys) {
      for (const key of [].concat(keys)) sessionData.delete(key);
      return Promise.resolve();
    },
  };
  window.chrome = {
    storage: { local, session },
    tabs: {
      query() {
        return Promise.resolve([{ id: 7, windowId: 1, active: true, url: 'https://teams.microsoft.com/v2/' }]);
      },
      sendMessage() {
        return Promise.resolve({
          card: {
            open: true,
            name: 'Braga, Helena',
            emails: ['helena.braga@contoso.com'],
            reports: [{}, {}],
          },
        });
      },
    },
    sidePanel: { open() { return Promise.resolve(); } },
    runtime: {
      id: 'store-preview',
      getURL(path) { return new URL(String(path).replace(/^\//, ''), window.location.href).href; },
      sendMessage() { return Promise.resolve(); },
    },
    permissions: { request() { return Promise.resolve(false); } },
  };
}

function serveUnder(root, rel, res) {
  const target = resolve(root, `.${sep}${rel}`);
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  if (target !== root && !target.startsWith(rootWithSep)) {
    res.writeHead(403).end();
    return;
  }
  let body;
  try {
    body = readFileSync(target);
  } catch {
    res.writeHead(404).end('not found');
    return;
  }
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.png': 'image/png',
  };
  res.writeHead(200, { 'Content-Type': types[extname(target)] || 'application/octet-stream' });
  res.end(body);
}

function listen() {
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/__store/frame.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(FRAME);
      return;
    }
    if (url.pathname.startsWith('/samples/')) {
      serveUnder(SAMPLES, url.pathname.slice('/samples'.length), res);
      return;
    }
    serveUnder(EXTENSION, url.pathname === '/' ? '/app.html' : url.pathname, res);
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolvePromise({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

async function shot(page, path) {
  await page.screenshot({ type: 'jpeg', quality: 85, path, animations: 'disabled' });
}

async function capture(origin) {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  await context.addInitScript(installChrome, chromeSeed());
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  const problems = [];
  page.on('pageerror', (error) => problems.push(String(error)));

  await page.goto(`${origin}/__store/frame.html`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => {
    const popup = document.querySelector('iframe[name=popup]')?.contentDocument;
    const app = document.querySelector('iframe[name=app]')?.contentDocument;
    const seed = popup?.getElementById('seed')?.value || '';
    const summary = app?.getElementById('summary-text')?.textContent || '';
    return seed.includes('helena.braga@contoso.com') && summary.includes('people');
  });
  await page.waitForTimeout(700);
  await shot(page, join(OUT, 'screenshot-popup-1280x800.jpg'));

  await page.goto(`${origin}/samples/contoso-organigram.html`, { waitUntil: 'networkidle' });
  await page.waitForSelector('h1');
  await page.waitForTimeout(400);
  await shot(page, join(OUT, 'screenshot-organigram-1280x800.jpg'));

  await page.goto(`${origin}/app.html`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => {
    const summary = document.getElementById('summary-text')?.textContent || '';
    const frame = document.getElementById('organigram-frame');
    return summary.includes('people') && frame && !frame.hidden && String(frame.srcdoc || '').includes('Contoso');
  });
  await page.locator('#v-graph').click();
  await page.waitForSelector('#stage:not([hidden])');
  await page.locator('[data-mode="all"]').click();
  await page.waitForTimeout(1800);
  // The canvas sits below the form. Bring it up so the shot is the graph, not the header.
  await page.locator('#stage').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(400);
  await shot(page, join(OUT, 'screenshot-graph-1280x800.jpg'));

  await page.locator('#recrawl').click();
  await page.waitForSelector('#crawl-form:not([hidden])');
  await page.locator('#seed').fill('helena.braga@contoso.com');
  await page.locator('#startfrom').selectOption('0');
  await page.locator('#depth').selectOption('2');
  await page.waitForTimeout(200);
  await shot(page, join(OUT, 'screenshot-capture-1280x800.jpg'));

  await browser.close();
  if (problems.length) console.log('page errors during capture (screenshots were still taken):\n' + problems.join('\n'));
}

function writeStillImages() {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'icon-128.png'), paddedIcon(128, 96));
  writeFileSync(join(OUT, 'logo-300.png'), paddedIcon(300, 224));
  writeFileSync(join(OUT, 'promo-small-440x280.png'), paintTree(440, 280, false));
  writeFileSync(join(OUT, 'promo-marquee-1400x560.png'), paintTree(1400, 560, true));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { server, origin } = await listen();
  try {
    writeStillImages();
    await capture(origin);
    console.log(`wrote store images in ${OUT}`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    server.close();
  }
}
