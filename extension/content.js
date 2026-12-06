/**
 * Content script for the Teams org view.
 *
 * It only reads the profile card that is already on screen and answers the
 * popup. The crawl itself stays in the extension page, which injects the
 * reader functions into this tab. Loaded as a classic script: Chrome content
 * scripts do not take static module imports, so the reader is imported from
 * the extension package at runtime.
 */
import(chrome.runtime.getURL('core/pageCard.js')).then((mod) => {
  mod.listenForCardReads();
}).catch((error) => {
  console.warn(`Teams Org Chart could not read this tab: ${error?.message || error}`);
});
