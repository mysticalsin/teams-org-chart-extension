# Teams Org Chart (Chrome extension)

A Manifest V3 Chrome extension. Load the `extension/` folder unpacked. The toolbar popup starts a capture, a content script reads the Teams profile card already on screen, and the side panel keeps the local graph. Excel and the HTML organigram download from the popup or the workspace. It uses your own signed-in Teams session. CSV and JSON are still there too.

This is the extension port of the v0.3.1 desktop tool. The `legacy/` folder is that v0.3.1 code, kept unchanged as the reference.

## Quick start

For colleagues: follow `INSTALL.md`, Route A (unzip, `chrome://extensions`, Developer mode, Load unpacked).

## Developer commands

```
npm install            # once
npm test               # legacy tests, extension unit tests, packaging tests
npm run test:e2e       # Playwright E2E on a fake Teams
npm run package        # builds dist/teams-org-chart-extension-v<version>.zip and the unzipped folder
```

- `test:e2e` needs Playwright's Chromium and must run outside a sandbox (it opens a real browser).
- `npm run package` uses an inclusion list and refuses anything that looks like personal data (org.json, CSV files, data/, .session/, logs) or a symlink. It also checks the manifest, the icons, every import and that app.html has no inline scripts.
- `PRIVACY.md`, `STORE-LISTING.md` and `PUBLISH.md` are for publishing; `INSTALL.md` is for colleagues. The page to host as the privacy-policy URL is `docs/privacy.html`.

## Architecture

See `DESIGN.md`: the page-driver port, the in-process router, storage and companies, the manifest and the verification gates.

## Limitations

- The crawl finds Teams UI elements by their on-screen words. Portuguese and English are verified; French and Spanish are built in (`labels` in `extension/config/selectors.json`) but unverified on a live tenant, and the English labels are not confirmed on every tenant either. A user can fix the words per company under Advanced: Teams language and labels (see `INSTALL.md`). The `teams.cloud.microsoft` deep link is also unverified.
- The seed must be an e-mail address. Searching by name is not supported.
- Levels count downward only. To map a whole company from a person with no reports, use Start from: the top of the organization. The climb reads the manager chain from the seed's own Organization tab, so it needs that tab to list managers and its entries to be clickable; verified on the fake Teams, not yet on a live tenant.
- Capture stays in the browser. The extension reads the Teams page you already have open. It does not call Microsoft Graph and it does not need an Azure or Entra app.
- It collects colleagues' personal data: agree its use with IT, Security and Privacy before running it at scale or on a client tenant.
