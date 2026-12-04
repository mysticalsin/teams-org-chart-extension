# Teams Org Chart

Builds a company's org chart from Microsoft Teams and exports it to Excel,
**with no Azure app registration, no client secret and no token in the code**.

Each person who uses the tool signs in with **their own** Teams login, on Microsoft's
usual sign-in page. No credential is stored in the project.

---

## Part 1: How to use

This part is for people who just want to run the tool. You do not need to know how to
program.

### What you need on the machine

**Nothing.** You only need your company Teams login.

The start shortcut installs whatever is missing (Node.js and Google Chrome) by itself. If
your machine blocks the automatic install (common in a corporate environment), it stops
and shows the manual steps on screen, with the link.

Minimum is **Node.js 20**. If the machine has an older Node, the shortcut stops and says so
instead of failing later with a technical message.

### Step 1: Open the app

If you received a `.zip` file, **extract it first**: right-click → *Extract All* (Windows)
or double-click (Mac). Running from inside the zip does not work, and the shortcut warns
you if you try.

In the folder, **double-click**:

- **`start.bat`** on Windows
- **`start.command`** on Mac

If you already had the tool open, **you do not need to close it first**: the shortcut
closes the previous run by itself. It stops the Node process that is listening on port
4173, whatever that process is. The shortcut cannot tell whether that Node process is this
app or some other Node program of yours that happens to use port 4173, so it only checks
"is it a Node process on port 4173" and nothing stronger. If the port is held by a program
that is **not** Node, it does not touch it: it stops and tells you how to find out which
program it is.

A black window opens (that is normal, it is the terminal) and shows progress in four steps:

```
  [1/4] Looking for Node.js...
        OK - Node.js 20.20.1
  [2/4] Looking for Google Chrome...
        OK - Chrome found
  [3/4] Checking the dependencies...
        OK - already installed
  [4/4] Opening the app in the browser...
```

The first time takes a few minutes, because that is when it installs everything. A Windows
window **asking for permission** may appear: click **Yes**. After that, **the app opens by
itself in your browser**, at `http://localhost:4173`.

**The app is only reachable from the same computer, by design** (it handles colleagues'
data). The server binds `127.0.0.1` only, so it cannot be opened from another machine on
the network. It also answers `403` to any `Host` other than `localhost:<port>` or
`127.0.0.1:<port>` and to a foreign `Origin` (a website cannot talk to it), and `415` to a
`POST` that is not `application/json`.

How the missing pieces get installed:

- **Windows:** Node.js through `winget` (the `OpenJS.NodeJS.LTS` package, the current LTS)
  and Chrome through `winget`. If `winget` does not exist on the machine, the shortcut
  stops and shows the manual steps.
- **Mac:** if Homebrew is present, Node.js comes from `brew install node` (Homebrew's
  current release) and Chrome from `brew install --cask google-chrome`. Without Homebrew,
  Node.js is downloaded as the official installer of the current LTS release, found through
  nodejs.org's release index. Without Homebrew, Chrome is not installed for you: the
  shortcut shows the link and stops.

> On the Mac, if you see *"cannot be opened because it is from an unidentified
> developer"*: **right-click** the file → **Open** → **Open**. First time only.
>
> On recent versions of macOS that shortcut may no longer be offered, and the message
> reads *"“start.command” was blocked to protect your Mac"*. Then do one of these, also
> first time only:
>
> - Open **System Settings → Privacy & Security**, scroll down to the message about
>   `start.command`, click **Open Anyway**, and open `start.command` again.
> - Or open Terminal in the extracted folder and run `bash start.command`.
>
> Still on the Mac, if it needs to install Node.js without Homebrew, the system will
> **ask for your user password** in the terminal. Type it and press Enter. The password
> does not show on screen while you type, that is normal.

If you prefer the terminal, it is the same thing:

```bash
npm install       # first time only
npm start
```

`npm start` (and `npm run serve`, the same thing) takes two options of its own, after
`--`: `--port <n>` (default 4173; the shortcuts assume 4173) and `--no-open` (do not open
the browser by itself, useful on a machine without a screen).

### Step 1.5: Choose the company

Whoever serves more than one client collects the org chart of more than one company, with a
different account in each. The app treats this as **separate companies**: each has its own
login window and its own data folder.

The first time, the screen asks for a name: the client you are going to look at
("Company name", button **Add and enter**). Chrome then opens beside the app so you can sign
in to **that** client's Teams. After that the login is kept: switching company reopens
Chrome already logged in, without asking for a password again, and one client's session
never sees another's. The **Switch company** button in the top bar opens the list again.

Company names become folder names ("slugs"): only `a-z`, `0-9` and hyphens survive (see
`isValidSlug` in `src/companies.js`). A folder created by hand under `data/companies/` with
any other name is ignored by the app.

The list shows what exists **on this machine**: there is no catalog of companies in the
code, and no client name goes anywhere else. Each card says how many people were collected
and when; "not crawled yet" and "crawled, no people found" are different sentences on
purpose, because the second one is a problem to investigate.

Everything about a company lives in exactly two folders:

```
data/companies/<company>/     org chart, backups, CSV, HTML and log
.session/<company>/           the login to that client's Teams
```

That is why **deleting** a company on the screen (`delete`, on the card) takes care of
everything that exists of it on this machine, the login included. There is no trash: the
confirmation says what goes with it. The card also has `rename`.

> If you used the tool before companies existed, the first time it starts the loose
> `data/org.json` and `.session/` become the first company automatically, called
> "My company"; just rename it on the card. The original `data/org.json` **stays where
> it was**, untouched. The Chrome profile in `.session/` is moved, not copied (it is
> hundreds of megabytes; two copies would invite logging in on one and collecting from the
> other).

#### Upgrading from v0.2

v0.2 was in Portuguese. In v0.3 the ZIP folder is now called `teams-org-chart` (it used to
be `organograma-teams`). **Once**, move the `data/` and `.session/` folders from the old
folder into the new one, so you keep your companies and your saved logins.

On the first start the app migrates the v0.2 layout by itself (`migrateLayout` in
`src/companies.js`). It **only renames** and never deletes or overwrites: if the new name
already exists, nothing is moved and the new name wins.

| v0.2 name | v0.3 name |
| --- | --- |
| `data/empresas/` | `data/companies/` |
| `data/empresa-ativa.json` | `data/active-company.json` |
| `<company>/empresa.json` | `<company>/company.json` |
| `<company>/organograma.csv` | `<company>/org-chart.csv` |
| `<company>/organograma.html` | `<company>/org-chart.html` |
| `<company>/aplicacao.log` | `<company>/app.log` |
| `<company>/aplicacao-anterior.log` | `<company>/app-previous.log` |
| `<company>/diagnostico.txt` | `<company>/diagnostic-report.txt` |

The CSV the tool exports also changed (English column names): see "CSV format" in Part 2.
The importer still reads the v0.2 Portuguese headers.

#### A tenant that does not look like the other

The Teams screen changes by company and by language. The selectors calibrated in
`config/selectors.json` can fail for a client whose Teams is in another language (the
"Organização" tab becomes "Organisation" in British English, for example). In that case, a
`data/companies/<company>/selectors.json` with only the keys that change goes over the
general file, for that company only. The merge is shallow: a key you override replaces the
whole list of the general file, it is not added to it.

**Read this one plainly: the selectors are calibrated for Teams rendered in Portuguese.**
`src/browser.js` opens Chrome with the locale `pt-BR` **on purpose**, so Teams renders in
the language the selectors were confirmed in. Some selectors also accept English text
("Organization", "Back to previous profile", "Profile picture"), but **English selectors
have not been verified on a live tenant**. A colleague whose Teams shows English may need
a per-company `selectors.json` override and a run of `npm run discover` (see "Calibration"
in Part 2) to find the right values. That is a possibility to check, not something the
tool promises to handle.

### Step 2: Sign in to Teams

The app opens in a window of its own, on the left half of the screen, and a **Chrome**
window with Teams opens by itself on the right half.

**Sign in as usual**, with your user and your MFA. It is Microsoft's usual sign-in page:
the app does not see what you type, it only waits for you to finish.

That login is valid for the next crawls. You will not repeat it every time.

> Leave that Chrome window open while the crawl runs. It is the tool at work: you can
> watch the clicks happening on screen beside the progress log. When the crawl ends
> (finished, failed or stopped), the app closes that window by itself and takes the whole
> screen again; the next crawl puts the app back on the left half and opens Teams beside it,
> already signed in.

### Step 3: Generate the org chart

In the app, fill in:

- **Starting person's e-mail**: the **e-mail** of whoever you want at the center of the
  org chart (example: `first.last@company.com`)
- **How many levels**: how many steps to **go down** from that person. Start with **1**;
  the bigger, the longer it takes. **No limit** goes down while there are direct reports;
  it is the option for starting from the CEO and getting everyone below.
  The number **counts only downward**: the chain of managers above the person enters the
  org chart anyway, because Teams' own panel shows it, but those people do not get their
  team explored
- **Open each person's profile.**: leave it checked. It is what brings **e-mail, phone,
  department and photo**. Without it the crawl is faster, but poorer

Click **Generate org chart**. While it runs, one line shows **the state, the elapsed time,
how many people were read so far and who the crawl is on right now**, and a dot blinks beside
it while there is work in progress. The detailed step by step stays there, collapsed behind
*"show the step by step"*, for whoever wants to follow what the browser does.

The form leaves the screen during the crawl and once an org chart already exists, so the
result does not end up below the fold. It comes back through the **Collect again** button.

To interrupt, use the **Stop** button of the app itself, and **do not close the Chrome window
halfway**, or the browser profile stays locked and the next run complains. Each person is
saved the moment they are read, so stopping halfway **does not lose** what was already
collected.

> **About "No limit":** in a large area the crawl takes **hours**, because each person
> requires opening their profile in the Teams screen. There is a safety cap of **1000
> people**; if it is reached, the app says the org chart is incomplete; it never cuts
> silently. (With a level number the cap is 300 people.)

**Why it takes long.** The bottleneck is not the network, it is the interface: each person
requires opening the card, clicking the tabs, waiting for each one to confirm it opened,
and going back. At the end of the crawl the app says **where the time went**: opening
Chrome and Teams, reading profile tabs, switching profiles, resuming when Teams lost the
"back" button, opening collapsed lists or downloading photos (a line starting with
`Time:`). If it seems slow, that line is the answer.

Five things already avoid repeated work: a profile read in an earlier crawl **does not get
its tabs reopened** (use **Start from scratch** if you want everything again), tabs with no
contact data (Notas, Arquivos, Atividade) are not opened, the "people working with" list
is not expanded because it does not go into the org chart, the **trigger that opens the
profile card is learned** the first time and goes first in the queue after that, and when
Teams loses the "Voltar ao perfil anterior" button the crawl tries to **reopen the card
without reloading the page** before resorting to a reload.

> The last two came from measuring a real crawl, not from guesswork. The first configured
> selector had been tried **23 times without opening a single profile**, about 4.6s
> thrown away on each one. And Teams' page reload, the most expensive operation the tool
> does, had been paid **19 times** in the same crawl. At the end of each run, the app
> warns if some trigger never worked, so you can remove it from `profileCardTriggers` in
> `config/selectors.json` (or in the company's own `selectors.json`) for good.

### Step 3.5: Read who has a team and how many people

Next to each name, tags appear:

| Tag | What it means |
| --- | --- |
| `3 direct` | 3 people report **directly** to them |
| `12 below` | 12 people exist **below** them, adding up all levels |
| `?` | This person's profile was **not opened** in the crawl; they may have a team nobody saw |
| `namesake` | **Another person** with this same name exists. They are two people, not a repeated row |
| `ambiguous name` | The name belongs to more than one person and this one's e-mail was not read, so it is not possible to say which of them this is |

`12 below` only appears when the total is larger than the number of direct reports. Someone
with no tag at all had their profile opened and has **no** direct reports.

Each row of the tree also shows **e-mail, phone and office**, under the job title, so you do
not have to open the graph and click the person just to see a contact. The filter searches
those fields: you can type a phone number and find whose it is.

In the **graph**, the number after the name (`Name +12`) is that same total. And the
**profiles not opened** statistic, at the top, says how many people got into the org chart
only because they appeared in a list: while it is not zero, whole teams may be missing.

The org chart has five views, picked in the bar above it: **Graph**, **Tree**,
**Indicators**, **Treemap** and **Matrix** (department by level).

### Focus: how much of the org chart shows

Searching for a person used to bring **their boss's boss's boss** along. It was not a bug:
Teams' panel hands over the whole chain of managers, from the top down to the person, and
that comes for free. But whoever asked for Helena's org chart did not ask for the board
above her.

The **Center** bar controls how much shows, without throwing data away:

| Scope | Who shows |
| --- | --- |
| **just their direct connections** | the person, the direct manager and the direct reports |
| **them and their team** | the person, the direct manager and everything hanging below (default) |
| **everything collected** | the whole org chart, including the chain up to the top |

The center starts as **the person you searched for**. To change it, click someone in the
graph and use *"see the org chart from here"*.

The direct manager **always shows**, in any scope: without them the person would look like
they report to nobody, which is a different claim from "I did not show who".

> **The numbers do not shrink with it.** Someone with a team outside the cut shows
> `+10 out of view`, and `12 below` keeps counting the whole org chart. Hiding the number
> along with the people would make the area look smaller than it is, and that number is
> exactly what you use to decide.
>
> **Export CSV** still brings **everything collected**, not just what is on screen. The
> cut is for reading; the file is the data.

### Who reports to whom

Click a person in the graph and the link to their manager is spelled out: **reports to**.
The arrow always points from the manager to the direct report, and the side panel opens
with **reports to Name** (clickable, to climb the chain) and **leads N people**, with the
list.

When a person leads many people, the `leads` label leaves the lines: it would be ten times
the same word around the same point. The arrow and the panel list keep saying it.

> **You see people you did not search for.** That is on purpose: Teams' panel lists the
> managers above the person, from the top down, and the crawl records that whole chain. If
> you searched for Helena, her manager shows up even though nobody searched for them;
> only **their team was not explored**, and they enter with just a name and job
> title. That is why they usually come tagged with `?`.

### Who gets into the org chart, and who does not

Who gets in is whoever has a **reporting link**: the starting person, the chain of managers
above them and the direct reports below.

The *"people working with X"* list does **not** get in. It exists on the Teams card, but it
is built from conversation proximity, not from hierarchy: someone listed there may belong
to another division. Those people used to come in with no manager, become roots of the org
chart (in a real crawl: **56 roots among 115 people**) and show up in the CSV as if they
were part of the structure. Besides dirtying the result, opening each one's profile cost a
whole cycle of clicks per person that was then discarded.

> If you have a `data/companies/<company>/org.json` from before that change, it still
> contains those records. Check **Start from scratch** on the next crawl to begin clean.

### Same name, different people

Two people with the same name on screen would be **one** in the org chart, and one's team
would end up hanging from the other. Since Teams' direct reports list only shows the name,
the crawl opens the profile whenever a known name shows up again under another manager or
twice in the same list, and uses the **e-mail** to decide whether it is the same person.

When it is not, the two stay separate in the org chart and are tagged `namesake`. In the
graph the label gains the start of the e-mail (`Braga, Helena (h.braga)`), and in the CSV
the `duplicate_name` column keeps a "remove duplicates" cleanup in Excel from deleting a
real person.

> **What this does not solve.** If someone's profile is never opened, there is no e-mail
> and no way to know which of the two it is, so those stay tagged `ambiguous name`. And each
> name is only rechecked up to three times per crawl (and 40 rechecks in total); past that,
> the interface warns how many were left unchecked. The promise here is not to resolve every
> namesake, it is to **never merge two people silently**.

### Whose e-mail this is

The crawl only records someone's e-mail, phone and area when it **confirms that the open
card is that person's**. There are two checks: the name at the top of the card has to match
the name in the list, and the part before the `@` has to be consistent with the name.

It exists because the opposite happened: when the click failed, the previous person's card
stayed on screen and was read as if it were the next one's. In a real crawl, the e-mail of
whoever was running the tool ended up in the manager columns of dozens of CSV rows.

The price is going without the e-mail of someone who uses an address that does not resemble
their own name. When that happens, **the screen says so** (the step line reads "the e-mail
on screen does not look like <name>'s; left it blank"). An empty field with a reason is
better than a field filled with another person's data.

### Step 4: Export to Excel

Click **Export CSV**. The file downloads straight through the browser and **opens in Excel
without asking anything** (`;` separator with a BOM, which is what Excel configured for
Portuguese expects, and the importer reads it back).

A phone that starts with `+55` leaves the spreadsheet protected, because Excel tries to
calculate every cell that starts with `+`, `=`, `-` or `@`, and the column used to arrive
broken. Whoever reimports with `npm run import:csv` does not need to do anything: the
protection is removed on reading.

> The button **never changes the page**. It fetches the file in the background and, if that
> fails, writes the reason in place of its own text: "App stopped", for example, when the
> black window was closed. It used to fail silently, or take you to a browser error screen
> with the app lost.

### If you want to see the tool working without touching Teams

There is a sample spreadsheet with fictional people:

```bash
npm run import:csv -- --file examples/sample-people.csv
npm start
```

It is for demonstrating the interface and the graph in a meeting without depending on the
network, the login or the security policy. The sample is the only spreadsheet the bundle
lets travel.

### Passing the tool on to someone else

**Do not zip the project folder by hand.** It contains `data/` (the collected org chart,
with the name, e-mail and phone of real colleagues) and `.session/`, which holds the
cookies of your Teams login: whoever received that ZIP would have your account in hand. It
is one right-click away, and nobody's memory can be trusted.

Use:

```bash
npm run bundle
```

It produces `dist/teams-org-chart-v<version>.zip` from an **inclusion** list (a new file
only goes in if someone says it does, so the possible mistake is something missing, not
something leaking), and it also runs every path through a second check that refuses the
whole bundle if anything looks like personal data (a longer list of personal-data file names is blocked now), and refuses it if any included path is a symbolic link. What comes out is code and the
fictional sample, and nothing else. (It does include `README.md`, `READ-ME-FIRST.txt`, the
two start shortcuts, `src/`, `config/`, `examples/` and the tests in `test/`.)

There is no git repository for this tool today: it is shared as that ZIP. The folder
behaves the same if it is ever put in a git repository: `.gitignore` keeps `data/` and
`.session/` out (and `*.csv` / `*.xlsx` too, except the sample in `examples/`).

Whoever receives it extracts and clicks `start.command` (Mac) or `start.bat` (Windows).
The `READ-ME-FIRST.txt` inside the bundle explains the rest in one page, including the
Gatekeeper (Mac) and SmartScreen (Windows) warnings, which appear on everything that comes
over the internet.

The folder inside the ZIP is always called `teams-org-chart`, with no version number:
whoever already uses the tool extracts **over** the old folder and keeps the collected
companies and logins, because the bundle brings no `data/` or `.session/` to overwrite
them. The version shows in the black window, in the interface footer and in the log header:
it is what lets you compare "it happens here" with "it does not happen here".

#### Cleaning up: `npm run clean`

To switch the Teams user of a company, to hand the folder over, or to clean your own
folder:

```bash
npm run clean
```

Options must come **after `--`**. `npm run clean --session` (no `--`) is refused with a
message, because npm would keep the flag for itself and the script would never see it.

By default it acts on **the active company only** (the one chosen in the app; if none was
explicitly chosen, it refuses to guess and lists the companies). It shows what it will
delete, with sizes, and only acts after you type the word `delete`.

With npm, options go **after `--`**:

| Command | What it does |
| --- | --- |
| `npm run clean` | The active company: data **and** login. Both kinds together remove the company, exactly as the **delete** on the card does |
| `npm run clean -- --company <slug>` | That company instead of the active one. Only a slug that exists on disk is accepted |
| `npm run clean -- --all` | **Every** company: the whole `data/` and `.session/`. The next run starts as a fresh installation |
| `npm run clean -- --session` | Only the login (you log in again, with MFA, next time) |
| `npm run clean -- --data` | Only the collected data. The company stays in the list: `company.json`, `selectors.json` and `logo.png` are kept |
| `npm run clean -- --yes` | Without asking for the confirmation word |

`--session` and `--data` combine with `--company <slug>` and with `--all`. The command line
is read strictly (`parseCleanArgs` in `src/reset.js`), because every leniency would be a
wider delete: an option the command does not know is **refused, not ignored** (the v0.2
spellings `--sessao`, `--dados` and `--sim` fail with an error instead of silently turning
"only the login" into "the login and the data"); loose words are refused; the on/off
options (`--session`, `--data`, `--all`, `--yes`) are only accepted bare or as `=true`
(`--yes=no` is an error); an option given twice is refused. `--all` cannot be combined with
`--company`.

The preview lists the real absolute paths with their sizes. Nothing is deleted if a target
is a symbolic link, resolves outside `data/` or `.session/`, or is part of the project
itself. A login is also **not deleted while Chrome holds that profile**: close the app (and
Chrome) first. After the confirmation, the result is reported path by path (deleted, or
failed with the reason); if something failed, run the same command again after closing the
app and Chrome.

The data and session locations can be moved with `CRAWLER_DATA_DIR` and
`CRAWLER_SESSION_DIR`, but unsafe values are not tolerated (`src/paths.js`): an empty value
means the default, a relative path is refused, and the app **refuses to start** if a root is
the disk root, your home folder, the project folder (or contains it) or if the two roots
overlap.

| | What it is | After deleting |
| --- | --- | --- |
| `.session/<company>/` | Your Teams login in that company (cookies) | You will have to log in again there |
| `data/companies/<company>/` | Org chart, backups, CSV, HTML and log of that company | That company's crawl starts from zero |

### When something goes wrong

First, run the environment check:

```bash
npm run check
```

It checks Node, dependencies and Chrome, and for each pending item it says the exact
sentence that solves it.

| Symptom | What to do |
| --- | --- |
| "address already in use" | It should not show up any more: the shortcut closes the previous run by itself. If it does, it is another program on port 4173, and the shortcut says how to find out which |
| "the profile is already in use by another process" | A run is already open. The shortcut handles it; if it persists, close the project windows and try again |
| The Chrome window asks for a login every time | `.session/` was deleted, or the company expires the session. Just sign in again |
| The crawl does not find the org chart | The Teams interface changed, or the tenant is in another language than the selectors. See **Calibration**, in part 2 |
| The drawing is empty, even with "Done: N people" | It should not happen any more. If it does, the screen now writes the reason in place of the drawing, and **Export CSV** keeps working, because the data is already saved |
| "Nobody shows at the top" | The reading closed a management loop (A manages whoever manages A). The org chart is drawn anyway, starting from the largest team |
| "N person(s) in the list could not be opened" | Teams removed the button from the screen before the click. The tool already tries to scroll to the person and reopen the collapsed list; a second run usually picks up what is left |
| The Teams app opens instead of the site | It should not: see `personDeepLink` in part 2 |

Every navigation failure **saves a snapshot of the screen's visible elements** (a `.json`
file with their tags, `data-tid`, roles, labels and short texts, plus suggested selectors)
in `data/companies/<company>/diagnostics/`. It is not a screenshot. Texts and labels are
redacted (`«text»`, `«name»`) and the structure is kept, so the file is meant to be safe to
look at, but it still lives under `data/`: send the diagnostic report below, not this folder.

### When you need to ask for help

Everything the app does is recorded in **`data/companies/<company>/app.log`**, with a time
on every line. It survives closing the black window and the browser; it is what answers
"it worked yesterday and not today". (The previous log is kept as `app-previous.log` in the
same folder.)

That file **cannot be sent as it is**: it says whose profile was opened, so it is personal
data just like an HR spreadsheet. To send something, generate the safe version:

```bash
npm run diagnostics
```

It writes `data/companies/<company>/diagnostic-report.txt` (for the active company; use
`--out <file>` to put it elsewhere) with names and e-mails swapped for pseudonyms
(`«person 12»`; addresses become `«address N»` with the domain kept). The swap is not a
guess: the names come from the org chart already collected, so it is exact. The same
pseudonym is always the same person, and that is what lets you follow the sequence:
*"«person 12» shows up, disappears and comes back three times"* is exactly the pattern that
solves a problem like this.

What stays readable: times, Teams interface selectors, error messages, the Node version
and the operating system. **This is the file you ask your colleagues for.**

---

## Part 2: How it works (technical)

### Why it needs no API, token or key

The org chart that shows in Teams (the **Organização** tab of the profile card) is built by
the web client itself. There is no path to that data that does not go through an
authenticated session; the question is *whose* credential it is.

1. Playwright opens the **Chrome already installed on the machine**, with its own profile
   in `.session/<company>/`.
2. **The person** signs in to `teams.microsoft.com` by hand, with their own user and MFA. No
   credential goes through the code.
3. The script navigates the **interface**, like a human: it opens the person's chat, enters
   the profile card, clicks the Organização tab.
4. It **reads the org chart from the rendered HTML** and goes down through the direct
   reports by clicking "Exibir perfil de X", coming back with "Voltar ao perfil anterior".

**The crawler never builds an authenticated request.** It does not read, store or send a
token or a cookie; the cookies stay in the Chrome profile and only Chrome uses them. There
is nothing to rotate, nothing to leak into a repository and nothing that needs tenant admin
approval.

What `src/capture.js` does, precisely: while the starting person is being resolved (and in
`npm run discover`), it **parses in memory every JSON response the page receives**, with no
URL filter (`patterns` is empty, so every JSON response up to 4 MiB is read), to extract
people from them (`src/extract.js`). During a crawl those bodies are never stored on disk or
sent anywhere; only the people extracted from them are used. `npm run discover` keeps no
bodies either: it writes `responses.json` into `data/companies/<company>/discovery/` with,
for each response, only the URL without its query string, the status and the **shape** of
the body (keys, never values), through `src/shape.js`.

> **Why read the HTML and not the JSON.** The first version relied on intercepting Teams'
> network responses. We measured: 123 responses captured, **zero** recognizable hierarchy
> relations. The hierarchy does not travel as interpretable JSON; it only exists drawn on
> the screen. Fortunately, with good semantic markup:
> `<section aria-label="Relatórios diretos">`, and each person with a clean name in
> `<span role="img" aria-label="Last, First">`. (The network responses are still parsed
> while resolving the starting person, as described above; the hierarchy itself comes from
> the HTML.)

### Before running at scale in the company

Automating the web client is different from using the official API:

- Conditional Access policies can block an automated browser.
- The collected data is **personal data about colleagues**: align with IT, Security and
  Privacy before running at scale. That is why `data/` never goes into git.
- For production, the supported path is **Microsoft Graph** (`User.Read.All`): stable,
  auditable, and about 50× faster (~100 ms per person against ~5 s). This POC serves to
  prove value and justify that request.

### Commands

| Command | What it does |
| --- | --- |
| `npm start` | Starts the interface at http://localhost:4173 and opens the browser (`-- --port <n>`, `-- --no-open`) |
| `npm run serve` | The same as `npm start` |
| `npm run check` | Checks Node, dependencies and Chrome |
| `npm run bundle` | Builds the ZIP to hand to the team, with nobody's data in it |
| `npm run diagnostics` | Writes `data/companies/<company>/diagnostic-report.txt`, the log without people's names, to ask for help (`-- --out <file>`) |
| `npm run clean` | Deletes session and/or collected data: the active company by default; `--company <slug>`, `--all`, `--session`, `--data`, `--yes` (after `--`) |
| `npm run login` | Opens Teams in Chrome only to sign in to the active company (the next step suggested is `npm run discover`) |
| `npm run discover` | Calibrates the selectors for your tenant (observer mode; `-- --tab <name>`, `-- --seconds <n>`) |
| `npm run crawl -- --seed person@company.com` | Crawls from the command line |
| `npm run render` | Writes a self-contained HTML to attach to an e-mail (`-- --out <file>`) |
| `npm run export:csv` | Exports the CSV from the terminal (`-- --out <file>`) |
| `npm run import:csv -- --file people.csv` | Offline path, from a spreadsheet |
| `npm test` | 232 tests, all offline |

Outputs in `data/companies/<company>/`: `org.json`, `org-chart.html`, `org-chart.csv`,
`app.log`, `app-previous.log`, `diagnostic-report.txt`, `company.json`, `logo.png`,
`selectors.json` (only if you create it), `backups/`, `diagnostics/` and `discovery/`. To
run a command against another company without switching the one on screen:
`CRAWLER_COMPANY=<slug> npm run export:csv`. Two more environment variables move the roots:
`CRAWLER_DATA_DIR` (instead of `data/`) and `CRAWLER_SESSION_DIR` (instead of `.session/`),
which is what the tests use so they never touch real data; `PORT` sets the server's port.

Crawl options: `--seed <email>` (required the first time), `--depth <n>` (default 2, at most
12) or `--depth all` (no level limit; `unlimited` and the v0.2 `tudo` are accepted too),
`--max <n>` (default 300, or 1000 with `--depth all`), `--headless`, `--full false` (do not
open each profile). The interface-only options `--port` and `--no-open` belong to `npm
start`, not to `crawl`.

The crawl **saves the active company's `org.json` on each person**
(`data/companies/<company>/org.json`): if it dies, hangs or you press **Stop**, what was
already read is still there. Running again **walks the path again**: there is no "skip who
was already visited" between runs, the `visited` set starts empty on each crawl. Nothing is
lost in that (records are merged, not overwritten), and a profile already read (with
e-mail, and not a known namesake) does not get its tabs reopened, but the walk itself costs
time again. To complete a specific branch, start the crawl **from a person in that branch**
instead of repeating everything from the top.

Two stops before the end are **always reported on screen**, never silent:

- **people cap reached**: the org chart is incomplete;
- **unexplored branches**: Teams lost the "Voltar ao perfil anterior" button and the way
  back failed too. It happens more in deep crawls; starting again from a person in that
  branch fixes it.

**When Teams loses "back".** The descent relies on Teams' own "Voltar ao perfil anterior",
and in deep crawls Teams loses it. The crawl keeps its own path from the starting person,
so it does not give up on the branch: it reopens, by the chat deep link, the closest person
on that path whose e-mail it already read, and clicks back down to where it was (at most
three attempts, the starting person last). Earlier versions only reopened the starting person
and every level below it dropped what it still had to visit, which is how a crawl from the
top could end with a few dozen people. The end of the crawl says how many times it found
its way back; only when that fails too is the branch counted as unexplored.

### Why e-mail, and only e-mail

The crawl enters through the chat deep link, which requires the full e-mail. **Only the
starting person needs it**: from there on, the descent is by clicking in the interface
itself.

The limitation to know about is that **the org chart HTML has no e-mail, only names**. So
a person's key starts as the normalized name. That alone would make two namesakes one
record; since the `Same name, different people` work, that no longer happens silently:
`src/identity.js` keeps a registry of ambiguous names (`homonimos` in `org.json`, a key
that stayed in Portuguese because existing collections already persist it). When an opened
profile brings an e-mail different from the one the node with that name already had, the
name becomes ambiguous, whoever arrived first keeps the name key, and the new person gets a
key of their own (`name#email`), so the keys do not depend on the order people are found.
Both people are marked as namesakes of each other (the `namesake` tag), and a name whose
profile e-mail was never read is marked `identidadeIncerta` (the `ambiguous name` tag).

What is still a limitation: it takes an opened profile to know the e-mail, and each name is
rechecked at most 3 times per crawl (40 in total). Beyond that, the crawl reports the
repeated names it left unchecked, and one team may have ended up under the other. For a POC
this is acceptable; for production it is one more argument for Graph.

### Calibration: the step you cannot skip

The Teams interface changes by tenant, language and version. The values in
`config/selectors.json` were confirmed against a real corporate tenant with Teams in
Portuguese, but yours may differ; see "A tenant that does not look like the other" in
part 1.

`npm run discover` runs in **observer mode**: it opens Teams (Chrome with the `pt-BR`
locale) and looks at the screen every 3 seconds, for 240 seconds by default (`--seconds`),
while **you** navigate by hand. You do not have to press anything at the right moment. When
the org chart tab appears (it looks for "Organization" by default; `--tab` changes that), it
clicks it itself and photographs the structure.

Texts and `aria-label`s in the structure files come out redacted (`«text»`, `«name»`): the
report carries the structure (tags, `data-tid`, `role`), never the name of whoever was on
screen. `responses.json` in the same folder holds only each response's URL (no query
string), status and the shape of its body, as described above. The folder still lives under
`data/`, so treat it as private.

Traps already mapped, as a sample of the kind of thing that shows up:

| Finding | Why it mattered |
| --- | --- |
| `personDeepLink` needs the `/_#/l/chat/...` form | The usual form lands on `/dl/launcher/`, which tries to open the **desktop app** |
| The tab is called `Organização`, not `Organization` | The interface is mixed: parts in Portuguese, parts in English |
| The profile card is a **native** `<dialog>` | `[role="dialog"]` does not match it |
| `chat-title` opens the **conversation** details | It reported success on the wrong screen, hence the mandatory check of every opening |
| Screen-reader text pollutes the fields | 115 of 116 job titles came with junk until we filtered by real visibility (`getBoundingClientRect`, `opacity`, `clip`) |

### Structure

| File | Role |
| --- | --- |
| `src/server.js` | Local server and the web interface's API |
| `src/view.js` | The interface shell: markup, and the glue that embeds `public/app.css` and `public/app.js`, in both modes |
| `src/public/app.js` | The interface's client code: tree, graph, indicators, treemap, matrix, CSV export, company list |
| `src/public/app.css` | The interface's styles |
| `src/scrape.js` | Reads the org chart from the HTML and converts it into people and links |
| `src/crawlDom.js` | Walks the hierarchy by clicking "Exibir perfil" |
| `src/crawler-core.js` | Resolution of the starting person (the seed), scope and progress formatting |
| `src/identity.js` | Who is who: keys, namesake registry, reassigning direct reports |
| `src/browser.js` | Starts Chrome with the persistent profile (locale `pt-BR`) |
| `src/capture.js` | Listens to the JSON responses Teams fetches, in memory |
| `src/extract.js` | Recognizes people and links in arbitrary JSON |
| `src/navigate.js` | Takes the screen to someone's Organização tab |
| `src/login.js` | `npm run login`: opens Teams so you can sign in |
| `src/discover.js` | `npm run discover`: observer-mode calibration |
| `src/diagnose.js` | Snapshots the screen's visible elements and suggests selectors when something fails |
| `src/diagnostic-report.js` | `npm run diagnostics`: the log with names swapped for pseudonyms |
| `src/log.js` | The per-company `app.log` and `app-previous.log` |
| `src/store.js` | Reads and writes the active company's `org.json`, with dated backups |
| `src/companies.js` | The companies on this machine: folders, active company, per-company selectors, migrations |
| `src/paths.js` | Where things live on disk (without depending on Playwright) |
| `src/logo.js` | Captures the client's mark from the sign-in screen |
| `src/shape.js` | What may be written about a network response: URL without query string, status and the body's keys (no values) |
| `src/setup.js` | Environment check (`npm run check`) |
| `src/bundle.js` | Builds the distribution ZIP (`npm run bundle`) |
| `src/zip.js` | Writes the ZIP in plain Node, preserving the execute permission |
| `src/version.js` | The running version, read from `package.json` |
| `src/reset.js` | Cleaning of session and data (`npm run clean`) |
| `src/prompt.js` | Terminal helpers: the `--option` parser and the "press Enter" prompt |
| `src/crawl.js` | Crawl CLI |
| `src/render.js` | Writes the self-contained HTML |
| `src/csv.js` | CSV export (and the terminal command) |
| `src/importCsv.js` | Offline path from a spreadsheet |
| `config/selectors.json` | Everything that depends on the Teams UI |
| `start.command` / `start.bat` | The double-click shortcuts (Mac / Windows) |
| `READ-ME-FIRST.txt` | One-page instructions that travel in the ZIP |
| `examples/sample-people.csv` | Fictional sample for the offline path |
| `test/*.test.js` | The offline tests |

The interface and the offline HTML come from the **same** `src/view.js`: the tree and the
graph are built on the client in both cases, so there is a single implementation. What
changes is where the data comes from (embedded in the file or fetched from `/api/org`) and
whether the crawl panel is present.

The graph is a hand-written force-directed layout on a canvas, with no external library;
that is what lets the exported HTML be self-contained and open without internet. Photos are
downloaded **inside the authenticated page** and reduced to 64×64 JPEG (~2 KB each) before
they enter the JSON.

### Tests

`npm test` runs 232 tests with `node:test`, **all offline**: none touches the network,
Teams or a browser. The fixtures use fictional people (the same cast as
`examples/sample-people.csv`): a real colleague's name does not go into a test, because a
fixture is as much personal data as a spreadsheet.

### CSV format

Columns: `name`, `email`, `key`, `job_title`, `phone`, `phone_type`, `department`,
`office`, `manager_name`, `manager_email`, `manager_key`, `direct_reports`, `total_below`,
`levels_to_top`, `top_leader`, `manager_span`, `profile_opened`, `duplicate_name`,
`crawl_level`, `collected_at`, `error`, `extra_fields`.

The yes/no columns (`profile_opened`, `duplicate_name`) hold `yes` or `no`. The v0.2 file
used Portuguese column names (`nome`, `chave`, `cargo`, `gestor_nome`, `liderados_diretos`,
`abaixo_no_total`, `nome_repetido`, ...) and `sim`/`nao`; the exporter now writes only the
English ones, and **the importer (`npm run import:csv`) still reads the v0.2 Portuguese
headers** it matches (`nome`, `email`, `cargo`, `departamento`, `gestor`/`gestor_email`),
besides English ones such as `Name`, `Email`, `Title`, `Department` and `Manager`.

**Each column has a single kind of data.** There used to be a `manager` column that carried
the e-mail when one existed and the internal identifier when it did not, and the internal
identifier is the name in lowercase. In the spreadsheet that showed up as an e-mail column
that sometimes repeated the name, and a pivot table on top of it counted both things
together. Now there are three: `manager_name`, `manager_email` (empty when unknown) and
`manager_key`.

`key` and `manager_key` are the person's identifier inside the org chart. It is the only
field that is **unique and always filled in**: a name repeats between namesakes and the
e-mail only exists where the profile was opened. It is what links someone's row to their
manager's row (a `VLOOKUP` of `manager_key` in `key`).

`total_below` is the sum of **all** levels below the person, not just the direct ones; it
is for sorting by area size in Excel. `profile_opened` says whether the crawl opened that
person's profile: where it is `no`, a `0` in `direct_reports` means "we did not look", not
"has no team". `duplicate_name` marks the rows that have a namesake in the org chart: they
are different people and must not be merged.

Values that start with `+`, `=`, `-` or `@` come out with an apostrophe in front. That is
what keeps Excel from treating `+55 11 99999-0000` as a formula; the apostrophe does not
show in the cell and `npm run import:csv` removes it when reading.

### Analyzing in the spreadsheet

Four columns exist so you can answer structure questions straight in a pivot table, with no
need for a dashboard:

| Column | Question it answers |
| --- | --- |
| `direct_reports` | Who has a team that is too large (above ~12) or too small (1) |
| `total_below` | The real size of someone's area, adding up all levels |
| `levels_to_top` | How many steps separate the person from the top of their chain |
| `top_leader` | Under which first-level leadership the person sits |

Grouping by `top_leader` shows **how the organization divides** and which slice sits under
each leader. Crossing with `levels_to_top` lets you compare depth between areas: two areas
of the same size, one with 3 levels and one with 6, is the kind of thing that only shows up
this way. And `manager_span` finds who hangs from a manager whose team is too large to
follow anyone closely.

> **`levels_to_top` is not `crawl_level`.** The first climbs the chain of managers up to
> someone with no known manager: it is structure. The second is the distance to the person
> where the crawl started, and changes with the chosen seed. The column used to be called
> just `nivel`, which invited confusing the two.
>
> **Before drawing conclusions, look at `profile_opened`.** Where it is `no`, that person
> got in only because they appeared in a list: `direct_reports` is `0` because nobody
> looked, not because they have no team. In a crawl with few profiles opened, the averages
> come out wrong, downward.

### If you check "Start from scratch"

Before emptying, the previous org chart is copied to `data/companies/<company>/backups/`,
with date and time in the name (`org-*.json`). It was one click, but on the other side of it
there may be hours of crawling. To go back: rename the copy to `org.json` in the company
folder and restart the app.

Copies **do not overwrite each other**. The 10 most recent are kept, and the one with the
most people is never discarded by the rotation either. This answers a real loss: the backup
used to be a single file, and two clicks in a row on "start from scratch" wrote an empty
graph over the only good copy.

CSV separator `;` with a BOM. The importer accepts `;` and `,`, so the exported file comes
back into the project with no conversion; the round trip preserves people and links.
