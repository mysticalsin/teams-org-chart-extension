/**
 * What the open Teams profile card is showing, read from the page the content
 * script is already in. Missing fields stay missing. Nothing here clicks,
 * scrolls, or calls a directory.
 *
 * @param {Document} doc
 * @returns {{ open: false } | { open: true, name: string|null, emails: string[], phones: string[], fields: {label: string, value: string}[], org: boolean, reports: string[] }}
 */
export function readOpenCard(doc) {
  const root = doc || (typeof document !== 'undefined' ? document : undefined);
  const card = root?.querySelector?.('dialog[open], [role="dialog"][open]');
  if (!card) return { open: false };

  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const name = clean(card.querySelector('h1')?.textContent) || null;

  const fields = [];
  for (const row of card.querySelectorAll('.row')) {
    const kids = [...row.children];
    const label = clean(kids[0]?.textContent);
    const value = clean(kids[1]?.textContent);
    if (label && value) fields.push({ label, value });
  }

  const emails = [];
  for (const link of card.querySelectorAll('a[href^="mailto:"], a[href^="MAILTO:"]')) {
    const address = clean(link.getAttribute('href')).replace(/^mailto:/i, '').split('?')[0].toLowerCase();
    if (address.includes('@') && !emails.includes(address)) emails.push(address);
  }
  for (const field of fields) {
    if (!/e-?mail|courriel|correo/i.test(field.label)) continue;
    const found = field.value.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? [];
    for (const address of found) {
      const lower = address.toLowerCase();
      if (!emails.includes(lower)) emails.push(lower);
    }
  }

  const phones = [];
  for (const link of card.querySelectorAll('a[href^="tel:"], a[href^="TEL:"]')) {
    const phone = clean(link.textContent);
    if (phone && !phones.includes(phone)) phones.push(phone);
  }
  for (const field of fields) {
    if (!/phone|telefone|t[eé]l[eé]fono|celular|mobile/i.test(field.label)) continue;
    if (field.value && !phones.includes(field.value)) phones.push(field.value);
  }

  const tabs = [...card.querySelectorAll('[role="tab"]')].map((tab) => clean(tab.textContent)).filter(Boolean);
  const org = tabs.some((text) => /organi[sz]/i.test(text));

  const reports = [];
  const section = [...card.querySelectorAll('section[aria-label]')].find((node) =>
    /direct report|relat[oó]rios diretos|subordinad/i.test(node.getAttribute('aria-label') || ''),
  );
  if (section) {
    for (const avatar of section.querySelectorAll('[role="img"][aria-label]')) {
      const label = clean(avatar.getAttribute('aria-label'));
      if (label && !reports.includes(label)) reports.push(label);
    }
  }

  return { open: true, name, emails, phones, fields, org, reports };
}

/** Answers the popup from the Teams tab. Safe to call once. */
export function listenForCardReads(chromeApi = globalThis.chrome, doc = globalThis.document) {
  if (!chromeApi?.runtime?.onMessage || listenForCardReads.installed) return;
  listenForCardReads.installed = true;
  chromeApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== 'toc-read-card') return;
    try {
      sendResponse({ ok: true, card: readOpenCard(doc) });
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || String(error) });
    }
    return true;
  });
}
