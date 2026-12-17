/**
 * Left+Right and Up+Down reach the core as neutral, whatever combination of
 * keyboard, touch controls and gamepad holds them. `p1Mask`/`p2Mask` are what
 * the SDK passed to the core last.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  baseUrl,
  bootSyntheticCartridge,
  chooseSyntheticCartridge,
  installSyntheticPad,
  launchChromium,
  newPage,
} from './helpers.mjs';

const UP = 0x1;
const LEFT = 0x4;
const RIGHT = 0x8;
const PAD_DOWN = 13;
const PAD_RIGHT = 15;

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
  await installSyntheticPad(page);
});

afterEach(async () => {
  await context?.close();
  context = undefined;
});

/** Wait for the core's mask; report the last one seen when it never matches. */
async function expectMask(key, expected) {
  const deadline = Date.now() + 5000;
  let mask;
  while (Date.now() < deadline) {
    mask = await page.evaluate(
      async (key) => (await window.__neoweb.getStats())?.[key],
      key,
    );
    if (mask === expected) return;
    await page.waitForTimeout(50);
  }
  assert.equal(mask, expected, key);
}

for (const [engine, query] of [['worker', ''], ['main', '?engine=main']]) {
  test(`opposite directions are neutral (${engine})`, async () => {
    await page.goto(`${baseUrl}/${query}`);
    await chooseSyntheticCartridge(page);
    await bootSyntheticCartridge(page);

    // One source: keyboard.
    await page.keyboard.down('ArrowLeft');
    await expectMask('p1Mask', LEFT);
    await page.keyboard.down('ArrowRight');
    await expectMask('p1Mask', 0);
    await page.keyboard.down('ArrowUp');
    await expectMask('p1Mask', UP);
    // Releasing one side brings the still-held one back.
    await page.keyboard.up('ArrowRight');
    await expectMask('p1Mask', UP | LEFT);

    // Keyboard Up+Left against gamepad Down+Right.
    await page.evaluate(
      ([down, right]) => {
        window.__pad.press(down);
        window.__pad.press(right);
      },
      [PAD_DOWN, PAD_RIGHT],
    );
    await expectMask('p1Mask', 0);
    await page.keyboard.up('ArrowLeft');
    await page.keyboard.up('ArrowUp');
    await expectMask('p1Mask', 0x2 | RIGHT);

    // Touch controls against the gamepad. The desktop default hides them;
    // Backquote shows them, and the mouse holds the D-pad's Left.
    await page.keyboard.press('Backquote');
    const left = await page.locator('[data-osd] [data-dir="left"]').boundingBox();
    await page.mouse.move(left.x + left.width / 2, left.y + left.height / 2);
    await page.mouse.down();
    await expectMask('p1Mask', 0x2);
    await page.evaluate(() => window.__pad.releaseAll());
    await expectMask('p1Mask', LEFT);

    // Player 2 is filtered on its own.
    await page.keyboard.down('KeyJ');
    await page.keyboard.down('KeyL');
    await page.keyboard.down('KeyI');
    await expectMask('p2Mask', UP);
    await expectMask('p1Mask', LEFT);
  });
}
