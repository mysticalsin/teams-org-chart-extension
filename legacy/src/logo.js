/**
 * Captures the client's brand for the company card.
 *
 * The right moment is the LOGIN SCREEN: that is where the tenant shows the
 * visual identity it configured. Once Teams loads, that image is already gone
 * from the screen. That is why the capture runs in parallel with the wait for
 * login, and stops as soon as the login is confirmed.
 *
 * Nothing here may get in the way of the crawl. Two decisions follow from that:
 *
 *  - the image is read by fetch INSIDE the page, not by a screenshot of the
 *    element. A screenshot would scroll the page to bring the element into view,
 *    and touching the scroll during login is the easiest way to break the next
 *    step;
 *  - every failure is swallowed. Going without a logo costs a monogram; bringing
 *    down the crawl costs the crawl.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/* Where the tenant's brand usually is. The first two are from the Microsoft
   login screen with the company's visual identity; the others, from Teams itself. */
const TARGETS = [
  'img.banner-logo',
  '#login_workload_logo_image',
  'img[data-tid="tenant-logo"]',
  'img[alt*="logo" i]',
];

const MAX_BYTES = 2 * 1024 * 1024;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Runs inside the page: finds the first visible brand and returns its bytes. */
const fetchInPage = async ({ targets, maxBytes }) => {
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width >= 24 && r.height >= 16 && getComputedStyle(el).visibility !== 'hidden';
  };

  for (const target of targets) {
    for (const el of Array.from(document.querySelectorAll(target))) {
      if (!isVisible(el) || !el.currentSrc) continue;
      try {
        const response = await fetch(el.currentSrc);
        if (!response.ok) continue;
        const blob = await response.blob();
        if (!blob.size || blob.size > maxBytes || !blob.type.startsWith('image/')) continue;
        const base64 = await new Promise((done, failed) => {
          const reader = new FileReader();
          reader.onload = () => done(String(reader.result).split(',')[1] ?? '');
          reader.onerror = () => failed(new Error('read failed'));
          reader.readAsDataURL(blob);
        });
        if (base64) return { base64, type: blob.type, selector: target };
      } catch {
        // Cross-origin, CSP, an image that vanished midway: try the next one.
      }
    }
  }
  return null;
};

/**
 * Starts looking for the brand and returns a function to stop.
 *
 * The returned function waits for the attempt in progress to finish, so calling
 * `await stop()` guarantees nothing keeps running on the page afterwards.
 */
export function captureLogoInBackground(page, destination, { intervalMs = 1500, limitMs = 90_000 } = {}) {
  let stopped = false;
  let result = null;

  const loop = (async () => {
    const endAt = Date.now() + limitMs;
    while (!stopped && Date.now() < endAt) {
      try {
        const found = await page.evaluate(fetchInPage, { targets: TARGETS, maxBytes: MAX_BYTES });
        if (found?.base64) {
          const bytes = Buffer.from(found.base64, 'base64');
          if (bytes.length && bytes.length <= MAX_BYTES) {
            mkdirSync(dirname(destination), { recursive: true });
            writeFileSync(destination, bytes);
            result = { file: destination, type: found.type, selector: found.selector };
            return result;
          }
        }
      } catch {
        // Page navigating, context switching: try again on the next cycle.
      }
      await sleep(intervalMs);
    }
    return null;
  })();

  return async () => {
    stopped = true;
    return loop.catch(() => null);
  };
}

/**
 * Works out the image type from the first bytes.
 *
 * The file is always written as logo.png, wherever it comes from -- announcing a
 * JPEG as PNG makes some browsers refuse the image.
 */
export function imageType(bytes) {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes.length > 12 && bytes.slice(0, 4).toString('latin1') === 'RIFF') return 'image/webp';
  // SVG may start with <?xml ... ?> before the tag, so we search the snippet.
  if (bytes.slice(0, 300).toString('utf8').includes('<svg')) return 'image/svg+xml';
  if (bytes.length > 6 && bytes.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  return 'application/octet-stream';
}
