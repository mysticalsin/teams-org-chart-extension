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

/** Collects the four sections of the org chart panel. */
export const readOrgPanel = () => {
  const norm = (text) => (text || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };

  // Labels vary with the tenant's language; we match on a fragment.
  const SECTIONS = [
    ['managers', /gerente|manager|chefe/i],
    ['focus', /foco|focus/i],
    ['directReports', /relat[oó]rios diretos|direct report|subordinad/i],
    ['peers', /trabalha com|works with|colega/i],
  ];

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
    /^(item\s+)?\d+\s+(de|of)\s+\d+$/i.test(text) ||
    /^\d+$/.test(text) ||
    /^(dispon[ií]vel|ausente|ocupado|available|away|busy|offline|no escrit[oó]rio)$/i.test(text) ||
    // Action phrases: they are interface instructions, never anybody's job title.
    /^(selecione|select|exibir|iniciar|abrir|ver|mostrar|navegar|enviar|chamar|adicionar)\b/i.test(text);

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
    const explicit = root.querySelector(
      'button[aria-label*="Exibir perfil" i], button[aria-label*="View profile" i]',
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

    return {
      person: {
        name,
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
    .filter((r) => /mostrar mais|exibir mais|show more/i.test(r));

  return { ...result, truncated: moreButtons };
};

/**
 * Reads everything it can about the person in focus, whichever tab is open.
 *
 * Deliberately generic: I do not know how each tenant organizes the "Visao
 * geral" and "Contato" tabs, so instead of depending on the structure I look
 * for signals that are stable by nature -- mailto:/tel: links, text that looks
 * like an e-mail or phone, and the accessibility labels of the action buttons.
 */
export const readPersonDetails = (expectedName = null) => {
  // Vocabulary of the card's labels. We do not use it to FILTER what to keep --
  // we keep every label/value pair --, only to recognize what already has a
  // defined place in the graph. What is left goes into "campos" and is not lost.
  const LABELS = /telefone|phone|celular|ramal|e-?mail|correio|departamento|department|divis[aã]o|[aá]rea|cargo|t[ií]tulo|title|fun[cç][aã]o|escrit[oó]rio|office|local|endere[cç]o|alias|gerente|manager|empresa|company|fuso|time zone|idioma|language|contrata|hire/i;

  const norm = (text) => (text || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };

  const EMAIL_REGEX = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
  const PHONE_REGEX = /(\+?\d[\d\s().-]{7,}\d)/g;

  const emails = new Set();
  const phones = new Set();

  /*
   * Where the card is. A <dialog> on most tenants. Where the card opens as a
   * pane instead (no dialog role), it is the smallest region around the
   * visible Organização tab that also holds the tab's content: the tab bar
   * belongs to the card and to nothing else on screen. Without either, the
   * old fallback, the region of the visible org sections.
   */
  const ORG_TAB = /organiza/i;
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
    if (/tel|fone|phone|celular|ramal/i.test(text)) {
      for (const match of text.match(PHONE_REGEX) ?? []) phones.add(norm(match));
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
    if (possibleLabel.length > 40 || !LABELS.test(possibleLabel)) continue;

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
  for (const [label, value] of Object.entries(fields)) {
    if (/telefone|phone|celular|ramal/i.test(label) && PHONE_REGEX.test(value)) phones.add(value);
    if (/e-?mail|correio/i.test(label) && value.includes('@')) emails.add(value.toLowerCase());
  }

  return {
    name: title || undefined,
    lines: belowName,
    emails: [...emails],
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
export const visiblePanel = () => {
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  return Array.from(document.querySelectorAll('section[aria-label]'))
    .filter(isVisible)
    .some((s) => /relat[oó]rios diretos|direct report|foco|focus/i.test(s.getAttribute('aria-label') || ''));
};

/**
 * Converts the reading result into people and relations in the graph's format.
 *
 * Without an e-mail in the DOM, the key is the normalized name itself.
 * Namesakes become a single person -- a real limitation of this approach,
 * recorded here on purpose.
 */
const stripAccents = (t) =>
  (t || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

/** Parts of the name worth comparing: no punctuation, initials or "(Externo)". */
const nameParts = (name) =>
  stripAccents(name)
    .replace(/\([^)]*\)/g, ' ')
    .split(/[^a-z]+/)
    .filter((p) => p.length > 2);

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
 * Maps the label/value pairs to the graph's fields, preserving the rest.
 *
 * Keeping what we do not recognize is on purpose: it is the only way for the
 * tool not to silently lose information that Teams shows.
 */
export function mapFields(fields = {}) {
  const find = (pattern) => {
    const pair = Object.entries(fields).find(([label]) => pattern.test(label));
    return pair ? pair[1] : undefined;
  };

  const recognized = /telefone|phone|celular|ramal|e-?mail|correio|departamento|department|divis[aã]o|[aá]rea|cargo|t[ií]tulo|title|fun[cç][aã]o|escrit[oó]rio|office|local|endere[cç]o/i;

  return {
    phone: find(/telefone|phone|celular|ramal/i),
    // The label matters: "Telefone comercial" and "Celular" are different things.
    phoneLabel: Object.keys(fields).find((r) => /telefone|phone|celular|ramal/i.test(r)),
    department: find(/departamento|department|divis[aã]o|[aá]rea/i),
    officeLocation: find(/escrit[oó]rio|office|local|endere[cç]o/i),
    jobTitle: find(/cargo|t[ií]tulo|title|fun[cç][aã]o/i),
    extras: Object.fromEntries(Object.entries(fields).filter(([r]) => !recognized.test(r))),
  };
}

/** Splits the card's loose lines into job title, area and location. */
export function classifyLines(lines = [], name = '') {
  const useful = lines
    .map((l) => (l || '').trim())
    .filter(
      (l) =>
        l &&
        l !== name &&
        l.length > 2 &&
        l.length < 120 &&
        !l.includes('@') &&
        !/^(item\s+)?\d+\s+(de|of)\s+\d+$/i.test(l) &&
        !/^\d+$/.test(l),
    );

  const isLocation = (t) => /\b(brasil|brazil|s[aã]o paulo|rio|office|andar|floor|sede|hq|unidade)\b/i.test(t);
  const isArea = (t) => /\b(global|corp|tech|ti|it|dados|data|rh|hr|finan|market|vendas|supply|log[ií]stica)\b/i.test(t);

  return {
    jobTitle: useful.find((t) => !isLocation(t) && !isArea(t)),
    department: useful.find(isArea),
    officeLocation: useful.find(isLocation),
  };
}

// toGraph() moved from here to src/identity.js: building the graph depends on
// deciding who is who, and that decision now has its own rule (namesakes).
