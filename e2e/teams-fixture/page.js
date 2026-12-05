/*
 * The fake Teams page (browser side). Served by index.js for ANY path on
 * https://teams.microsoft.com. It reproduces only the markup the crawler reads
 * (see extension/core/crawlDom.js, scrape.js, config/selectors.json):
 *
 *   [data-tid="app-bar"]                         login signal
 *   deep link  /_#/l/chat/0/0?users=<email>      chat header with [data-tid="chat-title-avatar"]
 *   click on the avatar                          opens a NATIVE <dialog open> profile card
 *   card                                         h1 name, button[role=tab] Overview/Contact/Organization
 *                                                (aria-selected toggles in place), "Back to previous profile"
 *   Organization tab                             section[aria-label] Managers / Person in focus /
 *                                                Direct reports / Works with; li > span[role=img][aria-label="Last, First"]
 *                                                + visible job title + button[aria-label="View profile of Last, First"]
 *
 * State lives in JS, keyed by e-mail. window.__FIXTURE = { people, peers, me, options } is set by index.js.
 * Options: trustedCardOnly (the avatar ignores synthetic clicks), managersTrustedOnly (the entries of the
 * Managers list switch the card like any other, but ignore synthetic clicks: the real tenant), backWrongEvery (N: every Nth Back press lands on the GRANDPARENT instead of the parent), chatOpenEvery (N:
 * every Nth open of a direct report lands on the CHAT view instead of the profile), profileTab (with realCardLayout: the card has tabs Overview / Profile / Organization and the contact fields
 * (Email, Mobile, Company, Manager) live ONLY on Profile; Overview and Organization carry none), backWorksEvery (N:
 * "Back to previous profile" is there but only returns to the parent on every Nth press, else it does nothing),
 * rowOpenVia ('row' | 'avatar' | 'enter' | 'dblclick': the ONLY interaction on a direct report's row that opens
 * their profile; default: a click anywhere on the row, Enter or a double click), buttonOpensProfile (the old fixture:
 * the inner "View profile" button opens the profile; by default it goes to a chat-like view, as on the real tenant),
 * virtualReports ({ visible: N }: the Direct reports list scrolls and only the N rows near the viewport, with their
 * "View profile" buttons, are in the DOM; the rest are drawn when scrolled to, as Teams does), nameOverrides ({ email: { first, last } } renames people, e.g. accents and two surnames),
 * managerListShortNames (the Managers list shows only the FIRST surname, the card shows them all),
 * flickerFor / flickerMs (ONCE: switching to that e-mail through the Managers list lands on it, then 400 ms later the card
 * shows the PREVIOUS person for flickerMs before settling again), nearestManagerOnly (only the LAST entry of the Managers list, the direct manager, switches the card;
 * the others ignore any click, trusted or not), hideEmailFor
 * (list of e-mails whose card shows NO e-mail row, as a real card may), realCardLayout (the real
 * tenant's card: ONE field tab, Overview, with labelled Email / Mobile / Company / Manager rows and a
 * local-time line, no Contact tab, and the signed-in user's address as a decoy inside the card), delayMs (render delay), and the
 * optional realism knobs loadMs (deep-link load), switchMs (profile switch), tabMs (card tab click).
 * options.org is resolved by index.js (it picks which cast goes into window.__FIXTURE).
 * options.lang === 'fr' renders the UI words in French (default: English), to test that the crawler's
 * label lists, not hardcoded words, find the tab and the sections.
 */
(function () {
  var F = window.__FIXTURE;
  var options = F.options || {};
  var delay = options.delayMs == null ? 30 : options.delayMs;
  // Realism knobs (crawl-parallel only; each defaults to delayMs): a deep-link page load is the
  // expensive operation in real Teams, a profile switch is cheaper, a tab click cheaper still.
  var loadDelay = options.loadMs == null ? delay : options.loadMs;
  var switchDelay = options.switchMs == null ? delay : options.switchMs;
  var tabDelay = options.tabMs == null ? delay : options.tabMs;

  // The words the crawler looks for, per language. Everything else (names, titles) is the same.
  var WORDS = {
    en: {
      managers: 'Managers', focus: 'Person in focus', reports: 'Direct reports', peers: 'Works with',
      view: 'View profile of ', back: 'Back to previous profile', moreFor: 'Show more people working with ',
      more: 'Show more', overview: 'Overview', contact: 'Contact', organization: 'Organization',
      profile: 'Profile', chat: 'Chat', shared: 'Shared', notes: 'Notes', storyline: 'Storyline',
      present: 'Available', email: 'Email', phone: 'Work phone', office: 'Office', department: 'Department',
      mobile: 'Mobile phone', jobTitle: 'Job title', company: 'Company', manager: 'Manager',
      localTime: 'Your local time', signedIn: 'Signed in as ',
    },
    fr: {
      managers: 'Responsables', focus: 'Personne en focus', reports: 'Subordonn\u00e9s directs', peers: 'Travaille avec',
      view: 'Afficher le profil de ', back: 'Revenir au profil pr\u00e9c\u00e9dent', moreFor: 'Afficher plus de personnes travaillant avec ',
      more: 'Afficher plus', overview: "Vue d'ensemble", contact: 'Contact', organization: 'Organisation',
      profile: 'Profil', chat: 'Conversation', shared: 'Partag\u00e9', notes: 'Notes', storyline: 'Storyline',
      present: 'Disponible', email: 'E-mail', phone: 'T\u00e9l\u00e9phone professionnel', office: 'Bureau', department: 'Service',
      mobile: 'T\u00e9l\u00e9phone mobile', jobTitle: 'Titre', company: 'Soci\u00e9t\u00e9', manager: 'Responsable',
      localTime: 'Heure locale', signedIn: 'Connect\u00e9 en tant que ',
    },
  };
  var T = WORDS[options.lang] || WORDS.en;

  var byEmail = {};
  F.people.concat(F.peers).forEach(function (person) {
    var rename = (options.nameOverrides || {})[person.email];
    if (rename) { person.first = rename.first; person.last = rename.last; }
    byEmail[person.email] = person;
  });

  var shown = function (p) { return p.last + ', ' + p.first; };
  var full = function (p) { return p.first + ' ' + p.last; };
  var initials = function (p) { return (p.first[0] + p.last[0]).toUpperCase(); };
  var reportsOf = function (email) { return F.people.filter(function (p) { return p.manager === email; }); };
  var chainOf = function (email) {
    var out = [];
    for (var m = byEmail[email] && byEmail[email].manager; m; m = byEmail[m].manager) out.unshift(byEmail[m]);
    return out;
  };
  var peersOf = function (email) {
    // Two people who "work with" the managers of the tree: noise, not structure.
    return /rafael|camila/.test(email) ? F.peers : [];
  };
  // Telemetry for the test (exposed by Playwright; absent in a normal browser).
  var tell = function (kind) { try { if (window.__fx) window.__fx(kind); } catch (e) { /* ignore */ } };

  var el = function (tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k];
      else node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  };

  var css = document.createElement('style');
  css.textContent = [
    'body{margin:0;font:14px sans-serif;background:#f5f5f5}',
    '[data-tid=app-bar]{position:fixed;left:0;top:0;bottom:0;width:90px;background:#33344a;color:#fff;padding:8px;box-sizing:border-box;font-size:10px}',
    '[data-tid=app-bar] a{color:#fff}',
    '[data-tid=app-layout-area--main]{margin-left:100px;padding:12px}',
    '[data-tid=chat-title-avatar]{display:inline-block;width:40px;height:40px;line-height:40px;text-align:center;border-radius:50%;background:#6264a7;color:#fff;cursor:pointer;vertical-align:middle}',
    '.chat-name{margin-left:10px;font-size:18px;vertical-align:middle}',
    'dialog[data-tid=profile-card]{position:fixed;left:auto;right:16px;top:16px;margin:0;width:400px;max-height:calc(100vh - 32px);overflow:auto;background:#fff;border:1px solid #bbb;padding:12px;box-sizing:border-box;display:block}',
    'dialog:not([open]){display:none}',
    '[role=tablist]{display:flex;gap:6px;margin:8px 0}',
    '[role=tab]{padding:4px 10px;border:1px solid #ccc;background:#eee;cursor:pointer}',
    '[role=tab][aria-selected=true]{background:#6264a7;color:#fff}',
    'section{margin:8px 0}',
    'section h3{margin:4px 0;font-size:12px;text-transform:uppercase;color:#555}',
    'ul{list-style:none;margin:0;padding:0}',
    'li{position:relative;display:flex;align-items:center;gap:8px;height:44px;padding:0 4px}',
    'li > button{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer;border:0;padding:0}',
    '.avatar{display:inline-block;width:28px;height:28px;line-height:28px;text-align:center;border-radius:50%;background:#ddd;font-size:11px}',
    '.row{display:flex;gap:8px;margin:4px 0}.row > span:first-child{min-width:110px;color:#555}',
    '.back{border:0;background:none;font-size:16px;cursor:pointer}',
  ].join('\n');
  document.head.appendChild(css);

  var bar = el('nav', { 'data-tid': 'app-bar' }, [
    el('div', { text: 'Teams' }),
    // The logged-in user's address sits OUTSIDE the profile card, like in real Teams.
    el('a', { href: 'mailto:' + F.me, text: F.me }),
  ]);
  var main = el('main', { 'data-tid': 'app-layout-area--main' });
  var header = el('div', { id: 'chat-header' });
  var host = el('div', { id: 'card-host' });
  main.appendChild(header);
  main.appendChild(host);

  // The app bar shows up shortly after load, like a real client finishing its boot.
  setTimeout(function () { document.body.appendChild(bar); document.body.appendChild(main); }, delay);

  // ---- state: the profile stack of the card --------------------------------
  var stack = [];
  var tab = 'overview';
  var flicker = null;
  // The inner "View profile" button of a direct report leaves the card for the chat: tabs collapse, no Organization tab.
  var chatMode = false;
  var flickered = false;
  var reportShown = {};

  function emailFromHash() {
    var m = /[?&]users=([^&]+)/.exec(location.hash);
    return m ? decodeURIComponent(m[1]).toLowerCase() : null;
  }

  function renderChat() {
    header.textContent = '';
    stack = [];
    host.textContent = '';
    var email = emailFromHash();
    var person = email && byEmail[email];
    // An e-mail that does not exist loads nothing, like the real deep link.
    if (!person) return;
    var avatar = el('div', { 'data-tid': 'chat-title-avatar', role: 'button', tabindex: '0', text: initials(person) });
    avatar.addEventListener('click', function (event) {
      tell(event.isTrusted ? 'avatar-trusted' : 'avatar-synthetic');
      // The one control that insists on a real user input (tests the DOM -> trusted escalation).
      if (options.trustedCardOnly && !event.isTrusted) return;
      openCard(email);
    });
    header.appendChild(avatar);
    header.appendChild(el('span', { class: 'chat-name', text: full(person) }));
  }

  function openCard(email) {
    chatMode = false;
    stack = [email];
    tab = 'overview';
    renderCard();
  }

  function pushProfile(email, viaManagers) {
    setTimeout(function () {
      var previous = stack[stack.length - 1];
      chatMode = false;
      stack.push(email);
      tab = 'overview';
      renderCard();
      if (viaManagers && options.flickerFor === email && !flickered) {
        flickered = true;
        // Lands, then briefly shows the person we came from (a card that is still settling).
        setTimeout(function () { flicker = previous; renderCard(); }, 400);
        setTimeout(function () { flicker = null; renderCard(); }, 400 + (options.flickerMs || 800));
      }
    }, switchDelay);
  }

  var backPresses = 0;
  var wrongPresses = 0;
  var chatOpens = 0;
  function popProfile() {
    // "Back" is on screen but, as on the real tenant, usually does not return to the parent.
    if (options.backWorksEvery && (backPresses += 1) % options.backWorksEvery !== 0) return;
    var wrong = options.backWrongEvery && (wrongPresses += 1) % options.backWrongEvery === 0;
    setTimeout(function () {
      chatMode = false;
      stack.pop();
      if (wrong && stack.length > 1) stack.pop(); // the grandparent: a card that is not the one we expect
      tab = 'overview';
      renderCard();
    }, switchDelay);
  }

  function closeCard() { chatMode = false; stack = []; host.textContent = ''; }

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && stack.length) closeCard();
  });

  function kv(label, value, link) {
    var v = link ? el('a', { href: link, text: value }) : el('span', { text: value });
    return el('div', { class: 'row' }, [el('span', { text: label }), v]);
  }

  function personItem(person, kind, nearest) {
    var listed = kind === 'manager' && options.managerListShortNames ? person.last.split(' ')[0] + ', ' + person.first : shown(person);
    var button = el('button', { 'aria-label': T.view + listed, type: 'button' });
    var avatar = el('span', { class: 'avatar', role: 'img', 'aria-label': listed, text: initials(person) });
    var children = [avatar, el('span', { text: person.title }), el('span', { text: T.present }), button]; // presence: noise the reader must ignore

    if (kind !== 'manager' && !options.buttonOpensProfile) {
      // The real tenant, as far as it was seen: the avatar sits a few levels under a clickable ROW
      // CONTAINER (a div with role=button, NOT the <li>), which carries the same "View profile of"
      // label as the inner button (two elements per person). Clicking that container, or the
      // avatar in it, opens the profile and the card stays on the Organization tab; the inner
      // button goes to the CHAT without switching the person. The <li> itself has no handler: a
      // click dispatched on it (not at a point inside it) reaches nothing.
      var via = options.rowOpenVia;
      var open = function (event) {
        tell('view-' + (event.isTrusted ? 'trusted' : 'synthetic'));
        pushProfile(person.email, false);
        // A stray open: this one lands on the chat view, as some opens did on the real tenant.
        if (options.chatOpenEvery && (chatOpens += 1) % options.chatOpenEvery === 0) {
          setTimeout(function () { chatMode = true; renderCard(); }, switchDelay + 5);
        }
      };
      button.setAttribute('style', 'position:absolute;right:0;top:0;width:28px;height:100%;opacity:0;border:0;padding:0;cursor:pointer');
      button.addEventListener('click', function (event) {
        event.stopPropagation();
        tell('button-chat');
        chatMode = true;
        renderCard();
      });
      var nested = el('div', {}, [el('div', {}, [el('div', { style: 'display:flex' }, [avatar])])]);
      var rowBox = el(
        'div',
        { role: 'button', tabindex: '0', 'aria-label': T.view + listed, style: 'display:flex;align-items:center;gap:8px;width:100%;height:100%;position:relative' },
        [nested, el('span', { text: person.title }), el('span', { text: T.present }), button],
      );
      rowBox.addEventListener('click', function (event) {
        if (via === 'avatar' || via === 'enter' || via === 'dblclick') return;
        if (via === 'row' && event.target !== rowBox) return;
        open(event);
      });
      avatar.addEventListener('click', function (event) { if (via === 'avatar') open(event); });
      rowBox.addEventListener('keydown', function (event) { if (event.key === 'Enter' && (!via || via === 'enter')) open(event); });
      rowBox.addEventListener('dblclick', function (event) { if (via === 'dblclick') open(event); });
      return el('li', { 'data-email': person.email }, [rowBox]);
    }

    button.addEventListener('click', function (event) {
      // Entries of the Managers list are clickable like the direct reports (they switch the card to
      // that person); on the real tenant a synthetic click is ignored there, hence the option.
      var prefix = kind === 'manager' ? 'manager' : 'view';
      tell(prefix + (event.isTrusted ? '-trusted' : '-synthetic'));
      if (kind === 'manager' && options.managersTrustedOnly && !event.isTrusted) return;
      if (kind === 'manager' && options.nearestManagerOnly && !nearest) { tell('manager-ignored'); return; }
      pushProfile(person.email, kind === 'manager');
    });
    return el('li', { 'data-email': person.email }, children);
  }

  function section(label, children) {
    return el('section', { 'aria-label': label }, [el('h3', { text: label })].concat(children));
  }

  var ROW_H = 44;
  function virtualReports(reports) {
    var visible = options.virtualReports.visible || 4;
    var box = el('div', { style: 'height:' + (ROW_H * visible) + 'px;overflow-y:auto;position:relative' });
    var spacer = el('ul', { style: 'height:' + (ROW_H * reports.length) + 'px;position:relative;margin:0;padding:0' });
    box.appendChild(spacer);
    // jsdom has no layout: give the container the sizes the CSS above gives it in a browser.
    if (/jsdom/i.test(navigator.userAgent)) {
      Object.defineProperty(box, 'clientHeight', { get: function () { return ROW_H * visible; } });
      Object.defineProperty(box, 'scrollHeight', { get: function () { return ROW_H * reports.length; } });
    }
    var draw = function () {
      var first = Math.max(0, Math.floor(box.scrollTop / ROW_H));
      spacer.textContent = '';
      reports.slice(first, first + visible).forEach(function (r, i) {
        var item = personItem(r);
        item.setAttribute('style', 'position:absolute;left:0;right:0;top:' + ((first + i) * ROW_H) + 'px');
        spacer.appendChild(item);
      });
    };
    box.addEventListener('scroll', draw);
    draw();
    return el('section', { 'aria-label': T.reports }, [el('h3', { text: T.reports + ' (' + reports.length + ')' }), box]);
  }

  function orgPanel(email) {
    var person = byEmail[email];
    var out = [];
    var managers = chainOf(email);
    if (managers.length) out.push(section(T.managers, [el('ul', {}, managers.map(function (m, i) { return personItem(m, 'manager', i === managers.length - 1); }))]));
    out.push(
      el('section', { 'aria-label': T.focus }, [
        el('span', { class: 'avatar', role: 'img', 'aria-label': shown(person), text: initials(person) }),
        el('span', { text: person.title }),
      ]),
    );
    var reports = reportsOf(email);
    if (reports.length && options.virtualReports) out.push(virtualReports(reports));
    else if (reports.length) {
      var pageSize = options.reportPage || 0;
      var visibleCount = pageSize ? Math.min(reports.length, reportShown[email] || pageSize) : reports.length;
      var kids = [el('ul', {}, reports.slice(0, visibleCount).map(function (r) { return personItem(r); }))];
      if (visibleCount < reports.length) {
        var more = el('button', { 'aria-label': 'Show more', type: 'button', text: T.more });
        more.addEventListener('click', function () {
          reportShown[email] = Math.min(reports.length, visibleCount + pageSize);
          renderCard();
        });
        kids.push(more);
      }
      out.push(section(T.reports, kids));
    }
    var peers = peersOf(email);
    if (peers.length) {
      out.push(section(T.peers, [
        el('ul', {}, peers.map(function (q) { return personItem(q); })),
        el('button', { 'aria-label': T.moreFor + shown(person), type: 'button', text: T.more }),
      ]));
    }
    return out;
  }

  function panelFor(email) {
    var person = byEmail[email];
    var hide = (options.hideEmailFor || []).indexOf(email) >= 0;
    var emailRow = function () { return hide ? null : kv(T.email, person.email, 'mailto:' + person.email); };
    if (options.realCardLayout && options.profileTab && tab === 'overview') {
      return [el('div', { text: person.title }), el('div', { text: '11:42 AM - ' + T.localTime })];
    }
    if (options.realCardLayout && tab !== 'organization') {
      var boss = person.manager && byEmail[person.manager];
      return [
        el('div', { text: person.title }),
        emailRow(),
        kv(T.mobile, person.phone),
        kv(T.company, 'Contoso'),
        boss ? kv(T.manager, shown(boss)) : null,
        el('div', { text: '11:42 AM - ' + T.localTime }),
        // The decoy: the signed-in user's address, inside the card, NOT under a label.
        el('div', { text: T.signedIn + F.me }),
      ];
    }
    if (tab === 'organization') return orgPanel(email);
    var rows = [];
    function add(label, value, link) {
      if (label && value) rows.push(kv(label, value, link));
    }
    if (tab === 'contact') {
      if (!hide) add(T.email, person.email, person.email ? 'mailto:' + person.email : undefined);
      add(T.phone, person.phone, person.phone ? 'tel:' + person.phone.replace(/[^+\d]/g, '') : undefined);
      add(T.mobile, person.mobile, person.mobile ? 'tel:' + person.mobile.replace(/[^+\d]/g, '') : undefined);
      add(T.office, person.office);
      add(T.company, person.company);
      return rows;
    }
    rows.push(el('div', { text: person.title }));
    add(T.jobTitle, person.title);
    add(T.department, person.dept);
    if (!hide) add(T.email, person.email, person.email ? 'mailto:' + person.email : undefined);
    return rows;
  }

  var TABS = options.realCardLayout
    ? (options.profileTab ? [['overview', T.overview], ['profile', T.profile], ['organization', T.organization]] : [['overview', T.overview], ['organization', T.organization]])
    : [['overview', T.overview], ['contact', T.contact], ['organization', T.organization]];

  function renderCard() {
    host.textContent = '';
    if (!stack.length) return;
    var email = flicker || stack[stack.length - 1];
    var person = byEmail[email];

    var dialog = el('dialog', { open: '', 'data-tid': 'profile-card' });
    var top = el('div', {});
    if (stack.length > 1) {
      var back = el('button', { class: 'back', 'aria-label': T.back, type: 'button', text: '<' });
      back.addEventListener('click', popProfile);
      top.appendChild(back);
    }
    top.appendChild(el('h1', { text: full(person) }));
    dialog.appendChild(top);

    var list = el('div', { role: 'tablist' });
    var panel = el('div', { role: 'tabpanel' });
    var TABSHERE = chatMode ? [['chat', T.chat], ['shared', T.shared], ['notes', T.notes], ['storyline', T.storyline]] : TABS;
    var buttons = TABSHERE.map(function (t) {
      var b = el('button', { role: 'tab', type: 'button', 'aria-selected': String(t[0] === tab), text: t[1] });
      b.addEventListener('click', function () {
        // The tab bar keeps its elements (aria-selected flips in place); only the panel is redrawn.
        setTimeout(function () {
          tab = t[0];
          buttons.forEach(function (x, i) { x.setAttribute('aria-selected', String(TABSHERE[i][0] === tab)); });
          fillPanel();
        }, tabDelay);
      });
      return b;
    });
    buttons.forEach(function (b) { list.appendChild(b); });
    dialog.appendChild(list);
    dialog.appendChild(panel);

    function fillPanel() {
      panel.textContent = '';
      if (chatMode) return;
      panelFor(email).forEach(function (n) { if (n) panel.appendChild(n); });
    }
    fillPanel();
    host.appendChild(dialog);
  }

  window.addEventListener('hashchange', function () { setTimeout(renderChat, loadDelay); });
  setTimeout(renderChat, loadDelay);
})();
