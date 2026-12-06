# Install Teams Org Chart

This is a Chrome extension. It maps a company's org chart from Teams on the web, using your own signed-in Teams session. Pick the route that fits your situation. Most colleagues use Route A.

You need: Google Chrome (or Edge) and a Teams web login (teams.microsoft.com or teams.cloud.microsoft).

## Route A: Pilot, "Load unpacked" (works today, no store)

1. Unzip `teams-org-chart-extension-v<version>.zip` you were sent. You get a folder with `manifest.json` inside it. Put the folder somewhere permanent (for example Documents). Chrome reads it from there every time, so do not delete it.
2. In Chrome, open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the unzipped folder (the one that directly contains `manifest.json`).
5. Click the puzzle-piece icon in the Chrome toolbar and **pin** Teams Org Chart.
6. Open Teams on the web (teams.microsoft.com or teams.cloud.microsoft) and sign in.
7. Click the extension icon. A small popup opens. **Workspace** opens the full side panel.

**Updating:** you will get a new zip. Unzip it, replace the contents of the same folder, then go to `chrome://extensions` and click the round **reload** arrow on the extension. Your companies and data stay.

**Developer mode is greyed out or missing?** Your company's Chrome is managed and the IT policy blocks it (the policies are `DeveloperToolsAvailability` and `ExtensionInstallBlocklist`). Do not look for a workaround. Use Route B or C, or ask IT.

## Route B: Chrome Web Store, public (search or a link, automatic updates)

What you get: colleagues press **Add to Chrome**, or **Add to Edge** once that listing is live. The browser keeps the extension up to date by itself. The listing is **public**: it can show up in store search, and anyone can install it. It is not limited to people who were sent a private link.

What Tony has to do (publishing is a decision for Tony and IT, not something this repo does by itself). The exact dashboard fields are in `PUBLISH.md`:

1. Open a Chrome Web Store developer account (a one-time registration fee applies). The same zip can also be submitted to Edge Add-ons.
2. Upload `dist/teams-org-chart-extension-v<version>.zip` (made with `npm run package`).
3. Fill in the listing from `STORE-LISTING.md` and set visibility to **Public**.
4. Give the public HTTPS address of `docs/privacy.html` (see `PUBLISH.md`) as the privacy policy. The store rejects the submission if that address does not load.
5. Submit for review.

Review takes days, sometimes longer. Reviewers look hard at the optional `debugger` permission, so expect questions (answers are prepared in `STORE-LISTING.md`). Every update goes through review again.

## Route C: IT force-install (Intune or Group Policy)

For a rollout to a whole team, IT can install it silently.

- **Preferred:** publish on the Web Store (Route B), then set the Chrome policy `ExtensionInstallForcelist` to `<extension id>;https://clients2.google.com/service/update2/crx`. Chrome installs and updates it on every managed machine. Intune and GPO both can set this policy.
- **Self-hosted (outline only):** IT signs a CRX, hosts it and an `update.xml` on an internal web server, and sets `ExtensionInstallForcelist` to `<extension id>;https://<internal host>/update.xml`. Also allow the host in `ExtensionInstallSources` if needed. This takes more upkeep, so use it only if the Web Store is not allowed.

## First run

1. Open Teams on the web and a person's profile card. Click the extension icon. The popup reads the card that is already on screen (a content script in that tab). It does not call Microsoft Graph.
2. Click **Workspace** and **create the company** (for example the client's name). A company is only a folder for the data, so two clients do not mix. It uses whatever Teams account Chrome is signed in to. To keep two clients' logins fully apart, use two Chrome profiles.
3. In the popup, or in **Seed** in the workspace, type the e-mail address of the person to start from (usually yourself). It must be an e-mail address, not a name. The popup fills it in when the card shows one.
4. Leave **Start from** on **This person** and the depth on **1** for the first run. It is quick and shows that everything works.
5. Click **Capture org chart** in the popup, or **Generate org chart** in the workspace. Watch the progress in the workspace. Stop is always there. Leave the Teams tab open.
6. When it looks right, run again with more depth.

**To map the whole company, start from the top.** Levels only count **downward** from the starting point. Someone with no direct reports (most people) finds nobody going down, and a manager above you is recorded but never explored. So type your own e-mail, set **Start from** to **The top of the organization** and **How many levels** to **No limit**. The crawl first climbs your manager chain in Teams, then maps everyone below the top person. This can take hours (the cap is 1000 people), and Stop keeps what was already saved. **Their manager**, **2 levels up** and **3 levels up** do the same for a smaller part of the company. If the climb cannot switch to your manager, the run stops with an error that names the step instead of returning a partial chart; allow the debugger permission and run again.

**The "debugger" question and the yellow bar.** Chrome may ask whether the extension can "debug" the Teams tab. This is optional. If you say **Yes**, Chrome shows a yellow bar ("Teams Org Chart started debugging this browser") during the run, and the clicks are more reliable. If you say **No**, it still works with plain clicks. The yellow bar goes away when the run ends. Do not close it by hand during a run.

**Export.** The popup's **Excel** and **Organigram** buttons download the workbook and the HTML organigram. In the workspace, **Export cheat sheet** is the same organigram and **Export Excel** is the same workbook. **Export CSV** and **Export JSON** are the older formats. A field that was not on the Teams card is left blank.

## Troubleshooting

- **Teams is not in English or Portuguese, or the crawl cannot find the Organization tab or the sections.** The crawl finds them by their on-screen words, which depend on the language of your Teams account. English, Portuguese, French and Spanish are built in; French and Spanish are not yet verified on a live tenant. You can fix the words yourself, per company:
  1. Run the crawl once and press **show the step by step**. When the tab or the sections are not found, a line starts with `labels tried:` and ends with `seen on screen:`. It lists the words the crawl looked for and the tab names and section names Teams actually shows. It never contains people's names.
  2. Open **Advanced: Teams language and labels** (under the start form), with the right company active.
  3. Type an override in the box and press **Save**. Only the lists you write are replaced, the others keep the built-in words. Type the words exactly as they appear in your Teams, as a JSON list: no special syntax, upper or lower case does not matter, and every entry needs at least 2 characters. Example, for a Teams that calls the tab "Équipe" and the reports section "Collaborateurs directs":

     ```
     {
       "labels": {
         "orgTab": ["Équipe"],
         "sectionDirectReports": ["Collaborateurs directs"]
       }
     }
     ```
  4. **Save** tells you at once if something is wrong (not JSON, not a list of strings, an entry that is too short or too long). **Show built-in labels** shows every list and its current words, so you know the key names (`orgTab`, `backButton`, `sectionManagers`, `sectionFocus`, `sectionDirectReports`, `sectionPeers`, `viewProfile`, `showMore`, `chatTabs`, `presence`, `detailLabels` and a few more). **Reset** removes your override. The next crawl picks the change up, no reload needed.
- **"The profile card did not open."** Teams was slow or the labels differ. Check you are on the Teams web app (not the desktop app), signed in, and that the seed e-mail is correct. Try again with depth 1.
- **"A crawl is already running" (the lock).** Only one run at a time. If you closed the panel mid-run, wait about 30 seconds: the lock expires by itself. Or open the panel and press **Stop**.
- **Nothing happens when I click the icon.** Open a Teams tab first, then click the icon.
- **Where is my data?** Inside Chrome only, in the extension's local storage, one area per company. **Delete company** erases that company's data. **Removing the extension erases everything.** Nothing is sent to any server. See `PRIVACY.md`.

## Rules for the data (please read)

This tool collects **colleagues' personal data**: names, e-mails, phone numbers, job titles and photos.

- Do not share exports (Excel, the organigram, CSV or JSON) outside the people who need them, and never post them in open chats or folders.
- Before you run it at scale ("No limit") or on a **client's tenant**, agree it with IT, Security and Privacy (GDPR and the client's terms). Conditional Access can flag automation.
- The extension does not call Microsoft Graph and does not need an Azure or Entra app. Everything it keeps is in the browser, from the Teams page you are signed into.
