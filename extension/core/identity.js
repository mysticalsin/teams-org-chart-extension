/**
 * Who is who in the graph.
 *
 * The Teams interface only gives us the NAME of a direct report in the list;
 * the e-mail shows up later, when that person's profile is opened. That is why
 * a person's key starts as the normalized name -- and it is the name that makes
 * the readings converge, because the same person appears as the focus in one
 * panel, a manager in another and a peer in a third, and none of them has an
 * e-mail.
 *
 * The price of that is the namesake: two "Silva, Joao" would land on the same
 * node, and one would inherit the other's team without anything showing on
 * screen. Here is the tie-breaker: when an opened profile brings an e-mail
 * different from the one the node with that name already had, the name becomes
 * ambiguous and the new person gets a key of their own.
 *
 * The registry of ambiguous names lives in the graph itself (`graph.homonimos`)
 * because it has to survive between crawls. If the key depended on the order in
 * which people were found, each crawl would write the same person under a
 * different key and org.json would pile up copies of them.
 */

export const keyOf = (name) =>
  name
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

const normalize = (email) =>
  typeof email === 'string' && email.includes('@') ? email.trim().toLowerCase() : undefined;

/** Names already proven ambiguous, with the key chosen for each e-mail. */
function registry(graph) {
  if (!graph.homonimos) graph.homonimos = {};
  return graph.homonimos;
}

const others = (map, mine) => Object.values(map).filter((k) => k !== mine);

/**
 * The final key of a person whose profile was just read.
 *
 * May change `graph`: the namesake registry is updated the moment a collision
 * is discovered, so the decision holds for the next crawls.
 *
 * @param {object} graph
 * @param {{name:string, email?:string}} person
 * @returns {{key:string, nameKey:string, collision:boolean, ambiguous:boolean, siblings:string[]}}
 *   `collision` -- we just found out this name has more than one person.
 *   `ambiguous` -- the name has more than one person and we have no e-mail to
 *   tell which of them this is. It is the time to warn, not to pick one.
 */
export function resolveIdentity(graph, { name, email }) {
  const nameKey = keyOf(name);
  const known = registry(graph);
  const map = known[nameKey];
  const clean = normalize(email);
  const base = { nameKey, collision: false, ambiguous: false, siblings: [] };

  // Without an e-mail there is no possible tie-break. If the name is already
  // ambiguous, saying we do not know is better than pointing at one of the
  // people by luck.
  if (!clean) return { ...base, key: nameKey, ambiguous: Boolean(map) };

  if (map) {
    const seen = map[clean];
    if (seen) return { ...base, key: seen, siblings: others(map, seen) };

    // A third (or fourth) person with the same name.
    const key = `${nameKey}#${clean}`;
    map[clean] = key;
    return { ...base, key, collision: true, siblings: others(map, key) };
  }

  const previousEmail = normalize(graph.people[nameKey]?.email);
  if (!previousEmail || previousEmail === clean) return { ...base, key: nameKey };

  // First collision of this name. Whoever arrived first KEEPS the name key: if
  // both were renamed, each one's key would depend on the crawl order and
  // org.json would end up with two copies of both.
  const key = `${nameKey}#${clean}`;
  known[nameKey] = { [previousEmail]: nameKey, [clean]: key };
  return { ...base, key, collision: true, siblings: [nameKey] };
}

/**
 * Marks people as namesakes of each other, in both directions.
 *
 * The interface uses this to never present one as if it were the other: same
 * name on screen, different people in the graph.
 */
export function markNamesakes(graph, key, siblings = []) {
  const all = [key, ...siblings];
  for (const target of all) {
    const person = graph.people[target];
    if (!person) continue;
    const list = new Set(person.homonimos ?? []);
    for (const k of all) if (k !== target) list.add(k);
    person.homonimos = [...list];
  }
}

/**
 * Fixes the edge the manager's panel wrote under the name key when the person
 * behind it was someone else.
 *
 * The direct reports list has no e-mail, so the manager's panel writes the edge
 * under the name key. If opening the profile reveals another person, the edge
 * points at the wrong node and has to be moved.
 *
 * `exclusive` says whether that name appeared ONLY ONCE in the manager's list.
 * If it appeared twice, the old key belongs to the other entry and must not go
 * -- which is exactly the case of two namesakes under the same manager.
 */
export function reassignReport(graph, { managerKey, from, to, exclusive = true }) {
  const manager = graph.people[managerKey];
  const person = graph.people[to];
  if (!manager || !person || from === to) return false;

  manager.directReports = manager.directReports ?? [];
  if (exclusive) {
    manager.directReports = manager.directReports.filter((k) => k !== from);
    if (graph.people[from]?.managerKey === managerKey) delete graph.people[from].managerKey;
  }
  if (!manager.directReports.includes(to)) manager.directReports.push(to);
  person.managerKey = managerKey;
  return true;
}

/**
 * Translates a panel reading into people and relations.
 *
 * `focusKey` exists because of the namesake: when we find out the person in
 * focus is not the owner of the name key, everything this panel says about
 * them -- including who their direct reports are -- has to go to the right key.
 */
export function toGraph(reading, { focusKey } = {}) {
  const people = new Map();
  const relations = [];

  const add = (person, forcedKey) => {
    if (!person?.name) return undefined;
    const k = forcedKey ?? keyOf(person.name);
    const previous = people.get(k) ?? {};
    people.set(k, {
      key: k,
      displayName: person.name,
      jobTitle: person.jobTitle ?? previous.jobTitle,
      source: 'dom',
    });
    return k;
  };

  const focus = add(reading.focus, focusKey);

  // The direct manager is the LAST one in the managers list: the section runs
  // from the top of the hierarchy down, ending at whoever directly manages the
  // person.
  const managers = (reading.managers ?? []).map((m) => add(m)).filter(Boolean);
  if (focus && managers.length) {
    relations.push({ managerKey: managers[managers.length - 1], reportKey: focus });
    for (let i = 1; i < managers.length; i++) {
      relations.push({ managerKey: managers[i - 1], reportKey: managers[i] });
    }
  }

  for (const report of reading.directReports ?? []) {
    const k = add(report);
    if (focus && k) relations.push({ managerKey: focus, reportKey: k });
  }

  // The "peers" -- the "people working with X" section -- do NOT go in.
  //
  // They have no reporting link with anyone: they came in as loose people,
  // became roots of the org chart (in a real crawl, 56 roots out of 115 people)
  // and showed up in the CSV as if they were part of the structure. Whoever asks
  // for someone's org chart wants the reporting chain, not the list of who talks
  // to that person -- and Teams builds that list by inbox proximity, not by
  // hierarchy.

  return { people, relations };
}
