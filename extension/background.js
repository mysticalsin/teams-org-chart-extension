/**
 * Service worker. It does two small jobs and nothing else; the crawler lives in
 * the extension page (app.html), because a service worker is stopped after
 * seconds of idleness and would die in the middle of a crawl.
 */

// Clicking the toolbar icon opens the side panel (DESIGN section 2).
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.warn(`could not set the side panel behavior: ${error.message}`));

/**
 * Drops a crawl lock left by a browser that closed mid-crawl. Only on browser
 * start and install/update, NOT on every worker wake-up: the worker restarts all
 * the time, and clearing then would unlock a crawl that is genuinely running.
 * (storage.session is cleared on browser restart anyway; this covers an
 * extension reload, which keeps session storage.)
 */
const clearStaleLock = () => chrome.storage.session.remove('crawl-lock');
chrome.runtime.onStartup.addListener(clearStaleLock);
chrome.runtime.onInstalled.addListener(clearStaleLock);

/**
 * The app page opens a port named 'crawl' while a crawl runs and tells us which
 * Teams tab it drives. When the page goes away (side panel closed, tab closed) the
 * port disconnects, and this worker, which outlives the page, does the cleanup the
 * page can no longer do: take the debugger off the Teams tab (that is what removes
 * the yellow "is debugging this browser" bar) and free the crawl lock if that page
 * still owns it.
 */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'crawl') return;
  let target;
  port.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') return;
    // `tabIds` (parallel tabs) lists every worker tab; `tabId` is the single-tab form.
    // `windowIds` are the extra windows the crawl opened. Each message replaces the last.
    const tabIds = Array.isArray(message.tabIds) ? message.tabIds : message.tabId !== undefined ? [message.tabId] : [];
    target = {
      tabIds: tabIds.filter((id) => id !== undefined),
      windowIds: Array.isArray(message.windowIds) ? message.windowIds : [],
      ownerId: message.ownerId,
    };
  });
  port.onDisconnect.addListener(async () => {
    if (!target) return;
    for (const tabId of target.tabIds) {
      // Not attached (normal end of a crawl, or the user cancelled the bar): nothing to do.
      try {
        await chrome.debugger.detach({ tabId });
      } catch {
        // ignored on purpose
      }
    }
    // The page that opened them is gone, and with it the crawl: nobody else closes them.
    for (const windowId of target.windowIds) {
      try {
        await chrome.windows.remove(windowId);
      } catch {
        // already closed by the user
      }
    }
    try {
      const lock = (await chrome.storage.session.get('crawl-lock'))['crawl-lock'];
      if (lock && lock.ownerId === target.ownerId) await chrome.storage.session.remove('crawl-lock');
    } catch {
      // the lock goes stale after 30 s anyway
    }
  });
});
