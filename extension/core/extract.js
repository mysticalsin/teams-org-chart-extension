/**
 * Turns arbitrary Teams JSON into people and hierarchy relations.
 *
 * The extraction is heuristic on purpose: Teams' internal endpoints change
 * without notice, so instead of fixing a response contract we look for
 * person-like objects and for the links around them.
 */

const NAME_KEYS = ['displayName', 'fullName', 'name'];
const EMAIL_KEYS = [
  'mail',
  'userPrincipalName',
  'email',
  'upn',
  'smtpAddress',
  'primarySmtpAddress',
  'emailAddress',
];
const ID_KEYS = ['mri', 'objectId', 'aadObjectId', 'oid', 'id'];

const REPORTS_KEY = /^(directreports|reports|subordinates|directreportslist)$/i;
const MANAGER_KEY = /^(manager|managerinfo|reportsto)$/i;

const REPORTS_URL = /\/users?\/([^/?#]+)\/(directreports|reports)/i;
const MANAGER_URL = /\/users?\/([^/?#]+)\/manager/i;

const firstString = (obj, keys) => {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
};

const isMri = (value) => typeof value === 'string' && /^8:orgid:/i.test(value);

export const normalizeEmail = (value) =>
  typeof value === 'string' && value.includes('@') ? value.trim().toLowerCase() : undefined;

function isPersonLike(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!firstString(value, NAME_KEYS)) return false;

  const hasEmail = EMAIL_KEYS.some((k) => normalizeEmail(value[k]));
  const hasJobTitle = typeof value.jobTitle === 'string' && value.jobTitle.trim();
  const hasMri = ID_KEYS.some((k) => isMri(value[k]));

  return Boolean(hasEmail || hasJobTitle || hasMri);
}

/** Reduces a person-like object to our normalized format. */
export function toPerson(raw) {
  const email = EMAIL_KEYS.map((k) => normalizeEmail(raw[k])).find(Boolean);
  const id = firstString(raw, ID_KEYS);
  if (!email && !id) return undefined;

  return {
    key: email ?? id.toLowerCase(),
    email,
    id,
    displayName: firstString(raw, NAME_KEYS),
    jobTitle: firstString(raw, ['jobTitle', 'title', 'role']),
    department: firstString(raw, ['department', 'departmentName']),
    officeLocation: firstString(raw, ['officeLocation', 'physicalDeliveryOfficeName', 'office']),
    company: firstString(raw, ['companyName', 'company']),
    phone: firstPhone(raw),
  };
}

function firstPhone(raw) {
  for (const key of ['businessPhones', 'phones']) {
    const list = raw[key];
    if (!Array.isArray(list)) continue;
    const hit = list.find((value) => typeof value === 'string' && value.trim());
    if (hit) return hit.trim();
  }
  return firstString(raw, ['mobilePhone', 'telephoneNumber', 'businessPhone', 'phone']);
}

function* walk(node, parent = undefined, key = undefined) {
  if (!node || typeof node !== 'object') return;
  yield { node, parent, key };

  if (Array.isArray(node)) {
    for (const child of node) yield* walk(child, parent, key);
    return;
  }
  for (const [childKey, child] of Object.entries(node)) {
    yield* walk(child, node, childKey);
  }
}

const asArray = (value) => {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && Array.isArray(value.value)) return value.value;
  return [];
};

/**
 * @param {Array<{url: string, body: unknown}>} records captured responses
 * @param {{subjectKey?: string}} context who we were viewing on screen
 * @returns {{people: Map<string, object>, relations: Array<object>}}
 */
export function extractOrgData(records, { subjectKey } = {}) {
  const people = new Map();
  const relations = [];

  const remember = (raw) => {
    const person = toPerson(raw);
    if (!person) return undefined;

    const existing = people.get(person.key);
    // Different responses bring different fields of the same person; we merge
    // keeping the first non-empty value of each field.
    people.set(person.key, existing ? { ...person, ...prune(existing) } : person);
    return person.key;
  };

  const relate = (managerKey, reportKey, source) => {
    if (!managerKey || !reportKey || managerKey === reportKey) return;
    relations.push({ managerKey, reportKey, source });
  };

  for (const { url, body } of records) {
    const urlReports = url.match(REPORTS_URL);
    const urlManager = url.match(MANAGER_URL);
    const urlSubject = normalizeEmail(urlReports?.[1] ?? urlManager?.[1]) ?? subjectKey;

    // Strongest signal: the URL itself says what the relation is.
    if (urlReports) {
      for (const raw of asArray(body).filter(isPersonLike)) {
        relate(urlSubject, remember(raw), 'url:directReports');
      }
    }
    if (urlManager && isPersonLike(body)) {
      relate(remember(body), urlSubject, 'url:manager');
    }

    // Next signal: relation keys inside the body.
    for (const { node, parent, key } of walk(body)) {
      if (!node || typeof node !== 'object') continue;

      if (Array.isArray(node) && key && REPORTS_KEY.test(key)) {
        const ownerKey = isPersonLike(parent) ? remember(parent) : subjectKey;
        for (const raw of node.filter(isPersonLike)) {
          relate(ownerKey, remember(raw), 'body:directReports');
        }
        continue;
      }

      if (!Array.isArray(node) && key && MANAGER_KEY.test(key) && isPersonLike(node)) {
        const ownerKey = isPersonLike(parent) ? remember(parent) : subjectKey;
        relate(remember(node), ownerKey, 'body:manager');
        continue;
      }

      // Last, we keep any stray person: even if the relation is not clear, the
      // profile data is useful to enrich the graph.
      if (!Array.isArray(node) && isPersonLike(node)) remember(node);
    }
  }

  return { people, relations };
}

/** Removes undefined keys so that the object merge does not erase data. */
function prune(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== ''));
}
