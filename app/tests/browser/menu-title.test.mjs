/**
 * The Session menu must not widen the page for a long game title.
 *
 * A cartridge file name is shown verbatim (extension and separators gone) in
 * `.nw-menu__title`, which is `white-space: nowrap`. Its wrapper used to be a
 * flex item with the default `min-width: auto`, so the nowrap min-content width
 * escaped the card's width: the card (not the page) grew a horizontal scroll
 * area and the title could not show its ellipsis. The page-level assertions
 * below stay cheap guards, but the card scroll width and the title's right edge
 * are the regression signal. The title must truncate with an ellipsis instead,
 * on desktop and on phone-sized viewports.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  baseUrl,
  launchChromium,
  makeCartridgeBiosZip,
  makeNeoCartridge,
  newMobilePage,
  newPage,
  payload,
  waitForPlayerRunning,
  waitForStatus,
} from './helpers.mjs';

/** A deliberately very long (123-character) name ending in `.neo`. */
const LONG_ROM_NAME = `KOF-2003-Super-Plus-Perfect-Edition-Anniversary-Collector-Cartridge-Title-${'x'.repeat(45)}.neo`;

let browser;

before(async () => {
  browser = await launchChromium();
});

after(async () => {
  await browser?.close();
});

let context;
let page;

beforeEach(async () => {
  context = undefined;
  page = undefined;
});

afterEach(async () => {
  await context?.close();
  context = undefined;
  page = undefined;
});

async function bootLongTitle(target) {
  assert.ok(
    LONG_ROM_NAME.length > 120,
    `fixture name must be long enough to truncate: ${LONG_ROM_NAME.length}`,
  );
  await target.goto(`${baseUrl}/`);
  await target.locator('[data-action="start-windowed"]').waitFor();
  await target.setInputFiles('[data-input="rom"]', [
    payload(LONG_ROM_NAME, makeNeoCartridge()),
  ]);
  await target.setInputFiles('[data-input="bios"]', [
    payload('neogeo.zip', makeCartridgeBiosZip()),
  ]);
  await waitForStatus(target, 'rom', { tone: 'ok' });
  await waitForStatus(target, 'bios', { tone: 'ok' });
  await target.locator('[data-action="start-windowed"]').click();
  await waitForPlayerRunning(target);
}

/** Esc is the documented menu shortcut; the key event is trusted. */
async function openMenu(target) {
  await target.keyboard.press('Escape');
  await target.locator('[data-menu]').waitFor({ state: 'visible' });
}

async function assertMenuFits(target) {
  const metrics = await target.evaluate(() => {
    const title = document.querySelector('[data-menu-title]');
    const card = document.querySelector('.nw-menu__card');
    const root = document.documentElement;
    const titleStyle = getComputedStyle(title);
    const cardBox = card.getBoundingClientRect();
    const titleBox = title.getBoundingClientRect();
    return {
      viewportWidth: window.innerWidth,
      rootScrollWidth: root.scrollWidth,
      rootClientWidth: root.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      cardLeft: cardBox.left,
      cardRight: cardBox.right,
      cardScrollWidth: card.scrollWidth,
      cardClientWidth: card.clientWidth,
      cardClientRight: cardBox.left + card.clientLeft + card.clientWidth,
      titleText: title.textContent,
      titleRight: titleBox.right,
      titleScrollWidth: title.scrollWidth,
      titleClientWidth: title.clientWidth,
      titleOverflow: titleStyle.textOverflow,
      titleWhitespace: titleStyle.whiteSpace,
      actions: Array.from(
        document.querySelectorAll('[data-menu] button:not([hidden])'),
      ).map((button) => {
        const box = button.getBoundingClientRect();
        return {
          label: button.textContent?.trim(),
          visible: box.width > 0 && box.height > 0,
          left: box.left,
          right: box.right,
        };
      }),
    };
  });

  assert.match(metrics.titleText, /KOF 2003/);
  assert.equal(
    metrics.rootScrollWidth <= metrics.viewportWidth,
    true,
    `the page scrolls horizontally: scrollWidth ${metrics.rootScrollWidth} > viewport ${metrics.viewportWidth}`,
  );
  assert.equal(
    metrics.rootScrollWidth <= metrics.rootClientWidth,
    true,
    `a horizontal scrollbar is present: ${metrics.rootScrollWidth} > ${metrics.rootClientWidth}`,
  );
  assert.equal(
    metrics.bodyScrollWidth <= metrics.viewportWidth,
    true,
    `the body overflows: ${metrics.bodyScrollWidth} > ${metrics.viewportWidth}`,
  );
  assert.equal(
    metrics.cardRight <= metrics.viewportWidth,
    true,
    `the menu card right edge ${metrics.cardRight} is outside the ${metrics.viewportWidth}px viewport`,
  );
  assert.equal(
    metrics.cardLeft >= 0,
    true,
    `the menu card left edge ${metrics.cardLeft} is outside the viewport`,
  );
  assert.equal(
    metrics.cardScrollWidth <= metrics.cardClientWidth,
    true,
    `the menu card scrolls horizontally: ${metrics.cardScrollWidth} > ${metrics.cardClientWidth}`,
  );
  assert.equal(
    metrics.titleRight <= metrics.cardClientRight + 1,
    true,
    `the title right edge ${metrics.titleRight} escapes the card client box ${metrics.cardClientRight}`,
  );
  assert.equal(
    metrics.titleScrollWidth > metrics.titleClientWidth,
    true,
    `the title is not truncated: scrollWidth ${metrics.titleScrollWidth} <= clientWidth ${metrics.titleClientWidth}`,
  );
  assert.equal(metrics.titleOverflow, 'ellipsis');
  assert.equal(metrics.titleWhitespace, 'nowrap');

  assert.ok(metrics.actions.length >= 8, 'menu actions are missing');
  for (const action of metrics.actions) {
    assert.equal(action.visible, true, `menu action ${action.label} is not visible`);
    assert.equal(
      action.left >= 0 && action.right <= metrics.viewportWidth,
      true,
      `menu action ${action.label} is outside the viewport (${action.left}..${action.right} of ${metrics.viewportWidth})`,
    );
  }

  // The actions stay reachable by keyboard, not just painted.
  await target.locator('[data-menu-action="resume"]').focus();
  assert.equal(
    await target.evaluate(
      () => document.activeElement?.getAttribute('data-menu-action') === 'resume',
    ),
    true,
    'Resume could not take focus',
  );
}

test('desktop: a long title truncates and the menu does not widen the page', async () => {
  ({ context, page } = await newPage(browser));
  await bootLongTitle(page);
  await openMenu(page);
  await assertMenuFits(page);
});

test('mobile 390x844: a long title truncates and the menu does not widen the page', async () => {
  ({ context, page } = await newMobilePage(browser));
  await bootLongTitle(page);
  assert.equal(
    await page.evaluate(() => window.innerWidth),
    390,
    'expected the 390x844 mobile viewport',
  );
  await openMenu(page);
  await assertMenuFits(page);
});

test('mobile 320x568: a long title truncates and the menu does not widen the page', async () => {
  ({ context, page } = await newMobilePage(browser, {
    viewport: { width: 320, height: 568 },
  }));
  await bootLongTitle(page);
  assert.equal(
    await page.evaluate(() => window.innerWidth),
    320,
    'expected the 320x568 mobile viewport',
  );
  await openMenu(page);
  await assertMenuFits(page);
});

test('mobile landscape 568x320: a long title truncates and the menu does not widen the page', async () => {
  ({ context, page } = await newMobilePage(browser, {
    viewport: { width: 568, height: 320 },
  }));
  await bootLongTitle(page);
  assert.equal(
    await page.evaluate(() => window.innerWidth),
    568,
    'expected the 568x320 landscape viewport',
  );
  await openMenu(page);
  await assertMenuFits(page);
});
