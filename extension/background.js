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
