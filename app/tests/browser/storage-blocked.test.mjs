/**
 * Start with all browser storage blocked.
 *
 * With every cookie blocked, Chrome throws a SecurityError on merely reading
 * the `sessionStorage`/`localStorage` properties. The isolation check, the
 * stored options and the player settings must treat that as "nothing stored":
 * the page has to render and boot instead of staying blank.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  baseUrl,
  bootSyntheticCartridge,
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

for (const [label, search] of [['worker engine', ''], ['?engine=main', '?engine=main']]) {
  test(`the page starts and boots with all browser storage blocked (${label})`, async () => {
    await page.addInitScript(() => {
      for (const name of ['sessionStorage', 'localStorage']) {
        Object.defineProperty(window, name, {
          configurable: true,
          get() {
            throw new DOMException(`${name} is blocked`, 'SecurityError');
          },
        });
      }
    });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(`${baseUrl}/${search}`);
    await page.locator('[data-action="start-windowed"]').waitFor({ timeout: 10000 });
    await chooseSyntheticCartridge(page);
    await bootSyntheticCartridge(page);
    assert.deepEqual(errors, [], 'no uncaught page error');
  });
}
