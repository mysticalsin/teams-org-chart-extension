import { openTeams, loadConfig, waitForLogin, activeProfile } from './browser.js';

const config = loadConfig();
const { context, page } = await openTeams();

console.log('\nOpening Teams Web in Chrome...');
console.log('Log in as usual, with your own user. No credential goes');
console.log('through the code: the session stays only in the browser\'s local profile.\n');
console.log(`Profile: ${activeProfile()}`);

await page.goto(config.teamsUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});

const logged = await waitForLogin(page, config);

if (logged) {
  console.log('\nSession ready. Next step: npm run discover');
} else {
  console.log('\nI could not confirm the login through the known selectors.');
  console.log('If the Teams app loaded on screen, all is well: it is the');
  console.log('loginSignals selectors in config/selectors.json that need adjusting.');
}

await context.close();
