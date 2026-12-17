/**
 * Smoke test of the production build as it is published: built by Vite, served
 * under `/neoweb/` by a static server that sends no COOP/COEP headers (like
 * GitHub Pages). Only `coi-sw.js` can make the page cross-origin isolated, so
 * this covers the service worker, the relative base, the versioned engine
 * files and the hashed worker bundle, none of which the dev server exercises.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import {
  assertCleanApartFromWatchdog,
  chooseSyntheticCartridge,
  launchChromium,
  newPage,
  waitForPlayerRunning,
  watchConsole,
} from './helpers.mjs';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASE = '/neoweb/';
const TYPES = {
  '.css': 'text/css',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
};

let outDir;
let server;
let siteUrl;
let browser;

before(async () => {
  outDir = await mkdtemp(path.join(os.tmpdir(), 'neoweb-built-site-'));
  // The runner's dev server leaves NODE_ENV=development in the environment,
  // which would turn this into a development build.
  process.env.NODE_ENV = 'production';
  await build({
    root: appDir,
    configFile: path.join(appDir, 'vite.config.ts'),
    logLevel: 'warn',
    build: { outDir, emptyOutDir: true },
  });

  server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    let relative = pathname.startsWith(BASE) ? pathname.slice(BASE.length) : null;
    if (relative === '') relative = 'index.html';
    const file = relative === null ? null : path.join(outDir, relative);
    try {
      if (!file?.startsWith(outDir + path.sep)) throw new Error('outside the site');
      const body = await readFile(file);
      response.writeHead(200, {
        'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
      });
      response.end(body);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  siteUrl = `http://127.0.0.1:${server.address().port}${BASE}`;
  browser = await launchChromium();
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

test('the built engine modules carry no source map references', async () => {
  const engineDir = path.join(outDir, 'engine');
  for (const name of await readdir(engineDir)) {
    if (!name.endsWith('.js')) continue;
    const source = await readFile(path.join(engineDir, name), 'utf8');
    assert.doesNotMatch(source, /sourceMappingURL=/, name);
  }
});

test('the built site isolates itself through the service worker and boots a game', async () => {
  const { context, page } = await newPage(browser);
  const console_ = watchConsole(page);
  const failures = [];
  const outside = [];
  context.on('response', (response) => {
    if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`);
    if (!response.url().startsWith(siteUrl) && !response.url().startsWith('blob:')) {
      outside.push(response.url());
    }
  });
  try {
    const first = await page.goto(siteUrl);
    assert.equal(first.headers()['cross-origin-opener-policy'], undefined);

    // First visit: register coi-sw.js, then reload once under its headers.
    await page.waitForFunction(
      () => window.crossOriginIsolated && !!navigator.serviceWorker.controller,
      undefined,
      { timeout: 30000 },
    );
    assert.match(
      await page.evaluate(() => navigator.serviceWorker.controller.scriptURL),
      /\/neoweb\/coi-sw\.js$/,
    );

    await chooseSyntheticCartridge(page);
    await page.locator('[data-action="start-windowed"]').click();
    await waitForPlayerRunning(page);
    // A production build: no dev-only hook.
    assert.equal(await page.evaluate(() => '__neoweb' in window), false);
    assert.ok(
      page.workers().some((worker) => worker.url().startsWith(`${siteUrl}assets/`)),
      'expected the built engine worker',
    );

    assert.deepEqual(failures, [], 'failed requests');
    assert.deepEqual(outside, [], 'requests outside /neoweb/');
    assertCleanApartFromWatchdog(console_);
  } finally {
    await context.close();
  }
});

test('a service worker that never activates leaves a usable page, without reloading', async () => {
  const { context, page } = await newPage(browser);
  try {
    await page.addInitScript(() => {
      Object.defineProperty(ServiceWorkerContainer.prototype, 'ready', {
        configurable: true,
        get: () => new Promise((resolve) => (window.__activate = resolve)),
      });
    });
    let loads = 0;
    page.on('load', () => (loads += 1));
    await page.goto(siteUrl);
    await page.locator('[data-isolation-notice]').waitFor({ timeout: 20000 });
    assert.equal(await page.locator('[data-action="start-windowed"]').isVisible(), true);
    assert.equal(loads, 1);

    // Ready after the limit: the notice says so, still without a reload.
    await page.evaluate(() => window.__activate());
    await page.getByText('Reload the page to enable CD games.').waitFor();
    assert.equal(loads, 1);
  } finally {
    await context.close();
  }
});
