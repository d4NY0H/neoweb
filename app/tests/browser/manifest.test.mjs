/**
 * Install assets through the real dev server.
 *
 * The Node test in `tests/manifest.test.mjs` checks the files on disk. This
 * test checks the wiring a browser actually sees: the manifest link on the
 * landing page resolves, the server returns the manifest as JSON, and every
 * icon URL the manifest names answers 200 with a PNG. A path that only works
 * from the `public/` root (or an absolute `/neoweb/…` URL) fails here, which is
 * what a GitHub Pages subpath deploy would hit.
 *
 * The `./` base means the dev server serves everything from the app root, so
 * the assertions are on relative resolution, not on a deployed subpath.
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { baseUrl, launchChromium, newPage, watchConsole } from './helpers.mjs';

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

let browser;
let context;
let page;
let consoleLog;

before(async () => {
  browser = await launchChromium();
  ({ context, page } = await newPage(browser));
  consoleLog = watchConsole(page);
  await page.goto(`${baseUrl}/`);
});

after(async () => {
  try {
    await context?.close();
  } finally {
    await browser?.close();
  }
});

test('the manifest link resolves and the server serves it as JSON', async () => {
  // Vite's dev server rewrites the relative `./manifest.webmanifest` from
  // index.html to the served root; the relative source form is pinned by
  // `tests/manifest.test.mjs`. Here the resolved URL is what matters.
  const href = await page.getAttribute('link[rel="manifest"]', 'href');
  const manifestUrl = new URL(href, page.url());
  assert.equal(manifestUrl.pathname, '/manifest.webmanifest');
  assert.equal(
    manifestUrl.origin,
    new URL(baseUrl).origin,
    'the manifest must stay same-origin',
  );

  const response = await context.request.get(manifestUrl.href);
  assert.equal(response.status(), 200);
  assert.match(
    response.headers()['content-type'] ?? '',
    /application\/(?:manifest\+)?json/,
    'the manifest needs a JSON content type',
  );

  const manifest = await response.json();
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.short_name, 'neoweb');
  assert.ok(manifest.icons.length >= 3);

  // `start_url: "."` must resolve to the directory that holds the manifest,
  // i.e. the app root — not to the manifest file itself.
  assert.equal(
    new URL(manifest.start_url, manifestUrl).href,
    new URL('./', manifestUrl).href,
  );
});

test('every icon in the manifest loads as a PNG', async () => {
  const manifestUrl = new URL(
    await page.getAttribute('link[rel="manifest"]', 'href'),
    page.url(),
  );
  const manifest = await (await context.request.get(manifestUrl.href)).json();

  for (const icon of manifest.icons) {
    const url = new URL(icon.src, manifestUrl);
    const response = await context.request.get(url.href);
    assert.equal(response.status(), 200, `${icon.src}: expected 200`);
    assert.match(
      response.headers()['content-type'] ?? '',
      /image\/png/,
      `${icon.src}: expected a PNG content type`,
    );
    const body = await response.body();
    assert.ok(
      body.subarray(0, 8).equals(PNG_SIGNATURE),
      `${icon.src}: response is not a PNG`,
    );
    assert.equal(
      body.readUInt32BE(16),
      Number(icon.sizes.split('x')[0]),
      `${icon.src}: IHDR width does not match the manifest`,
    );
  }
});

test('the favicon and touch icon load from the landing page', async () => {
  for (const { selector, path } of [
    { selector: 'link[rel="icon"][type="image/svg+xml"]', path: '/icons/icon.svg' },
    { selector: 'link[rel="apple-touch-icon"]', path: '/icons/apple-touch-icon-180.png' },
  ]) {
    const href = await page.getAttribute(selector, 'href');
    assert.equal(
      new URL(href, page.url()).pathname,
      path,
      `${selector}: unexpected href ${href}`,
    );

    const response = await context.request.get(new URL(href, page.url()).href);
    assert.equal(response.status(), 200, `${href}: expected 200`);
    const type = response.headers()['content-type'] ?? '';
    assert.match(
      type,
      path.endsWith('.svg') ? /image\/svg\+xml/ : /image\/png/,
      `${href}: unexpected content type ${type}`,
    );
  }
});

test('the landing page stays quiet while the install assets load', async () => {
  // A manifest or icon error surfaces as a browser console warning/error; the
  // landing tests promise a quiet console and this page must not change that.
  await page.locator('[data-action="start-windowed"]').waitFor();
  consoleLog.assertClean('install assets produced browser console output');
});
