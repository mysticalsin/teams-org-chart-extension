/**
 * Excel workbook (.xlsx) of the organisation graph.
 *
 * Two sheets: People, and Relationships. Cells are text, so a phone that
 * starts with "+" stays a phone. An empty cell is a field the capture did
 * not have — it is not filled in with a placeholder.
 *
 * The file is a ZIP of Office Open XML, stored uncompressed so it can be
 * built in the extension page (no Node zlib, no native addon).
 */
import { buildOrgGraph } from './orgGraph.js';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0 ^ -1;
  for (let i = 0; i < bytes.length; i += 1) c = (c >>> 8) ^ CRC_TABLE[(c ^ bytes[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

function concat(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** ZIP of files, method 0 (store). `files` is `{ name, data: Uint8Array }[]`. */
export function zipStore(files) {
  const encoder = new TextEncoder();
  const locals = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const data = file.data;
    const sum = crc32(data);
    const local = new Uint8Array(30 + name.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true);
    view.setUint16(8, 0, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, 0, true);
    view.setUint32(14, sum, true);
    view.setUint32(18, data.length, true);
    view.setUint32(22, data.length, true);
    view.setUint16(26, name.length, true);
    view.setUint16(28, 0, true);
    local.set(name, 30);
    locals.push(local, data);

    const header = new Uint8Array(46 + name.length);
    const hv = new DataView(header.buffer);
    hv.setUint32(0, 0x02014b50, true);
    hv.setUint16(4, 0x0314, true);
    hv.setUint16(6, 20, true);
    hv.setUint16(8, 0x0800, true);
    hv.setUint16(10, 0, true);
    hv.setUint16(12, 0, true);
    hv.setUint16(14, 0, true);
    hv.setUint32(16, sum, true);
    hv.setUint32(20, data.length, true);
    hv.setUint32(24, data.length, true);
    hv.setUint16(28, name.length, true);
    hv.setUint16(30, 0, true);
    hv.setUint16(32, 0, true);
    hv.setUint16(34, 0, true);
    hv.setUint16(36, 0, true);
    hv.setUint32(38, 0, true);
    hv.setUint32(42, offset, true);
    header.set(name, 46);
    central.push(header);
    offset += local.length + data.length;
  }
  const centralDir = concat(central);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralDir.length, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);
  return concat([...locals, centralDir, end]);
}

const xml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

function colName(index) {
  let n = index + 1;
  let name = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    name = String.fromCharCode(65 + m) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

function sheetXml(rows) {
  const body = rows.map((row, r) => {
    const cells = row.map((value, c) => {
      if (value == null || value === '') return '';
      const ref = `${colName(c)}${r + 1}`;
      return `<c r="${ref}" t="inlineStr"><is><t>${xml(value)}</t></is></c>`;
    }).join('');
    return `<row r="${r + 1}">${cells}</row>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`;
}

const encoder = () => new TextEncoder();

function file(name, text) {
  return { name, data: encoder().encode(text) };
}

const PEOPLE_COLUMNS = [
  ['name', (p) => p.fullName],
  ['email', (p) => p.email],
  ['phone', (p) => p.businessPhone],
  ['phone_type', (p) => p.phoneLabel],
  ['mobile', (p) => p.mobilePhone],
  ['location', (p) => p.office],
  ['job_title', (p) => p.jobTitle],
  ['department', (p) => p.department],
  ['company', (p) => p.company],
  ['manager_name', (p, org) => org.people[p.managerId]?.fullName],
  ['manager_email', (p, org) => org.people[p.managerId]?.email],
  ['manager_id', (p) => p.managerId],
  ['direct_reports', (p) => p.directReportCount],
  ['hierarchy_depth', (p) => p.hierarchyDepth],
  ['completeness', (p) => p.completenessScore == null ? null : String(Math.round(p.completenessScore * 100) / 100)],
  ['missing_fields', (p) => p.missingFields?.length ? p.missingFields.join(', ') : null],
  ['extra_fields', (p) => {
    const mobile = p.mobilePhone;
    const extra = Object.entries(p.extras ?? {})
      .filter(([label, value]) => !(mobile && value === mobile && /mobile|celular|portable|\bcell\b|m[oó]vil|handy/i.test(label)))
      .sort(([a], [b]) => textOrder(a, b));
    return extra.length ? extra.map(([label, value]) => `${label}=${value}`).join(' | ') : null;
  }],
  ['source', (p) => p.source],
];

const RELATION_COLUMNS = [
  ['person_name', (r, org) => org.people[r.personId]?.fullName],
  ['person_email', (r, org) => org.people[r.personId]?.email],
  ['person_id', (r) => r.personId],
  ['manager_name', (r, org) => org.people[r.managerId]?.fullName],
  ['manager_email', (r, org) => org.people[r.managerId]?.email],
  ['manager_id', (r) => r.managerId],
  ['relationship_type', (r) => r.relationshipType],
  ['source', (r) => r.source],
];

/** Code-point order, so two machines do not reshuffle rows by locale. */
function textOrder(a, b) {
  const left = a ?? '';
  const right = b ?? '';
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function table(columns, records, org) {
  const header = columns.map(([name]) => name);
  const rows = records.map((record) => columns.map(([, read]) => {
    const value = read(record, org);
    return value == null || value === '' ? '' : String(value);
  }));
  return [header, ...rows];
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

const WORKBOOK_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

const WORKBOOK = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="People" sheetId="1" r:id="rId1"/>
    <sheet name="Relationships" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border/></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>`;

/** @returns {Uint8Array} */
export function toWorkbookBytes(graph) {
  const org = buildOrgGraph(graph);
  const people = Object.values(org.people).sort((a, b) => textOrder(a.fullName || a.id, b.fullName || b.id) || textOrder(a.email, b.email) || textOrder(a.id, b.id));
  const relationships = [...org.relationships].sort((a, b) => textOrder(a.managerId, b.managerId) || textOrder(a.personId, b.personId));
  return zipStore([
    file('[Content_Types].xml', CONTENT_TYPES),
    file('_rels/.rels', ROOT_RELS),
    file('xl/workbook.xml', WORKBOOK),
    file('xl/_rels/workbook.xml.rels', WORKBOOK_RELS),
    file('xl/styles.xml', STYLES),
    file('xl/worksheets/sheet1.xml', sheetXml(table(PEOPLE_COLUMNS, people, org))),
    file('xl/worksheets/sheet2.xml', sheetXml(table(RELATION_COLUMNS, relationships, org))),
  ]);
}

export function toWorkbookBase64(graph) {
  const bytes = toWorkbookBytes(graph);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export const WORKBOOK_COLUMNS = {
  people: PEOPLE_COLUMNS.map(([name]) => name),
  relationships: RELATION_COLUMNS.map(([name]) => name),
};
