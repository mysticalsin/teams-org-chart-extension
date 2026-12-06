# Publish Teams Org Chart

Version **0.4.0** (from `extension/manifest.json`). Visibility: **Public** on the Chrome Web Store and public on Edge Add-ons. Tony chose a public listing on 2026-12-06: anyone can find it and install it with Add to Chrome or Add to Edge. Do not choose Unlisted on Chrome, and do not hide the Edge listing.

This file is the upload checklist. The sentences to paste are in `STORE-LISTING.md`. The zip is produced by `npm run package` and is not committed (`dist/` is gitignored). CI uploads that zip as the artifact `teams-org-chart-extension`.

## Before either dashboard

- [ ] `npm test` passes, including the packaging tests.
- [ ] `npm run package` writes `dist/teams-org-chart-extension-v0.4.0.zip` (manifest.json at the root of the zip).
- [ ] The privacy policy URL below returns the policy, not a 404. Both stores reject a submission whose privacy URL does not load.
- [ ] You have a Teams web account the reviewer can use, or a screen recording of a run. The extension cannot be tried anonymously.
- [ ] IT, Security and Privacy have agreed that a **public** install is acceptable. Anyone with the listing can install it and read profile cards in a Teams tenant they can already sign in to. The data still stays in that person's browser.

## Privacy policy URL

Host `docs/privacy.html`. It is the HTML copy of `PRIVACY.md` (same wording; `npm test` checks that). GitHub Pages can serve it from this repo with no secrets and no extra account:

1. Tony or Ultron makes the repository public. This change does not do that. GitHub Free only serves Pages from a public repository. A paid plan can serve a public Pages site from a private repository; either way the policy URL itself must be public.
2. On GitHub: Settings → Pages → Build and deployment → Deploy from a branch → Branch `main`, folder `/docs` → Save.
3. Wait until this address loads the policy:

   `https://mysticalsin.github.io/teams-org-chart-extension/privacy.html`

Paste that address into both dashboards. `docs/index.html` only links to it. `docs/.nojekyll` keeps Pages from running Jekyll.

Do not use a `raw.githubusercontent.com` link. It does not load while the repository is private, and the stores want a page, not a markdown file.

## Chrome Web Store

Dashboard: <https://chrome.google.com/webstore/devconsole>

A new developer account has a one-time registration fee. Create the item, then:

- [ ] **Package:** upload `dist/teams-org-chart-extension-v0.4.0.zip`.
- [ ] **Visibility / Distribution:** Public. Not Unlisted. Not private.
- [ ] **Store icon:** `store/icon-128.png` (128×128 PNG).
- [ ] **Screenshots:** the four `store/screenshot-*-1280x800.jpg` files, in this order: popup, organigram, graph, capture. At least the first is required. All four are 1280×800 JPEG.
- [ ] **Small promo tile:** `store/promo-small-440x280.png` (440×280, optional, recommended).
- [ ] **Marquee promo tile:** `store/promo-marquee-1400x560.png` (1400×560, optional).
- [ ] **Language:** English.
- [ ] **Category:** Productivity.
- [ ] **Name:** Teams Org Chart.
- [ ] **Short description:** the manifest description in `STORE-LISTING.md` (113 characters; the limit is 132).
- [ ] **Detailed description:** the long description in `STORE-LISTING.md`. It is past Edge's 250-character minimum as well.
- [ ] **Privacy policy URL:** the Pages address above.
- [ ] **Single purpose:** the single purpose statement in `STORE-LISTING.md`.
- [ ] **Permission justifications:** storage, unlimitedStorage, scripting, sidePanel, the two Teams host permissions, and optional debugger. Paste from `STORE-LISTING.md`.
- [ ] **Data use:** Personally identifiable information: yes, collected and used only for the org chart. Not sold. Not used for creditworthiness. Not used for an unrelated purpose. Not transmitted off the browser. Remote code: no. Tick the three certifications.
- [ ] **Test instructions:** the reviewer note in `STORE-LISTING.md`. Say the listing is public, and give the test account or the video.
- [ ] Submit for review. Do not expect it to be installable the same day. The optional `debugger` permission and the fact that the extension reads other people's profile cards are the parts review will question. If review rejects `debugger`, remove it from `optional_permissions` and ship again; plain clicks still work.

The name contains "Teams". The extension is not a Microsoft product. If review asks, say it reads the Teams web app the user already has open.

## Edge Add-ons

Publish from Partner Center. The package is the same zip. Microsoft’s steps: <https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension>

- [ ] **Package:** upload `dist/teams-org-chart-extension-v0.4.0.zip`.
- [ ] **Visibility:** available to everyone. Do not hide the listing.
- [ ] **Extension logo:** `store/logo-300.png` (300×300 PNG; Edge’s minimum is 128×128).
- [ ] **Screenshots:** the same four 1280×800 JPEGs. Edge accepts 1280×800 or 640×480, up to six.
- [ ] **Small promotional tile:** `store/promo-small-440x280.png` (440×280, optional).
- [ ] **Large promotional tile:** `store/promo-marquee-1400x560.png` (1400×560, optional).
- [ ] **Name and short description:** come from the manifest. Change them there and upload a new zip; the dashboard will not edit the short description on its own.
- [ ] **Description:** paste the long description from `STORE-LISTING.md`. Edge requires at least 250 characters and at most 10,000. Do not use the dashboard’s “Generate with AI” text unless you read it and it still matches this extension.
- [ ] **Privacy page:** same single purpose, the same permission justifications, remote code **No**, the same data-use certifications, and the same privacy policy URL.
- [ ] **Data collected:** personally identifiable information (names, job titles, e-mail addresses, phone numbers, profile photos), stored only in the browser, not transmitted.
- [ ] Submit for certification.

## What the package already satisfies

`npm run package` refuses the zip unless all of these hold:

- Manifest V3, with `manifest.json` at the root of the zip.
- Version `0.4.0`, and a description of at most 132 characters (it is 113).
- Icons `16`, `32`, `48` and `128` are PNGs of those exact pixel sizes.
- Every script and stylesheet the pages reference is in the zip.
- `app.html` has no inline script.
- No personal-data files (org charts, spreadsheets, logs, session profiles) are included.

There is no remote code and no `update_url`. Host access is only `https://teams.microsoft.com/*` and `https://teams.cloud.microsoft/*`. `debugger` is optional and is not granted at install.

## Still blocked on a person, not on the repo

- The privacy URL is dead until the repository is public (or a plan that can publish Pages from a private repo is used) and Pages is turned on for `main` / `/docs`.
- Chrome’s developer registration fee, and an Edge Partner Center account, are not in this repo.
- Review needs a Teams test login or a recording. Neither is in this repo, on purpose.
- Review can still reject the public listing over the `debugger` permission, over reading colleagues’ data, or over the word “Teams” in the name. The answers are in `STORE-LISTING.md`.
