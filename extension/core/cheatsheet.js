/**
 * Self-contained organigram page.
 *
 * One HTML file: top-down map, overview, directory, and the reporting
 * relationships. It opens from Downloads with no network, no fonts to fetch,
 * and no photos. Person data is the capture graph projected by the graph
 * engine — a field that was not on the card is left blank.
 */
import { buildOrgGraph } from './orgGraph.js';

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));

const MOBILE_LABEL = /mobile|celular|portable|\bcell\b|m[oó]vil|handy/i;

/** One walk. A chain of a thousand people must not rescan itself a thousand times. */
function belowCounts(reportsOf) {
  const memo = {};
  const visiting = new Set();
  const walk = (id) => {
    if (Object.prototype.hasOwnProperty.call(memo, id)) return memo[id];
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let total = 0;
    for (const child of reportsOf[id] || []) total += 1 + walk(child);
    visiting.delete(id);
    memo[id] = total;
    return total;
  };
  for (const id of Object.keys(reportsOf)) walk(id);
  return memo;
}

function textOrder(a, b) {
  const left = a ?? '';
  const right = b ?? '';
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function modelOf(graph, options) {
  const org = buildOrgGraph(graph);
  // The same manager links the workbook writes. A parent's own list can
  // disagree after a namesake is split; the chart follows the relationship.
  const reportsOf = {};
  for (const id of Object.keys(org.people)) reportsOf[id] = [];
  for (const rel of org.relationships) {
    if (reportsOf[rel.managerId]) reportsOf[rel.managerId].push(rel.personId);
  }
  const below = belowCounts(reportsOf);
  const people = Object.values(org.people).map((person) => ({
    id: person.id,
    name: person.fullName || person.email || person.id,
    email: person.email,
    phone: person.businessPhone,
    phoneLabel: person.phoneLabel,
    mobile: person.mobilePhone,
    title: person.jobTitle,
    department: person.department,
    location: person.office,
    company: person.company,
    managerId: person.managerId && org.people[person.managerId] ? person.managerId : null,
    reports: reportsOf[person.id].filter((id) => org.people[id]),
    extras: Object.entries(person.extras)
      .filter(([label, value]) => !(person.mobilePhone && value === person.mobilePhone && MOBILE_LABEL.test(label)))
      .map(([label, value]) => ({ label, value })),
    otherEmails: person.otherEmails,
    missing: person.missingFields,
    completeness: person.completenessScore,
    depth: person.hierarchyDepth,
    namesake: person.namesake,
    source: person.source,
    below: below[person.id] || 0,
    directReportCount: person.directReportCount,
  }));
  const byId = Object.fromEntries(people.map((person) => [person.id, person]));
  for (const person of people) {
    person.reports.sort((a, b) => textOrder(byId[a]?.name, byId[b]?.name) || textOrder(a, b));
    person.extras.sort((a, b) => textOrder(a.label, b.label) || textOrder(a.value, b.value));
    person.otherEmails = [...person.otherEmails].sort(textOrder);
  }
  people.sort((a, b) => textOrder(a.name, b.name) || textOrder(a.email, b.email) || textOrder(a.id, b.id));
  const counts = {};
  for (const person of people) {
    if (!person.company) continue;
    counts[person.company] = (counts[person.company] || 0) + 1;
  }
  const common = Object.entries(counts).sort((a, b) => b[1] - a[1] || textOrder(a[0], b[0]))[0];
  const depths = people.map((p) => p.depth).filter((d) => d != null);
  return {
    title: options.title || (common ? common[0] : 'Organigram'),
    // Only a caller-supplied stamp. The clock would make the same capture
    // download as a different file every time.
    generatedAt: options.generatedAt || null,
    seed: graph?.seed || null,
    stats: {
      people: people.length,
      levels: depths.length ? Math.max(...depths) + 1 : 0,
      relationships: org.relationships.length,
      withEmail: people.filter((p) => p.email).length,
      withPhone: people.filter((p) => p.phone).length,
      withLocation: people.filter((p) => p.location).length,
      departments: new Set(people.map((p) => p.department).filter(Boolean)).size,
      missingPeople: people.filter((p) => p.missing.length).length,
      cycles: org.stats.cycles,
      hierarchyCompleteness: org.stats.hierarchyCompleteness,
    },
    issues: [...org.issues].sort((a, b) => textOrder(JSON.stringify(a), JSON.stringify(b))),
    people,
    relationships: org.relationships.map((rel) => ({
      personId: rel.personId,
      managerId: rel.managerId,
      type: rel.relationshipType,
    })).sort((a, b) => textOrder(a.managerId, b.managerId) || textOrder(a.personId, b.personId) || textOrder(a.type, b.type)),
  };
}

const CSS = `
:root {
  --font-display: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
  --font-ui: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --bg: #F5F2EC; --bg-2: #ECE8E0; --surface: #FFFFFF; --surface-2: #FAF8F4; --sunk: #E9E4DA;
  --ink: #17140F; --ink-2: #4B453B; --ink-3: #686155;
  --line: rgba(23,20,15,.10); --line-2: rgba(23,20,15,.20); --edge: rgba(23,20,15,.42); --grid: rgba(23,20,15,.16);
  --accent: #B5340F; --accent-ink: #FFFFFF; --accent-tint: rgba(181,52,15,.10); --accent-line: rgba(181,52,15,.45);
  --ok: #1F6B45; --warn: #8A5708;
  --av1: #E8DFD0; --av2: #DDE3D9; --av3: #D9DFE6; --av4: #EAD9D3; --av5: #E3DBE8; --av6: #E6E1C9;
  --av-ink: #3C362C;
  --shadow-1: 0 1px 2px rgba(23,20,15,.05), 0 8px 24px rgba(23,20,15,.05);
  --shadow-2: 0 20px 60px rgba(23,20,15,.20);
  --nw: 280px; --nh: 176px; --r: 14px;
  color-scheme: light;
}
:root[data-theme="dark"] {
  --bg: #0F0E0C; --bg-2: #151310; --surface: #181613; --surface-2: #1E1B17; --sunk: #100F0D;
  --ink: #F2EDE4; --ink-2: #C2BAAC; --ink-3: #9A9385;
  --line: rgba(242,237,228,.10); --line-2: rgba(242,237,228,.20); --edge: rgba(242,237,228,.42); --grid: rgba(242,237,228,.16);
  --accent: #FF6B3D; --accent-ink: #170A04; --accent-tint: rgba(255,107,61,.13); --accent-line: rgba(255,107,61,.5);
  --ok: #57C48B; --warn: #E3A845;
  --av1: #3A342A; --av2: #2F3A31; --av3: #2C3441; --av4: #42302B; --av5: #39303F; --av6: #3D3A27;
  --av-ink: #E8E0D2;
  --shadow-1: 0 1px 2px rgba(0,0,0,.4), 0 8px 24px rgba(0,0,0,.3);
  --shadow-2: 0 20px 60px rgba(0,0,0,.6);
  color-scheme: dark;
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body {
  background: var(--bg); color: var(--ink);
  font: 14px/1.45 var(--font-ui);
  display: grid; grid-template-columns: 76px 1fr; min-height: 100%;
}
button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; }
.rail {
  position: sticky; top: 0; height: 100vh; background: var(--bg-2);
  border-right: 1px solid var(--line); display: flex; flex-direction: column;
  align-items: center; padding: 14px 8px; gap: 6px;
}
.mark {
  width: 36px; height: 36px; border-radius: 10px; background: var(--accent); color: var(--accent-ink);
  display: grid; place-items: center; font: 600 16px/1 var(--font-display); margin-bottom: 8px;
}
.navbtn {
  width: 60px; border: 0; background: transparent; border-radius: 12px; padding: 8px 0 6px;
  display: flex; flex-direction: column; align-items: center; gap: 3px; color: var(--ink-3);
  font-size: 10.5px; font-weight: 600;
}
.navbtn.on, .navbtn:hover { background: var(--surface); color: var(--ink); }
.navbtn svg { width: 18px; height: 18px; }
.spacer { flex: 1; }
.main { min-width: 0; display: flex; flex-direction: column; min-height: 100vh; }
.topbar {
  height: 60px; display: flex; align-items: center; gap: 14px; padding: 0 22px;
  border-bottom: 1px solid var(--line); background: var(--bg); position: sticky; top: 0; z-index: 5;
  min-width: 0;
}
.topbar > div { min-width: 0; }
.topbar h1 { font: 400 26px/1 var(--font-display); margin: 0; letter-spacing: -.02em; }
.topbar .sub { color: var(--ink-3); font: 500 11px/1 var(--font-mono); letter-spacing: .04em; }
.search {
  margin-left: auto; height: 36px; border-radius: 10px; border: 1px solid var(--line-2);
  background: var(--surface); padding: 0 12px; width: min(340px, 42%); min-width: 0; max-width: 340px;
}
#view { flex: 1; min-height: 0; }
.page { max-width: 1180px; margin: 0 auto; padding: 28px 28px 80px; }
.hero h2 { font: 400 46px/1.05 var(--font-display); margin: 0 0 8px; letter-spacing: -.03em; }
.hero p { margin: 0; color: var(--ink-2); max-width: 62ch; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 22px 0 28px; }
.stat { background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); padding: 14px 16px; box-shadow: var(--shadow-1); }
.stat b { display: block; font: 400 36px/1 var(--font-display); }
.stat span { display: block; margin-top: 6px; color: var(--ink-3); font-size: 12px; }
h3.sec {
  font: 500 12px/1 var(--font-mono); letter-spacing: .12em; text-transform: uppercase; color: var(--ink-3); margin: 28px 0 10px;
}
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; }
.card, .banner {
  background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px;
}
.banner { border-color: var(--accent-line); background: var(--accent-tint); margin-bottom: 12px; }
.person-row, .mini {
  width: 100%; text-align: left; display: flex; gap: 10px; align-items: center;
  background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 8px 10px; margin: 0 0 6px;
}
.person-row:hover, .mini:hover { border-color: var(--ink-3); }
.who { min-width: 0; flex: 1; }
.who b, .nm { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.who span, .tt { display: block; color: var(--ink-2); font-size: 12px; }
.av {
  width: 36px; height: 36px; border-radius: 50%; display: grid; place-items: center; flex: none;
  font-weight: 650; font-size: 12px; color: var(--av-ink);
}
.av.av1 { background: var(--av1); } .av.av2 { background: var(--av2); } .av.av3 { background: var(--av3); }
.av.av4 { background: var(--av4); } .av.av5 { background: var(--av5); } .av.av6 { background: var(--av6); }
.filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 14px; }
select, .btn {
  height: 34px; border-radius: 9px; border: 1px solid var(--line-2); background: var(--surface); padding: 0 10px;
}
.btn.on { border-color: var(--accent); color: var(--accent); background: var(--accent-tint); }
.tbl { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 13px; }
.tbl th {
  position: sticky; top: 60px; background: var(--bg); text-align: left;
  font: 500 11px/1 var(--font-mono); letter-spacing: .06em; text-transform: uppercase; color: var(--ink-3);
  padding: 10px 8px; border-bottom: 1px solid var(--line);
}
.tbl td { padding: 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
.tbl tr { cursor: pointer; }
.tbl tr:hover td { background: var(--surface-2); }
.miss { color: var(--warn); font: 500 11px/1.3 var(--font-mono); }
.mapwrap { position: relative; height: calc(100vh - 60px); overflow: hidden; background:
  linear-gradient(180deg, transparent, var(--line)),
  radial-gradient(circle at 1px 1px, var(--grid) 1px, transparent 0) 0 0 / 22px 22px; cursor: grab; }
.mapwrap:active { cursor: grabbing; }
.maptools {
  position: absolute; z-index: 3; left: 16px; right: 16px; top: 14px;
  display: flex; gap: 8px; flex-wrap: wrap; align-items: center; pointer-events: none;
}
.maptools > * { pointer-events: auto; }
.stage { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
svg.edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
.edge { fill: none; stroke: var(--edge); stroke-width: 1.75; stroke-linecap: square; stroke-linejoin: miter; }
.edge.on { stroke: var(--accent); stroke-width: 2.25; }
.level {
  position: absolute; width: 68px; font: 650 10px/1.2 var(--font-mono);
  letter-spacing: .08em; text-transform: uppercase; color: var(--ink-3);
}
.node {
  position: absolute; width: var(--nw); height: var(--nh); padding: 10px 12px 8px;
  display: flex; gap: 10px; align-items: flex-start; text-align: left; background: var(--surface);
  border: 1px solid var(--line-2); border-radius: 14px; box-shadow: var(--shadow-1);
}
.node.root { box-shadow: inset 0 3px 0 var(--accent), var(--shadow-1); }
.node:hover { border-color: var(--ink-3); }
.node.sel { border-color: var(--accent); box-shadow: inset 0 3px 0 var(--accent), 0 0 0 3px var(--accent-tint), var(--shadow-1); }
.node.anc { border-color: var(--accent-line); }
.node.dim { opacity: .38; }
.node .nb { min-width: 0; flex: 1; height: 100%; display: flex; flex-direction: column; gap: 2px; }
.node .nm { font-size: 14px; line-height: 1.2; font-weight: 680; letter-spacing: -.01em; }
.node .tt { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 11.5px; line-height: 1.25; color: var(--ink-2); }
.node .row { display: flex; gap: 6px; align-items: baseline; min-width: 0; font-size: 11px; line-height: 1.3; }
.node .row .k { flex: none; width: 54px; color: var(--ink-3); font: 650 9px/1.3 var(--font-mono); letter-spacing: .06em; text-transform: uppercase; }
.node .row .v { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.node .em .v { color: var(--accent); }
.node .ft { margin-top: auto; padding-top: 5px; border-top: 1px solid var(--line); display: flex; flex-direction: column; gap: 2px; }
.node .count { align-self: flex-start; font: 650 10px/1 var(--font-mono); letter-spacing: .02em; color: var(--accent); background: var(--accent-tint); border-radius: 999px; padding: 3px 7px; }
.node .mg { font-size: 10.5px; line-height: 1.25; color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.node .bar { position: absolute; left: 0; top: 12px; bottom: 12px; width: 4px; border-radius: 0 4px 4px 0; }
.tg {
  position: absolute; right: -11px; top: 50%; transform: translateY(-50%);
  min-width: 22px; height: 22px; border-radius: 11px; border: 1px solid var(--line-2);
  background: var(--surface); font: 600 11px/1 var(--font-mono); color: var(--ink-2);
}
.scrim { position: fixed; inset: 0; background: rgba(23,20,15,.28); z-index: 20; }
.drawer {
  position: fixed; top: 0; right: 0; height: 100vh; width: min(580px, 100vw); z-index: 21;
  background: var(--surface); box-shadow: var(--shadow-2); overflow: auto; padding: 22px 26px 48px;
}
.drawer h2 { font: 400 34px/1.05 var(--font-display); margin: 8px 0 4px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 16px; }
.chip { font: 500 11px/1 var(--font-mono); letter-spacing: .04em; padding: 5px 8px; border-radius: 999px; background: var(--sunk); }
.chip.warn { color: var(--warn); }
.dsec { margin: 18px 0; }
.dsec h3 { font: 500 11px/1 var(--font-mono); letter-spacing: .12em; text-transform: uppercase; color: var(--ink-3); margin: 0 0 8px; }
.kv { display: grid; grid-template-columns: 120px 1fr; gap: 4px 12px; font-size: 13.5px; }
.kv dt { color: var(--ink-3); }
.kv dd { margin: 0; }
.kv a { color: var(--accent); }
.close {
  border: 0; background: var(--bg-2); width: 32px; height: 32px; border-radius: 8px; float: right;
}
.empty { color: var(--ink-3); padding: 48px 20px; text-align: center; }
@media print {
  .rail, .topbar, .maptools, .scrim, .drawer, .tg { display: none !important; }
  body { display: block; }
  .mapwrap { height: auto; overflow: visible; }
}
`;

const CLIENT = `
(function () {
  var DATA = JSON.parse(document.getElementById('org-data').textContent);
  var people = DATA.people || [];
  var byId = {};
  people.forEach(function (p) { byId[p.id] = p; });
  var state = { view: 'map', q: '', dept: '', loc: '', missing: false, depth: 'all', collapsed: {}, selected: null, cam: { x: 48, y: 72, k: 1 } };
  var NW = 280, NH = 176, GX = 28, GY = 56, GUTTER = 78;

  function initials(name) {
    var parts = String(name || '?').split(/[^\\p{L}\\p{N}]+/u).filter(Boolean);
    var a = (parts[0] || '?')[0];
    var b = (parts[1] || '')[0] || '';
    return (a + b).toUpperCase();
  }
  function av(name) {
    var n = 0;
    var s = String(name || '');
    for (var i = 0; i < s.length; i++) n = (n + s.charCodeAt(i)) % 6;
    return 'av av' + (n + 1);
  }
  function text(el, value) { el.textContent = value == null || value === '' ? '' : String(value); return el; }
  function el(tag, cls) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    return node;
  }
  function matches(p) {
    if (state.dept && p.department !== state.dept) return false;
    if (state.loc && p.location !== state.loc) return false;
    if (state.missing && !(p.missing && p.missing.length)) return false;
    if (state.q) {
      var hay = [p.name, p.email, p.title, p.department, p.location, p.phone, p.mobile, p.company].filter(Boolean).join(' ').toLowerCase();
      if (hay.indexOf(state.q) < 0) return false;
    }
    return true;
  }
  function depthOk(p) {
    if (state.depth === 'all' || p.depth == null) return true;
    return p.depth <= Number(state.depth);
  }
  function shownSet() {
    var keep = {};
    people.forEach(function (p) {
      if (!matches(p) || !depthOk(p)) return;
      var guard = 0, cur = p.id;
      while (cur && byId[cur] && guard++ < 80) {
        keep[cur] = true;
        cur = byId[cur].managerId;
      }
    });
    return keep;
  }
  function chain(id) {
    var out = [], guard = 0, seen = {}, cur = id;
    while (cur && byId[cur] && !seen[cur] && guard++ < 80) {
      seen[cur] = true;
      out.push(byId[cur]);
      cur = byId[cur].managerId;
    }
    return out.reverse();
  }
  function layout(ids) {
    var pos = {}, seen = {}, cursor = GUTTER;
    function kids(id) {
      if (state.collapsed[id]) return [];
      return (byId[id].reports || []).filter(function (k) { return ids[k] && !seen[k]; });
    }
    function place(id, depth) {
      if (seen[id] || !byId[id]) return null;
      seen[id] = true;
      var placed = kids(id).map(function (k) { return place(k, depth + 1); }).filter(Boolean);
      var x;
      if (!placed.length) { x = cursor; cursor += NW + GX; }
      else {
        var left = placed[0].x;
        var right = placed[placed.length - 1].x + NW;
        x = (left + right) / 2 - NW / 2;
      }
      pos[id] = { x: x, y: depth * (NH + GY), id: id };
      return pos[id];
    }
    var roots = people.filter(function (p) { return ids[p.id] && (!p.managerId || !ids[p.managerId]); }).map(function (p) { return p.id; });
    if (!roots.length) {
      Object.keys(ids).forEach(function (id) { if (!seen[id]) roots.push(id); });
    }
    roots.forEach(function (id) { if (!seen[id]) place(id, 0); });
    Object.keys(ids).forEach(function (id) { if (!seen[id]) place(id, 0); });
    return pos;
  }

  var view = document.getElementById('view');
  var search = document.getElementById('q');
  var scrim = document.getElementById('scrim');
  var drawer = document.getElementById('drawer');

  function options(values) {
    var sel = el('select');
    var all = el('option');
    all.value = '';
    all.textContent = 'All';
    sel.appendChild(all);
    values.forEach(function (v) {
      var o = el('option');
      o.value = v; o.textContent = v;
      sel.appendChild(o);
    });
    return sel;
  }
  function unique(key) {
    var set = {};
    people.forEach(function (p) { if (p[key]) set[p[key]] = true; });
    return Object.keys(set).sort();
  }
  function open(id) { state.selected = id; drawDrawer(); scrim.hidden = false; drawer.hidden = false; render(); }
  function close() { state.selected = null; scrim.hidden = true; drawer.hidden = true; render(); }

  function drawDrawer() {
    drawer.textContent = '';
    var p = byId[state.selected];
    if (!p) return;
    var closeBtn = el('button', 'close');
    closeBtn.type = 'button';
    closeBtn.textContent = '\\u00d7';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.addEventListener('click', close);
    drawer.appendChild(closeBtn);
    var head = el('div');
    head.style.display = 'flex'; head.style.gap = '12px'; head.style.alignItems = 'center';
    var avatar = el('div', av(p.name)); avatar.textContent = initials(p.name); avatar.style.width = '52px'; avatar.style.height = '52px';
    head.appendChild(avatar);
    var titles = el('div');
    var h = el('h2'); text(h, p.name); titles.appendChild(h);
    var sub = el('div', 'tt'); text(sub, p.title || ''); titles.appendChild(sub);
    head.appendChild(titles);
    drawer.appendChild(head);
    var chips = el('div', 'chips');
    function chip(label, warn) {
      if (!label) return;
      var c = el('span', 'chip' + (warn ? ' warn' : ''));
      c.textContent = label;
      chips.appendChild(c);
    }
    chip(p.department); chip(p.location); chip(p.company);
    if (p.namesake) chip('namesake', true);
    chip(Math.round((p.completeness || 0) * 100) + '% complete');
    if (p.missing && p.missing.length) chip('missing: ' + p.missing.join(', '), true);
    drawer.appendChild(chips);

    function section(title) {
      var s = el('section', 'dsec');
      var h3 = el('h3'); h3.textContent = title; s.appendChild(h3);
      drawer.appendChild(s);
      return s;
    }
    function kv(s, rows) {
      var dl = el('dl', 'kv');
      rows.forEach(function (row) {
        if (row.value == null || row.value === '') return;
        var dt = el('dt'); dt.textContent = row.label;
        var dd = el('dd');
        if (row.href) { var a = el('a'); a.href = row.href; a.textContent = row.value; dd.appendChild(a); }
        else dd.textContent = row.value;
        dl.appendChild(dt); dl.appendChild(dd);
      });
      if (dl.childNodes.length) s.appendChild(dl);
    }
    var contact = section('Contact');
    kv(contact, [
      { label: 'Email', value: p.email, href: p.email ? 'mailto:' + p.email : '' },
      { label: 'Phone', value: p.phone, href: p.phone ? 'tel:' + p.phone : '' },
      { label: 'Phone type', value: p.phoneLabel },
      { label: 'Mobile', value: p.mobile, href: p.mobile ? 'tel:' + p.mobile : '' },
      { label: 'Location', value: p.location },
      { label: 'Department', value: p.department },
      { label: 'Company', value: p.company },
    ].concat((p.extras || []).map(function (e) { return { label: e.label, value: e.value }; }))
     .concat((p.otherEmails || []).map(function (e) { return { label: 'Other email', value: e, href: 'mailto:' + e }; })));
    if (p.missing && p.missing.length) {
      var note = el('p', 'miss');
      note.textContent = 'Not on the card: ' + p.missing.join(', ') + '. Left blank on purpose.';
      contact.appendChild(note);
    }
    var line = section('Reporting line');
    var chips2 = el('div', 'chips');
    chain(p.id).forEach(function (person, index, arr) {
      var b = el('button', 'chip');
      b.type = 'button';
      b.textContent = person.name + (index < arr.length - 1 ? '  \\u2192' : '');
      b.addEventListener('click', function () { open(person.id); });
      chips2.appendChild(b);
    });
    line.appendChild(chips2);
    var team = section('Direct reports');
    if (!p.reports.length) {
      var none = el('p', 'tt'); none.textContent = 'No direct reports in this capture.'; team.appendChild(none);
    }
    p.reports.forEach(function (id) {
      var r = byId[id]; if (!r) return;
      var row = el('button', 'person-row'); row.type = 'button';
      var a = el('div', av(r.name)); a.textContent = initials(r.name);
      var w = el('div', 'who');
      var b = el('b'); text(b, r.name); var s = el('span'); text(s, [r.title, r.email, r.location].filter(Boolean).join(' \\u00b7 '));
      w.appendChild(b); w.appendChild(s);
      row.appendChild(a); row.appendChild(w);
      row.addEventListener('click', function () { open(r.id); });
      team.appendChild(row);
    });
    var meta = section('Capture');
    kv(meta, [
      { label: 'Source', value: p.source || 'dom' },
      { label: 'Depth', value: p.depth == null ? '' : String(p.depth) },
      { label: 'Below', value: String(p.below || 0) },
      { label: 'Reports', value: String(p.directReportCount || 0) },
    ]);
  }

  function stat(n, label) {
    var box = el('div', 'stat');
    var b = el('b'); b.textContent = String(n);
    var s = el('span'); s.textContent = label;
    box.appendChild(b); box.appendChild(s);
    return box;
  }
  function renderOverview() {
    view.textContent = '';
    var page = el('div', 'page');
    var hero = el('div', 'hero');
    var h = el('h2'); text(h, DATA.title);
    var p = el('p');
    p.textContent = people.length
      ? 'Reporting lines captured from the signed-in session. A blank field was not on the card.'
      : 'No people in this capture.';
    hero.appendChild(h); hero.appendChild(p); page.appendChild(hero);
    var stats = el('div', 'stats');
    var S = DATA.stats || {};
    stats.appendChild(stat(S.people || 0, 'people'));
    stats.appendChild(stat(S.levels || 0, 'levels'));
    stats.appendChild(stat(S.withEmail || 0, 'with email'));
    stats.appendChild(stat(S.withPhone || 0, 'with phone'));
    stats.appendChild(stat(S.withLocation || 0, 'with location'));
    stats.appendChild(stat(S.departments || 0, 'departments'));
    stats.appendChild(stat(S.relationships || 0, 'reporting links'));
    stats.appendChild(stat(S.missingPeople || 0, 'with a gap'));
    page.appendChild(stats);
    if ((DATA.issues || []).some(function (i) { return i.type === 'cycle'; })) {
      var banner = el('div', 'banner');
      banner.textContent = 'A reporting cycle was detected. Those links are flagged and the map does not follow them forever.';
      page.appendChild(banner);
    }
    function group(title, key) {
      var h3 = el('h3', 'sec'); h3.textContent = title; page.appendChild(h3);
      var grid = el('div', 'cards');
      var buckets = {};
      people.forEach(function (person) {
        var k = person[key] || 'Not captured';
        buckets[k] = (buckets[k] || 0) + 1;
      });
      Object.keys(buckets).sort().forEach(function (k) {
        var c = el('div', 'card');
        var b = el('b'); b.textContent = k;
        var s = el('div', 'tt'); s.textContent = buckets[k] + (buckets[k] === 1 ? ' person' : ' people');
        c.appendChild(b); c.appendChild(s); grid.appendChild(c);
      });
      page.appendChild(grid);
    }
    group('Departments', 'department');
    group('Locations', 'location');
    var spanH = el('h3', 'sec'); spanH.textContent = 'Span of control'; page.appendChild(spanH);
    var spans = {};
    people.forEach(function (person) {
      if (!person.directReportCount) return;
      var k = String(person.directReportCount);
      spans[k] = (spans[k] || 0) + 1;
    });
    var spanCard = el('div', 'card');
    spanCard.textContent = Object.keys(spans).length
      ? Object.keys(spans).sort(function (a, b) { return Number(a) - Number(b); }).map(function (k) {
          return spans[k] + ' manager' + (spans[k] === 1 ? '' : 's') + ' with ' + k + ' direct report' + (k === '1' ? '' : 's');
        }).join(' · ')
      : 'No manager in this capture has a direct report.';
    page.appendChild(spanCard);
    var missH = el('h3', 'sec'); missH.textContent = 'Missing profile fields'; page.appendChild(missH);
    var gaps = people.filter(function (person) { return person.missing && person.missing.length; });
    if (!gaps.length) {
      var ok = el('p'); ok.textContent = 'Every captured profile has a name, email, phone, location, title, and department.';
      page.appendChild(ok);
    }
    gaps.slice(0, 40).forEach(function (person) {
      var row = el('button', 'mini'); row.type = 'button';
      var a = el('div', av(person.name)); a.textContent = initials(person.name);
      var w = el('div', 'who');
      var b = el('b'); text(b, person.name);
      var s = el('span', 'miss'); s.textContent = person.missing.join(', ');
      w.appendChild(b); w.appendChild(s);
      row.appendChild(a); row.appendChild(w);
      row.addEventListener('click', function () { open(person.id); });
      page.appendChild(row);
    });
    if (gaps.length > 40) {
      var more = el('p', 'tt'); more.textContent = (gaps.length - 40) + ' more people have a gap. Filter the directory by missing fields.';
      page.appendChild(more);
    }
    view.appendChild(page);
  }

  function renderMap() {
    view.textContent = '';
    var wrap = el('div', 'mapwrap');
    var tools = el('div', 'maptools');
    function button(label, fn, on) {
      var b = el('button', 'btn' + (on ? ' on' : ''));
      b.type = 'button'; b.textContent = label; b.addEventListener('click', fn); return b;
    }
    [['1', '1'], ['2', '2'], ['3', '3'], ['all', 'All']].forEach(function (pair) {
      tools.appendChild(button(pair[1] === 'All' ? 'All levels' : 'Depth ' + pair[1], function () {
        state.depth = pair[0]; render();
      }, state.depth === pair[0]));
    });
    tools.appendChild(button('Fit', fit));
    tools.appendChild(button('+', function () { state.cam.k = Math.min(1.8, state.cam.k * 1.15); applyCam(); }));
    tools.appendChild(button('\\u2212', function () { state.cam.k = Math.max(0.25, state.cam.k / 1.15); applyCam(); }));
    var count = el('span', 'sub');
    count.textContent = people.length + ' people';
    tools.appendChild(count);
    wrap.appendChild(tools);
    var stage = el('div', 'stage');
    var ids = shownSet();
    var pos = layout(ids);
    var list = Object.keys(pos);
    var maxX = 0, maxY = 0;
    list.forEach(function (id) { maxX = Math.max(maxX, pos[id].x + NW); maxY = Math.max(maxY, pos[id].y + NH); });
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'edges');
    svg.setAttribute('width', String(maxX + 80));
    svg.setAttribute('height', String(maxY + 80));
    var anc = {};
    chain(state.selected || '').forEach(function (p) { anc[p.id] = true; });
    var band = {};
    list.forEach(function (id) {
      var depth = Math.round(pos[id].y / (NH + GY));
      band[depth] = true;
    });
    Object.keys(band).sort(function (a, b) { return Number(a) - Number(b); }).forEach(function (depth) {
      var label = el('div', 'level');
      label.textContent = 'Level ' + (Number(depth) + 1);
      label.style.left = '0px';
      label.style.top = (Number(depth) * (NH + GY) + 14) + 'px';
      stage.appendChild(label);
    });
    list.forEach(function (id) {
      if (state.collapsed[id]) return;
      var kids = (byId[id].reports || []).filter(function (child) { return pos[child]; });
      if (!kids.length) return;
      var x1 = pos[id].x + NW / 2, y1 = pos[id].y + NH;
      var y2 = pos[kids[0]].y;
      var ym = y1 + Math.round((y2 - y1) * 0.46);
      var xs = kids.map(function (child) { return pos[child].x + NW / 2; });
      var left = Math.min.apply(null, xs);
      var right = Math.max.apply(null, xs);
      var d = 'M ' + x1 + ' ' + y1 + ' V ' + ym + ' H ' + left;
      if (right !== left) d += ' H ' + right;
      kids.forEach(function (child) {
        d += ' M ' + (pos[child].x + NW / 2) + ' ' + ym + ' V ' + pos[child].y;
      });
      var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      var hot = anc[id] && kids.some(function (child) { return anc[child]; });
      path.setAttribute('class', 'edge' + (hot ? ' on' : ''));
      svg.appendChild(path);
    });
    stage.appendChild(svg);
    if (!list.length) {
      var empty = el('p', 'empty'); empty.textContent = 'Nothing matches these filters.'; wrap.appendChild(empty);
    }
    list.forEach(function (id) {
      var p = byId[id];
      var manager = (p.managerId && byId[p.managerId]) ? byId[p.managerId].name : '';
      var btn = el('button', 'node' + (manager ? '' : ' root') + (state.selected === id ? ' sel' : '') + (anc[id] && state.selected !== id ? ' anc' : '') + (matches(p) ? '' : ' dim'));
      btn.type = 'button';
      btn.style.left = pos[id].x + 'px';
      btn.style.top = pos[id].y + 'px';
      var avatar = el('div', av(p.name)); avatar.textContent = initials(p.name);
      var body = el('div', 'nb');
      var nm = el('div', 'nm'); text(nm, p.name);
      body.appendChild(nm);
      var role = [];
      if (p.title) role.push(p.title);
      if (p.department) role.push(p.department);
      if (p.company) role.push(p.company);
      if (role.length) {
        var tt = el('div', 'tt'); text(tt, role.join(' \\u00b7 '));
        body.appendChild(tt);
      }
      function field(cls, label, value) {
        if (!value) return;
        var row = el('div', 'row ' + cls);
        var k = el('span', 'k'); k.textContent = label;
        var v = el('span', 'v'); text(v, value);
        row.appendChild(k); row.appendChild(v);
        body.appendChild(row);
      }
      field('em', 'Email', p.email);
      if (p.phone) field('ph', 'Phone', p.phone);
      else field('mo', 'Mobile', p.mobile);
      if (p.phone && p.mobile && p.mobile !== p.phone) field('mo', 'Mobile', p.mobile);
      field('loc', 'Location', p.location);
      var ft = el('div', 'ft');
      var count = el('div', 'count'); text(count, (p.directReportCount || 0) + ' reports');
      ft.appendChild(count);
      if (manager) {
        var mg = el('div', 'mg'); text(mg, 'Reports to ' + manager);
        ft.appendChild(mg);
      }
      body.appendChild(ft);
      var tip = [p.name, p.title, p.department, p.company, p.email, p.phone, p.mobile, p.location, manager].filter(Boolean);
      tip.push((p.directReportCount || 0) + ' reports');
      btn.title = tip.join('\\n');
      btn.setAttribute('aria-label', tip.join('. '));
      if (p.department) {
        var bar = el('span', 'bar');
        var hue = 0;
        for (var i = 0; i < p.department.length; i++) hue = (hue * 33 + p.department.charCodeAt(i)) % 360;
        bar.style.background = 'hsl(' + hue + ', 38%, 46%)';
        btn.appendChild(bar);
      }
      btn.appendChild(avatar); btn.appendChild(body);
      btn.addEventListener('click', function (event) { event.stopPropagation(); open(id); });
      if (p.reports && p.reports.length) {
        var tg = el('button', 'tg'); tg.type = 'button';
        tg.textContent = state.collapsed[id] ? '+' : '\\u2212';
        tg.setAttribute('aria-label', state.collapsed[id] ? 'Expand reports' : 'Collapse reports');
        tg.addEventListener('click', function (event) {
          event.stopPropagation();
          state.collapsed[id] = !state.collapsed[id];
          render();
        });
        btn.appendChild(tg);
      }
      stage.appendChild(btn);
    });
    wrap.appendChild(stage);
    function applyCam() {
      stage.style.transform = 'translate(' + state.cam.x + 'px,' + state.cam.y + 'px) scale(' + state.cam.k + ')';
    }
    function fit() {
      var rect = wrap.getBoundingClientRect();
      var w = Math.max(maxX + 80, 1), h = Math.max(maxY + 80, 1);
      state.cam.k = Math.max(0.25, Math.min(1, (rect.width - 80) / w, (rect.height - 100) / h));
      state.cam.x = 36; state.cam.y = 64;
      applyCam();
    }
    applyCam();
    var drag = null;
    wrap.addEventListener('pointerdown', function (event) {
      if (event.target !== wrap && event.target !== stage) return;
      drag = { x: event.clientX, y: event.clientY, cx: state.cam.x, cy: state.cam.y };
      wrap.setPointerCapture(event.pointerId);
    });
    wrap.addEventListener('pointermove', function (event) {
      if (!drag) return;
      state.cam.x = drag.cx + event.clientX - drag.x;
      state.cam.y = drag.cy + event.clientY - drag.y;
      applyCam();
    });
    wrap.addEventListener('pointerup', function () { drag = null; });
    wrap.addEventListener('wheel', function (event) {
      event.preventDefault();
      var next = event.deltaY < 0 ? state.cam.k * 1.08 : state.cam.k / 1.08;
      state.cam.k = Math.max(0.25, Math.min(1.8, next));
      applyCam();
    }, { passive: false });
    view.appendChild(wrap);
    if (!state.fitted) { state.fitted = true; fit(); }
  }

  function renderTable(mode) {
    view.textContent = '';
    var page = el('div', 'page');
    var filters = el('div', 'filters');
    var dept = options(unique('department')); dept.value = state.dept;
    dept.setAttribute('aria-label', 'Department');
    dept.addEventListener('change', function () { state.dept = dept.value; render(); });
    var loc = options(unique('location')); loc.value = state.loc;
    loc.setAttribute('aria-label', 'Location');
    loc.addEventListener('change', function () { state.loc = loc.value; render(); });
    var miss = el('button', 'btn' + (state.missing ? ' on' : ''));
    miss.type = 'button'; miss.textContent = 'Missing fields';
    miss.addEventListener('click', function () { state.missing = !state.missing; render(); });
    filters.appendChild(dept); filters.appendChild(loc); filters.appendChild(miss);
    page.appendChild(filters);
    var table = el('table', 'tbl');
    var thead = el('thead'); var hr = el('tr');
    var headers = mode === 'links'
      ? ['Person', 'Reports to', 'Type', 'Email', 'Location']
      : ['Name', 'Title', 'Email', 'Phone', 'Location', 'Department', 'Company', 'Manager', 'Reports', 'Missing'];
    headers.forEach(function (h) { var th = el('th'); th.textContent = h; hr.appendChild(th); });
    thead.appendChild(hr); table.appendChild(thead);
    var tb = el('tbody');
    var rows = people.filter(matches);
    if (mode === 'links') {
      rows = [];
      (DATA.relationships || []).forEach(function (rel) {
        var person = byId[rel.personId], manager = byId[rel.managerId];
        if (!person || !matches(person)) return;
        rows.push({ person: person, manager: manager, type: rel.type });
      });
    }
    rows.forEach(function (row) {
      var tr = el('tr');
      var cells = mode === 'links'
        ? [row.person.name, row.manager ? row.manager.name : '', row.type, row.person.email || '', row.person.location || '']
        : [row.name, row.title || '', row.email || '', row.phone || row.mobile || '', row.location || '', row.department || '', row.company || '',
           (row.managerId && byId[row.managerId] ? byId[row.managerId].name : ''), String(row.directReportCount || 0),
           (row.missing || []).join(', ')];
      cells.forEach(function (value) { var td = el('td'); td.textContent = value; tr.appendChild(td); });
      var id = mode === 'links' ? row.person.id : row.id;
      tr.addEventListener('click', function () { open(id); });
      tb.appendChild(tr);
    });
    table.appendChild(tb); page.appendChild(table);
    if (!rows.length) { var empty = el('p', 'empty'); empty.textContent = 'No rows.'; page.appendChild(empty); }
    view.appendChild(page);
  }

  function render() {
    document.querySelectorAll('.navbtn').forEach(function (btn) {
      btn.classList.toggle('on', btn.getAttribute('data-view') === state.view);
    });
    if (state.view === 'overview') renderOverview();
    else if (state.view === 'people') renderTable('people');
    else if (state.view === 'links') renderTable('links');
    else renderMap();
    if (state.selected) drawDrawer();
  }
  document.querySelectorAll('.navbtn').forEach(function (btn) {
    btn.addEventListener('click', function () { state.view = btn.getAttribute('data-view'); render(); });
  });
  search.addEventListener('input', function () { state.q = search.value.trim().toLowerCase(); render(); });
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') close();
    if (event.key === '/' && document.activeElement !== search) { event.preventDefault(); search.focus(); }
  });
  var theme = document.getElementById('theme');
  theme.addEventListener('click', function () {
    var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('organigram-theme', next); } catch (e) {}
  });
  render();
  document.body.dataset.ready = '1';
})();
`;

/**
 * @param {{ people?: Record<string, object>, seed?: string }} graph
 * @param {{ title?: string, generatedAt?: string }} [options]
 * @returns {string} a complete HTML document
 */
export function toCheatSheet(graph, options = {}) {
  const model = modelOf(graph, options);
  const data = JSON.stringify(model).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const when = model.generatedAt ? ` · ${esc(model.generatedAt)}` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(model.title)} organigram</title>
<script>
try {
  var t = localStorage.getItem('organigram-theme');
  if (t === 'dark' || t === 'light') document.documentElement.setAttribute('data-theme', t);
} catch (e) {}
</script>
<style>${CSS}</style>
</head>
<body>
<nav class="rail" aria-label="Views">
  <div class="mark" aria-hidden="true">Org</div>
  <button class="navbtn" type="button" data-view="overview">Overview</button>
  <button class="navbtn on" type="button" data-view="map">Map</button>
  <button class="navbtn" type="button" data-view="people">People</button>
  <button class="navbtn" type="button" data-view="links">Links</button>
  <div class="spacer"></div>
  <button class="navbtn" type="button" id="theme">Theme</button>
</nav>
<div class="main">
  <header class="topbar">
    <div>
      <h1>${esc(model.title)}</h1>
      <div class="sub">${model.people.length} people${when}</div>
    </div>
    <input class="search" id="q" type="search" placeholder="Search name, email, phone, location" aria-label="Search people">
  </header>
  <div id="view"></div>
</div>
<div class="scrim" id="scrim" hidden></div>
<aside class="drawer" id="drawer" hidden aria-label="Person"></aside>
<script type="application/json" id="org-data">${data}</script>
<script>${CLIENT}</script>
</body>
</html>`;
}
