/**
 * Navigation through the Teams interface.
 *
 * Everything here is best-effort: each step tries a list of selectors and moves
 * on if any of them works. The selectors live in config/selectors.json because
 * they change by tenant, language and client version.
 *
 * When a step fails, we take a snapshot of the screen (src/diagnose.js) so the
 * error message says what WAS there, instead of only saying what was missing.
 */
import { snapshotPage } from './diagnose.js';

/** Clicks the first selector in the list that is visible. */
export async function clickFirst(page, selectors, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const target = page.locator(selector).first();
      if (await target.isVisible().catch(() => false)) {
        await target.click({ timeout: 5000 }).catch(() => {});
        return selector;
      }
    }
    await page.waitForTimeout(300);
  }
  return undefined;
}

/** The deep link often lands on an interstitial offering the desktop app. */
async function dismissDesktopAppPrompt(page, config) {
  await clickFirst(page, config.webAppTriggers ?? [], { timeoutMs: 3000 });
}

const isEditableFocused = (page) =>
  page
    .evaluate(() => {
      const el = document.activeElement;
      if (!el) return false;
      const role = el.getAttribute('role') ?? '';
      return (
        el.tagName === 'INPUT' ||
        el.tagName === 'TEXTAREA' ||
        el.isContentEditable ||
        role === 'combobox' ||
        role === 'searchbox'
      );
    })
    .catch(() => false);

/**
 * Types into the Teams search so the client loads people with that name.
 * It does not read the result: the caller extracts the people from the captured
 * responses.
 *
 * @returns {Promise<{ok: boolean, reason?: string, diagnostic?: object}>}
 */
export async function searchPeople(page, config, query) {
  try {
    await page.goto(config.teamsUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  } catch (error) {
    return { ok: false, reason: `failed to open Teams: ${error.message}` };
  }

  await page.waitForTimeout(2500);

  // Teams' native shortcut to focus the search does not depend on a selector,
  // so it survives UI changes better. Which combination it is varies by
  // platform and version (on the Mac we observed Alt+Cmd+E), so it comes from
  // config.
  for (const shortcut of config.searchShortcuts ?? []) {
    await page.keyboard.press(shortcut).catch(() => {});
    await page.waitForTimeout(800);
    if (await isEditableFocused(page)) break;
  }

  if (!(await isEditableFocused(page))) {
    await clickFirst(page, config.searchBoxTriggers ?? [], { timeoutMs: 10_000 });
    await page.waitForTimeout(500);
  }

  if (!(await isEditableFocused(page))) {
    const diagnostic = await snapshotPage(page, 'search');
    return {
      ok: false,
      reason: `could not focus the Teams search (neither by the shortcut nor by searchBoxTriggers). ${diagnostic.summary}`,
      diagnostic,
    };
  }

  await page.keyboard.press('ControlOrMeta+A').catch(() => {});
  await page.keyboard.type(query, { delay: 40 });
  await page.waitForTimeout(2500);
  await page.keyboard.press('Enter').catch(() => {});
  await page.waitForTimeout(3000);

  return { ok: true };
}

/**
 * Takes the screen to the org chart of `email`.
 * @returns {Promise<{ok: boolean, reason?: string, diagnostic?: object}>}
 */
export async function openPersonOrgChart(page, config, email, onStep = () => {}) {
  const url = config.personDeepLink.replace('{email}', encodeURIComponent(email));

  onStep(`opening the chat with ${email} in Teams web`);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  } catch (error) {
    return { ok: false, reason: `failed to open the deep link: ${error.message}` };
  }

  await dismissDesktopAppPrompt(page, config);
  await page.waitForTimeout(3500);
  onStep('chat open, reading what Teams fetched');

  // Opening the chat already makes Teams fetch the person's profile. The two
  // clicks below are enrichment, not a prerequisite: if the selectors do not
  // match, we carry on with what the navigation alone brought, instead of
  // aborting the person.
  onStep('clicking the header to open the profile card');
  const card = await clickFirst(page, config.profileCardTriggers, { timeoutMs: 8000 });
  onStep(card ? `profile card opened (${card})` : 'profile card did not open, carrying on anyway');
  if (card) await page.waitForTimeout(2000);

  let tab;
  if (card) {
    onStep('looking for the Organização tab');
    tab = await clickFirst(page, config.orgTabTriggers, { timeoutMs: 6000 });
    onStep(tab ? `Organização tab opened (${tab})` : 'Organização tab not found, carrying on with what already came');
    if (tab) await page.waitForTimeout(2000);
  }

  return { ok: true, steps: { card: card ?? null, tab: tab ?? null } };
}

/** Closes the profile card so it does not get in the way of the next navigation. */
export async function closeProfileCard(page) {
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);
}
