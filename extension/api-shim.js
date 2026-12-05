/*
 * Makes the v0.3.1 UI (app.js) believe the local server is still there.
 *
 * app.js talks to /api/... with fetch and to /api/progress with EventSource. In
 * the extension there is no server: this script (a classic script, loaded
 * BEFORE app.js so it is in place when app.js runs) answers those calls from
 * router.js in the same page. Everything else goes to the original fetch.
 *
 * It is a classic script, not a module, because app.js is one too and the order
 * of two classic scripts is guaranteed; the router is loaded with a dynamic
 * import(), which is allowed from a classic script and keeps this file small.
 */
(function () {
  'use strict';

  var realFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : undefined;
  var RealEventSource = window.EventSource;

  /* The loader is replaceable only so the tests can hand in a router built with
     fakes; in the extension nobody sets it. */
  var load =
    window.__routerLoader ||
    function () {
      return import('./router.js').then(function (module) {
        return module.createDefaultRouter();
      });
    };

  // The router starts loading right now, at shim start; requests made before it
  // arrives simply wait on this promise.
  var ready;
  try {
    ready = Promise.resolve(load());
  } catch (error) {
    ready = Promise.reject(error);
  }
  var router;
  ready = ready.then(function (loaded) {
    router = loaded;
    return loaded;
  });
  // A failed load is reported to each caller below; this keeps it from also
  // surfacing as an unhandled rejection.
  ready.catch(function () {});

  /** The URL as a URL object when it is one of ours (same origin, under /api/), else null. */
  function apiUrl(input) {
    try {
      var raw = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
      var url = new URL(raw, window.location.href);
      return url.origin === window.location.origin && url.pathname.indexOf('/api/') === 0 ? url : null;
    } catch (error) {
      return null;
    }
  }

  function toResponse(result) {
    var headers = result.headers || {};
    var type = String(headers['Content-Type'] || '');
    var body = result.body;
    // The workbook is base64 so it survives the router's string body. The CSV
    // leaves as a Blob, like a download would, so the UI can treat it as a file.
    if (headers['X-Body-Encoding'] === 'base64') {
      var bin = atob(body || '');
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      body = new Blob([bytes], { type: type || 'application/octet-stream' });
    } else if (/^text\/csv/i.test(type)) {
      body = new Blob([body], { type: type });
    }
    return new Response(body, { status: result.status, headers: headers });
  }

  /** True when the body is a JSON object with a seed containing '@'. */
  function looksLikeCrawl(body) {
    if (!(window.chrome && window.chrome.permissions)) return false;
    try {
      var seed = JSON.parse(body || '{}').seed;
      return typeof seed === 'string' && seed.indexOf('@') !== -1;
    } catch (error) {
      return false;
    }
  }

  window.fetch = function (input, init) {
    var url = apiUrl(input);
    if (!url) return realFetch(input, init);

    var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();

    var body = init && typeof init.body === 'string' ? init.body : undefined;

    /* chrome.permissions.request only works inside the user gesture that started
       the click, and that gesture is gone after the first await. So the shim asks
       here, synchronously, without needing the router, and hands the promise over.
       It is skipped when the request is obviously invalid (the router will answer
       400). A 409 (a crawl already running) cannot be known synchronously, so that
       case may still show the prompt once. */
    var permission;
    if (method === 'POST' && url.pathname === '/api/crawl' && looksLikeCrawl(body)) {
      try {
        permission = Promise.resolve(window.chrome.permissions.request({ permissions: ['debugger'] })).then(
          function (granted) {
            return Boolean(granted);
          },
          function () {
            return false;
          },
        );
      } catch (error) {
        permission = Promise.resolve(false);
      }
    }

    return ready.then(function (loaded) {
      var request = { method: method, path: url.pathname + url.search, body: body };
      if (permission) request.permission = permission;
      return loaded.handle(request).then(toResponse);
    });
  };

  /**
   * The /api/progress stream: the real server replays everything that already
   * happened and then pushes new events as unnamed `data:` messages, so this only
   * ever fires 'message' (server.js uses no named events).
   */
  function FakeEventSource(url) {
    var self = this;
    var listeners = { message: [], error: [], open: [] };
    var unsubscribe = null;
    var closed = false;

    self.url = url;
    self.readyState = 0; // CONNECTING
    self.onmessage = null;
    self.onerror = null;
    self.onopen = null;
    self.CONNECTING = 0;
    self.OPEN = 1;
    self.CLOSED = 2;

    function fire(type, event) {
      var handler = self['on' + type];
      if (typeof handler === 'function') handler.call(self, event);
      listeners[type].slice().forEach(function (listener) {
        listener.call(self, event);
      });
    }

    self.addEventListener = function (type, listener) {
      if (listeners[type]) listeners[type].push(listener);
    };
    self.removeEventListener = function (type, listener) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter(function (l) {
        return l !== listener;
      });
    };
    self.close = function () {
      closed = true;
      self.readyState = 2;
      if (unsubscribe) unsubscribe();
      unsubscribe = null;
    };

    ready.then(
      function (loaded) {
        if (closed) return;
        self.readyState = 1;
        fire('open', { type: 'open' });
        unsubscribe = loaded.subscribe(function (event) {
          if (closed) return;
          fire('message', { type: 'message', data: JSON.stringify(event), origin: window.location.origin });
        });
      },
      function () {
        if (closed) return;
        self.readyState = 2;
        fire('error', { type: 'error' });
      },
    );
  }

  window.EventSource = function (url, options) {
    var parsed = apiUrl(url);
    if (parsed && parsed.pathname === '/api/progress') return new FakeEventSource(url);
    return new RealEventSource(url, options);
  };

  // Closing the panel during a crawl stops it (DESIGN section 2). Best effort: if
  // this does not finish, the lock goes stale after 30 s and the next crawl takes over.
  window.addEventListener('pagehide', function () {
    if (router) router.shutdown();
  });
})();
