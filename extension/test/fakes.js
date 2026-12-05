/**
 * Small fakes shared by the extension tests: a chrome.storage area, a chrome.*
 * object and a Playwright-ish page. They implement only what the code under test
 * calls, so a test failing on a missing method points at a real new dependency.
 */

/**
 * An in-memory chrome.storage area. Values are structured-cloned both ways, like
 * the real one, so a test cannot pass by sharing an object with the code.
 * `delay(callNumber, op)` lets a test make early calls slower than later ones.
 */
export function makeArea(initial = {}, { delay } = {}) {
  const data = new Map(Object.entries(structuredClone(initial)));
  const area = {
    data,
    calls: [],
    async get(keys) {
      await wait(area, 'get', delay);
      const list = keys == null ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => data.has(k)).map((k) => [k, structuredClone(data.get(k))]));
    },
    async set(items) {
      area.calls.push({ op: 'set', keys: Object.keys(items) });
      await wait(area, 'set', delay);
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    },
    async remove(keys) {
      area.calls.push({ op: 'remove', keys: [].concat(keys) });
      await wait(area, 'remove', delay);
      for (const k of [].concat(keys)) data.delete(k);
    },
  };
  return area;
}

let counter = 0;
async function wait(area, op, delay) {
  counter += 1;
  const ms = delay ? delay(counter, op) : 0;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** A fake `chrome` with storage.local/session, tabs, windows, permissions and runtime. */
export function makeChrome({ tabs = [], grantDebugger = true } = {}) {
  const chrome = {
    storage: { local: makeArea(), session: makeArea() },
    permissionRequests: [],
    created: [],
    updated: [],
    focusedWindows: [],
    tabs: {
      async query() {
        return tabs;
      },
      async create(props) {
        const tab = { id: 100 + chrome.created.length, windowId: 1, ...props };
        chrome.created.push(tab);
        tabs.push(tab);
        return tab;
      },
      async update(id, props) {
        chrome.updated.push({ id, props });
        return { id, ...props };
      },
    },
    windowsCreated: [],
    windowsRemoved: [],
    windows: {
      async update(id, props) {
        chrome.focusedWindows.push({ id, props });
      },
      /** Like chrome.windows.create: the new window comes back with its one tab. */
      async create(props) {
        const id = 500 + chrome.windowsCreated.length;
        const tab = { id: 200 + chrome.windowsCreated.length, windowId: id, url: props.url };
        chrome.windowsCreated.push({ ...props, id, tabId: tab.id });
        return { id, tabs: [tab] };
      },
      async remove(id) {
        chrome.windowsRemoved.push(id);
      },
    },
    permissions: {
      request(request) {
        chrome.permissionRequests.push(request);
        return Promise.resolve(grantDebugger);
      },
    },
    ports: [],
    runtime: {
      getURL: (path) => `chrome-extension://fake/${path}`,
      connect(info) {
        const port = { name: info?.name, messages: [], disconnected: false };
        port.postMessage = (m) => port.messages.push(m);
        port.disconnect = () => {
          port.disconnected = true;
        };
        chrome.ports.push(port);
        return port;
      },
    },
  };
  return chrome;
}

/** A graph with `count` people, for the backup rules. */
export const graphWith = (count) => ({
  people: Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, { displayName: `P${i}`, directReports: [] }])),
});
