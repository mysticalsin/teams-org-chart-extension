/**
 * Visualization layer, shared by two consumers:
 *
 *   'static' -> src/render.js embeds the graph and produces a single offline file
 *   'live'   -> src/server.js serves the app, which fetches /api/org and can
 *               start a new crawl from a name
 *
 * The tree is built on the client in both modes, so there is only one
 * implementation. What changes is where the data comes from and whether the
 * crawl panel is present.
 */

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from './version.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/* The client's CSS and JS live in src/public/ as real files, not as text
   inside this module. While they were template literals, a backtick or a \'
   in the middle of the code ended the string and broke the whole file --
   it happened three times. In their own file they are ordinary characters.
   Read on every call, not when the module loads: tweaking the look takes an
   F5, not a server restart. */
const readAsset = (file) => readFileSync(resolve(HERE, 'public', file), 'utf8');

// One node above, two below, with the left branch in the color of the reporting line.
const FAVICON = encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
    `<path d="M16 11v5H8v5M16 16h8v5" fill="none" stroke="#8f8daa" stroke-width="2"/>` +
    `<circle cx="16" cy="7" r="4" fill="#5b5fc7"/>` +
    `<circle cx="8" cy="25" r="4" fill="#c2601a"/>` +
    `<circle cx="24" cy="25" r="4" fill="#5b5fc7"/>` +
    `</svg>`,
);

/* The list of companies is not written here: it is built on the client from
   /api/companies, which in turn reads what exists in data/companies/. No
   client name appears in the code. */
const COMPANIES = `
  <div class="company-bar" id="company-bar" hidden>
    <span class="mark" id="company-mark" aria-hidden="true"></span>
    <span class="company-bar__name" id="company-name"></span>
    <span class="company-bar__meta" id="company-meta"></span>
    <button class="btn" id="switch-company" type="button" aria-expanded="false" aria-controls="companies">Switch company</button>
  </div>

  <section class="companies" id="companies" hidden aria-label="Companies">
    <p class="companies__intro" id="companies-intro"></p>
    <div class="companies__grid" id="companies-grid"></div>
    <form class="companies__new" id="company-form">
      <div class="field">
        <label for="company-new">Company name</label>
        <input id="company-new" type="text" placeholder="Client name" autocomplete="off" required>
      </div>
      <button class="btn btn--primary" type="submit">Add and enter</button>
    </form>
    <p class="help">Each company has <b>its own login window</b> and its own data folder.
    You sign in once per client; after that, switching company does not ask for a password again, and
    one client's session never sees another's.</p>
  </section>
`;

const PANEL = `
  <div class="summary" id="summary" hidden>
    <span class="summary__text" id="summary-text"></span>
    <button class="btn" id="recrawl" type="button">Collect again</button>
  </div>

  <form class="panel" id="crawl-form">
    <div class="field">
      <label for="seed">Starting person's e-mail</label>
      <input id="seed" type="email" placeholder="first.last@company.com" autocomplete="off" required>
    </div>
    <div class="field field--levels">
      <label for="depth">How many levels</label>
      <select id="depth">
        <option value="1">1</option>
        <option value="2" selected>2</option>
        <option value="3">3</option>
        <option value="4">4</option>
        <option value="5">5</option>
        <option value="6">6</option>
        <option value="unlimited">No limit</option>
      </select>
    </div>
    <button class="btn btn--primary" id="start" type="submit">Generate org chart</button>

    <div class="options">
      <label class="check">
        <input type="checkbox" id="full" checked>
        <span><b>Open each person's profile.</b> This is what brings e-mail, phone, department and photo.
        Unchecked, the crawl is much faster and the org chart comes with just name and job title.</span>
      </label>
      <label class="check">
        <input type="checkbox" id="fresh">
        <span><b>Start from scratch.</b> Deletes the org chart that already exists before collecting. Use it when you
        want fresh data instead of adding to the old — a backup copy is kept.</span>
      </label>
    </div>

    <p class="help">The crawl opens the person's chat in Teams, enters the profile card and reads the
    org chart on screen, going down through the direct reports. A Chrome window will open on its own:
    <b>leave it open</b> — it is the tool at work.</p>
    <p class="help"><b>No limit</b> keeps going down while there are direct reports, so you can start from the top and get
    everyone below. In a large area it takes hours: you can press <b>Stop</b> whenever you want,
    because each person is saved right away.</p>
  </form>

  <div class="run" id="run" hidden>
    <div class="run__top">
      <span class="pulse" id="pulse" hidden></span>
      <span class="run__state" id="state">Preparing</span>
      <span class="run__time" id="time">00:00</span>
      <button class="btn" id="stop" type="button" hidden>Stop</button>
    </div>
    <p class="run__now" id="now"></p>
    <button type="button" class="show-details" id="show-details" aria-expanded="false" aria-controls="progress">show the step by step</button>
    <div class="progress" id="progress" hidden></div>
  </div>
`;

/**
 * @param {{mode: 'static'|'live', graph?: object}} options
 * @returns {string} complete, self-contained page
 */
/**
 * The graph as a JavaScript literal that is safe inside an inline <script>.
 *
 * The names in it come from Teams, where anyone sets their own display name.
 * Escaping "<" keeps "</script>" and "<!--" from ending or bending the block,
 * ">" and "&" go too for good measure, and U+2028/U+2029 are line terminators
 * to older JavaScript parsers. Every escape is a JSON escape, so the text
 * still parses back to exactly the same strings.
 */
export function embedJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildHtml({ mode, graph }) {
  // Only two modes exist; anything else must not reach the body attribute.
  if (mode !== 'static' && mode !== 'live') throw new Error(`unknown mode: ${mode}`);
  const inlined = mode === 'static' ? embedJson(graph ?? { people: {} }) : 'null';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Org chart</title>
<link rel="icon" href="data:image/svg+xml,${FAVICON}">
<style>${readAsset('app.css')}</style>
</head>
<body data-mode="${mode}">
<div class="wrap">
  <p class="eyebrow">Teams Crawler &middot; POC</p>
  <h1>Org chart</h1>
  <p class="sub" id="sub"></p>

  ${mode === 'live' ? COMPANIES : ''}
  ${mode === 'live' ? PANEL : ''}

  <ul class="stats" id="stats"></ul>

  <div class="toolbar">
    <div class="views" role="group" aria-label="View mode">
      <button type="button" id="v-graph" class="active">Graph</button>
      <button type="button" id="v-tree">Tree</button>
      <button type="button" id="v-indicators">Indicators</button>
      <button type="button" id="v-treemap">Treemap</button>
      <button type="button" id="v-matrix">Matrix</button>
    </div>
    <input class="search" id="search" type="search" placeholder="Filter by name, job title, department, e-mail or phone" aria-label="Filter people">
    <button class="btn" id="export" type="button">Export CSV</button>
  </div>

  <div class="focus" id="focus" hidden>
    <span class="focus__who">Center: <b id="focus-name"></b></span>
    <div class="focus__modes" role="group" aria-label="View scope">
      <button type="button" data-mode="near">just their direct connections</button>
      <button type="button" data-mode="team">them and their team</button>
      <button type="button" data-mode="all">everything collected</button>
    </div>
    <span class="focus__count" id="focus-count"></span>
  </div>

  <div class="stage" id="stage">
    <canvas id="graph-canvas"></canvas>
    <canvas class="minimap" id="minimap" title="Click to jump to that part of the org chart"></canvas>
    <aside class="node-panel" id="node-panel" hidden></aside>
    <p class="tip">drag to move &middot; wheel to zoom &middot; click a person &middot; click the <b>+</b> on a manager to collapse their team</p>
  </div>

  <section class="data" id="indicators" hidden aria-label="Indicators"></section>
  <section class="data" id="treemap" hidden aria-label="Treemap"></section>
  <section class="data" id="matrix" hidden aria-label="Department by level matrix"></section>

  <ul class="legend" id="legend">
    <li><i class="manager"></i> has direct reports</li>
    <li><i class="person"></i> no direct reports</li>
    <li><i class="chain"></i> chain up to the top (when selected)</li>
    <li><i class="found"></i> found by the filter</li>
    <li>the arrow points from the <b>manager</b> to the <b>direct report</b></li>
    <li>+12 after the name: people below, across all levels</li>
  </ul>

  <ul class="tree" id="tree" role="tree" hidden></ul>
  <p class="hint" id="hint-tree" hidden>Hover or navigate with Tab to light up the reporting line up to the top. Next to each name: <b>direct reports</b>, and how many people exist <b>below</b> across all levels. A <b>?</b> means that person's profile was not opened during the crawl &mdash; they may have a team nobody has seen. <b>namesake</b> marks two different people who have the same name: it is not a duplicate row.</p>
  <p class="empty" id="empty" hidden></p>

  <footer>Teams org chart ${VERSION} &middot; data read from the user's own authenticated session, on this machine</footer>
</div>
<script>window.__ORG__ = ${inlined};</script>
<script>${readAsset('app.js')}</script>
</body>
</html>`;
}
