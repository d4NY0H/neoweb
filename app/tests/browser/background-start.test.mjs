/**
 * A game whose boot finishes while the tab is hidden must start paused, with
 * the menu up, on both engine paths. The page's visibility is emulated: the
 * init script makes `document.visibilityState`/`document.hidden` follow a
 * flag and the test dispatches `visibilitychange` like the browser would.
 *
 * The old main-thread path paused (the engine's synchronous `ready` opened the
 * menu) but then reported RUNNING; the worker path paused only once `ready`
 * had made the round trip. Both now pause right after start(). The worker may
 * still run its first tick (the 2-frame prefill) before the pause message,
 * since its animation frame can be served between the two messages.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  baseUrl,
  chooseSyntheticCartridge,
  launchChromium,
  newPage,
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

function emulateVisibility() {
  window.__neowebHidden = false;
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (window.__neowebHidden ? 'hidden' : 'visible'),
  });
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => window.__neowebHidden,
  });
}

async function setHidden(hidden) {
  await page.evaluate((hidden) => {
    window.__neowebHidden = hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

for (const [engine, query] of [['worker', ''], ['main', '?engine=main']]) {
  test(`a game started in a background tab starts paused (${engine})`, async () => {
    await page.addInitScript(emulateVisibility);
    await page.goto(`${baseUrl}/${query}`);
    await chooseSyntheticCartridge(page);
    await page.locator('[data-action="start-windowed"]').click();
    // The player switched in on the click; the boot itself is still running.
    await page.locator('[data-player]').waitFor();
    await setHidden(true);

    // Boot finishes behind the hidden tab: the menu must be up and the game
    // paused, not running until the player comes back.
    await page.waitForFunction(
      () => window.__neoweb?.getMode && document.querySelector('[data-overlay]')?.hidden === true,
      undefined,
      { timeout: 60000 },
    );
    await page.waitForTimeout(300);
    const snapshot = await page.evaluate(async () => ({
      status: document.querySelector('[data-player] [data-status]')?.textContent,
      menuOpen: window.__neoweb.isMenuOpen(),
      mode: window.__neoweb.getMode(),
    }));
    assert.equal(snapshot.mode, engine);
    assert.equal(snapshot.menuOpen, true, 'the menu explains the frozen game');
    assert.equal(snapshot.status, 'PAUSED');
    if (engine === 'worker') {
      const stats = await page.evaluate(() => window.__neoweb.getStats());
      assert.equal(stats.paused, true, 'the worker engine is paused');
    }
    // No frames run while hidden.
    const fps = await page.evaluate(async () => {
      const before = (await window.__neoweb.getStats())?.framesProduced ?? null;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const after = (await window.__neoweb.getStats())?.framesProduced ?? null;
      return { before, after };
    });
    assert.equal(fps.after, fps.before, `frames ran while hidden: ${JSON.stringify(fps)}`);

    // Back in the foreground the menu is still up; Resume runs the game.
    await setHidden(false);
    await page.locator('[data-menu-action="resume"]').click();
    await page.waitForFunction(
      () => document.querySelector('[data-player] [data-status]')?.textContent === 'RUNNING',
    );
  });
}
