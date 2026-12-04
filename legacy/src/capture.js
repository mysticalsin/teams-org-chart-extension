/**
 * Listens to the responses the Teams client itself fetches while we navigate.
 *
 * What this code does: it never builds an authenticated request of its own. It
 * parses, in memory only, every JSON response the page receives while the seed
 * is being resolved (and during selector discovery). There is no URL filter
 * today: `patterns` is empty, so every JSON response up to MAX_BODY_BYTES is
 * read. It extracts people from them (src/extract.js). The crawl never stores
 * those bodies on disk or sends them anywhere; only the people extracted from
 * them are used. The discover step (src/discover.js) keeps no bodies either: it
 * stores only each response's URL without query string, status and the body's
 * shape (keys), via src/shape.js.
 */

const MAX_BODY_BYTES = 4 * 1024 * 1024;

export class ResponseCapture {
  constructor(page, { patterns = [] } = {}) {
    this.page = page;
    this.patterns = patterns.map((p) => p.toLowerCase());
    this.records = [];
    this.pending = new Set();
    this._onResponse = this._onResponse.bind(this);
  }

  start() {
    this.page.on('response', this._onResponse);
    return this;
  }

  stop() {
    this.page.off('response', this._onResponse);
  }

  clear() {
    this.records = [];
  }

  _matches(url) {
    if (this.patterns.length === 0) return true;
    const lower = url.toLowerCase();
    return this.patterns.some((p) => lower.includes(p));
  }

  _onResponse(response) {
    const url = response.url();
    if (!this._matches(url)) return;

    const contentType = response.headers()['content-type'] ?? '';
    if (!contentType.includes('json')) return;

    const task = (async () => {
      try {
        // response.body() may never resolve while the page is still alive.
        // Without this limit, settle() hangs waiting for a body that never comes.
        const buffer = await Promise.race([
          response.body(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('body took too long')), 8000)),
        ]);
        if (buffer.length > MAX_BODY_BYTES) return;
        this.records.push({
          url,
          status: response.status(),
          body: JSON.parse(buffer.toString('utf8')),
        });
      } catch {
        // Response without a readable body (redirect, cache, aborted). Ignore.
      }
    })();

    this.pending.add(task);
    task.finally(() => this.pending.delete(task));
  }

  /** Waits for the in-flight bodies and a quiet period on the network. */
  async settle({ quietMs = 1200, timeoutMs = 15_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastCount = -1;
    let quietSince = Date.now();

    while (Date.now() < deadline) {
      await Promise.allSettled([...this.pending]);

      if (this.records.length !== lastCount) {
        lastCount = this.records.length;
        quietSince = Date.now();
      } else if (Date.now() - quietSince >= quietMs) {
        break;
      }

      await this.page.waitForTimeout(250);
    }

    // Absolute ceiling: we never get stuck here, even with dangling bodies.
    await Promise.race([
      Promise.allSettled([...this.pending]),
      new Promise((resolve) => setTimeout(resolve, 10_000)),
    ]);
    return this.snapshot();
  }

  snapshot() {
    return [...this.records];
  }
}
