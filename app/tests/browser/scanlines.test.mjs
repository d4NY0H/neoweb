/**
 * Scanline overlay: boot a synthetic cartridge, open the player menu and
 * exercise the switch through the real UI, then boot again to prove the
 * localStorage preference is restored.
 *
 * The synthetic cartridge is a valid NEO\x01 header with zeroed sizes and a
 * padded body; the BIOS zip carries the four MVS members the core requires.
 * Both are generated here, so no game or BIOS fixture is needed.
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
  waitForPlayerRunning,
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
 * Start the game and wait until the engine reports RUNNING, asserting
 * cross-origin isolation and surfacing the overlay's error text on failure.
 */
async function bootToPlayer() {
  await page.locator('[data-action="start-windowed"]').click();
  await waitForPlayerRunning(page);
}

async function openMenu() {
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
}

test('the menu scanline switch persists across a second boot', async () => {
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();

  const scanlines = page.locator('[data-switch="scanlines"]');
  const crt = page.locator('[data-crt]');
  assert.equal(await scanlines.getAttribute('aria-checked'), 'false');
  assert.equal(await crt.getAttribute('hidden'), '');

  await scanlines.click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-switch="scanlines"]')
        ?.getAttribute('aria-checked') === 'true',
  );

  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.crt.scanlines')),
    '1',
  );
  assert.equal(await crt.getAttribute('hidden'), null);
  const overlay = await crt.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    height: element.getBoundingClientRect().height,
    tile: element.style.getPropertyValue('--nw-scan-tile'),
  }));
  assert.ok(overlay.width > 0, 'scanline overlay has no width');
  assert.ok(overlay.height > 0, 'scanline overlay has no height');
  assert.match(overlay.tile, /^[\d.]+px$/);

  // A fresh boot in the same profile must restore the stored preference.
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();

  assert.equal(
    await page.locator('[data-switch="scanlines"]').getAttribute('aria-checked'),
    'true',
  );
  assert.equal(await page.locator('[data-crt]').getAttribute('hidden'), null);

  // Turning it off is persisted too.
  await page.locator('[data-switch="scanlines"]').click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-switch="scanlines"]')
        ?.getAttribute('aria-checked') === 'false',
  );
  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.crt.scanlines')),
    '0',
  );
  assert.equal(await page.locator('[data-crt]').getAttribute('hidden'), '');
});
