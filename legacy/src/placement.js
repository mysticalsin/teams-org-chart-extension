/**
 * Where the crawl's Chrome window goes: beside the app, on the same screen.
 *
 * Pure on purpose: server.js starts listening as soon as it is imported, and
 * browser.js pulls in Playwright, so neither can be tested in isolation.
 */

/**
 * The app window's screen and position, as the page reported them.
 *
 * Only finite numbers in a sane range go through: they become the bounds of a
 * window, and anything else falls back to the screen Chrome opened on.
 */
export function readPlacement(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const out = {};
  for (const key of ['left', 'top', 'width', 'height', 'appLeft', 'appWidth']) {
    const value = raw[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 100_000) return undefined;
    out[key] = Math.round(value);
  }
  if (out.width < 400 || out.height < 300 || out.appWidth < 1) return undefined;
  return out;
}

/**
 * Which half of the screen Chrome takes: the one the app window is not on.
 *
 * The app's centre decides. Without the app's position (an older page, a CLI
 * run), the right half.
 */
export function besideBounds(area) {
  const width = Math.floor(area.width / 2);
  const appCentre = area.appLeft === undefined ? -Infinity : area.appLeft + area.appWidth / 2;
  const appOnRight = appCentre >= area.left + area.width / 2;
  const left = appOnRight ? area.left : area.left + area.width - width;
  return { left, top: area.top, width, height: area.height };
}

/**
 * Where Chrome is installed on each system. The POC uses the Chrome the person
 * already has (channel: 'chrome'), precisely so as not to download a separate
 * 300 MB browser or ask for permission to install anything.
 */
export const CHROME_PATHS = {
  darwin: ['/Applications/Google Chrome.app', `${process.env.HOME}/Applications/Google Chrome.app`],
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  ],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'],
};

/** The query that tells the page it is in its own window and may place itself. */
export const APP_WINDOW_QUERY = 'window=app';

/**
 * How to open the app in a window of its own, beside which the crawl's Chrome
 * opens.
 *
 * A tab of the default browser cannot move or resize itself, so the two
 * windows never ended up side by side unless someone arranged them by hand. A
 * Chrome app window (--app) can: the page puts itself on the left half of its
 * screen, and the crawl's Chrome takes the right half. It opens in the Chrome
 * the person already uses, with their own profile, not the crawl's. Without
 * Chrome, undefined, and the default browser opens a tab as before.
 */
export function appWindowCommand(url, platform, exists) {
  const chrome = (CHROME_PATHS[platform] ?? []).find((path) => exists(path));
  if (!chrome) return undefined;
  const target = `--app=${url}/?${APP_WINDOW_QUERY}`;
  // -n: with Chrome already running, `open -a` alone would drop the --app flag.
  if (platform === 'darwin') return { command: 'open', args: ['-na', chrome, '--args', target] };
  return { command: chrome, args: [target] };
}
