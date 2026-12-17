/**
 * Router, history and window title around a game session.
 *
 * - Closing a game steps back onto the landing entry Start pushed, so a game
 *   adds one history entry, and Back from the library never shows a dead
 *   player ("No ROM selected").
 * - A `#/play` entry without a selected game (Forward after a close, a reload,
 *   a bookmark) shows the library; Forward onto it steps back, so no second
 *   library entry appears.
 * - The player's title names the game; the router must not overwrite it.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  assertCleanApartFromWatchdog,
  baseUrl,
  bootSyntheticCartridge,
  chooseSyntheticCartridge,
  launchChromium,
  newPage,
  watchConsole,
} from './helpers.mjs';

const LANDING_TITLE = 'neoweb — Neo Geo in the browser';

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

function snapshot() {
  return page.evaluate(() => ({
    length: history.length,
    hash: location.hash,
    title: document.title,
    view: document.getElementById('app')?.dataset.view,
  }));
}

async function closeGameFromMenu() {
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
  await page.locator('[data-menu-action="close"]').click();
  await page.locator('[data-action="start-windowed"]').waitFor();
  await page.waitForFunction(() => document.getElementById('app')?.dataset.view === 'landing');
}

/** Give a stray hashchange/popstate time to re-render before asserting. */
async function settle() {
  await page.waitForTimeout(300);
}

test('the player title names the game and closing restores the landing title', async () => {
  await page.goto(`${baseUrl}/`);
  assert.equal(await page.title(), LANDING_TITLE);
  await chooseSyntheticCartridge(page);
  await bootSyntheticCartridge(page);
  assert.equal(await page.title(), 'neoweb — synthetic');
  await closeGameFromMenu();
  assert.equal(await page.title(), LANDING_TITLE);
});

for (const [label, search] of [['worker engine', ''], ['?engine=main', '?engine=main']]) {
  test(`a game adds one history entry and Back after Close never shows a dead player (${label})`, async () => {
    const watcher = watchConsole(page);
    await page.goto(`${baseUrl}/${search}`);
    const start = await snapshot();

    for (let round = 0; round < 2; round += 1) {
      await chooseSyntheticCartridge(page);
      await bootSyntheticCartridge(page);
      const playing = await snapshot();
      assert.equal(playing.hash, '#/play');
      assert.equal(playing.length, start.length + 1, 'Start pushes one entry');

      await closeGameFromMenu();
      const closed = await snapshot();
      // Close steps back instead of pushing `#/`: no growth across games.
      assert.equal(closed.length, start.length + 1, `round ${round}: no extra entry on close`);
      // Back on the entry Start was pressed on (the hash-less first load).
      assert.equal(closed.hash, start.hash);
      assert.equal(closed.view, 'landing');
    }

    // Forward reaches the stale `#/play` entry: it is stepped back over
    // instead of booting a player with no game.
    await page.goForward();
    await settle();
    const forward = await snapshot();
    assert.equal(forward.view, 'landing');
    assert.equal(forward.hash, start.hash);
    assert.equal(await page.locator('[data-player]').count(), 0);
    // One Back press leaves the site: there is no second library entry.
    await page.goBack();
    assert.equal(page.url(), 'about:blank');

    assertCleanApartFromWatchdog(watcher, 'history navigation logged a problem');
  });
}

test('Back from a running game returns to the library, Forward does not boot a dead player', async () => {
  const watcher = watchConsole(page);
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge(page);
  await bootSyntheticCartridge(page);
  await page.goBack();
  await page.locator('[data-action="start-windowed"]').waitFor();
  assert.equal((await snapshot()).view, 'landing');

  await page.goForward();
  await settle();
  const forward = await snapshot();
  assert.equal(forward.view, 'landing');
  assert.equal(forward.title, LANDING_TITLE);
  assertCleanApartFromWatchdog(watcher, 'Back/Forward logged a problem');
});

test('opening #/play directly shows the library, not a "No ROM selected" error', async () => {
  const watcher = watchConsole(page);
  await page.goto(`${baseUrl}/#/play`);
  await page.locator('[data-action="start-windowed"]').waitFor();
  const state = await snapshot();
  assert.equal(state.view, 'landing');
  assert.equal(state.hash, '#/');
  assertCleanApartFromWatchdog(watcher, 'a direct #/play load logged a problem');
});

test('Esc in webkit fullscreen leaves the menu closed', async () => {
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge(page);
  await bootSyntheticCartridge(page);
  // Older iPad Safari: only the prefixed property names the fullscreen element.
  await page.evaluate(() => {
    Object.defineProperty(document, 'webkitFullscreenElement', {
      configurable: true,
      get: () => document.getElementById('app'),
    });
  });
  await page.keyboard.press('Escape');
  await settle();
  assert.equal(await page.locator('[data-menu]').isVisible(), false);
});
