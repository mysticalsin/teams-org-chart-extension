/**
 * Reads the org chart straight from the rendered HTML.
 *
 * The Teams hierarchy does not travel as JSON we can interpret (123 responses
 * captured, zero relations). It only exists drawn on screen. Luckily, it is
 * drawn with good semantic markup:
 *
 *   <section aria-label="Gerentes">           manager chain
 *   <section aria-label="Pessoa em foco">     whose org chart this is
 *   <section aria-label="Relatorios diretos"> direct reports
 *   <section aria-label="Trabalha com">       peers
 *
 * And each person carries a clean name in <span role="img" aria-label="Nome">,
 * which avoids having to guess where the name ends and the job title begins.
 *
 * The functions exported here run INSIDE the page (page.evaluate), so they
 * must be self-contained: no imports, no outer closure.
 */

import { labelRx, resolveLabels } from './labels.js';

/**
 * Collects the four sections of the org chart panel.
 *
 * `arg` is the label lists (see config/selectors.json `labels`): `{ key: [regex
 * source, ...] }`, or `{ labels: {...} }`. It travels to the page as JSON, and the
 * RegExps are built in here because this function is serialized by chrome.scripting
 * and cannot close over anything. A missing key falls back to the Portuguese/English
 * patterns the crawler always used.
 */
export const readOrgPanel = (arg) => {
  const L = (arg && arg.labels) || arg || {};
  // shape: plain substring | whole (^...$) | start (^...\b). `dflt` is the complete default source.
  const rx = (key, dflt, shape) => {
    const list = Array.isArray(L[key]) ? L[key].filter((s) => typeof s === 'string' && s) : [];
    if (!list.length) return new RegExp(dflt, 'i');
    const body = list.map((s) => '(?:' + s + ')').join('|');
    const full = shape === 'whole' ? '^(?:' + body + ')$' : shape === 'start' ? '^(?:' + body + ')\\b' : body;
    return new RegExp(full, 'i');
  };
  const norm = (text) => (text || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };

  // Labels vary with the tenant's language; we match on a fragment.
  const SECTIONS = [
    ['managers', rx('sectionManagers', 'gerente|manager|chefe')],
    ['focus', rx('sectionFocus', 'foco|focus')],
    ['directReports', rx('sectionDirectReports', 'relat[oó]rios diretos|direct report|subordinad')],
    ['peers', rx('sectionPeers', 'trabalha com|works with|colega')],
  ];
  const COUNTER = rx('counter', '^(item\\s+)?\\d+\\s+(de|of)\\s+\\d+$');
  const PRESENCE = rx(
    'presence',
    '^(dispon[ií]vel|ausente|ocupado|available|away|busy|offline|no escrit[oó]rio)$',
    'whole',
  );
  const ACTION = rx(
    'actionWords',
    '^(selecione|select|exibir|iniciar|abrir|ver|mostrar|navegar|enviar|chamar|adicionar)\\b',
    'start',
  );
  const VIEW_PROFILE = rx('viewProfile', 'exibir perfil|view profile');
  const SHOW_MORE = rx('showMore', 'mostrar mais|exibir mais|show more');

  /**
   * Teams scatters screen-reader-only text across the DOM ("Selecione Fulano
   * para..."), invisible on screen but present as a text node. Taking that as a
   * job title filled the graph with garbage, so we only accept text that is
   * actually visible.
   */
  const isTextVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) return false;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    if (parseFloat(style.opacity) < 0.05) return false;
    // The classic sr-only pattern: clip the element until nothing is left.
    if (/rect\(0(px)?,\s*0(px)?,\s*0(px)?,\s*0(px)?\)/.test(style.clip)) return false;
    return true;
  };

  const leafTexts = (root) => {
    const out = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = norm(node.textContent);
      if (text && isTextVisible(node.parentElement)) out.push(text);
    }
    return out;
  };

  // Interface junk that shows up in the middle of the text and is nobody's job
  // title: "Item 17 de 25", counters, avatar initials, presence status.
  const isJunk = (text) =>
    !text ||
    text.length < 3 ||
    text.length > 120 ||
    COUNTER.test(text) ||
    /^\d+$/.test(text) ||
    PRESENCE.test(text) ||
    // Action phrases: they are interface instructions, never anybody's job title.
    ACTION.test(text);

  /**
   * One person = a name from the aria-label + the first useful text different
   * from it. It also returns the button itself, which the caller uses to tell
   * whether two entries with the same name are the same person nested twice or
   * two real namesakes.
   */
  const readPerson = (root) => {
    const marker = root.querySelector('[role="img"][aria-label]');
    const name = norm(marker?.getAttribute('aria-label'));
    if (!name || name.length > 120) return undefined;

    const texts = leafTexts(root);
    const jobTitle = texts.find((t) => t !== name && !isJunk(t));

    // The button that leads to this person's profile: it is how we walk the
    // graph. Direct reports and peers have an explicit "Exibir perfil de X";
    // managers do not, and for them the list item itself is the button.
    const explicit = Array.from(root.querySelectorAll('button[aria-label]')).find((b) =>
      VIEW_PROFILE.test(b.getAttribute('aria-label')),
    );
    const itemItself = root.matches('button[aria-label]')
      ? root
      : root.querySelector('button[aria-label]');
    const open = explicit ?? itemItself;

    // The photo: we keep the URL now and download it later, from inside the
    // authenticated page itself -- same principle as the rest of the project.
    const img = root.querySelector('img[src]');
    const photo = img && img.src && img.src.indexOf('data:') !== 0 ? img.src : undefined;

    // The raw label (spaces not normalized) and the index among the elements
    // with exactly that label: they are what allows clicking the SECOND
    // namesake in a list. By name the two are indistinguishable, and clicking
    // "the first match" would always open the same person.
    const rawLabel = open ? open.getAttribute('aria-label') : undefined;
    // Counted among VISIBLE elements, as findButton clicks: a hidden copy of
    // the list from a previous view would shift the index onto nobody.
    const sameLabel = rawLabel
      ? Array.from(document.querySelectorAll('[aria-label]')).filter(
          (el) => el.getAttribute('aria-label') === rawLabel && isVisible(el),
        )
      : [];

    // How the ROW of this person is found again later (tagReport): by WHO they are, the label of
    // their avatar, plus which occurrence of that label this is among the visible avatars of the
    // section (namesakes). Not by the label of the inner "View profile" button: it matches twice
    // per person, and the button itself opens the CHAT on the real tenant, not the profile card.
    const rowLabel = marker.getAttribute('aria-label');
    const sectionOfRow = root.closest('section[aria-label]');
    const sameAvatars = (sectionOfRow ? Array.from(sectionOfRow.querySelectorAll('[role="img"][aria-label]')) : []).filter(
      (img) => img.getAttribute('aria-label') === rowLabel && isVisible(img),
    );

    return {
      person: {
        name,
        rowLabel,
        rowIndex: Math.max(0, sameAvatars.indexOf(marker)),
        jobTitle: jobTitle && jobTitle !== name ? jobTitle : undefined,
        photo,
        openSelector: open ? norm(open.getAttribute('aria-label')) : undefined,
        openLabel: rawLabel ?? undefined,
        openIndex: Math.max(0, sameLabel.indexOf(open)),
      },
      button: open,
    };
  };

  const sections = Array.from(document.querySelectorAll('section[aria-label]')).filter(isVisible);
  const result = { focus: undefined, managers: [], directReports: [], peers: [], sectionsSeen: [] };

  for (const section of sections) {
    const label = norm(section.getAttribute('aria-label'));
    result.sectionsSeen.push(label);

    const pair = SECTIONS.find(([, test]) => test.test(label));
    if (!pair) continue;
    const [key] = pair;

    if (key === 'focus') {
      result.focus = readPerson(section)?.person;
      continue;
    }

    // Each list item is a person. Some tenants use <ol>, others <ul>.
    const items = Array.from(section.querySelectorAll('li')).filter(isVisible);

    // Dedup by BUTTON, not by name. The same item sometimes shows up nested
    // twice -- and then both <li> point to the same button. Two namesakes, on
    // the contrary, have different buttons: they are two people and cannot
    // become one, which is what filtering by name used to do.
    const buttons = new Set();
    const people = [];
    for (const item of items) {
      const read = readPerson(item);
      if (!read) continue;
      if (read.button) {
        if (buttons.has(read.button)) continue;
        buttons.add(read.button);
      } else if (people.some((p) => p.name === read.person.name)) {
        // Without a button there is no way to tell them apart: falls back to
        // the old rule, by name.
        continue;
      }
      people.push(read.person);
    }
    result[key] = people;
  }

  // Warns when the list is truncated by the interface itself.
  const moreButtons = Array.from(document.querySelectorAll('button[aria-label]'))
    .filter(isVisible)
    .map((b) => norm(b.getAttribute('aria-label')))
    .filter((r) => SHOW_MORE.test(r));

  return { ...result, truncated: moreButtons };
};

/**
 * Moves the scroll of the DIRECT REPORTS list of the open Organization panel.
 *
 * Teams virtualizes that list: only the rows near the viewport exist in the DOM, so a row
 * (and its "View profile" button) is simply not there until it is scrolled into view. This is
 * the one place that scrolls it, in steps.
 *
 * The container is the first scrollable element INSIDE the section, else the section itself or
 * its nearest scrollable ancestor (a card whose whole panel scrolls). A `scroll` event is
 * dispatched after each move, because a virtualizer listens to it and a script-set scrollTop
 * does not always raise one in time.
 *
 * Runs INSIDE the page (self-contained).
 * @param {{ labels?: object, action: 'top'|'step', fraction?: number }} arg
 * @returns {{ scrollable: boolean, top: number, max: number, atEnd: boolean, declared?: number }}
 */
export const scrollReportsPanel = (arg) => {
  const L = (arg && arg.labels) || {};
  const list = Array.isArray(L.sectionDirectReports) ? L.sectionDirectReports.filter((x) => typeof x === 'string' && x) : [];
  const SECTION = new RegExp(
    list.length ? list.map((x) => '(?:' + x + ')').join('|') : 'relat[oó]rios diretos|direct repor|subordinad',
    'i',
  );
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const section = Array.from(document.querySelectorAll('section[aria-label]')).find(
    (s) => isVisible(s) && SECTION.test(s.getAttribute('aria-label') || ''),
  );
  if (!section) return { scrollable: false, top: 0, max: 0, atEnd: true };

  // "Direct reports (13)": the number Teams itself declares, to know when every row was seen.
  const headingText = (section.querySelector('h1,h2,h3,h4,[role="heading"]')?.textContent || '') + ' ' + (section.getAttribute('aria-label') || '');
  const counted = /(\d{1,4})/.exec(headingText);
  const declared = counted ? Number(counted[1]) : undefined;

  const scrolls = (el) => {
    const overflow = getComputedStyle(el).overflowY;
    return el.scrollHeight > el.clientHeight + 4 && overflow !== 'visible' && overflow !== 'hidden';
  };
  let container = Array.from(section.querySelectorAll('*')).find(scrolls);
  for (let el = section; !container && el && el !== document.documentElement; el = el.parentElement) {
    if (scrolls(el)) container = el;
  }
  if (!container) return { scrollable: false, top: 0, max: 0, atEnd: true, declared };

  const max = container.scrollHeight - container.clientHeight;
  if (arg.action === 'top') container.scrollTop = 0;
  else container.scrollTop = Math.min(max, container.scrollTop + Math.max(20, Math.floor(container.clientHeight * (arg.fraction ?? 0.6))));
  container.dispatchEvent(new (container.ownerDocument.defaultView.Event)('scroll'));
  const top = container.scrollTop;
  return { scrollable: true, top, max, atEnd: top >= max - 2, declared };
};

/**
 * Finds the ROW of one direct report IN THE PAGE and tags it, so the click can target a plain
 * attribute selector (`[data-toc-open="1"]`) instead of a selector that guesses the markup.
 *
 * The person is the Nth VISIBLE element `[role="img"][aria-label=avatarLabel]` (inside the direct
 * reports section when there is one). From that avatar the row container is the nearest ancestor
 * that is a list item (li / role listitem, row, option) or a clickable container (role button or
 * link, an anchor), never a native <button> (that is the "View profile" control, which opens the
 * chat). A tenant whose markup has none of those gets the ancestor that is a direct child of
 * whatever holds all the avatars. The row is scrolled to the middle of the view, tagged
 * `data-toc-open="1"`, and its avatar `data-toc-open-avatar="1"`. Any previous tag is cleared first.
 *
 * `scroll: false` tags without scrolling (the second phase, after a scroll has settled).
 * `action: 'clear'` only removes the tags; `action: 'alive'` says whether the tagged row is still
 * in the page (a virtualized list may have redrawn it after the scroll).
 *
 * Runs INSIDE the page (self-contained).
 * @param {{ avatarLabel?: string, index?: number, labels?: object, action?: 'tag'|'clear'|'alive' }} arg
 * @returns {{ found: boolean, alive?: boolean, tag?: string, hasRole?: boolean, rect?: object, avatars?: number }}
 */
export const tagReport = (arg) => {
  const clear = () => document.querySelectorAll('[data-toc-open],[data-toc-open-avatar]').forEach((e) => {
    e.removeAttribute('data-toc-open');
    e.removeAttribute('data-toc-open-avatar');
  });
  if (arg?.action === 'alive') return { found: true, alive: Boolean(document.querySelector('[data-toc-open="1"]')?.isConnected) };
  clear();
  if (arg?.action === 'clear') return { found: true };

  const L = (arg && arg.labels) || {};
  const list = Array.isArray(L.sectionDirectReports) ? L.sectionDirectReports.filter((x) => typeof x === 'string' && x) : [];
  const SECTION = new RegExp(
    list.length ? list.map((x) => '(?:' + x + ')').join('|') : 'relat[oó]rios diretos|direct repor|subordinad',
    'i',
  );
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const section = Array.from(document.querySelectorAll('section[aria-label]')).find(
    (s) => isVisible(s) && SECTION.test(s.getAttribute('aria-label') || ''),
  );
  const scope = section ?? document;
  const avatars = Array.from(scope.querySelectorAll('[role="img"][aria-label]')).filter(
    (img) => img.getAttribute('aria-label') === arg.avatarLabel && isVisible(img),
  );
  const avatar = avatars[Math.min(arg.index ?? 0, avatars.length - 1)];
  if (!avatar) return { found: false, avatars: avatars.length };

  const ROW_ROLES = /^(listitem|row|option|button|link|treeitem|menuitem)$/;
  const isRow = (el) =>
    el.tagName !== 'BUTTON' && (el.tagName === 'LI' || el.tagName === 'A' || ROW_ROLES.test(el.getAttribute('role') || ''));
  let row;
  for (let el = avatar.parentElement; el && el !== section && el !== document.body; el = el.parentElement) {
    if (isRow(el)) {
      row = el;
      break;
    }
  }
  if (!row) {
    // No list item, no clickable container: the ancestor just under whatever holds several avatars.
    row = avatar;
    while (row.parentElement && row.parentElement !== section && row.parentElement.querySelectorAll('[role="img"][aria-label]').length <= 1) {
      row = row.parentElement;
    }
  }
  // Phase 1 of a tag scrolls; phase 2 (`scroll: false`) tags again without moving anything. A list
  // that redraws on scroll (virtualized) hands back NEW elements a frame after the scroll, which
  // drops the tag: the caller waits when `scrollable`, then tags again in place.
  if (arg.scroll !== false) row.scrollIntoView({ block: 'center', inline: 'nearest' });
  row.setAttribute('data-toc-open', '1');
  avatar.setAttribute('data-toc-open-avatar', '1');
  let scrollable = false;
  for (let el = row.parentElement; el && el !== document.documentElement && !scrollable; el = el.parentElement) {
    const overflow = getComputedStyle(el).overflowY;
    scrollable = el.scrollHeight > el.clientHeight + 4 && overflow !== 'visible' && overflow !== 'hidden';
  }
  const r = row.getBoundingClientRect();
  return {
    found: true,
    scrollable,
    tag: row.tagName.toLowerCase(),
    hasRole: Boolean(row.getAttribute('role')),
    rect: { w: Math.round(r.width), h: Math.round(r.height) },
    avatars: avatars.length,
  };
};

/**
 * Reads everything it can about the person in focus, whichever tab is open.
 *
 * Deliberately generic: I do not know how each tenant organizes the "Visao
 * geral" and "Contato" tabs, so instead of depending on the structure I look
 * for signals that are stable by nature -- mailto:/tel: links, text that looks
 * like an e-mail or phone, and the accessibility labels of the action buttons.
 */
export const readPersonDetails = (arg = null) => {
  // `arg` is the expected name (legacy callers) or `{ expectedName, labels }`.
  const opts = arg && typeof arg === 'object' ? arg : { expectedName: arg };
  const expectedName = opts.expectedName ?? null;
  const L = opts.labels || {};
  const rx = (key, dflt) => {
    const list = Array.isArray(L[key]) ? L[key].filter((s) => typeof s === 'string' && s) : [];
    return new RegExp(list.length ? list.map((s) => '(?:' + s + ')').join('|') : dflt, 'i');
  };
  // Vocabulary of the card's labels. We do not use it to FILTER what to keep --
  // we keep every label/value pair --, only to recognize what already has a
  // defined place in the graph. What is left goes into "campos" and is not lost.
  const LABELS = rx(
    'detailLabels',
    'telefone|phone|celular|ramal|e-?mail|correio|departamento|department|divis[aã]o|[aá]rea|cargo|t[ií]tulo|title|fun[cç][aã]o|escrit[oó]rio|office|local|endere[cç]o|alias|gerente|manager|empresa|company|fuso|time zone|idioma|language|contrata|hire',
  );
  const PHONE_HINT = rx('phoneHints', 'tel|fone|phone|celular|ramal');
  const PHONE_LABEL = rx('phoneLabels', 'telefone|phone|celular|ramal');
  const EMAIL_LABEL = rx('emailLabels', 'e-?mail|correio');

  const norm = (text) => (text || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };

  const EMAIL_REGEX = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
  // A fresh regex each call: a /g pattern keeps lastIndex, and the second number on the card was rejected.
  const PHONE_PATTERN = '\\+?\\d[\\d\\s().-]{7,}\\d';
  const phonesIn = (text) => text.match(new RegExp(PHONE_PATTERN, 'g')) ?? [];
  const isPhone = (text) => new RegExp(PHONE_PATTERN).test(text);

  const emails = new Set();
  const phones = new Set();

  /*
   * Where the card is. A <dialog> on most tenants. Where the card opens as a
   * pane instead (no dialog role), it is the smallest region around the
   * visible Organização tab that also holds the tab's content: the tab bar
   * belongs to the card and to nothing else on screen. Without either, the
   * old fallback, the region of the visible org sections.
   */
  const ORG_TAB = rx('orgTab', 'organiza');
  // The words of the name the org panel showed ("Nunes, Rafael" and "Rafael
  // Nunes" have the same ones), to recognise the region that is this person's.
  const nameWords = (expectedName || '')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((w) => w.length >= 2);
  const holdsName = (el) => {
    if (!nameWords.length) return false;
    const text = (el.textContent || '').toLowerCase();
    return nameWords.every((w) => text.includes(w));
  };
  const aroundOrgTab = (fits) => {
    const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(
      (t) => isVisible(t) && ORG_TAB.test(t.textContent || ''),
    );
    const bar = tab?.closest('[role="tablist"]');
    for (let el = bar?.parentElement; el && el !== document.body; el = el.parentElement) {
      if (fits(el)) return el;
    }
    return undefined;
  };
  /*
   * Smallest first: the region around the tab bar that already shows the
   * person's name is the card itself; one that only holds a tab panel may be
   * the card without a heading. A <dialog> wins over both.
   */
  const insideCard =
    Array.from(document.querySelectorAll('dialog, [role="dialog"]')).filter(isVisible)[0] ??
    aroundOrgTab(holdsName) ??
    aroundOrgTab((el) => Array.from(el.querySelectorAll('[role="tabpanel"]')).some(isVisible)) ??
    Array.from(document.querySelectorAll('section[aria-label]'))
      .filter(isVisible)[0]
      ?.closest('div[class]')?.parentElement;
  const card = insideCard ?? document.body;

  // Searching for mailto:/tel: across the whole document picked up contacts that
  // were not this person's -- including the logged-in user's, which Teams leaves
  // in the app itself. That is how the e-mail of whoever ran the crawl ended up
  // stuck on other people. Outside the card there is nothing of ours to read.
  for (const a of card.querySelectorAll('a[href^="mailto:"]')) {
    const value = decodeURIComponent(a.getAttribute('href').slice(7)).split('?')[0];
    if (value.includes('@')) emails.add(value.toLowerCase());
  }
  for (const a of card.querySelectorAll('a[href^="tel:"]')) {
    phones.add(norm(decodeURIComponent(a.getAttribute('href').slice(4))));
  }

  const texts = [];
  const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const text = norm(node.textContent);
    if (text && text.length < 160) texts.push(text);
  }

  for (const text of texts) {
    for (const match of text.match(EMAIL_REGEX) ?? []) emails.add(match.toLowerCase());
    // We only accept a phone when the text does NOT look like something else (date, id).
    if (PHONE_HINT.test(text)) {
      for (const match of phonesIn(text)) phones.add(norm(match));
    }
  }

  /**
   * Label/value pairs from the Contato tab.
   *
   * The interface separates "Telefone comercial" from the number in different
   * elements, so looking for both in the same string never matched. Here we go
   * through the visible texts in order: when one looks like a label, the next
   * one is the value.
   */
  const fields = {};
  const leaves = [];
  const leafWalker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  let current;
  while ((current = leafWalker.nextNode())) {
    const text = norm(current.textContent);
    const parent = current.parentElement;
    if (!text || text.length > 160 || !parent) continue;
    const r = parent.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) continue;
    leaves.push(text);
  }

  for (let i = 0; i < leaves.length - 1; i++) {
    const possibleLabel = leaves[i].replace(/:$/, '');
    // A clock reading is never a label ("11:42 AM - Your local time" matches "local").
    if (possibleLabel.length > 40 || /\d{1,2}:\d{2}/.test(possibleLabel) || !LABELS.test(possibleLabel)) continue;

    const value = leaves[i + 1];
    // The next one also being a label means this one had no visible value.
    if (!value || value.length > 160 || LABELS.test(value.replace(/:$/, ''))) continue;
    if (!fields[possibleLabel]) fields[possibleLabel] = value;
  }

  const title = norm(card.querySelector('h1')?.textContent);

  // The lines right below the name are job title, area and location, in that order.
  const nameIndex = texts.findIndex((t) => t === title);
  const belowName = nameIndex >= 0 ? texts.slice(nameIndex + 1, nameIndex + 5) : [];

  // A phone can also come from a label/value pair ("Telefone comercial").
  // The e-mails that sit UNDER an e-mail label of the card: the card's own statement of
  // whose address it is, as opposed to any address that merely appears in the text.
  const labeledEmails = [];
  for (const [label, value] of Object.entries(fields)) {
    // match(), not test(): PHONE_REGEX is global, and test() would remember lastIndex.
    if (PHONE_LABEL.test(label) && (value.match(PHONE_REGEX) ?? []).length) phones.add(value);
    if (EMAIL_LABEL.test(label)) {
      for (const found of value.match(EMAIL_REGEX) ?? []) {
        emails.add(found.toLowerCase());
        if (!labeledEmails.includes(found.toLowerCase())) labeledEmails.push(found.toLowerCase());
      }
    }
  }

  // "11:42 AM - Your local time": a line, not a label/value pair, so it is kept as a field
  // of its own. Not named "Local time": that would match the office label ("local").
  const timeLine = texts.find((t) => t.length < 60 && /local time|hora local|heure locale/i.test(t));
  if (timeLine && !fields['Current time']) fields['Current time'] = timeLine.replace(/\s*[-\u2013\u2014]\s*(your\s+)?(local time|hora local|heure locale).*$/i, '').trim() || timeLine;

  return {
    name: title || undefined,
    lines: belowName,
    emails: [...emails],
    // Only trusted as authoritative when the card itself was identified (scope 'card').
    labeledEmails: insideCard ? labeledEmails : [],
    labeledEmailsAnywhere: labeledEmails,
    phones: [...phones],
    fields,
    texts: texts.slice(0, 80),
    // Without an identifiable card we read the whole page, and what comes from
    // there can belong to anyone. The caller needs to know, to distrust the result.
    scope: insideCard ? 'card' : 'document',
  };
};

/**
 * Downloads the photos and returns each one as a 64x64 data URI.
 *
 * Runs INSIDE the Teams page: the fetch goes out with the cookies of the
 * session you opened, so we need no token at all. We shrink to 64px and JPEG
 * before leaving the page -- so the graph loads fast and org.json does not bloat.
 */
export const downloadPhotos = async (urls) => {
  const out = {};

  const one = async (url) => {
    try {
      const response = await fetch(url, { credentials: 'include' });
      if (!response.ok) return;
      const blob = await response.blob();
      if (!blob.type.startsWith('image/')) return;

      const bitmap = await createImageBitmap(blob);
      const side = 64;
      const canvas = document.createElement('canvas');
      canvas.width = side;
      canvas.height = side;
      const ctx = canvas.getContext('2d');

      // Central square crop, so faces are not squashed.
      const smaller = Math.min(bitmap.width, bitmap.height);
      ctx.drawImage(
        bitmap,
        (bitmap.width - smaller) / 2,
        (bitmap.height - smaller) / 2,
        smaller,
        smaller,
        0, 0, side, side,
      );
      bitmap.close();
      out[url] = canvas.toDataURL('image/jpeg', 0.72);
    } catch {
      // A missing photo is normal: not everyone has one, and some expire.
    }
  };

  // Six at a time: fast without drowning the tab.
  for (let i = 0; i < urls.length; i += 6) {
    await Promise.all(urls.slice(i, i + 6).map(one));
  }
  return out;
};

/** Is the panel on screen? Used to confirm the click on the tab took. */
export const visiblePanel = (arg) => {
  const L = (arg && arg.labels) || arg || {};
  const rx = (key, dflt) => {
    const list = Array.isArray(L[key]) ? L[key].filter((s) => typeof s === 'string' && s) : [];
    return list.length ? list.map((s) => '(?:' + s + ')').join('|') : dflt;
  };
  const PANEL = new RegExp(
    rx('sectionDirectReports', 'relat[oó]rios diretos|direct report') + '|' + rx('sectionFocus', 'foco|focus'),
    'i',
  );
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  return Array.from(document.querySelectorAll('section[aria-label]'))
    .filter(isVisible)
    .some((s) => PANEL.test(s.getAttribute('aria-label') || ''));
};

/**
 * Converts the reading result into people and relations in the graph's format.
 *
 * Without an e-mail in the DOM, the key is the normalized name itself.
 * Namesakes become a single person -- a real limitation of this approach,
 * recorded here on purpose.
 */
// Letters NFD does not decompose: a Vietnamese "đ" or a Nordic "ø" sit in the
// address as plain "d" and "o", and left alone they split the name in two.
const FOLD = { 'đ': 'd', 'ø': 'o', 'ł': 'l', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ð': 'd', 'þ': 'th' };
const stripAccents = (t) =>
  (t || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[đøłßæœðþ]/g, (c) => FOLD[c]);

/** Parts of the name worth comparing: no punctuation, initials or "(Externo)". */
// Particles of compound surnames: "Maria dos Santos" and "Maria Santos" are one person, and
// one side of the screen often drops them.
const PARTICLES = new Set(['dos', 'das', 'del', 'van', 'von', 'der', 'den', 'los', 'las', 'the']);
const nameParts = (name) => {
  const words = stripAccents(name)
    .replace(/\([^)]*\)/g, ' ')
    .split(/[^a-z]+/)
    .filter(Boolean);
  const long = words.filter((p) => p.length > 2 && !PARTICLES.has(p));
  // A name made only of short words ("Li Wu") has nothing left otherwise, and
  // would never match any address.
  return long.length ? long : words.filter((p) => p.length > 1);
};

/**
 * Which of the on-screen e-mails is the person in focus's?
 *
 * The card shows several people, so taking "the first e-mail" would often be
 * wrong. We score by the overlap between the name and the local part.
 *
 * There used to be a shortcut: a single e-mail on screen was accepted without
 * checking anything. It is what stamped the address of whoever ran the crawl
 * onto other people -- in the CSV, dozens of rows came out with the wrong
 * manager. Now the check always applies. The price is going without the e-mail
 * of someone who uses an address that does not resemble their own name; the
 * caller says so on screen when that happens, because an explained empty field
 * is better than a wrongly filled one.
 */
export function pickEmail(name, emails = []) {
  if (emails.length === 0) return undefined;

  const parts = nameParts(name);

  let best;
  let bestScore = 0;
  for (const email of emails) {
    const local = stripAccents(email.split('@')[0]);
    const score = parts.reduce((acc, part) => acc + (local.includes(part) ? 1 : 0), 0);
    if (score > bestScore) {
      bestScore = score;
      best = email;
    }
  }
  return bestScore > 0 ? best : undefined;
}

/**
 * The address to take from a card already verified (by name) to be `name`'s.
 *
 * 1. A value under an e-mail LABEL inside the card is authoritative: Teams states it, so
 *    it is taken even when the local part does not resemble the name (nicknames, aliases).
 *    The only exception is the signed-in user's own address on somebody else's card.
 * 2. Otherwise, any address on the card whose local part resembles the name (pickEmail).
 *    A loose address never overrides a labelled one.
 * When the card could not be identified (scope 'document') a label is not enough on its own:
 * it counts if it resembles the name or is the only labelled address.
 *
 * @param {{ emails?: string[], labeledEmails?: string[], labeledEmailsAnywhere?: string[], scope?: string }} details
 * @param {{ own?: string[] }} options  addresses of the signed-in user, when known
 * @returns {{ email: string|undefined, source: 'label'|'name'|undefined }}
 */
export function chooseEmail(name, details, { own = [] } = {}) {
  const mine = new Set(own.filter(Boolean).map((e) => e.toLowerCase()));
  const resembles = (e) => pickEmail(name, [e]) !== undefined;
  const usable = (list) => (list ?? []).filter((e) => !mine.has(e.toLowerCase()) || resembles(e));

  const cardLabeled = usable(details?.labeledEmails);
  if (cardLabeled.length) return { email: cardLabeled[0], source: 'label' };

  const anywhere = usable(details?.labeledEmailsAnywhere);
  const guess = anywhere.find(resembles) ?? (anywhere.length === 1 ? anywhere[0] : undefined);
  if (guess) return { email: guess, source: 'label' };

  const email = pickEmail(name, details?.emails ?? []);
  return { email, source: email ? 'name' : undefined };
}

/**
 * Why no e-mail was taken from the card (or how one was), as COUNTS and a reason code
 * only: the log is pasted around, and an address never goes into it.
 *
 * @param {string[]|object} source  the card's details, or just its e-mails
 * @param {string[]} options.own   addresses of whoever is signed in / typed the seed, if known
 * @returns {{ seen: number, rejected: number, reason: string|undefined, source?: string, line: string }}
 */
export function explainEmails(name, source = [], { own = [] } = {}) {
  const details = Array.isArray(source) ? { emails: source } : source ?? {};
  const emails = details.emails ?? [];
  const seen = emails.length;
  const mine = new Set(own.filter(Boolean).map((e) => e.toLowerCase()));
  const chosen = chooseEmail(name, details, { own });
  const rejected = chosen.email ? seen - 1 : seen;
  let reason;
  if (!seen) reason = 'none visible';
  else if (!chosen.email) {
    reason = emails.every((e) => mine.has(e.toLowerCase()))
      ? 'belongs to the signed-in user'
      : 'local part does not match the name';
  }
  const tail = reason ? ` (reason: ${reason})` : chosen.source === 'label' ? ' (taken from the e-mail label)' : '';
  return { seen, rejected, reason, source: chosen.source, line: `card e-mails seen: ${seen}, rejected: ${rejected}${tail}` };
}

/**
 * Is the open card really the one of the person we think we opened?
 *
 * When the click does not switch the card, what stays on screen is the previous
 * person's -- and without checking this their data was recorded on the wrong
 * person. The comparison is by the SET of names ("Nunes, Rafael" and
 * "Rafael Nunes" are the same person; "Costa, Pablo" and "Costa, Antonio
 * Pablo" are not).
 *
 * Requiring the same names also rejects someone with a middle name on only one
 * side. That is on purpose: between losing a phone and hanging someone's phone
 * on another person's profile, the first is the cheap mistake -- and it shows
 * up in the log.
 */
export function isSamePerson(oneName, otherName) {
  const a = new Set(nameParts(oneName));
  const b = new Set(nameParts(otherName));
  if (a.size === 0 || b.size === 0) return true; // no readable name, nothing to judge
  if (a.size !== b.size) return false;
  for (const part of a) if (!b.has(part)) return false;
  return true;
}

/**
 * "Is the card on screen this person's?", for checking where WE just clicked.
 *
 * Looser than isSamePerson on purpose. The managers list and the card's own header do not always
 * spell a name alike: one shows two surnames where the other shows one, particles come and go,
 * the order flips. Here the click is already known to have switched the card, so the question is
 * only "is this who we aimed at": the same words, or the shorter name entirely inside the longer
 * with at least two words in common. Never used to attribute data to a person (isSamePerson is).
 */
export function isSameFocus(oneName, otherName) {
  const a = new Set(nameParts(oneName));
  const b = new Set(nameParts(otherName));
  if (a.size === 0 || b.size === 0) return true;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const part of small) if (!large.has(part)) return false;
  return small.size === large.size || small.size >= 2;
}

/** Do the two names have at least one word in common? (False means clearly two different people.) */
export function sharesName(oneName, otherName) {
  const a = new Set(nameParts(oneName));
  const b = new Set(nameParts(otherName));
  if (a.size === 0 || b.size === 0) return true;
  for (const part of a) if (b.has(part)) return true;
  return false;
}

/**
 * Maps the label/value pairs to the graph's fields, preserving the rest.
 *
 * Keeping what we do not recognize is on purpose: it is the only way for the
 * tool not to silently lose information that Teams shows.
 */
export function mapFields(fields = {}, labels = undefined) {
  const src = resolveLabels(labels);
  const phone = labelRx(src.phoneLabels);
  const department = labelRx(src.departmentLabels);
  const office = labelRx(src.officeLabels);
  const title = labelRx(src.titleLabels);
  const company = labelRx(src.companyLabels);
  // "Adresse e-mail" is an address, but not the office's.
  const email = labelRx(src.emailLabels);
  // Only the value we actually stored is consumed. A second phone, office, or
  // title stays in extras instead of disappearing because its label was "recognized".
  const taken = new Set();
  const take = (pattern, except = undefined) => {
    const pair = Object.entries(fields).find(([label]) => !taken.has(label) && pattern.test(label) && !except?.test(label));
    if (!pair) return { label: undefined, value: undefined };
    taken.add(pair[0]);
    return { label: pair[0], value: pair[1] };
  };
  // A work number wins over a mobile one no matter which row the card lists
  // first. The mobile stays in extras; it is a different number, not a replacement.
  const mobileLabel = /mobile|celular|portable|\bcell\b|m[oó]vil|handy/i;
  const phoneEntries = Object.entries(fields).filter(([label]) => !taken.has(label) && phone.test(label));
  const phoneEntry = phoneEntries.find(([label]) => !mobileLabel.test(label)) ?? phoneEntries[0];
  const phonePair = { label: undefined, value: undefined };
  if (phoneEntry) {
    taken.add(phoneEntry[0]);
    phonePair.label = phoneEntry[0];
    phonePair.value = phoneEntry[1];
  }
  const departmentPair = take(department);
  const officePair = take(office, email);
  const titlePair = take(title);
  const companyPair = take(company);
  for (const label of Object.keys(fields)) if (email.test(label)) taken.add(label);

  return {
    phone: phonePair.value,
    // The label matters: "Telefone comercial" and "Celular" are different things.
    phoneLabel: phonePair.label,
    department: departmentPair.value,
    officeLocation: officePair.value,
    jobTitle: titlePair.value,
    company: companyPair.value,
    extras: Object.fromEntries(Object.entries(fields).filter(([label]) => !taken.has(label))),
  };
}

/** Splits the card's loose lines into job title, area and location. */
export function classifyLines(lines = [], name = '', labels = undefined) {
  const src = resolveLabels(labels);
  const counter = labelRx(src.counter);
  const useful = lines
    .map((l) => (l || '').trim())
    .filter(
      (l) =>
        l &&
        l !== name &&
        l.length > 2 &&
        l.length < 120 &&
        !l.includes('@') &&
        !counter.test(l) &&
        !/^\d+$/.test(l),
    );

  const location = labelRx(src.locationWords, 'word');
  const area = labelRx(src.areaWords, 'word');
  const isLocation = (t) => location.test(t);
  const isArea = (t) => area.test(t);

  return {
    jobTitle: useful.find((t) => !isLocation(t) && !isArea(t)),
    department: useful.find(isArea),
    officeLocation: useful.find(isLocation),
  };
}

// toGraph() moved from here to src/identity.js: building the graph depends on
// deciding who is who, and that decision now has its own rule (namesakes).
