import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CONFIG_DIR, DATA_DIR, SESSION_DIR } from './paths.js';
import { activePaths, withCompanySelectors } from './companies.js';
import { besideBounds } from './placement.js';

// Re-exported because half of the project already imports them from here. Path
// computation now lives in paths.js, which does not depend on Playwright.
export { DATA_DIR, SESSION_DIR };

export function loadConfig() {
  const base = JSON.parse(readFileSync(resolve(CONFIG_DIR, 'selectors.json'), 'utf8'));
  // A company can have its own selectors.json, for tenants that do not look
  // like what was calibrated here (language, theme, UI version).
  return withCompanySelectors(base);
}

/**
 * The Chrome profile of the active company.
 *
 * Each company has its own, so one client's cookies never show up in another's
 * session and you log in once per client, forever. With no company created, it
 * is still the .session/ from before.
 */
export function activeProfile() {
  return activePaths()?.profile ?? SESSION_DIR;
}

/** Chrome only refuses the profile for being in use; any other error is another problem. */
export function isProfileInUse(error) {
  return /ProcessSingleton|already in use|SingletonLock/i.test(error?.message ?? '');
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Opens the Chrome installed on the machine with its own persistent profile.
 *
 * The profile lives in .session/ and holds only the cookies that YOUR
 * interactive login generated. The code never reads, writes or transports those
 * cookies.
 */

export async function openTeams({
  headless = false,
  slowMo = 0,
  profileWaitMs = 15_000,
  profile = activeProfile(),
  beside = undefined,
} = {}) {
  mkdirSync(profile, { recursive: true });

  const launch = () =>
    chromium.launchPersistentContext(profile, {
      channel: 'chrome',
      headless,
      // 0 by default: the window is visible anyway, so you could follow along
      // without paying 400ms on EVERY Playwright action.
      slowMo,
      viewport: null,
      // pt-BR on purpose: the selectors are calibrated for the Portuguese Teams client.
      locale: 'pt-BR',
      args: ['--disable-blink-features=AutomationControlled'],
    });

  // Chrome does not release the .session lock the instant we ask it to close:
  // the process is still exiting. A single attempt turned that half second into
  // "restart the server". Retrying for a few seconds fixes it.
  const deadline = Date.now() + profileWaitMs;
  let context;
  for (;;) {
    try {
      context = await launch();
      break;
    } catch (error) {
      if (!isProfileInUse(error)) throw error;
      if (Date.now() >= deadline) {
        // Someone really is still holding the profile: another command of the
        // project, or an orphaned Chrome. Without this translation, the raw
        // error does not say what to do.
        throw new Error(
          `The profile ${profile} is already in use by another process of this project.\n` +
            'Stop whatever is running first (for example: pkill -f "node src/server.js") and try again.',
        );
      }
      await sleep(500);
    }
  }

  const page = context.pages()[0] ?? (await context.newPage());
  if (beside && !headless) await placeBeside(context, page, beside === true ? undefined : beside);
  return { context, page };
}

/**
 * Puts the Chrome window beside the app, on the other half of the app's screen.
 *
 * Chrome opened wherever it liked, on top of the app, and whoever started the
 * crawl lost sight of the progress log while Teams worked. With three monitors
 * it measured its own screen, not the app's, and the two windows ended up
 * apart. So the app reports where it is, and Chrome takes the free half of
 * that screen. Without that report, the half of the screen Chrome is on.
 * Best effort: a window that cannot be moved is no reason to stop a crawl.
 */
export async function placeBeside(context, page, placement) {
  let session;
  try {
    session = await context.newCDPSession(page);
    const area =
      placement ??
      (await page.evaluate(() => ({
        left: screen.availLeft ?? 0,
        top: screen.availTop ?? 0,
        width: screen.availWidth,
        height: screen.availHeight,
      })));
    const { windowId } = await session.send('Browser.getWindowForTarget');
    // A maximized or full-screen window ignores position and size.
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    await session.send('Browser.setWindowBounds', { windowId, bounds: besideBounds(area) });
  } catch {
    // Left where Chrome put it.
  } finally {
    await session?.detach().catch(() => {});
  }
}

/** Waits until the Teams app has loaded, authenticated. */
export async function waitForLogin(page, config, { timeoutMs = 10 * 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let announcedLoginForm = false;

  while (Date.now() < deadline) {
    for (const selector of config.loginSignals) {
      if (await page.locator(selector).first().isVisible().catch(() => false)) {
        return true;
      }
    }

    if (!announcedLoginForm) {
      for (const selector of config.loginFormSignals) {
        if (await page.locator(selector).first().isVisible().catch(() => false)) {
          console.log('   Login screen detected. Sign in with your account (including MFA).');
          announcedLoginForm = true;
          break;
        }
      }
    }

    await page.waitForTimeout(2000);
  }

  return false;
}
