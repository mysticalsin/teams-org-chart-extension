/**
 * What may be written to disk about a network response: where it came from and
 * what it looks like, never what it says.
 *
 * Response bodies hold colleagues' data and, sometimes, tokens. The discovery
 * step only needs to know which endpoints exist and how their JSON is laid out,
 * so this keeps the URL without its query string, the status, and the shape of
 * the body: top-level keys and, for arrays, the length and the first element's
 * keys. No values.
 */

const MAX_KEYS = 60;
const MAX_KEY_LENGTH = 40;
// Keys that are really identifiers (maps keyed by e-mail, guid or number).
const IDENTIFIER_KEY = /@|^[0-9a-f]{8}-[0-9a-f]{4}-|^\d{5,}$|^[0-9a-f]{24,}$/i;

// A path segment that identifies someone: UPN/e-mail, guid, or a Teams `8:orgid:<guid>` id.
const IDENTIFIER_SEGMENT = /@|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-|^8:/i;

function redactSegment(segment) {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // malformed escape: test the raw text
  }
  return IDENTIFIER_SEGMENT.test(decoded) || IDENTIFIER_SEGMENT.test(segment) ? '«id»' : segment;
}

/** Origin and path only (no userinfo, query, fragment), identifier segments replaced by «id». */
export function stripQuery(url) {
  let origin = '';
  let path;
  try {
    const parsed = new URL(url);
    origin = parsed.origin;
    path = parsed.pathname;
  } catch {
    path = String(url).split(/[?#]/)[0].slice(0, 200);
  }
  return origin + path.split('/').map(redactSegment).join('/');
}

function keysOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value)
    .slice(0, MAX_KEYS)
    .map((key) => (IDENTIFIER_KEY.test(key) ? '«key»' : key.slice(0, MAX_KEY_LENGTH)));
}

/** The shape of a parsed JSON body. */
export function shapeOf(body) {
  if (Array.isArray(body)) {
    return { type: 'array', length: body.length, itemKeys: keysOf(body[0]) };
  }
  if (body && typeof body === 'object') {
    return { type: 'object', keys: keysOf(body) };
  }
  return { type: body === null ? 'null' : typeof body };
}

/** One record from ResponseCapture -> what discovery may store. */
export function describeResponse(record) {
  return { url: stripQuery(record.url), status: record.status, shape: shapeOf(record.body) };
}
