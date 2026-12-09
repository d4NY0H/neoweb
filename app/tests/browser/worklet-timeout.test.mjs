/**
 * Regression: a blocked `audioWorklet.addModule` (embedded/restricted browser)
 * must fail the boot with the timeout error instead of hanging on
 * "Loading engine…".
 *
 * An init script replaces addModule with a never-settling promise before the
 * app loads; the rest of the AudioWorklet / AudioContext stays intact. The two
 * tests cover both copies of the timeout: the app ring sink (worker boot) and
 * the engine SDK's main-thread fallback.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  baseUrl,
  launchChromium,
  makeCartridgeBiosZip,
  makeNeoCartridge,
  newPage,
  payload,
  waitForStatus,
} from './helpers.mjs';

let browser;
let context;
let page;

before(async () => {
  browser = await launchChromium();
});

after(async () => {
  await browser?.close();
});

beforeEach(async () => {
  ({ context, page } = await newPage(browser));
});

afterEach(async () => {
  await context?.close();
  context = undefined;
});

async function blockWorkletModule() {
  await page.addInitScript(() => {
    if (typeof AudioWorklet === 'undefined') return;
    AudioWorklet.prototype.addModule = () => new Promise(() => {});
  });
}

async function chooseSyntheticCartridge() {
  await page.setInputFiles('[data-input="rom"]', [
    payload('synthetic.neo', makeNeoCartridge()),
  ]);
  await page.setInputFiles('[data-input="bios"]', [
    payload('neogeo.zip', makeCartridgeBiosZip()),
  ]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await waitForStatus(page, 'bios', { tone: 'ok' });
}

/**
 * Start the game and assert the 6 s timeout surfaces as the boot error. The
 * 9 s wait is the only timing bound: it is the 6 s timeout plus margin.
 */
async function expectWorkletTimeoutOverlay() {
  await page.locator('[data-action="start-windowed"]').click();
  await page.waitForFunction(
    () => document.querySelector('[data-overlay]')?.dataset.state === 'error',
    undefined,
    { timeout: 9000 },
  );

  assert.equal(
    await page.locator('[data-overlay-title]').textContent(),
    'Could not start the emulator',
  );
  assert.match(
    await page.locator('[data-overlay-detail]').textContent(),
    /the browser did not load the audio worklet within 6 s\./,
  );
  assert.equal(
    await page.locator('[data-player] [data-status]').textContent(),
    'ERROR',
  );
}

test('a never-resolving addModule fails the worker boot with the timeout error', async () => {
  await blockWorkletModule();
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await expectWorkletTimeoutOverlay();
});

test('a never-resolving addModule fails the main-thread engine boot too', async () => {
  await blockWorkletModule();
  // `?engine=main` is the app's existing dev escape hatch; it is more robust
  // than deleting `window.Worker`, and it makes the page import the synced
  // engine SDK artifact (`/engine/geolith.sdk.js`) instead of the worker.
  const sdkRequests = [];
  page.on('request', (request) => {
    if (request.url().includes('/engine/geolith.sdk.js')) {
      sdkRequests.push(request.url());
    }
  });

  await page.goto(`${baseUrl}/?engine=main`);
  await chooseSyntheticCartridge();
  await expectWorkletTimeoutOverlay();
  assert.ok(
    sdkRequests.length > 0,
    'expected the main-thread path to load /engine/geolith.sdk.js',
  );
});
