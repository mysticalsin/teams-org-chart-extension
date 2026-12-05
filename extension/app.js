
(function () {
  var MODE = document.body.dataset.mode;

  /*
   * Opened by the server in a Chrome window of its own (?window=app): take the
   * left half of this screen, so the crawl's Chrome, which opens on the other
   * half, never covers this page. A tab of an ordinary browser window cannot
   * move itself, which is why the server opens this window instead.
   */
  var APP_WINDOW = MODE === 'live' && /(^|[?&])window=app(&|$)/.test(location.search.slice(1));

  /* Left half while Teams is open beside it; the whole screen once the crawl
     ends and its Chrome closes, so the org chart gets all the room. */
  function placeWindow(half) {
    if (!APP_WINDOW) return;
    try {
      window.moveTo(screen.availLeft || 0, screen.availTop || 0);
      window.resizeTo(half ? Math.floor(screen.availWidth / 2) : screen.availWidth, screen.availHeight);
    } catch (error) {
      // Left where it is: the crawl's Chrome still opens beside it.
    }
  }
  placeWindow(true);

  /* Where this window is, so Chrome opens beside it on the SAME screen. With
     more than one monitor, Chrome alone does not know which one. In its own
     window the page reports the left half it puts itself on, not where it is
     this instant: a move is not applied at once, and a window still filling
     the screen would send Chrome to the left, on top of it. */
  function placement() {
    var half = Math.floor(screen.availWidth / 2);
    return {
      left: screen.availLeft || 0,
      top: screen.availTop || 0,
      width: screen.availWidth,
      height: screen.availHeight,
      appLeft: APP_WINDOW ? screen.availLeft || 0 : window.screenX,
      appWidth: APP_WINDOW ? half : window.outerWidth
    };
  }
  var graph = window.__ORG__ || { people: {} };
  var treeEl = document.getElementById('tree');
  var statsEl = document.getElementById('stats');
  var subEl = document.getElementById('sub');
  var emptyEl = document.getElementById('empty');
  var searchEl = document.getElementById('search');
  var nodes = [];
  var byKey = {};
  var maxDepth = 0;
  // key -> how many people exist below it, across all levels.
  // Recomputed on every render(), because a new crawl changes the whole tree.
  var totalBelow = {};
  var heightAbove = {};
  var rootOf = {};
  // The keys that survived the chosen scope, for the data views.
  var inViewNow = [];
  // Who is at the center of the view, and how much is shown around them.
  var focusKey = null;
  var focusMode = 'team';

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  /**
   * Who the searched person was.
   *
   * The crawl marks the seed with depth 0. The typed e-mail is kept in
   * graph.seed, but it is nobody's key -- keys are names --, so it only
   * serves as a second attempt.
   */
  function seedKey() {
    var people = graph.people || {};
    var keys = Object.keys(people);
    var byDepth = keys.filter(function (k) { return people[k].depth === 0; });
    if (byDepth.length) return byDepth[0];

    var target = String(graph.seed || '').toLowerCase();
    var byEmail = keys.filter(function (k) {
      return String(people[k].email || '').toLowerCase() === target;
    });
    return byEmail[0] || null;
  }

  /**
   * Who shows on screen, given the center and the scope.
   *
   * The Teams panel hands over the whole chain of managers, from the top down
   * to the person. That is useful and comes for free, but whoever searches for
   * one person did not ask for their boss's boss's boss -- and in a real search
   * there were four levels of management on top of a single person. So the
   * data stays stored and what changes is the scope of the view.
   *
   * Returns null when everything should show -- distinct from an empty set.
   */
  function visibleSet() {
    var people = graph.people || {};
    if (focusMode === 'all' || !focusKey || !people[focusKey]) return null;

    var visible = {};
    visible[focusKey] = true;

    // The direct manager always gets in: without them, the person seems to
    // report to nobody, which is a different claim from "I did not show who".
    var manager = people[focusKey].managerKey;
    if (manager && people[manager]) visible[manager] = true;

    if (focusMode === 'near') {
      (people[focusKey].directReports || []).forEach(function (k) {
        if (people[k]) visible[k] = true;
      });
      return visible;
    }

    // 'team': everything that hangs below them, at any depth.
    var queue = [focusKey];
    var guard = 0;
    while (queue.length && guard++ < 20000) {
      var current = queue.shift();
      (people[current].directReports || []).forEach(function (k) {
        if (!people[k] || visible[k]) return;   // visible also cuts cycles
        visible[k] = true;
        queue.push(k);
      });
    }
    return visible;
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* Every value that came from Teams (anyone can set their own display name) or
     from the user goes into HTML only through esc(). A photo goes into a src or
     a CSS url() only through safePhoto(): the crawl stores each one as a small
     base64 data URI, so anything else -- a remote URL, a javascript: URL, a quote
     or a parenthesis that would end the url() -- is dropped, and the initials show. */
  function safePhoto(value) {
    var text = String(value == null ? '' : value);
    return /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+\/]+={0,2}$/.test(text) ? text : '';
  }

  function initials(person) {
    var source = person.displayName || person.email || '?';
    var parts = source.replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
    var first = (parts[0] || '?').charAt(0);
    var last = parts.length > 1 ? parts[parts.length - 1].charAt(0) : '';
    return (first + last).toUpperCase();
  }

  function nodeHtml(key, depth, seen, visible) {
    if (seen[key]) return '';
    seen[key] = true;
    if (depth > maxDepth) maxDepth = depth;

    var people = graph.people;
    var person = people[key];
    // A key that does not exist in the graph: it used to happen when the tree
    // started from the seed, which is an e-mail and nobody's key. It broke the
    // whole render and the page went blank, saying nothing.
    if (!person) return '';
    var name = person.displayName || person.email || key;
    var detail = [person.jobTitle, person.department].filter(Boolean).join(' · ');
    // Contact on the tree row itself: you used to have to open the graph and
    // click the person just to see an e-mail.
    var contact = [person.email, person.phone, person.officeLocation, person.company].filter(Boolean).join(' · ');
    var tooltip = [name, person.jobTitle, person.department, person.email, person.phone, person.officeLocation, person.company]
      .filter(Boolean).join('\n');
    var parentKey = person.managerKey && people[person.managerKey] ? person.managerKey : '';
    var search = [name, person.email, person.phone, person.jobTitle, person.department, person.officeLocation, person.company]
      .filter(Boolean).join(' ').toLowerCase();

    var children = (person.directReports || []).filter(function (child) {
      return people[child] && !seen[child] && (!visible || visible[child]);
    });
    var subtree = children.map(function (child) {
      return nodeHtml(child, depth + 1, seen, visible);
    }).join('');

    var toggle = children.length
      ? '<button class="toggle" aria-expanded="true" aria-label="Collapse ' + esc(name) + '"></button>'
      : '<span class="toggle toggle--leaf" aria-hidden="true"></span>';

    // The numbers come from the graph, not from what was drawn: 'children'
    // excludes whoever already appeared in another branch, and that does not
    // change the size of the person's team.
    var directs = (person.directReports || []).filter(function (k) { return people[k]; }).length;
    var below = totalBelow[key] || 0;
    // Out of view, but counted: hiding the number along with the person would
    // make the team look smaller than it is.
    var hidden = visible
      ? (person.directReports || []).filter(function (k) { return people[k] && !visible[k]; }).length
      : 0;

    var chips = '';
    if (directs) {
      chips += '<span class="count" title="' + plural(directs, 'person reports', 'people report') + ' directly to ' + esc(name) + '">' +
        directs + ' direct</span>';
    }
    if (below > directs) {
      chips += '<span class="count count--total" title="' + plural(below, 'person', 'people') +
        ' below ' + esc(name) + ' across all levels">' + below + ' below</span>';
    }
    // No known direct reports AND no profile opened: it is not "has no team",
    // it is "we did not look". Saying both the same way would be lying.
    if (!directs && !person.crawledAt) {
      chips += '<span class="count count--uncertain" title="This person\'s profile was not opened during the crawl.' +
        ' If they have direct reports, they are not here.">?</span>';
    }
    // Two people with the same name on screen. Without this, the row above looks
    // like a duplicate error — and someone would "fix" it by deleting one of the two.
    if ((person.homonimos || []).length) {
      chips += '<span class="count count--namesake" title="Another person with this same name exists in the organization.' +
        ' They are different people, told apart by e-mail.">namesake</span>';
    }
    if (person.identidadeIncerta) {
      chips += '<span class="count count--uncertain" title="More than one person has this name and we could not read the e-mail' +
        ' to tell which one this is.">ambiguous name</span>';
    }
    if (hidden) {
      // No quotes or escaping in the text: this block lives inside a Node
      // template literal, and one extra backslash ends the string.
      chips += '<span class="count count--out" title="These people exist in the collected org chart,' +
        ' but are outside the chosen scope. Change the scope to everything to see them.">+' +
        hidden + ' out of view</span>';
    }

    return '<li class="node" data-key="' + esc(key) + '" data-parent="' + esc(parentKey) +
      '" data-search="' + esc(search) + '">' +
      '<div class="row" tabindex="0" role="treeitem" title="' + esc(tooltip) + '">' +
      toggle +
      (safePhoto(person.photo)
        ? '<span class="avatar avatar--photo" aria-hidden="true" style="background-image:url(&quot;' + esc(safePhoto(person.photo)) + '&quot;)"></span>'
        : '<span class="avatar" aria-hidden="true">' + esc(initials(person)) + '</span>') +
      '<span class="who"><span class="name">' + esc(name) + '</span>' +
      (detail ? '<span class="detail">' + esc(detail) + '</span>' : '') +
      (contact ? '<span class="contact">' + esc(contact) + '</span>' : '') +
      '</span>' +
      chips +
      '</div>' +
      (subtree ? '<ul class="children">' + subtree + '</ul>' : '') +
      '</li>';
  }

  function render() {
    var people = graph.people || {};
    var keys = Object.keys(people);
    maxDepth = 0;

    if (keys.length === 0) {
      treeEl.innerHTML = '';
      statsEl.innerHTML = '';
      emptyEl.hidden = false;
      emptyEl.textContent = MODE === 'live'
        ? 'No people yet. Enter a name above to generate the org chart.'
        : 'No people in the file.';
      /* Switching to a company with no crawl yet lands here. This branch used to
         only write the message and return -- and the PREVIOUS client's org chart
         stayed drawn on the canvas, behind it. One client's people on another
         client's screen is exactly what the per-company separation exists to prevent. */
      emptyStage();
      return;
    }
    document.body.removeAttribute('data-empty');
    emptyEl.hidden = true;

    /* How many people exist below each one, across all levels. Memoized, so
       the cost is linear in the number of relations. The 'counting' stack
       protects against a cycle in the graph -- which should not exist in an
       org chart, but a crooked reading of the screen can create one. */
    totalBelow = {};
    var counting = {};
    function countBelow(key) {
      if (totalBelow[key] !== undefined) return totalBelow[key];
      if (counting[key]) return 0;
      counting[key] = true;
      var sum = 0;
      (people[key].directReports || []).forEach(function (child) {
        if (people[child]) sum += 1 + countBelow(child);
      });
      counting[key] = false;
      totalBelow[key] = sum;
      return sum;
    }
    keys.forEach(countBelow);

    /* Climbing the chain: how many steps to the top, and who that top is.
       Used to compare depth across areas and to group the organization by
       first-level leadership in the spreadsheet. The 'climbing' stack cuts
       cycles the same way the one above does. */
    heightAbove = {};
    rootOf = {};
    var climbing = {};
    function climb(key) {
      if (heightAbove[key] !== undefined) return heightAbove[key];
      var manager = people[key].managerKey;
      if (!manager || !people[manager] || climbing[manager]) {
        heightAbove[key] = 0;
        rootOf[key] = key;
        return 0;
      }
      climbing[key] = true;
      var above = climb(manager);
      climbing[key] = false;
      heightAbove[key] = above + 1;
      rootOf[key] = rootOf[manager];
      return heightAbove[key];
    }
    keys.forEach(climb);

    /* From here on we work with what is IN VIEW. The numbers above -- how many
       below, how many steps to the top -- were computed over the whole graph
       on purpose: someone's structure does not shrink because the screen is
       showing fewer people. */
    if (!focusKey || !people[focusKey]) focusKey = seedKey();
    var visible = visibleSet();
    var inView = visible ? keys.filter(function (k) { return visible[k]; }) : keys;
    if (inView.length === 0) { visible = null; inView = keys; }
    // Kept so the data views read exactly the same universe as the tree and
    // the graph: switching views changes the drawing, never who is in it.
    inViewNow = inView;

    var roots = inView.filter(function (key) {
      var manager = people[key].managerKey;
      return !manager || !people[manager] || (visible && !visible[manager]);
    });
    /* Nobody without a manager means the screen reading closed a loop: A
       manages B who manages A. It used to fall back to graph.seed, which is the
       typed e-mail and nobody's key -- the render broke and the screen went
       empty. Starts with whoever has the most people below, the likely top. */
    var loopAtTop = roots.length === 0 && inView.length > 0;
    if (loopAtTop) {
      roots = [inView.slice().sort(function (a, b) {
        return (totalBelow[b] || 0) - (totalBelow[a] || 0);
      })[0]];
    }

    var seen = {};
    var html = roots.map(function (key) { return nodeHtml(key, 0, seen, visible); }).join('');

    /* Whoever is left enters as their own branch. These people used to be only
       counted in a notice and did not appear anywhere in the tree. */
    var loose = inView.filter(function (key) { return !seen[key]; });
    loose.forEach(function (key) { html += nodeHtml(key, 0, seen, visible); });
    treeEl.innerHTML = html;

    var notice = '';
    if (loopAtTop) {
      notice = 'Nobody shows at the top: the reading closed a management loop (someone manages, directly or' +
        ' indirectly, the person who manages them). The tree starts from the largest team.';
    }
    if (loose.length) {
      notice += (notice ? ' ' : '') + loose.length +
        ' person(s) with no identified link appear at the end of the list, each in their own branch.';
    }
    if (notice) {
      emptyEl.hidden = false;
      emptyEl.textContent = notice;
    }

    var withReports = inView.filter(function (key) {
      return (people[key].directReports || []).length > 0;
    }).length;
    // Profiles the crawl did not open. While this number is not zero, the
    // org chart may have entire teams that nobody saw.
    var notOpened = inView.filter(function (key) { return !people[key].crawledAt; }).length;
    // Repeated names that the crawl proved to be different people.
    var namesakes = inView.filter(function (key) {
      return (people[key].homonimos || []).length > 0;
    }).length;

    statsEl.innerHTML =
      '<li><div>' + inView.length + '</div><span>people</span></li>' +
      '<li><div>' + (maxDepth + 1) + '</div><span>levels</span></li>' +
      '<li><div>' + withReports + '</div><span>with direct reports</span></li>' +
      (notOpened
        ? '<li class="attention" title="These people showed up in a list, but their profile was not opened. If they have a team, it is not here."><div>' +
          notOpened + '</div><span>' +
          (notOpened > 1 ? 'profiles not opened' : 'profile not opened') + '</span></li>'
        : '') +
      (namesakes
        ? '<li title="Different people who have the same name on screen. They were told apart by e-mail — they are not duplicate rows."><div>' +
          namesakes + '</div><span>' +
          (namesakes > 1 ? 'repeated names' : 'repeated name') + '</span></li>'
        : '');

    var when = graph.generatedAt ? new Date(graph.generatedAt).toLocaleString('en-US') : '';
    var crawled = keys.some(function (key) { return people[key].crawledAt; });
    subEl.textContent = (crawled
      ? 'Collected from Teams starting from ' + (graph.seed || 'a seed person')
      : 'Imported from a spreadsheet') + (when ? ' on ' + when + '.' : '.');

    updateFocus();

    nodes = Array.prototype.slice.call(treeEl.querySelectorAll('.node'));
    byKey = {};
    nodes.forEach(function (node) { byKey[node.dataset.key] = node; });
    applyFilter();
    buildGraph();
    drawData();
  }

  /* A crooked graph must not wipe the screen silently.
     The render used to break inside an empty .catch(): nothing appeared, nothing
     was said, and the only clue was the browser console -- which whoever uses
     this does not open. If it fails again, at least the person knows what
     happened and that the data is saved. */
  /* Live mode hangs here what has to happen after every drawing --
     today, updating the bar that summarizes the existing org chart. It stays
     an empty hook for the static file, which has no crawl panel. */
  var afterRender = function () {};

  function safeRender() {
    try {
      render();
      afterRender();
    } catch (error) {
      treeEl.innerHTML = '';
      statsEl.innerHTML = '';
      emptyEl.hidden = false;
      emptyEl.textContent = 'I could not draw the org chart on this screen (' +
        ((error && error.message) || error) + '). What was collected is saved: ' +
        'the "Export CSV" button still works.';
    }
  }

  /* --- reporting line --- */
  function clearThread() {
    nodes.forEach(function (node) { node.classList.remove('lit', 'thru', 'target'); });
  }

  function lightThread(node) {
    clearThread();
    node.classList.add('target');
    var current = node;
    var guard = 0;
    while (current && guard++ < 200) {
      current.classList.add('lit');
      // Siblings above carry the line from the manager's elbow down to here.
      for (var sib = current.previousElementSibling; sib; sib = sib.previousElementSibling) {
        sib.classList.add('thru');
      }
      current = current.dataset.parent ? byKey[current.dataset.parent] : null;
    }
  }

  treeEl.addEventListener('mouseover', function (event) {
    var row = event.target.closest('.row');
    if (row) lightThread(row.parentElement);
  });
  treeEl.addEventListener('mouseleave', clearThread);
  treeEl.addEventListener('focusin', function (event) {
    var row = event.target.closest('.row');
    if (row) lightThread(row.parentElement);
  });
  treeEl.addEventListener('click', function (event) {
    var toggle = event.target.closest('.toggle');
    if (!toggle || toggle.tagName !== 'BUTTON') return;
    var node = toggle.closest('.node');
    var collapsed = node.classList.toggle('collapsed');
    toggle.setAttribute('aria-expanded', String(!collapsed));
  });

  /* --- filter --- */
  function applyFilter() {
    var term = searchEl.value.trim().toLowerCase();
    searchTerm = term;
    energy = Math.max(energy, 0.08);   // redraws the graph with the new highlight
    if (!term) {
      nodes.forEach(function (node) { node.classList.remove('hidden'); });
      return;
    }
    nodes.forEach(function (node) { node.classList.add('hidden'); });
    nodes.forEach(function (node) {
      if (node.dataset.search.indexOf(term) === -1) return;
      var current = node;
      var guard = 0;
      while (current && guard++ < 200) {
        current.classList.remove('hidden', 'collapsed');
        current = current.dataset.parent ? byKey[current.dataset.parent] : null;
      }
    });
    centerOnSearch(term);
  }
  searchEl.addEventListener('input', applyFilter);

  /* Finding someone is only half of it: in a large graph the lit-up person may
     be off screen, and the highlight is no use. The camera goes to the first
     result -- without touching the zoom, which is the choice of whoever is looking. */
  function centerOnSearch(term) {
    if (!term || mode !== 'graph') return;
    for (var i = 0; i < gnodes.length; i++) {
      if (matches(gnodes[i])) {
        cam.x = -gnodes[i].x * cam.k;
        cam.y = -gnodes[i].y * cam.k;
        return;
      }
    }
  }

  /* --- CSV export ---
     ';' separator and BOM because Excel in pt-BR opens it that way without asking.
     src/importCsv.js accepts ';' and ',', so the file can come back in. */
  var COLUMNS = [
    ['name', function (p) { return p.displayName; }],
    ['email', function (p) { return p.email; }],
    // The only unique field AND always filled in: names repeat and e-mail only
    // exists when the profile was opened. Links the person's row to the manager's row.
    ['key', function (p, g, k) { return k; }],
    ['job_title', function (p) { return p.jobTitle; }],
    ['phone', function (p) { return p.phone; }],
    ['phone_type', function (p) { return p.phoneLabel; }],
    ['department', function (p) { return p.department; }],
    ['office', function (p) { return p.officeLocation; }],
    ['company', function (p) { return p.company; }],
    // One column per kind of data. The old "manager" column carried an e-mail when there was one
    // and the internal identifier when there was not — in the spreadsheet it looked like an
    // e-mail column that sometimes repeated the name. Empty tells the truth; the wrong kind does not.
    ['manager_name', function (p, g) { var m = g.people[p.managerKey]; return m ? m.displayName : ''; }],
    ['manager_email', function (p, g) { var m = g.people[p.managerKey]; return m ? m.email : ''; }],
    ['manager_key', function (p) { return p.managerKey; }],
    ['direct_reports', function (p) { return (p.directReports || []).length; }],
    ['total_below', function (p, g, k) { return totalBelow[k] || 0; }],
    // Columns for spreadsheet analysis. The idea is to answer in the pivot table,
    // without needing a dashboard of our own:
    //   levels_to_top  -> compare depth across areas
    //   top_leader     -> group the organization by first-level leadership
    //   manager_span   -> find who sits under an overloaded manager
    ['levels_to_top', function (p, g, k) { return heightAbove[k] || 0; }],
    ['top_leader', function (p, g, k) {
      var top = g.people[rootOf[k]];
      return top ? (top.displayName || rootOf[k]) : '';
    }],
    ['manager_span', function (p, g) {
      var manager = g.people[p.managerKey];
      return manager ? (manager.directReports || []).length : '';
    }],
    ['profile_opened', function (p) { return p.crawledAt ? 'yes' : 'no'; }],
    // Without this column, two rows with the same name in Excel look like a duplicate
    // — and the "cleanup" would delete a person.
    ['duplicate_name', function (p) { return (p.homonimos || []).length ? 'yes' : 'no'; }],
    // Distance to the crawl's SEED, not to the top of the company. The old name
    // was just "level" and invited confusion with the hierarchical level.
    ['crawl_level', function (p) { return p.depth; }],
    ['collected_at', function (p) { return p.crawledAt; }],
    ['error', function (p) { return p.error; }],
    ['extra_fields', function (p) {
      return Object.keys(p.campos || {}).map(function (k) { return k + '=' + p.campos[k]; }).join(' | ');
    }]
  ];

  // Excel evaluates as a formula every cell that starts with = + - @, and a
  // Brazilian phone number starts with "+55". The apostrophe forces text and does not
  // show in the spreadsheet; src/importCsv.js takes it back out when reading.
  function csvCell(value) {
    var text = value == null ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return /[";\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  function buildCsv() {
    var people = graph.people || {};
    var lines = [COLUMNS.map(function (c) { return c[0]; }).join(';')];
    Object.keys(people).sort().forEach(function (key) {
      lines.push(COLUMNS.map(function (c) { return csvCell(c[1](people[key], graph, key)); }).join(';'));
    });
    return '﻿' + lines.join('\r\n') + '\r\n';
  }

  var exportEl = document.getElementById('export');

  /**
   * A message on the button itself: an export that failed used to say nothing.
   *
   * The original text is saved ONCE. Without that, a second notice during the
   * first would save "Generating..." as if it were the button's label.
   */
  var exportLabel = exportEl.textContent;
  var exportTimer;

  function restoreButton() {
    clearTimeout(exportTimer);
    exportEl.textContent = exportLabel;
    exportEl.disabled = false;
  }

  function noticeOnButton(text, hold) {
    clearTimeout(exportTimer);
    exportEl.textContent = text;
    exportEl.disabled = true;
    // "hold" is for the progress notice, which only goes away when it finishes.
    if (!hold) exportTimer = setTimeout(restoreButton, 2500);
  }

  /** Delivers ready-made text as a file, without leaving the page. */
  function download(text) {
    // toCsv starts with a BOM, but Response.text() strips it while decoding
    // UTF-8 (v0.3.1 lost it the same way). Without it Excel reads the file as
    // ANSI and accented names come out garbled, so put it back.
    if (text.charCodeAt(0) !== 0xfeff) text = '﻿' + text;
    var url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8;' }));
    var link = document.createElement('a');
    link.href = url;
    link.download = 'org-chart.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Revoking right away cancelled the download before it started, and the
    // file is as large as the org chart is large.
    setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
  }

  exportEl.addEventListener('click', function () {
    if (Object.keys(graph.people || {}).length === 0) {
      noticeOnButton('Nothing to export');
      return;
    }

    // Without a server (a loose HTML file), the CSV is built right here.
    if (MODE !== 'live') {
      try {
        download(buildCsv());
      } catch (e) {
        noticeOnButton('Failed: ' + (e && e.message ? e.message : 'error'));
      }
      return;
    }

    // With a server, it builds the CSV -- the same generator as npm run
    // export:csv, so the two files never diverge.
    //
    // Fetched with fetch, NOT by navigating to /api/csv: navigating replaces the
    // whole page, and any problem along the way (a stopped server, for
    // example) left the person on the browser's error screen, with the app
    // lost. Here, the worst case is a message on the button.
    noticeOnButton('Generating...', true);
    fetch('/api/csv')
      .then(function (r) {
        if (r.status === 409) throw new Error('Nothing to export');
        if (!r.ok) throw new Error('Server responded ' + r.status);
        return r.text();
      })
      .then(function (text) {
        download(text);
        restoreButton();
      })
      .catch(function (e) {
        // fetch only rejects when there was no response: stopped server, cut
        // network. The person needs to know it is that, and not "the button does
        // nothing" or an error screen in place of the app.
        noticeOnButton(e && e.message === 'Failed to fetch' ? 'Extension stopped' : (e.message || 'Failed'));
      });
  });

  /* --- extension additions: JSON export and full-tab view --- */
  var exportJsonEl = document.getElementById('export-json');
  var openFullEl = document.getElementById('open-full');

  /* The raw graph (org.json) as a file. Fetched from the router like the CSV, so
     what is downloaded is what is stored, not what happens to be drawn. */
  function saveFile(filename, blob) {
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
  }

  function wireExport(button, path, fallbackName, mime) {
    if (!button) return;
    var label = button.textContent;
    button.addEventListener('click', function () {
      if (Object.keys(graph.people || {}).length === 0) {
        button.textContent = 'Nothing to export';
        setTimeout(function () { button.textContent = label; }, 2500);
        return;
      }
      button.disabled = true;
      button.textContent = 'Generating...';
      fetch(path)
        .then(function (r) {
          if (r.status === 409) throw new Error('Nothing to export');
          if (!r.ok) throw new Error('Server responded ' + r.status);
          var name = fallbackName;
          var match = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') || '');
          if (match) name = match[1];
          return r.blob().then(function (blob) { return { blob: blob, name: name }; });
        })
        .then(function (file) {
          saveFile(file.name, file.blob);
          button.disabled = false;
          button.textContent = label;
        })
        .catch(function (e) {
          button.disabled = false;
          button.textContent = (e && e.message) || 'Failed';
          setTimeout(function () { button.textContent = label; }, 2500);
        });
    });
  }

  wireExport(document.getElementById('export-cheatsheet'), '/api/cheatsheet', 'organigram.html', 'text/html');
  wireExport(document.getElementById('export-xlsx'), '/api/xlsx', 'organigram.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');

  exportJsonEl.addEventListener('click', function () {
    if (Object.keys(graph.people || {}).length === 0) {
      noticeOnButton('Nothing to export');
      return;
    }
    fetch('/api/org')
      .then(function (r) { return r.text(); })
      .then(function (text) {
        var url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8;' }));
        var link = document.createElement('a');
        link.href = url;
        link.download = 'org.json';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
      })
      .catch(function (e) { noticeOnButton((e && e.message) || 'Failed'); });
  });

  /* The side panel is narrow; the graph is better in a tab. */
  openFullEl.addEventListener('click', function () {
    if (window.chrome && chrome.tabs) chrome.tabs.create({ url: chrome.runtime.getURL('app.html') });
    else window.open('app.html', '_blank');
  });

  /* --- live mode: start a crawl and follow the progress --- */
  if (MODE === 'live') {
    var form = document.getElementById('crawl-form');
    var button = document.getElementById('start');
    var progressEl = document.getElementById('progress');
    var stopButton = document.getElementById('stop');
    var summaryEl = document.getElementById('summary');
    var summaryText = document.getElementById('summary-text');
    var recrawlBtn = document.getElementById('recrawl');
    var runEl = document.getElementById('run');
    var stateEl = document.getElementById('state');
    var timeEl = document.getElementById('time');
    var nowEl = document.getElementById('now');
    var pulseEl = document.getElementById('pulse');
    var showDetails = document.getElementById('show-details');
    var inProgress = false;
    var clock = null;
    var startedAt = 0;

    /* --- companies -----------------------------------------------------
       The list comes from /api/companies, which reads what exists on disk. There
       is no catalog: each person has the companies they created themselves, and
       switching company switches the data folder AND the Chrome profile on the other side. */
    var barEl = document.getElementById('company-bar');
    var markEl = document.getElementById('company-mark');
    var companyNameEl = document.getElementById('company-name');
    var companyMetaEl = document.getElementById('company-meta');
    var switchBtn = document.getElementById('switch-company');
    var companiesEl = document.getElementById('companies');
    var introEl = document.getElementById('companies-intro');
    var gridEl = document.getElementById('companies-grid');
    var companyForm = document.getElementById('company-form');
    var companyNew = document.getElementById('company-new');
    var companies = [];
    var currentCompany = null;
    var listOpen = false;

    /* A color taken from the name itself: the same company always gets the same hue,
       so the list is recognizable at a glance even without any logo. */
    function hueOf(text) {
      var h = 0;
      for (var i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) % 360;
      return h;
    }

    function monogram(name) {
      var parts = String(name).trim().split(/\s+/).filter(Boolean);
      if (!parts.length) return '?';
      if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
      return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
    }

    /* The client's logo when it could be captured at login; a monogram when it
       could not -- and not an empty square, which would look like a stuck load. */
    function paintMark(el, company, large) {
      el.className = 'mark' + (large ? ' mark--large' : '');
      el.style.setProperty('--hue', hueOf(company.slug));
      if (company.hasLogo) {
        el.classList.add('mark--image');
        var logoUrl = '/api/companies/' + encodeURIComponent(company.slug) + '/logo';
        el.style.backgroundImage = 'url("' + logoUrl + '")';
        el.textContent = '';
        /* Extension: logo capture is not ported, so the route answers 404. A CSS
           background that fails to load leaves an empty square, so the image is
           probed first and the monogram comes back if it does not load. */
        var probe = new Image();
        probe.onerror = function () {
          el.classList.remove('mark--image');
          el.style.backgroundImage = '';
          el.textContent = monogram(company.name);
        };
        probe.src = logoUrl;
      } else {
        el.style.backgroundImage = '';
        el.textContent = monogram(company.name);
      }
    }

    function whenWas(iso) {
      if (!iso) return '';
      var d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      return d.toLocaleDateString('en-US') + ' ' + twoDigits(d.getHours()) + ':' + twoDigits(d.getMinutes());
    }

    /* "Not crawled yet" and "crawled and found nobody" cannot become the same
       sentence: the second case is a problem to investigate. */
    function describe(company) {
      if (!company.crawled) return 'not crawled yet';
      if (!company.people) return 'crawled, no people found';
      var when = whenWas(company.lastCrawl);
      return plural(company.people, 'person', 'people') + (when ? ' · ' + when : '');
    }

    function notice(text) { introEl.textContent = text; }

    /* Every response goes through here: without this, a 409 from the server would
       become a silent success and the screen would show the wrong company. */
    function asJson(response) {
      return response.json().then(function (body) {
        if (!response.ok) throw new Error(body.error || 'it did not work');
        return body;
      });
    }

    function buildCard(company) {
      var active = currentCompany && company.slug === currentCompany.slug;
      var card = document.createElement('div');
      card.className = 'company-card';
      card.setAttribute('aria-current', active ? 'true' : 'false');

      var mark = document.createElement('span');
      paintMark(mark, company, true);
      card.appendChild(mark);

      var body = document.createElement('div');
      body.className = 'company-card__body';

      var name = document.createElement('button');
      name.type = 'button';
      name.className = 'company-card__name';
      // textContent, never innerHTML: the name is typed by whoever uses this, and a
      // name with "<img onerror=...>" would become code running on the page itself.
      name.textContent = company.name;
      name.title = active ? 'Company in use' : 'Use this company';
      if (active) name.disabled = true;
      else name.addEventListener('click', function () { switchTo(company.slug); });
      body.appendChild(name);

      var meta = document.createElement('span');
      meta.className = 'company-card__meta' + (company.crawled ? '' : ' company-card__meta--new');
      meta.textContent = describe(company);
      body.appendChild(meta);

      var actions = document.createElement('div');
      actions.className = 'company-card__actions';

      var rename = document.createElement('button');
      rename.type = 'button';
      rename.textContent = 'rename';
      rename.addEventListener('click', function () {
        var newName = window.prompt('New name for this company:', company.name);
        if (newName === null) return;
        request('rename', { slug: company.slug, name: newName });
      });
      actions.appendChild(rename);

      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'danger';
      remove.textContent = 'delete';
      remove.addEventListener('click', function () {
        // It disappears along with the org chart AND the login, with no trash. The sentence says both
        // things: "delete company" alone does not make clear that the crawl goes with it.
        var text = 'Delete "' + company.name + '"?\n\n' +
          'This deletes the collected org chart (' + plural(company.people, 'person', 'people') + ') and this company\'s Teams login. ' +
          'There is no undo.';
        if (!window.confirm(text)) return;
        request('remove', { slug: company.slug, confirm: true });
      });
      actions.appendChild(remove);

      body.appendChild(actions);
      card.appendChild(body);
      return card;
    }

    function drawCompanies() {
      gridEl.textContent = '';
      companies.forEach(function (company) { gridEl.appendChild(buildCard(company)); });

      barEl.hidden = !currentCompany;
      if (currentCompany) {
        paintMark(markEl, currentCompany, false);
        companyNameEl.textContent = currentCompany.name;
        companyMetaEl.textContent = describe(currentCompany);
      }

      // With no company at all there is nothing to hide behind a button: the list is
      // the first thing to do, so it already shows up open.
      companiesEl.hidden = Boolean(currentCompany) && !listOpen;
      notice(currentCompany
        ? 'Choose which company you want to look at. You are already logged in to each one.'
        : 'No company yet. Give the first client a name — Chrome then opens beside this window so you can sign in to their Teams.');

      switchBtn.setAttribute('aria-expanded', String(!companiesEl.hidden));
      switchBtn.textContent = companiesEl.hidden ? 'Switch company' : 'Close';
      updateSummary();
    }

    function loadCompanies() {
      return fetch('/api/companies')
        .then(function (r) { return r.json(); })
        .then(function (data) {
          companies = data.companies || [];
          currentCompany = null;
          companies.forEach(function (c) { if (c.slug === data.active) currentCompany = c; });
          drawCompanies();
          showActiveCompany();
        })
        .catch(function (error) { notice(explain(error)); });
    }

    /* The one-line notice under the crawl form: whose data this crawl will write to. */
    function showActiveCompany() {
      var el = document.getElementById('crawl-company');
      if (el) el.textContent = currentCompany ? currentCompany.name : '(none: create a company first)';
      // The editor belongs to the active company: reload it when that changes.
      if (advancedEl && advancedEl.open && (currentCompany ? currentCompany.slug : null) !== advancedSlug) advancedLoad();
    }

    /* --- Advanced: Teams language and labels -------------------------------
       The company's selectors override, as JSON. Everything the server says
       (validation messages, the effective config) is text that may echo what the
       user typed, so it only goes onto the page through esc() / textContent. */
    var advancedEl = document.getElementById('advanced');
    var advancedJson = document.getElementById('advanced-json');
    var advancedMessage = document.getElementById('advanced-message');
    var advancedEffective = document.getElementById('advanced-effective');
    var advancedBuiltin = document.getElementById('advanced-builtin');
    var advancedCompanyEl = document.getElementById('advanced-company');
    var advancedSlug = null;

    function advancedSay(text, kind) {
      advancedMessage.innerHTML = text ? '<span class="' + esc(kind || '') + '">' + esc(text) + '</span>' : '';
    }

    function advancedUrl() {
      return '/api/companies/' + encodeURIComponent(advancedSlug) + '/selectors';
    }

    function advancedShow(data, note) {
      var override = data.override || {};
      advancedJson.value = Object.keys(override).length ? JSON.stringify(override, null, 2) : '{}';
      advancedEffective.textContent = JSON.stringify(data.effective || {}, null, 2);
      var warnings = (data.warnings || []).length ? ' Note: ' + data.warnings.join('; ') + '.' : '';
      advancedSay((note || '') + warnings, 'advanced__ok');
    }

    function advancedLoad() {
      advancedCompanyEl.textContent = currentCompany ? currentCompany.name : 'this company';
      advancedSlug = currentCompany ? currentCompany.slug : null;
      advancedEffective.hidden = true;
      advancedBuiltin.setAttribute('aria-expanded', 'false');
      advancedBuiltin.textContent = 'Show built-in labels';
      if (!advancedSlug) {
        advancedJson.value = '{}';
        advancedSay('Create or choose a company first: the labels are saved per company.');
        return Promise.resolve();
      }
      return fetch(advancedUrl()).then(asJson)
        .then(function (data) { advancedShow(data, ''); })
        .catch(function (error) { advancedSay(explain(error), 'advanced__error'); });
    }

    function advancedSave(text, note) {
      if (!advancedSlug) return advancedSay('Create or choose a company first.', 'advanced__error');
      return fetch(advancedUrl(), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: text })
        .then(asJson)
        .then(function (data) { advancedShow(data, data.cleared ? 'Override cleared: the built-in labels are used.' : note); })
        .catch(function (error) { advancedSay(explain(error), 'advanced__error'); });
    }

    advancedEl.addEventListener('toggle', function () { if (advancedEl.open) advancedLoad(); });
    document.getElementById('advanced-save').addEventListener('click', function () {
      advancedSave(advancedJson.value, 'Saved. The next crawl uses it.');
    });
    document.getElementById('advanced-reset').addEventListener('click', function () {
      advancedSave('null', '');
    });
    advancedBuiltin.addEventListener('click', function () {
      var open = advancedEffective.hidden;
      advancedEffective.hidden = !open;
      advancedBuiltin.setAttribute('aria-expanded', String(open));
      advancedBuiltin.textContent = open ? 'Hide built-in labels' : 'Show built-in labels';
    });

    function request(action, body) {
      return fetch('/api/companies/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {})
      })
        .then(asJson)
        .then(function () {
          listOpen = action === 'rename' || action === 'remove';
          return loadCompanies();
        })
        .then(function () {
          // Switching company closes the previous client's Chrome: the new
          // one's opens beside this window, on its own login.
          if (action === 'new' || action === 'active') openTeamsBeside();
          refresh();
        })
        .catch(function (error) { notice(explain(error)); });
    }

    function switchTo(slug) {
      // The graph on screen belongs to another client: it goes away now, not
      // after the response arrives, so nobody reads the wrong org chart in between.
      graph = { people: {} };
      safeRender();
      listOpen = false;
      return request('active', { slug: slug });
    }

    switchBtn.addEventListener('click', function () {
      listOpen = companiesEl.hidden;
      drawCompanies();
    });

    companyForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var name = companyNew.value.trim();
      if (!name) return;
      listOpen = false;
      request('new', { name: name }).then(function () { companyNew.value = ''; });
    });

    /* say() and now() take HTML: every value inside them goes through esc(). */
    function say(message, kind) {
      var line = document.createElement('div');
      if (kind) line.className = kind;
      line.innerHTML = message;
      progressEl.appendChild(line);
      progressEl.scrollTop = progressEl.scrollHeight;
    }

    /* State on one line, in place of "look for it in the wall of text". */
    function setState(text, tone) {
      stateEl.textContent = text;
      stateEl.className = 'run__state' + (tone ? ' ' + tone : '');
    }

    function now(html) { nowEl.innerHTML = html; }

    function twoDigits(n) { return (n < 10 ? '0' : '') + n; }

    function tickTime() {
      var s = Math.floor((Date.now() - startedAt) / 1000);
      timeEl.textContent = twoDigits(Math.floor(s / 60)) + ':' + twoDigits(s % 60);
    }

    /* Whoever waits for a crawl of hours needs to know it did not freeze. The
       clock and the pulse say that without requiring reading a log. */
    function clockOn(on) {
      if (clock) { clearInterval(clock); clock = null; }
      pulseEl.hidden = !on;
      if (!on) return;
      startedAt = Date.now();
      tickTime();
      clock = setInterval(tickTime, 1000);
    }

    function running(isRunning) {
      inProgress = isRunning;
      button.disabled = isRunning;
      button.textContent = isRunning ? 'Collecting...' : 'Generate org chart';
      stopButton.hidden = !isRunning;
      // Switching company in the middle of a crawl would switch the destination folder with the
      // crawler writing into it. The server refuses too; here it is so the button
      // does not look available.
      switchBtn.disabled = isRunning;
      clockOn(isRunning);
      updateSummary();
    }

    /* The form takes up the whole first screen. Once there is an org chart to
       look at, it becomes a line and gives the space back to the result --
       which is the reason the person is here. */
    function updateSummary() {
      var count = Object.keys((graph && graph.people) || {}).length;
      // During the crawl the form leaves too: it accepts nothing while it
      // runs and would only push the progress and the result below the fold.
      // With no company chosen there is nowhere to store the result, so the
      // crawl form does not show -- and the company list takes its place.
      form.hidden = inProgress || count > 0 || !currentCompany;
      summaryEl.hidden = inProgress || count === 0;
      if (summaryEl.hidden) return;
      summaryText.innerHTML = '<b>' + plural(count, 'person', 'people') +
        '</b> in the org chart below.';
    }
    afterRender = updateSummary;

    recrawlBtn.addEventListener('click', function () {
      summaryEl.hidden = true;
      form.hidden = false;
      document.getElementById('seed').focus();
    });

    showDetails.addEventListener('click', function () {
      var opening = progressEl.hidden;
      progressEl.hidden = !opening;
      showDetails.setAttribute('aria-expanded', String(opening));
      showDetails.textContent = opening ? 'hide the step by step' : 'show the step by step';
      if (opening) progressEl.scrollTop = progressEl.scrollHeight;
    });

    function listen() {
      var source = new EventSource('/api/progress');

      source.onmessage = function (event) {
        var data = JSON.parse(event.data);

        if (data.type === 'visit') {
          setState('Collecting');
          now('<b>' + esc(plural(data.visited, 'person', 'people')) + ' read</b> &middot; level ' + esc(data.depth) +
            ' &middot; now at ' + esc(data.label));
          say('[' + esc(data.visited) + '/' + esc(data.maxPeople) + '] level ' + esc(data.depth) + ': <b>' + esc(data.label) + '</b>');
        } else if (data.type === 'step') {
          say('&nbsp;&nbsp;&nbsp;<span class="dim">' + esc(data.message) + '</span>');
        } else if (data.type === 'found') {
          say('&nbsp;&nbsp;&nbsp;' + esc(data.people) + ' people in the response, ' + esc(data.reports) + ' direct reports');
        } else if (data.type === 'skip') {
          say('&nbsp;&nbsp;&nbsp;skipped: ' + esc(data.reason), 'bad');
        } else if (data.type === 'log') {
          say(esc(data.message));
        } else if (data.type === 'warning') {
          // Something the person must see (a failed save) while the crawl carries on.
          say(esc(data.message), 'bad');
        } else if (data.type === 'error') {
          setState('Stopped with an error', 'bad');
          now(esc(data.message));
          say(esc(data.message), 'bad');
          running(false);
          source.close();
          // The crawl ended and the server closed its Chrome.
          placeWindow(false);
        } else if (data.type === 'done') {
          setState('Done', 'good');
          // The summary bar, right above, says the total. Repeating it here would only
          // make two stacked cards saying the same sentence.
          now(data.remaining
            ? '<b>' + esc(data.remaining) + '</b> person(s) were left in the queue: run again to continue from where it stopped.'
            : '');
          say('Done: ' + esc(data.total) + ' people in the graph' +
            (data.remaining ? ', ' + esc(data.remaining) + ' still in the queue' : '') + '.', 'good');
          running(false);
          source.close();
          placeWindow(false);
          refresh();
        } else if (data.type === 'graph') {
          refresh();
        } else if (data.type === 'company') {
          loadCompanies();
        }
      };

      // The progress connection dropped in the middle of a crawl. The panel used to just stop
      // writing, and whoever was watching did not know whether it had finished, frozen
      // or died -- with an unlimited crawl lasting hours, that is the difference
      // between waiting and starting over.
      source.onerror = function () {
        source.close();
        setState('Lost contact', 'bad');
        now('What had already been collected is saved. Reopen the side panel to continue.');
        running(false);
        say('Lost contact with the crawler. What had already been collected is saved: ' +
          'reopen the side panel and run again.', 'bad');
      };
    }

    /**
     * Translates the browser's network failure.
     *
     * fetch only rejects when there was NO response: the black window was closed,
     * the process died, the machine hibernated. "TypeError: Failed to fetch" on the
     * screen of someone who does not program says nothing -- and that is the cause in
     * nearly 100% of cases, because the app is local.
     */
    function explain(error) {
      var text = String((error && error.message) || error);
      if (/failed to fetch|networkerror|load failed/i.test(text)) {
        return 'The extension page lost its connection to the background. Close and reopen the side panel.';
      }
      return text;
    }

    function refresh() {
      fetch('/api/org')
        .then(function (response) { return response.json(); })
        // Silent on purpose: refresh runs by itself after the crawl, and a
        // notice here would show on top of the error that submit already showed. The
        // catch covers only the fetch -- drawing stays out, otherwise a drawing error
        // disappears along with the network failure, which is what happened.
        .catch(function () { return undefined; })
        .then(function (data) {
          if (data) graph = data;
          safeRender();
          if (mode === 'organigram') showOrganigram();
        });
    }

    // "Start from" is remembered between sessions. localStorage can throw (blocked storage),
    // and the form works without it.
    var START_KEY = 'toc-start-from';
    var startFromEl = document.getElementById('startfrom');
    try {
      var savedStart = localStorage.getItem(START_KEY);
      var hasOption = Array.prototype.some.call(startFromEl.options, function (o) { return o.value === savedStart; });
      if (hasOption) startFromEl.value = savedStart;
    } catch (e) { /* not remembered */ }
    startFromEl.addEventListener('change', function () {
      try { localStorage.setItem(START_KEY, startFromEl.value); } catch (e) { /* not remembered */ }
    });

    function applyPending(pending) {
      if (!pending || !pending.seed || applyPending.used) return;
      applyPending.used = true;
      document.getElementById('seed').value = pending.seed;
      var depthEl = document.getElementById('depth');
      if (pending.depth && Array.prototype.some.call(depthEl.options, function (o) { return o.value === String(pending.depth); })) {
        depthEl.value = String(pending.depth);
      }
      if (pending.startFrom != null && Array.prototype.some.call(startFromEl.options, function (o) { return o.value === String(pending.startFrom); })) {
        startFromEl.value = String(pending.startFrom);
      }
      document.getElementById('full').checked = pending.full !== false;
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }
    if (window.chrome && chrome.storage && chrome.storage.session && typeof chrome.storage.session.get === 'function') {
      chrome.storage.session.get('pending-capture').then(function (bag) {
        var pending = bag && bag['pending-capture'];
        if (!pending) return;
        chrome.storage.session.remove('pending-capture');
        applyPending(pending);
      }).catch(function () {});
    }
    if (window.chrome && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(function (message) {
        if (!message || message.type !== 'toc-pending-capture') return;
        applyPending(message.capture);
      });
    }

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var seed = document.getElementById('seed').value.trim();
      if (!seed) return;

      // "No limit" goes as text: the server translates it into infinite
      // depth. Number('unlimited') would be NaN and silently become the default.
      var level = document.getElementById('depth').value;

      progressEl.innerHTML = '';
      runEl.hidden = false;
      // Back to the left half: the crawl's Chrome opens on the right.
      placeWindow(true);
      running(true);
      setState('Preparing');
      now('Looking for your Teams tab. If the Teams login screen appears, sign in with your account.');
      say('Preparing the Teams tab. If the Teams login screen appears, sign in with your account.');

      fetch('/api/crawl', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seed: seed,
          depth: level === 'unlimited' ? 'unlimited' : Number(level),
          startFrom: startFromEl.value === 'top' ? 'top' : Number(startFromEl.value),
          full: document.getElementById('full').checked,
          fresh: document.getElementById('fresh').checked,
          placement: placement()
        })
      })
        .then(function (response) { return response.json().then(function (b) { return { ok: response.ok, body: b }; }); })
        .then(function (result) {
          if (!result.ok) {
            setState('Did not start', 'bad');
            now(esc(result.body.error || 'could not start'));
            say(esc(result.body.error || 'could not start'), 'bad');
            running(false);
            return;
          }
          listen();
        })
        .catch(function (error) {
          setState('Did not start', 'bad');
          now(esc(explain(error)));
          say(esc(explain(error)), 'bad');
          running(false);
        });
    });

    stopButton.addEventListener('click', function () {
      fetch('/api/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      }).catch(function (error) {
        say(esc(explain(error)), 'bad');
      });
      setState('Stopping');
      now('I will stop after the current person. What was already collected is saved.');
      say('Stopping after the current person...');
    });

    /*
     * In its own window, the app opens with Teams beside it, not only when a
     * crawl starts: whoever opens the tool sees both windows side by side from
     * the first second, and signs in to Teams before asking for anything.
     * Without a company there is no profile to open yet.
     */
    function openTeamsBeside() {
      if (!APP_WINDOW || !currentCompany) return;
      placeWindow(true);
      fetch('/api/browser', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ placement: placement() })
      }).catch(function () {
        // The crawl opens Chrome on its own anyway.
      });
    }

    loadCompanies().then(openTeamsBeside);
    refresh();
  }

  /* --- force graph, Obsidian style ---
     Our own simulation on a canvas: repulsion between all nodes, springs on the
     reporting relations and a slight pull to the center. No external library,
     so the file keeps opening offline with a double click. */
  var canvas = document.getElementById('graph-canvas');
  var ctx = canvas.getContext('2d');
  var stage = document.getElementById('stage');
  var nodePanel = document.getElementById('node-panel');
  var gnodes = [], edges = [], byGKey = {}, neighbors = {};
  var cam = { x: 0, y: 0, k: 1 };
  var dragging = null, panFrom = null, hoverNode = null, selected = null;
  var energy = 1, looping = false, mode = 'organigram', needsFit = false;
  var searchTerm = '', chain = {};
  // Branches closed by hand. It lives outside render because it is the choice of
  // whoever is looking, and must not be lost when a new crawl redraws the graph.
  var collapsedBranches = {};

  /**
   * Wipes from the screen and from memory everything that came from the previous graph.
   *
   * It clears the drawing AND the state: without zeroing `gnodes`, a view switch right
   * afterwards would redraw the same people. The attribute on the body lets the CSS
   * hide the whole stage without fighting the view switcher, which controls the
   * same elements through the hidden attribute.
   */
  function emptyStage() {
    document.body.setAttribute('data-empty', '1');
    gnodes = [];
    edges = [];
    byGKey = {};
    neighbors = {};
    collapsedBranches = {};
    chain = {};
    selected = null;
    hoverNode = null;
    searchTerm = '';
    if (searchEl) searchEl.value = '';
    if (nodePanel) nodePanel.hidden = true;
    if (ctx && canvas.width && canvas.height) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  /* Walks down from each collapsed person and returns who leaves the screen,
     plus how many left because of each one -- that is the number the "+N"
     bubble shows. The 20000-step guard is the same protection against a
     management loop that the rest of the file uses. */
  function hideBranches(people, universe) {
    var hiddenKeys = {}, counts = {};
    Object.keys(collapsedBranches).forEach(function (root) {
      if (!collapsedBranches[root] || !universe[root] || !people[root]) return;
      var queue = (people[root].directReports || []).slice();
      var seenKeys = {}, guard = 0;
      while (queue.length && guard++ < 20000) {
        var key = queue.shift();
        if (!people[key] || !universe[key] || seenKeys[key] || key === root) continue;
        seenKeys[key] = true;
        hiddenKeys[key] = true;
        (people[key].directReports || []).forEach(function (f) { queue.push(f); });
      }
      counts[root] = Object.keys(seenKeys).length;
    });
    return { hidden: hiddenKeys, counts: counts };
  }

  function buildGraph() {
    var people = graph.people || {};
    // The graph draws the same set as the tree: two views of the same
    // cut, otherwise switching tabs would change the answer.
    var visible = visibleSet();
    var keys = Object.keys(people).filter(function (k) { return !visible || visible[k]; });
    if (keys.length === 0) keys = Object.keys(people);

    /* Collapsed branches leave the list here, before anything else: that way the layout, the
       physics and the framing already work only with what is on screen, instead of
       pushing invisible nodes around the canvas. */
    var universe = {};
    keys.forEach(function (k) { universe[k] = true; });
    var concealed = hideBranches(people, universe);
    keys = keys.filter(function (k) { return !concealed.hidden[k]; });

    var previous = {};
    gnodes.forEach(function (n) { previous[n.key] = n; });

    gnodes = keys.map(function (key, i) {
      var old = previous[key];
      if (old) return old;
      // Spiral by the golden angle: spreads well without overlapping at the start.
      var angle = i * 2.399963, radius = 26 * Math.sqrt(i + 1);
      return { key: key, x: Math.cos(angle) * radius, y: Math.sin(angle) * radius, vx: 0, vy: 0 };
    });

    byGKey = {};
    gnodes.forEach(function (n) { byGKey[n.key] = n; n.degree = 0; n.p = people[n.key]; });

    edges = [];
    neighbors = {};
    keys.forEach(function (key) {
      (people[key].directReports || []).forEach(function (target) {
        if (!byGKey[target] || !byGKey[key]) return;
        edges.push({ a: byGKey[key], b: byGKey[target] });
        byGKey[key].degree++; byGKey[target].degree++;
        (neighbors[key] = neighbors[key] || {})[target] = true;
        (neighbors[target] = neighbors[target] || {})[key] = true;
      });
    });

    gnodes.forEach(function (n) {
      n.r = 12 + Math.sqrt(n.degree) * 3.4;
      n.collapsed = Boolean(collapsedBranches[n.key]);
      n.hiddenCount = concealed.counts[n.key] || 0;
      // How many direct reports this person has WITHIN the current cut: it is what
      // decides whether they can be collapsed, not the total in the whole org chart.
      n.childrenOnScreen = ((n.p && n.p.directReports) || []).filter(function (f) {
        return byGKey[f];
      }).length;
      // The photo comes as a data URI inside the graph itself, so it loads instantly.
      if (n.p && safePhoto(n.p.photo) && !n.image) {
        n.image = new Image();
        n.image.src = safePhoto(n.p.photo);
      }
    });
    energy = 1;
    needsFit = true;
    if (!looping) { looping = true; requestAnimationFrame(loop); }
  }

  /** Fits everything on screen after the simulation settles. */
  function fitToScreen() {
    if (gnodes.length === 0) return;
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    gnodes.forEach(function (n) {
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    });
    var width = Math.max(maxX - minX, 1), height = Math.max(maxY - minY, 1);
    var w = stage.clientWidth, h = stage.clientHeight;
    cam.k = Math.min(2.5, Math.max(0.2, Math.min((w - 90) / width, (h - 90) / height)));
    cam.x = -((minX + maxX) / 2) * cam.k;
    cam.y = -((minY + maxY) / 2) * cam.k;
  }

  function physics() {
    var REPULSION = 2600, SPRING = 0.02, LENGTH = 130, CENTER = 0.004, DAMPING = 0.85;

    for (var i = 0; i < gnodes.length; i++) {
      var a = gnodes[i];
      for (var j = i + 1; j < gnodes.length; j++) {
        var b = gnodes[j];
        var dx = b.x - a.x, dy = b.y - a.y;
        var d2 = dx * dx + dy * dy;
        if (d2 > 160000) continue;      // too far: ignore, saves CPU
        if (d2 < 0.01) d2 = 0.01;
        var d = Math.sqrt(d2), f = REPULSION / d2;
        var fx = (dx / d) * f, fy = (dy / d) * f;
        a.vx -= fx; a.vy -= fy; b.vx += fx; b.vy += fy;
      }
    }

    edges.forEach(function (e) {
      var dx = e.b.x - e.a.x, dy = e.b.y - e.a.y;
      var d = Math.sqrt(dx * dx + dy * dy) || 0.01;
      var f = (d - LENGTH) * SPRING;
      var fx = (dx / d) * f, fy = (dy / d) * f;
      e.a.vx += fx; e.a.vy += fy; e.b.vx -= fx; e.b.vy -= fy;
    });

    gnodes.forEach(function (n) {
      if (n === dragging) { n.vx = 0; n.vy = 0; return; }
      n.vx -= n.x * CENTER; n.vy -= n.y * CENTER;
      n.vx *= DAMPING; n.vy *= DAMPING;
      n.x += n.vx * energy; n.y += n.vy * energy;
    });

    energy = Math.max(energy * 0.994, 0.03);
  }

  function color(name) { return getComputedStyle(document.body).getPropertyValue(name).trim(); }

  /** Does the person match what is written in the filter? */
  function matches(n) {
    if (!searchTerm || !n.p) return false;
    var p = n.p;
    return [p.displayName, p.email, p.phone, p.jobTitle, p.department, p.officeLocation, p.company]
      .filter(Boolean).join(' ').toLowerCase().indexOf(searchTerm) !== -1;
  }

  /** From the selected node to the root: the same reading the tree already offers. */
  function computeChain(n) {
    chain = {};
    var current = n, guard = 0;
    while (current && guard++ < 200) {
      chain[current.key] = true;
      var manager = current.p && current.p.managerKey;
      current = manager ? byGKey[manager] : null;
    }
  }

  function draw() {
    var w = stage.clientWidth, h = stage.clientHeight, dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.translate(w / 2 + cam.x, h / 2 + cam.y);
    ctx.scale(cam.k, cam.k);

    var spot = hoverNode || selected;
    var near = spot ? (neighbors[spot.key] || {}) : null;
    var railColor = color('--rail'), accentColor = color('--accent'), threadColor = color('--thread'), inkColor = color('--ink'), mutedColor = color('--muted');

    var matchColor = color('--match');

    edges.forEach(function (e) {
      var inChain = chain[e.a.key] && chain[e.b.key];
      var lit = inChain || (spot && (e.a === spot || e.b === spot));
      ctx.strokeStyle = lit ? threadColor : railColor;
      ctx.globalAlpha = spot ? (lit ? 1 : 0.2) : (inChain ? 1 : 0.7);
      ctx.lineWidth = (lit ? 2 : 1) / cam.k;

      var dx = e.b.x - e.a.x, dy = e.b.y - e.a.y;
      var d = Math.sqrt(dx * dx + dy * dy) || 1;
      var ux = dx / d, uy = dy / d;
      // The line stops at the edge of the target node, so the arrow fits.
      var fx = e.b.x - ux * (e.b.r + 3), fy = e.b.y - uy * (e.b.r + 3);

      ctx.beginPath();
      ctx.moveTo(e.a.x + ux * e.a.r, e.a.y + uy * e.a.r);
      ctx.lineTo(fx, fy);
      ctx.stroke();

      // Arrowhead: points from the manager to the direct report, so the direction of
      // reporting is readable without having to click anything.
      var t = 5 / cam.k;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath();
      ctx.moveTo(fx, fy);
      ctx.lineTo(fx - ux * t + uy * t * 0.55, fy - uy * t - ux * t * 0.55);
      ctx.lineTo(fx - ux * t - uy * t * 0.55, fy - uy * t + ux * t * 0.55);
      ctx.closePath();
      ctx.fill();
    });

    ctx.globalAlpha = 1;
    gnodes.forEach(function (n) {
      var emphasis = (spot && (n === spot || near[n.key])) || chain[n.key];
      var foundNow = matches(n);
      ctx.globalAlpha = foundNow ? 1 : (searchTerm ? 0.18 : (spot ? (emphasis ? 1 : 0.28) : 1));

      // Color stopped filling the node and became the RING: that way the role in the
      // hierarchy stays readable without covering the person's face.
      var roleColor = foundNow ? matchColor
        : chain[n.key] ? threadColor
        : (n.p && (n.p.directReports || []).length) ? accentColor
        : mutedColor;

      var radius = n.r * (n === hoverNode ? 1.14 : 1);
      var hasPhoto = n.image && n.image.complete && n.image.naturalWidth > 0;

      if (hasPhoto) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(n.x, n.y, radius, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(n.image, n.x - radius, n.y - radius, radius * 2, radius * 2);
        ctx.restore();
      } else {
        // No photo: a circle in the role color with the initials, so the node is never
        // empty and reading the graph does not depend on everyone having a photo.
        ctx.beginPath();
        ctx.arc(n.x, n.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = roleColor;
        ctx.globalAlpha *= 0.85;
        ctx.fill();
        ctx.globalAlpha = foundNow ? 1 : (searchTerm ? 0.18 : (spot ? (emphasis ? 1 : 0.28) : 1));

        if (n.p && radius * cam.k > 9) {
          ctx.font = '600 ' + (radius * 0.8) + 'px ui-sans-serif, -apple-system, sans-serif';
          ctx.fillStyle = color('--card');
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(initials(n.p), n.x, n.y + radius * 0.03);
          ctx.textBaseline = 'alphabetic';
        }
      }

      // Ring: role in the hierarchy, thicker when the person is highlighted.
      ctx.strokeStyle = roleColor;
      ctx.lineWidth = (foundNow || emphasis || n === selected ? 3 : 1.8) / cam.k;
      ctx.beginPath();
      ctx.arc(n.x, n.y, radius + 1 / cam.k, 0, Math.PI * 2);
      ctx.stroke();

      // Extra halo only for whoever matched the filter.
      if (foundNow) {
        ctx.globalAlpha *= 0.45;
        ctx.lineWidth = 2 / cam.k;
        ctx.beginPath();
        ctx.arc(n.x, n.y, radius + 6 / cam.k, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      /* Collapse bubble. Whoever is already collapsed shows "+N" all the time --
         it is the only clue that people are hidden there. Whoever is open only
         shows the "-" under the mouse: a sign on every manager, always visible,
         would fill the graph with noise nobody asked for. */
      var canCollapse = n.collapsed || (n === hoverNode && n.childrenOnScreen > 0);
      if (canCollapse) {
        var bubbleR = Math.max(7, radius * 0.46);
        var bx = n.x + radius * 0.76, by = n.y + radius * 0.76;
        n.bubble = { x: bx, y: by, r: bubbleR };
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(bx, by, bubbleR, 0, Math.PI * 2);
        ctx.fillStyle = n.collapsed ? threadColor : color('--card');
        ctx.fill();
        ctx.lineWidth = 1.5 / cam.k;
        ctx.strokeStyle = n.collapsed ? threadColor : mutedColor;
        ctx.stroke();
        ctx.fillStyle = n.collapsed ? color('--card') : inkColor;
        ctx.font = '600 ' + (bubbleR * (n.collapsed && n.hiddenCount > 9 ? 0.95 : 1.25)) + 'px ' + 'ui-sans-serif, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(n.collapsed ? '+' + n.hiddenCount : '−', bx, by);
        ctx.textBaseline = 'alphabetic';
      } else {
        n.bubble = null;
      }

      // Labeling everything turns into unreadable soup. As in Obsidian: hubs always have a
      // name, the rest shows up as you zoom in or hover.
      var showName = foundNow || emphasis || n === selected || n.degree >= 3 || cam.k > 1.5;
      if (showName && n.p) {
        var text = n.p.displayName || n.key;
        if (text.length > 26) text = text.slice(0, 25) + '…';
        // Two nodes with the same name are indistinguishable in the graph. The start of the
        // e-mail is what the crawl itself used to tell the two people apart.
        if ((n.p.homonimos || []).length && n.p.email) {
          text += ' (' + n.p.email.split('@')[0] + ')';
        }
        // "+12" = people below across all levels. Without it, someone who leads
        // a large area and someone who leads nobody look the same in the graph.
        if (totalBelow[n.key]) text += '  +' + totalBelow[n.key];
        ctx.font = (11 / cam.k) + 'px ui-sans-serif, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        // Halo in the background color: guarantees legibility even over edges and nodes.
        ctx.lineWidth = 3 / cam.k;
        ctx.strokeStyle = color('--card');
        ctx.strokeText(text, n.x, n.y + n.r + 15 / cam.k);
        ctx.fillStyle = foundNow ? matchColor : (emphasis || n === selected ? threadColor : inkColor);
        ctx.fillText(text, n.x, n.y + n.r + 15 / cam.k);
      }
    });

    /* Who manages whom, written on the link itself.
       The arrow already gave the direction, but only to those who know how to read an arrow — and
       the question asked while looking at the graph is "who does Larissa report to?". With the
       role written out, searching for a person answers that without clicking anything. Only on the
       links of whoever is in focus: on all of them, it would become a blur. */
    if (spot) {
      ctx.font = '600 ' + (10 / cam.k) + 'px ui-sans-serif, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      var cardColor = color('--card');

      // Someone who leads many people would get the same word written ten times around
      // their own node. There the arrow and the panel list already say the direction,
      // and the label that matters — who THIS person reports to — stays.
      var team = (spot.p && spot.p.directReports || []).length;
      var labelDownwards = team <= 6;

      edges.forEach(function (e) {
        if (e.a !== spot && e.b !== spot) return;
        if (e.a === spot && !labelDownwards) return;
        // e.a is the manager and e.b the direct report: the edge is born from directReports.
        var role = e.a === spot ? 'leads' : 'reports to';
        var mx = (e.a.x + e.b.x) / 2;
        var my = (e.a.y + e.b.y) / 2;
        var labelWidth = ctx.measureText(role).width;

        // A tag in the background tone: without it the label disappears on top of the line.
        ctx.globalAlpha = .94;
        ctx.fillStyle = cardColor;
        ctx.fillRect(mx - labelWidth / 2 - 4 / cam.k, my - 8 / cam.k, labelWidth + 8 / cam.k, 16 / cam.k);
        ctx.globalAlpha = 1;
        ctx.fillStyle = threadColor;
        ctx.fillText(role, mx, my);
      });
      ctx.textBaseline = 'alphabetic';
    }

    ctx.restore();
    ctx.globalAlpha = 1;
  }

  /* --- minimap ----------------------------------------------------------
     In a large org chart you can zoom in on someone and completely lose the
     sense of where that sits. The minimap shows the whole extent and the
     rectangle of what is on screen; clicking takes the camera there. */
  var mini = document.getElementById('minimap');
  var mctx = mini.getContext('2d');
  var miniBox = null;

  function extent() {
    if (!gnodes.length) return null;
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    gnodes.forEach(function (n) {
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    });
    var margin = 40;
    return { minX: minX - margin, maxX: maxX + margin, minY: minY - margin, maxY: maxY + margin };
  }

  function drawMini() {
    var w = mini.clientWidth, h = mini.clientHeight, dpr = window.devicePixelRatio || 1;
    if (!w || !h) return;
    if (mini.width !== Math.round(w * dpr) || mini.height !== Math.round(h * dpr)) {
      mini.width = Math.round(w * dpr); mini.height = Math.round(h * dpr);
    }
    mctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    mctx.clearRect(0, 0, w, h);

    var ext = extent();
    // It only shows when there is more graph than fits on screen; with everything visible
    // it adds nothing and still covers a piece of the canvas.
    var pw = stage.clientWidth, ph = stage.clientHeight;
    var fits = ext && (ext.maxX - ext.minX) * cam.k <= pw && (ext.maxY - ext.minY) * cam.k <= ph;
    if (!ext || fits) { mini.classList.remove('visible'); miniBox = null; return; }
    mini.classList.add('visible');

    var scale = Math.min(w / (ext.maxX - ext.minX), h / (ext.maxY - ext.minY));
    var ox = (w - (ext.maxX - ext.minX) * scale) / 2;
    var oy = (h - (ext.maxY - ext.minY) * scale) / 2;
    miniBox = { ext: ext, scale: scale, ox: ox, oy: oy };
    var px = function (x) { return ox + (x - ext.minX) * scale; };
    var py = function (y) { return oy + (y - ext.minY) * scale; };

    mctx.strokeStyle = color('--rail');
    mctx.globalAlpha = 0.7;
    mctx.lineWidth = 0.5;
    edges.forEach(function (e) {
      mctx.beginPath();
      mctx.moveTo(px(e.a.x), py(e.a.y));
      mctx.lineTo(px(e.b.x), py(e.b.y));
      mctx.stroke();
    });

    mctx.globalAlpha = 1;
    gnodes.forEach(function (n) {
      mctx.beginPath();
      mctx.arc(px(n.x), py(n.y), n === selected ? 2.6 : 1.6, 0, Math.PI * 2);
      mctx.fillStyle = n === selected ? color('--thread')
        : matches(n) ? color('--match')
        : (n.p && (n.p.directReports || []).length) ? color('--accent') : color('--muted');
      mctx.fill();
    });

    // Rectangle of what is on screen right now, in world coordinates.
    var vx = (-cam.x - pw / 2) / cam.k, vy = (-cam.y - ph / 2) / cam.k;
    mctx.strokeStyle = color('--ink');
    mctx.lineWidth = 1.2;
    mctx.strokeRect(px(vx), py(vy), (pw / cam.k) * scale, (ph / cam.k) * scale);
  }

  mini.addEventListener('mousedown', function (ev) {
    if (!miniBox) return;
    ev.stopPropagation();
    var r = mini.getBoundingClientRect();
    var worldX = miniBox.ext.minX + (ev.clientX - r.left - miniBox.ox) / miniBox.scale;
    var worldY = miniBox.ext.minY + (ev.clientY - r.top - miniBox.oy) / miniBox.scale;
    cam.x = -worldX * cam.k;
    cam.y = -worldY * cam.k;
  });

  function loop() {
    if (mode === 'graph') {
      physics();
      // Fits only after the nodes have stopped pushing each other.
      if (needsFit && energy < 0.45) { fitToScreen(); needsFit = false; }
      draw();
      drawMini();
    }
    requestAnimationFrame(loop);
  }

  function toWorld(ev) {
    var r = canvas.getBoundingClientRect();
    return {
      x: (ev.clientX - r.left - r.width / 2 - cam.x) / cam.k,
      y: (ev.clientY - r.top - r.height / 2 - cam.y) / cam.k
    };
  }

  function nodeAt(pos) {
    for (var i = gnodes.length - 1; i >= 0; i--) {
      var n = gnodes[i], dx = pos.x - n.x, dy = pos.y - n.y;
      if (dx * dx + dy * dy <= (n.r + 6) * (n.r + 6)) return n;
    }
    return null;
  }

  function dtRow(label, value) {
    return value ? '<dt>' + label + '</dt><dd>' + value + '</dd>' : '';
  }

  function showPanel(n) {
    if (!n || !n.p) { nodePanel.hidden = true; return; }
    var p = n.p;
    var manager = p.managerKey && graph.people[p.managerKey];
    var reports = (p.directReports || []).filter(function (k) { return graph.people[k]; });

    var html = '<button class="close" type="button" aria-label="Close">&times;</button>';
    if (safePhoto(p.photo)) html += '<img class="portrait" src="' + esc(safePhoto(p.photo)) + '" alt="">';
    html += '<h3>' + esc(p.displayName || n.key) + '</h3>';
    if (p.jobTitle) html += '<div class="title">' + esc(p.jobTitle) + '</div>';

    // Who this person reports to, highlighted and clickable. It used to be one more
    // row between "Office" and "Phone", the same size as everything — and it is the
    // first question asked when opening someone in the org chart.
    if (manager) {
      html += '<p class="direction"><span>reports to</span>' +
        '<button type="button" data-go="' + esc(p.managerKey) + '">' +
        esc(manager.displayName || p.managerKey) + '</button></p>';
    }

    var dl = dtRow('Department', esc(p.department)) +
      dtRow('Location', esc(p.officeLocation)) +
      dtRow('Company', esc(p.company)) +
      dtRow('E-mail', p.email ? '<a href="mailto:' + esc(p.email) + '">' + esc(p.email) + '</a>' : '') +
      dtRow(esc(p.phoneLabel || 'Phone'), esc(p.phone)) +
      dtRow('Total below', totalBelow[n.key] || '') +
      dtRow('Connections', n.degree);

    // Everything the Teams card showed that has no field of its own in the graph.
    Object.keys(p.campos || {}).forEach(function (label) {
      dl += dtRow(esc(label), esc(p.campos[label]));
    });
    if (dl) html += '<dl>' + dl + '</dl>';

    if ((p.homonimos || []).length) {
      html += '<p class="notice">Another person with this same name exists. They are different people, ' +
        'told apart by e-mail — do not delete either of the two.</p>';
    }
    if (p.identidadeIncerta) {
      html += '<p class="notice">More than one person has this name and this one\'s e-mail was not read, ' +
        'so we cannot say which of them this is.</p>';
    }

    if (!p.crawledAt && reports.length === 0) {
      html += '<p class="notice">This person\'s profile was not opened during the crawl. ' +
        'If they have direct reports, they are not here.</p>';
    }

    // Change the center of the view without typing anything: it is the natural gesture
    // after clicking on someone and wanting to see THEIR area.
    if (n.key !== focusKey) {
      html += '<p class="direction"><button type="button" data-center="' + esc(n.key) +
        '">see the org chart from here</button></p>';
    }

    if (reports.length) {
      // The list used to come without a title, so it did not say whether it was a team, peers
      // or similar people. With the label, both directions are named on the
      // same screen: "reports to" above, "leads" here.
      html += '<p class="direction direction--down"><span>leads</span> ' +
        plural(reports.length, 'person', 'people') + '</p>';
      html += '<ul class="list">';
      reports.forEach(function (k) {
        html += '<li><button type="button" data-go="' + esc(k) + '">&rsaquo; ' + esc(graph.people[k].displayName || k) + '</button></li>';
      });
      html += '</ul>';
    }

    nodePanel.innerHTML = html;
    nodePanel.hidden = false;
  }

  function select(n) {
    selected = n;
    computeChain(n);
    showPanel(n);
    energy = Math.max(energy, 0.15);
  }

  canvas.addEventListener('mousemove', function (ev) {
    var pos = toWorld(ev);
    if (dragging) { dragging.x = pos.x; dragging.y = pos.y; return; }
    if (panFrom) { cam.x += ev.clientX - panFrom.x; cam.y += ev.clientY - panFrom.y; panFrom = { x: ev.clientX, y: ev.clientY }; return; }
    var found = nodeAt(pos);
    if (found !== hoverNode) { hoverNode = found; }
    canvas.style.cursor = bubbleAt(pos) ? 'pointer' : (found ? 'pointer' : 'grab');
  });

  /* The bubble is smaller than the node and sits on top of it, so it has to be tested
     first -- otherwise the click becomes dragging the person and never collapses anything. */
  function bubbleAt(pos) {
    for (var i = gnodes.length - 1; i >= 0; i--) {
      var b = gnodes[i].bubble;
      if (!b) continue;
      var dx = pos.x - b.x, dy = pos.y - b.y;
      if (dx * dx + dy * dy <= (b.r + 3) * (b.r + 3)) return gnodes[i];
    }
    return null;
  }

  function toggleBranch(n) {
    if (!n) return;
    if (collapsedBranches[n.key]) delete collapsedBranches[n.key];
    else collapsedBranches[n.key] = true;
    buildGraph();
    // After buildGraph, which is what rebuilds byGKey: closing a branch with
    // someone from it selected would leave the panel talking about someone who left the screen.
    if (selected && !byGKey[selected.key]) select(null);
    updateFocus();
  }

  canvas.addEventListener('mousedown', function (ev) {
    var pos = toWorld(ev);
    var bubble = bubbleAt(pos);
    if (bubble) { toggleBranch(bubble); return; }
    var target = nodeAt(pos);
    if (target) { dragging = target; energy = Math.max(energy, 0.5); }
    else { panFrom = { x: ev.clientX, y: ev.clientY }; canvas.classList.add('dragging'); }
  });

  window.addEventListener('mouseup', function (ev) {
    if (dragging) { select(dragging); dragging = null; }
    else if (panFrom) {
      var moved = Math.abs(ev.clientX - panFrom.x) + Math.abs(ev.clientY - panFrom.y);
      if (moved < 3) select(null);
    }
    panFrom = null;
    canvas.classList.remove('dragging');
  });

  canvas.addEventListener('wheel', function (ev) {
    ev.preventDefault();
    var r = canvas.getBoundingClientRect();
    var mx = ev.clientX - r.left - r.width / 2, my = ev.clientY - r.top - r.height / 2;
    var before = cam.k;
    cam.k = Math.min(4, Math.max(0.15, cam.k * (ev.deltaY < 0 ? 1.12 : 0.89)));
    // Keeps the same world point under the cursor.
    cam.x = mx - ((mx - cam.x) / before) * cam.k;
    cam.y = my - ((my - cam.y) / before) * cam.k;
  }, { passive: false });

  nodePanel.addEventListener('click', function (ev) {
    if (ev.target.closest('.close')) { select(null); return; }
    var center = ev.target.closest('[data-center]');
    if (center) { centerOn(center.dataset.center); return; }
    var go = ev.target.closest('[data-go]');
    if (go && byGKey[go.dataset.go]) select(byGKey[go.dataset.go]);
  });

  /* --- view scope --- */
  var focusEl = document.getElementById('focus');
  var focusName = document.getElementById('focus-name');
  var focusCount = document.getElementById('focus-count');

  function nameOf(key) {
    var p = (graph.people || {})[key];
    return p ? (p.displayName || key) : key;
  }

  /* The bar only makes sense when there is something to hide: with few people, or with
     nobody at the center, it would be a control with no effect taking up space. */
  function updateFocus() {
    var people = graph.people || {};
    var total = Object.keys(people).length;
    if (!focusKey || !people[focusKey] || total < 3) { focusEl.hidden = true; return; }

    focusEl.hidden = false;
    focusName.textContent = nameOf(focusKey);
    var visible = visibleSet();
    var shown = visible ? Object.keys(visible).length : total;
    var text = shown >= total ? total + ' people' : 'showing ' + shown + ' of ' + total;

    /* Collapsed branches are a temporary fold, not a change of scope: the totals
       keep counting everyone, and so does the CSV. But leaving "58 people"
       alone next to a graph with 19 is lying by omission -- so what is
       folded shows up here, and goes away by itself when everything opens again. */
    var folded = 0;
    if (mode === 'graph') {
      gnodes.forEach(function (n) { if (n.collapsed) folded += n.hiddenCount; });
    }
    focusCount.textContent = text + (folded ? ' · ' + folded + ' collapsed' : '');

    Array.prototype.forEach.call(focusEl.querySelectorAll('[data-mode]'), function (b) {
      b.classList.toggle('active', b.dataset.mode === focusMode);
    });
  }

  focusEl.addEventListener('click', function (ev) {
    var btn = ev.target.closest('[data-mode]');
    if (!btn) return;
    focusMode = btn.dataset.mode;
    select(null);
    safeRender();
  });

  /** Changes the center of the view without changing the chosen scope. */
  function centerOn(key) {
    if (!(graph.people || {})[key]) return;
    focusKey = key;
    select(null);
    safeRender();
  }

  /* =====================================================================
     Data layer: indicators, treemap and matrix.

     All three read the SAME in-view set as the tree and the graph, so
     switching views changes the way of looking, never the universe of people.
     The structure numbers (how many below, how many steps to the top) come from
     the whole graph, as in the rest of the file: someone's team does not shrink
     because the screen is showing fewer people.
     ===================================================================== */

  var PROFILE_FIELDS = [
    ['crawledAt', 'profile opened'],
    ['email', 'e-mail'],
    ['phone', 'phone'],
    ['officeLocation', 'location'],
    ['company', 'company'],
    ['department', 'department'],
  ];

  function metrics(keys) {
    var people = graph.people || {};
    var m = {
      total: keys.length, managers: 0, leaves: 0, spans: [],
      byLevel: {}, coverage: {}, byDepartment: {}, byTop: {},
      noDepartment: 0, maxLevel: 0,
    };
    PROFILE_FIELDS.forEach(function (c) { m.coverage[c[0]] = 0; });

    keys.forEach(function (key) {
      var person = people[key];
      if (!person) return;
      var directs = (person.directReports || []).filter(function (f) { return people[f]; }).length;
      if (directs > 0) m.spans.push({ key: key, value: directs });
      if (directs > 0) m.managers += 1; else m.leaves += 1;

      var level = heightAbove[key] || 0;
      m.byLevel[level] = (m.byLevel[level] || 0) + 1;
      if (level > m.maxLevel) m.maxLevel = level;

      PROFILE_FIELDS.forEach(function (c) { if (person[c[0]]) m.coverage[c[0]] += 1; });
      if (person.department) m.byDepartment[person.department] = (m.byDepartment[person.department] || 0) + 1;
      else m.noDepartment += 1;

      var top = rootOf[key] || key;
      m.byTop[top] = (m.byTop[top] || 0) + 1;
    });
    return m;
  }

  /** Horizontal list of bars. `items`: [{label, value, title?, weak?}]. */
  function bars(items, total) {
    if (!items.length) return '<p class="none">No data.</p>';
    var largest = items.reduce(function (a, i) { return Math.max(a, i.value); }, 0) || 1;
    return '<ol class="bars">' + items.map(function (item) {
      var width = Math.max(1, Math.round((item.value / largest) * 100));
      var share = total ? ' (' + Math.round((item.value / total) * 100) + '%)' : '';
      return '<li' + (item.weak ? ' class="weak"' : '') + '>' +
        '<span class="bars__label" title="' + esc(item.title || item.label) + '">' + esc(item.label) + '</span>' +
        '<span class="bars__track"><i style="width:' + width + '%"></i></span>' +
        '<span class="bars__value">' + item.value + share + '</span>' +
        '</li>';
    }).join('') + '</ol>';
  }

  function block(title, help, body) {
    return '<article class="block"><h2>' + esc(title) + '</h2>' +
      (help ? '<p class="block__help">' + help + '</p>' : '') + body + '</article>';
  }

  function drawIndicators() {
    var target = document.getElementById('indicators');
    if (!inViewNow.length) { target.innerHTML = '<p class="none">Nothing to measure yet.</p>'; return; }

    var m = metrics(inViewNow);
    var sum = m.spans.reduce(function (a, i) { return a + i.value; }, 0);
    var mean = m.managers ? (sum / m.managers) : 0;
    var largestSpan = m.spans.reduce(function (a, i) { return Math.max(a, i.value); }, 0);

    /* The median next to the mean on purpose: in an organization where someone has
       20 direct reports and the rest have 2, the mean alone says "11" and misleads. */
    var values = m.spans.map(function (i) { return i.value; }).sort(function (a, b) { return a - b; });
    var middle = values.length
      ? (values.length % 2 ? values[(values.length - 1) / 2]
        : (values[values.length / 2 - 1] + values[values.length / 2]) / 2)
      : 0;

    /* The strip of numbers at the top of the page already counts people, levels and how many
       have a team, and applies to all views. Repeating it here would only spend the
       reader's attention -- these cards bring what it does not have. */
    var cards = [
      [m.leaves, 'without a team', 'People with no known direct report.'],
      [mean ? mean.toFixed(1) : '0', 'direct reports per manager', 'Average number of direct reports among those who have a team.'],
      [middle, 'median direct reports', 'The manager in the middle of the line. Far from the mean, it means an uneven structure.'],
      [largestSpan, 'largest direct team', 'The largest number of direct reports of a single person.'],
    ].map(function (c) {
      return '<li title="' + esc(c[2]) + '"><div>' + c[0] + '</div><span>' + esc(c[1]) + '</span></li>';
    }).join('');

    /* Span of control. Cut at the first 12 because the whole list in a large
       org chart becomes scrolling with no reading -- and what is left over is stated. */
    var sorted = m.spans.slice().sort(function (a, b) { return b.value - a.value; });
    var top12 = sorted.slice(0, 12).map(function (i) {
      return { label: nameOf(i.key), value: i.value };
    });
    var rest = sorted.length - top12.length;

    var levels = Object.keys(m.byLevel).map(Number).sort(function (a, b) { return a - b; })
      .map(function (n) {
        return { label: n === 0 ? 'top' : 'level ' + n, value: m.byLevel[n] };
      });

    /* Coverage, not distribution. With 14 profiles opened out of 58 people, a
       "people per department" chart would draw 2 bars and omit 56 -- giving
       the impression of an organization of two people. The honest thing is to show how
       much was filled in before showing any breakdown. */
    var coverage = PROFILE_FIELDS.map(function (c) {
      return { label: c[1], value: m.coverage[c[0]], weak: m.coverage[c[0]] === 0 };
    });

    var departments = Object.keys(m.byDepartment).sort(function (a, b) { return m.byDepartment[b] - m.byDepartment[a]; })
      .map(function (a) { return { label: a, value: m.byDepartment[a] }; });
    if (m.noDepartment) departments.push({ label: 'unknown department', value: m.noDepartment, weak: true });

    target.innerHTML =
      '<ul class="cards">' + cards + '</ul>' +
      '<div class="grid">' +
      block('Span of control',
        'How many direct reports each manager has.' +
        (rest > 0 ? ' Showing the 12 largest; another ' + rest + ' managers were left out.' : ''),
        bars(top12)) +
      block('People per level',
        'Steps from the top in view. A wide base and few people in the middle usually indicate' +
        ' direct reports the crawl has not opened yet.',
        bars(levels, m.total)) +
      block('What the crawl filled in',
        'Of ' + m.total + ' people in view, how many have each piece of data. What was not filled in' +
        ' is almost always a profile the crawl did not get to open.',
        bars(coverage, m.total)) +
      block('People per department',
        m.noDepartment === m.total
          ? 'No person in view has a department filled in. Run the crawl with <b>open each person\'s' +
            ' profile</b> checked so this chart has something to show.'
          : 'The light bar counts those with no department — it is not a department called "unknown".',
        bars(departments, m.total)) +
      '</div>';
  }

  /* --- treemap: area = team size ----------------------------------------
     Weight of each person = themselves + everyone below them. That way a
     manager's block grows with the whole organization that hangs from them, which is
     the question the treemap answers well: where the weight is. */

  function weightOf(key) { return 1 + (totalBelow[key] || 0); }

  /* The worst aspect ratio of a strip: how far the most crooked rectangle in it
     is from a square. It is the criterion the squarified treemap minimizes --
     square rectangles are the only ones we compare well by eye.
     A strip of area `sum` laid along a side of length `short`:
     the thickness is sum/short, and each item stretches in the other direction. */
  function worstRatio(largest, smallest, sum, short) {
    if (sum <= 0 || smallest <= 0 || short <= 0) return Infinity;
    var s2 = short * short, t2 = sum * sum;
    return Math.max((s2 * largest) / t2, t2 / (s2 * smallest));
  }

  function slice(items, x, y, width, height, out, depth, visible) {
    if (!items.length || width <= 2 || height <= 2) return;
    var total = 0;
    items.forEach(function (i) { total += i.weight; });
    if (total <= 0) return;

    // Weights become pixel areas: from here on the math is all geometry.
    var scale = (width * height) / total;
    var queue = items.map(function (i) { return { key: i.key, area: i.weight * scale }; });

    var x0 = x, y0 = y, w = width, h = height;

    while (queue.length && w > 0.5 && h > 0.5) {
      // The strip always sits against the shorter side: that is what keeps the blocks
      // close to squares as the remaining area changes shape.
      var vertical = w >= h;
      var short = vertical ? h : w;
      var strip = [], sum = 0, largest = 0, smallest = Infinity, best = Infinity;

      // The strip grows as long as that improves its worst rectangle.
      while (queue.length) {
        var area = queue[0].area;
        var m1 = Math.max(largest, area), m2 = Math.min(smallest, area);
        var s = sum + area;
        var ratio = worstRatio(m1, m2, s, short);
        if (strip.length && ratio > best) break;
        strip.push(queue.shift());
        sum = s; largest = m1; smallest = m2; best = ratio;
      }

      var thickness = sum / short;
      var offset = 0;
      strip.forEach(function (item) {
        var length = item.area / thickness;
        var r = vertical
          ? { x: x0, y: y0 + offset, w: thickness, h: length }
          : { x: x0 + offset, y: y0, w: length, h: thickness };
        offset += length;
        out.push({ key: item.key, depth: depth, r: r });

        /* What decides when to stop is the size of the block, not the depth: in
           a chained organization (A manages B, who manages C...) a level ceiling
           is all spent on single-person blocks, and the real team down
           there stays as a big empty rectangle -- which reads as "nobody
           there", the opposite of what happens. The 8 is just a safety
           guard against a loop in the graph. */
        if (r.w > 96 && r.h > 64 && depth < 8) {
          var kids = visibleChildren(item.key, visible);
          if (kids.length) {
            var header = 17;
            slice(kids, r.x + 3, r.y + header, r.w - 6, r.h - header - 3, out, depth + 1, visible);
          }
        }
      });

      if (vertical) { x0 += thickness; w -= thickness; } else { y0 += thickness; h -= thickness; }
    }
  }

  function visibleChildren(key, visible) {
    var people = graph.people || {};
    return ((people[key] || {}).directReports || [])
      .filter(function (f) { return people[f] && (!visible || visible[f]); })
      .map(function (f) { return { key: f, weight: weightOf(f) }; })
      .sort(function (a, b) { return b.weight - a.weight; });
  }

  function drawTreemap() {
    var target = document.getElementById('treemap');
    if (!inViewNow.length) { target.innerHTML = '<p class="none">Nothing to draw yet.</p>'; return; }

    var people = graph.people || {};
    var visible = visibleSet();
    var inView = {};
    inViewNow.forEach(function (k) { inView[k] = true; });

    // Roots of what is in view: whoever has no visible manager above.
    var roots = inViewNow.filter(function (k) {
      var manager = people[k].managerKey;
      return !manager || !people[manager] || !inView[manager];
    }).map(function (k) { return { key: k, weight: weightOf(k) }; })
      .sort(function (a, b) { return b.weight - a.weight; });

    var width = Math.max(320, target.clientWidth || 900);
    var height = Math.max(320, Math.round(width * 0.52));
    var blocks = [];
    slice(roots, 0, 0, width, height, blocks, 0, visible);

    var html = blocks.map(function (b) {
      var person = people[b.key] || {};
      var below = totalBelow[b.key] || 0;
      var fits = b.r.w > 54 && b.r.h > 22;
      var title = nameOf(b.key) + (person.jobTitle ? ' — ' + person.jobTitle : '') +
        ' — ' + (below ? below + ' people below' : 'no team');
      // The color gradient stops getting lighter at the 4th level: beyond that it would be
      // indistinguishable from the background. The real depth stays in the structure.
      return '<button type="button" class="tm tm--n' + Math.min(b.depth, 4) + '" data-key="' + esc(b.key) + '"' +
        ' style="left:' + (b.r.x / width * 100) + '%;top:' + (b.r.y / height * 100) + '%;' +
        'width:' + (b.r.w / width * 100) + '%;height:' + (b.r.h / height * 100) + '%"' +
        ' title="' + esc(title) + '">' +
        (fits ? '<span class="tm__name">' + esc(nameOf(b.key)) + '</span>' +
          (b.r.h > 42 && below ? '<span class="tm__n">+' + below + '</span>' : '') : '') +
        '</button>';
    }).join('');

    target.innerHTML =
      '<p class="block__help">The size of each block is the size of the team: the person plus everyone' +
      ' below them. Nested blocks are the team within the team. Click to center the view' +
      ' on that person.</p>' +
      '<div class="tmap" style="aspect-ratio:' + width + '/' + height + '">' + html + '</div>';
  }

  /* --- matrix -----------------------------------------------------------
     Rows: one categorical dimension. Columns: hierarchical level.
     The "department" dimension is only useful when the crawl opened profiles; without that the
     whole matrix falls into a "no department" row. So the view picks
     the axis that has data by itself, and says which one it picked. */

  var matrixAxis = 'auto';

  function drawMatrix() {
    var target = document.getElementById('matrix');
    if (!inViewNow.length) { target.innerHTML = '<p class="none">Nothing to cross yet.</p>'; return; }

    var people = graph.people || {};
    var m = metrics(inViewNow);
    var withDepartment = m.total - m.noDepartment;

    var HOW = {
      department: { label: 'Department', of: function (p) { return p.department || 'no department'; } },
      job_title: { label: 'Job title', of: function (p) { return p.jobTitle || 'no job title'; } },
      top: { label: 'Top leader', of: function (p, k) { return nameOf(rootOf[k] || k); } },
    };

    /* A dimension only works as a row if it is filled in AND has more than one
       value: "top leader" covers 100% of people, but when the crawl started
       from a single person it becomes one single row, and the matrix degenerates into a
       histogram of levels. That is why the automatic choice counts distinct values. */
    function distinct(name) {
      var seenValues = {};
      inViewNow.forEach(function (key) {
        var person = people[key];
        if (person) seenValues[HOW[name].of(person, key)] = true;
      });
      return Object.keys(seenValues).length;
    }

    var axis = matrixAxis;
    if (axis === 'auto') {
      if (withDepartment >= m.total / 2 && distinct('department') > 1) axis = 'department';
      else if (distinct('job_title') > 1) axis = 'job_title';
      else axis = 'top';
    }
    var rowOf = HOW[axis].of;

    var cells = {}, rows = {}, columns = {};
    inViewNow.forEach(function (key) {
      var person = people[key];
      if (!person) return;
      var rowName = rowOf(person, key);
      var column = heightAbove[key] || 0;
      cells[rowName + ' ' + column] = (cells[rowName + ' ' + column] || 0) + 1;
      rows[rowName] = (rows[rowName] || 0) + 1;
      columns[column] = true;
    });

    var allRows = Object.keys(rows).sort(function (a, b) { return rows[b] - rows[a]; });
    // Job title tends to yield dozens of unique values. Beyond about 15 rows the
    // table stops being readable and becomes scrolling; what is left over is stated in full.
    var CAP = 15;
    var rowNames = allRows.slice(0, CAP);
    var cut = allRows.length - rowNames.length;
    var columnNames = Object.keys(columns).map(Number).sort(function (a, b) { return a - b; });
    var largest = Object.keys(cells).reduce(function (a, k) { return Math.max(a, cells[k]); }, 0) || 1;

    var header = '<tr><th scope="col">' + HOW[axis].label + '</th>' +
      columnNames.map(function (n) {
        return '<th scope="col">' + (n === 0 ? 'top' : 'L' + n) + '</th>';
      }).join('') + '<th scope="col" class="mz__total">total</th></tr>';

    var body = rowNames.map(function (rowName) {
      return '<tr><th scope="row" title="' + esc(rowName) + '">' + esc(rowName) + '</th>' +
        columnNames.map(function (column) {
          var value = cells[rowName + ' ' + column] || 0;
          var strength = value ? (0.12 + 0.68 * (value / largest)).toFixed(3) : 0;
          return '<td' + (value ? ' style="--strength:' + strength + '"' : ' class="zero"') + '>' +
            (value || '') + '</td>';
        }).join('') +
        '<td class="mz__total">' + rows[rowName] + '</td></tr>';
    }).join('');

    var notice = '';
    if (matrixAxis === 'auto' && axis !== 'department') {
      notice = 'Crossing by <b>' + HOW[axis].label.toLowerCase() + '</b> because only ' + withDepartment +
        ' of ' + m.total + ' people in view have a department filled in — the matrix by department would be almost' +
        ' all "no department".';
    }
    if (cut > 0) {
      notice += (notice ? ' ' : '') + 'Showing the ' + CAP + ' rows with the most people; another ' +
        cut + ' were left out.';
    }

    target.innerHTML =
      '<p class="block__help">How many people in each crossing. The column is the step from the' +
      ' top in view.' + (notice ? ' ' + notice : '') + '</p>' +
      '<div class="mz__axes" role="group" aria-label="Row dimension">' +
      [['auto', 'automatic'], ['department', 'by department'], ['job_title', 'by job title'], ['top', 'by top leader']]
        .map(function (op) {
          return '<button type="button" data-axis="' + op[0] + '"' +
            (matrixAxis === op[0] ? ' class="active"' : '') + '>' + op[1] + '</button>';
        }).join('') + '</div>' +
      '<div class="mz__scroll"><table class="mz"><thead>' + header + '</thead><tbody>' + body +
      '</tbody></table></div>';
  }

  document.getElementById('matrix').addEventListener('click', function (ev) {
    var btn = ev.target.closest('[data-axis]');
    if (!btn) return;
    matrixAxis = btn.dataset.axis;
    drawMatrix();
  });

  document.getElementById('treemap').addEventListener('click', function (ev) {
    var btn = ev.target.closest('[data-key]');
    if (btn) centerOn(btn.dataset.key);
  });

  /** Redraws only the data view that is on screen. */
  function drawData() {
    if (mode === 'indicators') drawIndicators();
    else if (mode === 'treemap') drawTreemap();
    else if (mode === 'matrix') drawMatrix();
  }

  /* --- switch between views --- */
  var VIEWS = {
    organigram: { button: 'v-organigram', target: 'organigram' },
    graph: { button: 'v-graph', target: 'stage' },
    tree: { button: 'v-tree', target: 'tree' },
    indicators: { button: 'v-indicators', target: 'indicators' },
    treemap: { button: 'v-treemap', target: 'treemap' },
    matrix: { button: 'v-matrix', target: 'matrix' },
  };
  var treeHint = document.getElementById('hint-tree');
  var legendEl = document.getElementById('legend');

  function switchView(next) {
    mode = next;
    Object.keys(VIEWS).forEach(function (name) {
      var view = VIEWS[name];
      document.getElementById(view.target).hidden = name !== next;
      document.getElementById(view.button).classList.toggle('active', name === next);
    });
    treeHint.hidden = next !== 'tree';
    // The legend talks about node color and graph labels. Outside it, it only confuses.
    legendEl.hidden = next !== 'graph';
    // The search filters names in the tree and the graph; in the data views it has
    // nothing to grab onto, so it leaves instead of sitting there with no effect.
    // The organigram has its own search inside the page it draws.
    searchEl.hidden = next !== 'graph' && next !== 'tree';
    if (next === 'graph') {
      energy = Math.max(energy, 0.4);
      needsFit = true;
    }
    if (next === 'organigram') showOrganigram();
    drawData();
  }

  /* The organigram is the same HTML file as Export cheat sheet, drawn in a
     sandboxed frame so its script is not an extension-page inline script. */
  function showOrganigram() {
    var frame = document.getElementById('organigram-frame');
    var note = document.getElementById('organigram-empty');
    if (!frame) return;
    if (!Object.keys(graph.people || {}).length) {
      frame.hidden = true;
      if (note) note.hidden = false;
      return;
    }
    fetch('/api/cheatsheet')
      .then(function (r) {
        if (!r.ok) throw new Error('empty');
        return r.text();
      })
      .then(function (html) {
        frame.srcdoc = html;
        frame.hidden = false;
        if (note) note.hidden = true;
      })
      .catch(function () {
        frame.hidden = true;
        if (note) note.hidden = false;
      });
  }
  Object.keys(VIEWS).forEach(function (name) {
    document.getElementById(VIEWS[name].button).addEventListener('click', function () {
      switchView(name);
    });
  });

  /* The graph lives on a canvas: collapsing a branch, moving the camera or lighting up a
     search leave no trace in the DOM, so there is nothing a test can observe from
     outside. This window exists for that and only reads -- it changes no behavior. */
  window.__diag = {
    nodes: function () { return gnodes.length; },
    cam: function () { return cam; },
    collapsed: function () { return collapsedBranches; },
    /* Position in pixels of a person and of their collapse bubble, for the test to
       click exactly where someone would click. With no key, it returns the manager with
       the most direct reports on screen. */
    posOf: function (key) {
      var r = canvas.getBoundingClientRect();
      var best = null;
      gnodes.forEach(function (n) {
        if (key) { if (n.key === key) best = n; return; }
        if (n.childrenOnScreen > 0 && (!best || n.childrenOnScreen > best.childrenOnScreen)) best = n;
      });
      if (!best) return null;
      var screen = function (x, y) {
        return {
          x: r.left + r.width / 2 + cam.x + x * cam.k,
          y: r.top + r.height / 2 + cam.y + y * cam.k,
        };
      };
      var center = screen(best.x, best.y);
      var bubble = screen(best.x + best.r * 0.76, best.y + best.r * 0.76);
      return {
        key: best.key,
        name: (best.p && best.p.displayName) || best.key,
        children: best.childrenOnScreen,
        collapsed: Boolean(best.collapsed),
        hiddenCount: best.hiddenCount || 0,
        sx: center.x, sy: center.y, bx: bubble.x, by: bubble.y,
      };
    },
  };

  safeRender();
})();
