# Chrome Web Store listing: Teams Org Chart

Use this to fill the Web Store developer dashboard. Keep it in step with `extension/manifest.json`.

## Name

Teams Org Chart

## Short description (max 132 characters)

Maps your company's org chart from Teams web, using your own signed-in session. Everything stays in this browser.

(This is the manifest description, 113 characters. `npm run package` fails if it goes over 132.)

## Long description

Teams Org Chart builds an org chart from the Teams web app that you already have open and signed in to.

Give it the e-mail of a starting person, choose how many levels to follow, and click Generate. The extension opens profile cards in Teams, the same way you would by hand, and reads who reports to whom. You get an interactive graph, a tree, indicators, a department matrix and a treemap, and you can export the result as CSV or JSON.

How it works
- Runs in the side panel next to Teams (teams.microsoft.com or teams.cloud.microsoft).
- Uses your own Teams session. It never asks for your password and never touches your tokens or cookies.
- Keeps separate data per company you create, so clients do not mix.
- Everything is stored in this browser only. Nothing is sent to any server. No analytics.

Please note
- It reads colleagues' personal data from Teams. Get approval from your IT, Security and Privacy teams before using it at scale or on a client tenant.
- An optional "debugger" permission makes clicks more reliable. It is asked only when you start a run, and the extension works without it.

## Visibility

**Public** (Tony, 2026-12-06). The listing can appear in Chrome Web Store search, and anyone can install it with Add to Chrome. Do not set it to Unlisted. The Edge Add-ons listing is public as well: do not hide it.

## Category

Productivity (Workflow and Planning)

## Single purpose statement

Build and export an org chart of a company by reading the reporting lines shown in the Teams web app that the user has open.

## Permission justifications

- **storage**: saves the companies, the collected org graph, backups, settings and the run log in the browser (`chrome.storage.local`). Nothing leaves the browser.
- **unlimitedStorage**: a graph of about 1,000 people with small photos is a few megabytes. This avoids hitting the default storage quota and losing a long run.
- **scripting**: runs the reading and clicking code inside the Teams tab the user opened, to read profile cards and the "Direct reports" list.
- **sidePanel**: the extension's whole interface is the Chrome side panel.
- **Host permissions, `https://teams.microsoft.com/*` and `https://teams.cloud.microsoft/*`**: these are the two addresses Teams web is served from. The extension only acts on them. It has no access to any other site.
- **debugger (optional, not granted at install)**: some Teams controls ignore script-made clicks. With this permission the extension sends trusted mouse and keyboard events to the Teams tab. Chrome asks the user when a run starts, shows its yellow "started debugging" bar during the run, and the extension detaches at the end. If the user says No, the extension falls back to plain clicks and still works. It is used only on the two Teams hosts and never to read network traffic, cookies or tokens.

## Data-use disclosures (privacy form)

- **Personally identifiable information:** Yes, processed. Names, job titles, e-mail addresses and phone numbers of colleagues, read from Teams profile cards, plus small profile photos.
- **Where it goes:** processed and stored locally in the user's browser only. **Not transmitted** to the developer or to any third party. Not sold. Not used for creditworthiness or lending. Not used for anything unrelated to the single purpose.
- **Authentication information, health, financial, location, web history, user activity, website content other than the above:** No.
- **Remote code:** No. All code is in the package. No `eval`, no remote scripts.
- Tick the three required certifications (no sale of data, no unrelated use, no creditworthiness use).
- **Privacy policy URL:** paste the public HTTPS address of `docs/privacy.html` once it loads. The intended GitHub Pages address is `https://mysticalsin.github.io/teams-org-chart-extension/privacy.html`. It stays a 404 until the repo is public and Pages is enabled (see `PUBLISH.md`). Do not submit while that URL fails.

## Notes for the reviewer (put in the "test instructions" field)

The extension needs a Microsoft Teams web login to be tried, so it cannot be tested anonymously. Offer a test tenant account or a screen recording. Explain: it is a productivity tool for company staff, published as **Public**, and it reads colleagues' profile data only inside the signed-in user's browser.

## Review expectations

The Web Store looks closely at the `debugger` permission, and at a tool that reads other people's data. A public listing gets that review with no install-link restriction. Publish with `debugger` as an **optional** permission (as the manifest does), expect questions or a request for a video, answer from the justification above, and plan for several days. If review rejects the debugger, the fallback is to remove it from `optional_permissions`: the plain-click mode keeps working.

The name includes "Teams", which is Microsoft's product name. A public listing is more likely to be asked about that. The extension is not published by Microsoft. If review asks, say it works with the Teams web app the user already has open, and that it is not a Microsoft product.

## Store images

Listing images live in `store/` and are not part of the zip. Regenerate them with `npm run store-assets`. What each file is, and that the people in the pictures are the fictional Contoso sample, is written in `store/README.md` and `PUBLISH.md`.
