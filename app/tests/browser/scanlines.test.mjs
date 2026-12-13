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

test('a device-pixel-ratio change re-lays the scanlines without a resize', async () => {
  // A DPR-only Emulation.setDeviceMetricsOverride changes devicePixelRatio but
  // dispatches no resolution media-query change event; an override that also
  // changes the viewport size does fire it. So record the resolution queries the
  // app arms in a stub and fire a real MediaQueryListEvent at the latest one:
  // this covers the listener, the single-listener re-arm and the layout effect.
  await page.addInitScript(() => {
    const nativeMatchMedia = window.matchMedia.bind(window);
    const armed = [];
    window.__dprQueries = armed;
    window.__dpr = 1;
    Object.defineProperty(window, 'devicePixelRatio', {
      configurable: true,
      get: () => window.__dpr,
    });
    class StubDprQuery {
      constructor(media) {
        this.media = media;
        this.matches = true;
        this.adds = 0;
        this.removes = 0;
        this.handlers = new Set();
        armed.push(this);
      }

      addEventListener(type, handler) {
        if (type !== 'change') return;
        this.adds++;
        this.handlers.add(handler);
      }

      removeEventListener(type, handler) {
        if (type !== 'change') return;
        this.removes++;
        this.handlers.delete(handler);
      }

      fire() {
        const event = new MediaQueryListEvent('change', {
          media: this.media,
          matches: false,
        });
        for (const handler of [...this.handlers]) handler(event);
      }
    }
    window.matchMedia = (query) =>
      query.startsWith('(resolution:')
        ? new StubDprQuery(query)
        : nativeMatchMedia(query);
  });

  // A short viewport makes one source row fall below two device pixels at
  // DPR 1: the pattern would read as a grey veil, so the overlay stays hidden
  // even though the switch is on.
  await page.setViewportSize({ width: 800, height: 300 });
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();
  await page.locator('[data-switch="scanlines"]').click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-switch="scanlines"]')
        ?.getAttribute('aria-checked') === 'true',
  );

  const crt = page.locator('[data-crt]');
  const hidden = () => crt.getAttribute('hidden');
  const tile = () =>
    crt.evaluate((element) =>
      element.style.getPropertyValue('--nw-scan-tile'),
    );
  const queryState = () =>
    page.evaluate(() => {
      const list = window.__dprQueries.at(-1);
      return list
        ? {
            media: list.media,
            adds: list.adds,
            removes: list.removes,
            listeners: list.handlers.size,
            total: window.__dprQueries.length,
          }
        : null;
    });
  const simulateDpr = (dpr) =>
    page.evaluate((dpr) => {
      window.__dpr = dpr;
      const list = window.__dprQueries.at(-1);
      if (!list) throw new Error('no resolution media query armed');
      list.fire();
    }, dpr);

  assert.ok(
    parseFloat(await tile()) < 2,
    'the test viewport must put one source row below two device pixels at DPR 1',
  );
  assert.equal(await hidden(), '');
  // The row period is expressed in CSS pixels and must not change with DPR.
  const cssTile = await tile();
  assert.deepEqual(await queryState(), {
    media: '(resolution: 1dppx)',
    adds: 1,
    removes: 0,
    listeners: 1,
    total: 1,
  });

  // DPR 2 doubles the device pixels per row: the overlay must appear without
  // any resize or canvas mutation, and exactly one new query is armed at
  // 2dppx while the old one is disarmed.
  await simulateDpr(2);
  assert.equal(await hidden(), null);
  assert.equal(await tile(), cssTile);
  assert.deepEqual(await queryState(), {
    media: '(resolution: 2dppx)',
    adds: 1,
    removes: 0,
    listeners: 1,
    total: 2,
  });
  const previous = await page.evaluate(() => {
    const list = window.__dprQueries.at(-2);
    return { adds: list.adds, removes: list.removes, listeners: list.handlers.size };
  });
  assert.deepEqual(previous, { adds: 1, removes: 1, listeners: 0 });

  // Fractional DPR: 1.5 source-row pixels is above the two-device-pixel floor,
  // and the query must carry the exact fractional ratio.
  await simulateDpr(1.5);
  assert.equal(await hidden(), null);
  assert.deepEqual(await queryState(), {
    media: '(resolution: 1.5dppx)',
    adds: 1,
    removes: 0,
    listeners: 1,
    total: 3,
  });

  // Back to DPR 1: a one-shot listener would have missed this third change.
  await simulateDpr(1);
  assert.equal(await hidden(), '');
  assert.equal(await tile(), cssTile);
  assert.deepEqual(await queryState(), {
    media: '(resolution: 1dppx)',
    adds: 1,
    removes: 0,
    listeners: 1,
    total: 4,
  });

  // Closing the game disposes the player: the armed query must be disarmed, so
  // a later change event cannot re-layout a view that no longer exists.
  await page.locator('[data-menu-action="close"]').click();
  await page.locator('[data-action="start-windowed"]').waitFor();
  assert.deepEqual(await queryState(), {
    media: '(resolution: 1dppx)',
    adds: 1,
    removes: 1,
    listeners: 0,
    total: 4,
  });
  assert.equal(await page.locator('[data-crt]').count(), 0);
  await simulateDpr(2);
  assert.equal(await queryState().then((state) => state.listeners), 0);
});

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
