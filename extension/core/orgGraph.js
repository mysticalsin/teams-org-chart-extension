/**
 * Organisation graph: the source of truth for a capture.
 *
 * People and reporting relationships are stored separately from any tree the
 * screen draws. The crawl keeps writing the capture graph (one record per
 * person, manager key, direct report keys). This module projects that capture
 * into people, relationships, and field evidence.
 *
 * Rules:
 *   - Identity is the stable id (e-mail when the profile had one), never the name.
 *   - A missing field stays missing. Nothing here invents a phone, a location,
 *     or a manager.
 *   - A second capture may fill a field that was empty. A different non-empty
 *     value is a conflict: the first value stays, and the conflict is recorded.
 *   - Cycles and self-reporting are flagged, not followed forever.
 *
 * There is no directory API behind this. The only source is what the signed-in
 * user already had on screen.
 */

const PROFILE_FIELDS = [
  ['fullName', 'name'],
  ['email', 'email'],
  ['businessPhone', 'phone'],
  ['office', 'location'],
  ['jobTitle', 'title'],
  ['department', 'department'],
];

const text = (value) => {
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed : null;
};

/** A mobile number only when the card actually labelled one. Never a guess. */
function mobileFrom(raw) {
  const campos = raw?.campos;
  if (!campos || typeof campos !== 'object') return null;
  for (const [label, value] of Object.entries(campos)) {
    if (/mobile|celular|portable|m[oó]vil|cell(?:ular)?/i.test(label)) {
      const phone = text(value);
      if (phone) return phone;
    }
  }
  return null;
}

function normalize(id, raw = {}) {
  const managerId = text(raw.managerKey);
  return {
    id,
    sourcePersonId: id,
    fullName: text(raw.displayName),
    email: text(raw.email)?.toLowerCase() ?? null,
    businessPhone: text(raw.phone),
    phoneLabel: text(raw.phoneLabel),
    mobilePhone: mobileFrom(raw),
    jobTitle: text(raw.jobTitle),
    department: text(raw.department),
    office: text(raw.officeLocation),
    company: text(raw.company),
    managerId,
    directReportIds: Array.isArray(raw.directReports) ? raw.directReports.map((k) => text(k)).filter(Boolean) : [],
    extras: raw.campos && typeof raw.campos === 'object'
      ? Object.fromEntries(Object.entries(raw.campos).flatMap(([label, value]) => {
          const v = text(value);
          return v ? [[label, v]] : [];
        }))
      : {},
    otherEmails: Array.isArray(raw.outrosEmails) ? raw.outrosEmails.map((e) => text(e)?.toLowerCase()).filter(Boolean) : [],
    namesake: Array.isArray(raw.homonimos) && raw.homonimos.length > 0,
    source: text(raw.source) || 'dom',
    capturedAt: text(raw.crawledAt),
    depthFromSeed: Number.isFinite(raw.depth) ? raw.depth : null,
    error: text(raw.error),
  };
}

function missingLabels(person) {
  return PROFILE_FIELDS.filter(([key]) => !person[key]).map(([, label]) => label);
}

function completeness(person) {
  const have = PROFILE_FIELDS.filter(([key]) => person[key]).length;
  return PROFILE_FIELDS.length ? have / PROFILE_FIELDS.length : 1;
}

/**
 * Fill only fields that are still empty. A different value already on the
 * record is a conflict and is left as it was.
 */
function fillEmpty(target, incoming, issues) {
  for (const [key] of PROFILE_FIELDS.concat([['company', 'company'], ['mobilePhone', 'mobile'], ['phoneLabel', 'phone type']])) {
    const next = incoming[key];
    if (!next) continue;
    if (!target[key]) {
      target[key] = next;
      continue;
    }
    if (target[key] !== next) {
      issues.push({ type: 'conflict', personId: target.id, field: key, kept: target[key], ignored: next });
    }
  }
}

function detectCycles(people) {
  const cycles = [];
  const color = {};
  const stack = [];
  const visit = (id) => {
    color[id] = 1;
    stack.push(id);
    const manager = people[id]?.managerId;
    if (manager && manager !== id && people[manager]) {
      if (color[manager] === 1) {
        const at = stack.indexOf(manager);
        cycles.push(stack.slice(at));
      } else if (!color[manager]) visit(manager);
    }
    stack.pop();
    color[id] = 2;
  };
  for (const id of Object.keys(people)) if (!color[id]) visit(id);
  return cycles;
}

/**
 * Children from the parent's own list, and children recorded only as
 * "my manager is …". Built once so depth and counts stay linear in the
 * size of the organisation.
 */
function linkIndex(people) {
  const declared = {};
  const linked = {};
  for (const id of Object.keys(people)) {
    declared[id] = [];
    linked[id] = [];
  }
  for (const person of Object.values(people)) {
    for (const id of person.directReportIds) {
      if (people[id] && id !== person.id) declared[person.id].push(id);
    }
    if (person.managerId && people[person.managerId] && person.managerId !== person.id) {
      linked[person.managerId].push(person.id);
    }
  }
  return { declared, linked };
}

function depthsFromRoots(people, cycleIds, links) {
  const depth = {};
  const incoming = new Set();
  for (const person of Object.values(people)) {
    if (person.managerId && people[person.managerId] && person.managerId !== person.id) incoming.add(person.id);
  }
  const roots = Object.keys(people).filter((id) => !incoming.has(id) && !cycleIds.has(id));
  const queue = roots.map((id) => ({ id, d: 0 }));
  const seen = new Set();
  let head = 0;
  while (head < queue.length) {
    const { id, d } = queue[head++];
    if (seen.has(id) || cycleIds.has(id)) continue;
    seen.add(id);
    depth[id] = d;
    for (const child of links.declared[id] || []) {
      if (!seen.has(child)) queue.push({ id: child, d: d + 1 });
    }
    // Also follow relationships that were recorded only on the child.
    for (const child of links.linked[id] || []) {
      if (!seen.has(child)) queue.push({ id: child, d: d + 1 });
    }
  }
  return depth;
}

/**
 * @param {{ people?: Record<string, object> }} graph capture graph
 * @returns the projected organisation
 */
export function buildOrgGraph(graph) {
  const source = graph?.people ?? {};
  const people = {};
  const byEmail = {};
  const issues = [];

  for (const [key, raw] of Object.entries(source)) {
    const incoming = normalize(String(key), raw);
    const email = incoming.email;
    if (email && byEmail[email] && byEmail[email].id !== incoming.id) {
      issues.push({ type: 'duplicate_email', email, ids: [byEmail[email].id, incoming.id] });
      fillEmpty(byEmail[email], incoming, issues);
      continue;
    }
    if (people[incoming.id]) {
      issues.push({ type: 'duplicate_id', id: incoming.id });
      fillEmpty(people[incoming.id], incoming, issues);
      continue;
    }
    people[incoming.id] = incoming;
    if (email) byEmail[email] = incoming;
  }

  const relationships = [];
  for (const person of Object.values(people)) {
    if (!person.managerId) continue;
    if (person.managerId === person.id) {
      issues.push({ type: 'self_report', personId: person.id });
      continue;
    }
    if (!people[person.managerId]) {
      issues.push({ type: 'missing_manager', personId: person.id, managerId: person.managerId });
    }
    relationships.push({
      personId: person.id,
      managerId: person.managerId,
      relationshipType: 'direct_manager',
      source: person.source || 'dom',
      confidence: people[person.managerId] ? 0.8 : 0.4,
      isCurrent: true,
      isVerified: false,
    });
  }

  const links = linkIndex(people);
  for (const person of Object.values(people)) {
    const fromLinks = [...links.linked[person.id]].sort();
    const declared = person.directReportIds.filter((id) => people[id]).sort();
    if (fromLinks.join('\n') !== declared.join('\n')) {
      issues.push({
        type: 'report_count_mismatch',
        personId: person.id,
        captured: fromLinks.length,
        declared: declared.length,
      });
    }
    for (const id of person.directReportIds) {
      if (!people[id]) issues.push({ type: 'missing_report', personId: person.id, reportId: id });
    }
  }

  const cycles = detectCycles(people);
  const cycleIds = new Set(cycles.flat());
  for (const ids of cycles) issues.push({ type: 'cycle', ids });

  const depth = depthsFromRoots(people, cycleIds, links);
  const evidence = [];
  for (const person of Object.values(people)) {
    person.hierarchyDepth = Object.prototype.hasOwnProperty.call(depth, person.id) ? depth[person.id] : null;
    person.directReportCount = links.linked[person.id].length;
    person.missingFields = missingLabels(person);
    person.completenessScore = completeness(person);
    for (const [key, label] of PROFILE_FIELDS) {
      const value = person[key];
      evidence.push({
        personId: person.id,
        field: label,
        value,
        source: person.source,
        capturedAt: person.capturedAt,
        confidence: value ? 0.7 : 0,
        verificationStatus: value ? 'unverified' : 'missing',
      });
    }
  }

  const reachable = Object.values(people).filter((p) => p.hierarchyDepth != null).length;
  return {
    people,
    relationships,
    evidence,
    issues,
    stats: {
      people: Object.keys(people).length,
      relationships: relationships.length,
      cycles: cycles.length,
      reachable,
      hierarchyCompleteness: Object.keys(people).length ? reachable / Object.keys(people).length : 1,
    },
  };
}

/**
 * Second capture of the same organisation. Same e-mail keeps the same id.
 * Empty fields can be filled. A different non-empty value is kept as it was
 * and reported, never overwritten.
 *
 * @returns {{ people: Record<string, object>, issues: object[] }} a capture-shaped graph
 */
export function reconcileCaptures(previousGraph, nextGraph) {
  const previous = buildOrgGraph(previousGraph);
  const next = buildOrgGraph(nextGraph);
  const issues = [];
  const people = {};

  const captureOf = (person) => ({
    key: person.id,
    displayName: person.fullName || undefined,
    email: person.email || undefined,
    phone: person.businessPhone || undefined,
    phoneLabel: person.phoneLabel || undefined,
    jobTitle: person.jobTitle || undefined,
    department: person.department || undefined,
    officeLocation: person.office || undefined,
    company: person.company || undefined,
    managerKey: person.managerId || undefined,
    directReports: person.directReportIds,
    campos: Object.keys(person.extras).length ? person.extras : undefined,
    source: person.source,
    crawledAt: person.capturedAt || undefined,
  });

  for (const person of Object.values(previous.people)) people[person.id] = captureOf(person);

  for (const incoming of Object.values(next.people)) {
    const id = incoming.email
      ? Object.values(previous.people).find((p) => p.email && p.email === incoming.email)?.id ?? incoming.id
      : incoming.id;
    if (!people[id]) {
      people[id] = captureOf({ ...incoming, id });
      continue;
    }
    const current = normalize(id, people[id]);
    fillEmpty(current, incoming, issues);
    people[id] = captureOf(current);
    if (incoming.id !== id) issues.push({ type: 'duplicate_email', email: incoming.email, ids: [id, incoming.id] });
  }

  return { people, issues };
}

/** How many direct reports were captured under each person, from relationships. */
export function capturedReportCounts(org) {
  const counts = {};
  for (const id of Object.keys(org.people)) counts[id] = 0;
  for (const rel of org.relationships) {
    if (counts[rel.managerId] == null) continue;
    counts[rel.managerId] += 1;
  }
  return counts;
}

/**
 * A synthetic organisation for tests. `n` people, four reports each, some
 * phones and locations deliberately absent. Nobody in here is a real person.
 */
export function syntheticOrg(n = 1200) {
  const count = Math.max(1, n);
  const people = {};
  const emailOf = (i) => `p${i}@contoso.test`;
  for (let i = 0; i < count; i += 1) {
    const email = emailOf(i);
    const manager = i === 0 ? undefined : emailOf(Math.floor((i - 1) / 4));
    people[email] = {
      key: email,
      displayName: `Person ${i}, Test`,
      email,
      jobTitle: i % 5 === 0 ? 'Manager' : 'Engineer',
      department: ['Platform', 'Product', 'Finance', 'Design'][i % 4],
      officeLocation: i % 23 === 0 ? undefined : (i % 2 === 0 ? 'Sao Paulo' : 'Recife'),
      phone: i % 17 === 0 ? undefined : `+55 11 5550-${String(i).padStart(4, '0')}`,
      company: 'Contoso',
      directReports: [],
      managerKey: manager,
      source: 'dom',
    };
  }
  for (let i = 1; i < count; i += 1) {
    const manager = emailOf(Math.floor((i - 1) / 4));
    people[manager].directReports.push(emailOf(i));
  }
  return { people, seed: emailOf(0) };
}
