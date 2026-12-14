/**
 * OSD thumb-reach positions.
 *
 * Phone portrait centres the d-pad and face clusters at 75 % of the player
 * height, clamped above the Select/Start pills on very short screens. Landscape
 * touch devices place both clusters at 58 % of the height, a little below the
 * middle, clamped above the pills on short landscape, while a fine pointer
 * (desktop) keeps the exact 50 % centring. The picture in portrait must stay
 * above the controls.
 *
 * Every case boots the shared synthetic cartridge in a real Chromium context:
 * mobile emulation for the touch layouts (so the coarse-pointer media queries
 * are genuine, see helpers.mjs) and a 1280×800 fine-pointer context with the
 * stored OSD override for the desktop case. All measurements are CSS pixels
 * from real layout boxes; nothing fakes matchMedia.
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  baseUrl,
  bootSyntheticCartridge,
  chooseSyntheticCartridge,
  launchChromium,
  newMobilePage,
  newPage,
} from './helpers.mjs';

let browser;

before(async () => {
  browser = await launchChromium();
});

after(async () => {
  await browser?.close();
});

const SELECTORS = {
  pad: '.nw-pad',
  face: '.nw-face',
  select: '.nw-corner--select',
  start: '.nw-corner--start',
  tools: '.nw-tools',
  canvas: '.nw-canvas',
};

/** Boot the shared synthetic cartridge on an already-created page. */
async function bootPlayer(page) {
  await page.goto(`${baseUrl}/`);
  await page.locator('[data-action="start-windowed"]').waitFor();
  await chooseSyntheticCartridge(page);
  await bootSyntheticCartridge(page);
}

/** Boot the player in a real mobile-emulation context of the given size. */
async function bootTouch(viewport) {
  const { context, page } = await newMobilePage(browser, { viewport });
  try {
    await bootPlayer(page);
  } catch (error) {
    await context.close();
    throw error;
  }
  return { context, page };
}

/** Boot the player in the default 1280×800 fine-pointer desktop context. */
async function bootDesktop() {
  const { context, page } = await newPage(browser);
  // The desktop default hides the OSD; the stored override shows it so the
  // real desktop layout rules apply.
  await page.addInitScript(() => {
    localStorage.setItem('neoweb.osd.force', 'on');
  });
  try {
    await bootPlayer(page);
  } catch (error) {
    await context.close();
    throw error;
  }
  return { context, page };
}

/** Real layout boxes, the media state and the document width for one page. */
function readLayout(page) {
  return page.evaluate((selectors) => {
    const rects = {};
    for (const [name, selector] of Object.entries(selectors)) {
      const element = document.querySelector(selector);
      if (!element) throw new Error(`missing ${selector}`);
      const rect = element.getBoundingClientRect();
      rects[name] = {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        right: rect.right,
        bottom: rect.bottom,
      };
    }
    const targets = Array.from(
      document.querySelectorAll('.nw-pad__dir, .nw-corner, .nw-tool'),
    ).map((element) => {
      const rect = element.getBoundingClientRect();
      return {
        name: `${element.className} ${element.getAttribute('aria-label') ?? ''}`.trim(),
        width: rect.width,
        height: rect.height,
      };
    });
    return {
      rects,
      targets,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      osdVisible: document
        .querySelector('[data-player]')
        .classList.contains('nw-osd-visible'),
      display: {
        pad: getComputedStyle(document.querySelector('.nw-pad')).display,
        face: getComputedStyle(document.querySelector('.nw-face')).display,
      },
      media: {
        landscape: matchMedia(
          '(orientation: landscape) and (min-width: 640px)',
        ).matches,
        fine: matchMedia('(pointer: fine) and (hover: hover)').matches,
        coarse: matchMedia('(pointer: coarse)').matches,
      },
    };
  }, SELECTORS);
}

function assertVisible(layout) {
  assert.equal(layout.osdVisible, true, 'OSD is not visible');
  assert.notEqual(layout.display.pad, 'none', '.nw-pad is display:none');
  assert.notEqual(layout.display.face, 'none', '.nw-face is display:none');
}

/** Axis-aligned box intersection, used to prove controls do not cover others. */
function overlaps(a, b) {
  return a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom;
}

function assertSeparated(layout, first, second) {
  const a = layout.rects[first];
  const b = layout.rects[second];
  assert.equal(
    overlaps(a, b),
    false,
    `${first} overlaps ${second}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`,
  );
}

function assertInsideViewport(layout, name) {
  const rect = layout.rects[name];
  assert.ok(rect.x >= 0, `${name} starts left of the viewport (${rect.x})`);
  assert.ok(rect.y >= 0, `${name} starts above the viewport (${rect.y})`);
  assert.ok(
    rect.right <= layout.innerWidth,
    `${name} right edge ${rect.right} > ${layout.innerWidth}`,
  );
  assert.ok(
    rect.bottom <= layout.innerHeight,
    `${name} bottom ${rect.bottom} > ${layout.innerHeight}`,
  );
}

function assertBottomGap(layout, name, expected, tolerance = 2) {
  const gap = layout.innerHeight - layout.rects[name].bottom;
  assert.ok(
    Math.abs(gap - expected) <= tolerance,
    `${name} bottom gap is ${gap.toFixed(1)} px, expected ${expected} ± ${tolerance}`,
  );
}

function assertHalfHeight(layout, name, ratio, tolerance = 2) {
  const rect = layout.rects[name];
  const centre = rect.y + rect.height / 2;
  const expected = layout.innerHeight * ratio;
  assert.ok(
    Math.abs(centre - expected) <= tolerance,
    `${name} centre y is ${centre.toFixed(1)} px, expected ${expected.toFixed(
      1,
    )} px (${ratio * 100} % ± ${tolerance})`,
  );
}

function assertTargets(layout) {
  assert.ok(layout.targets.length > 0, 'no OSD targets found');
  for (const target of layout.targets) {
    assert.ok(
      Math.abs(target.height - 44) <= 0.5,
      `${target.name} height is ${target.height} px, expected 44`,
    );
    assert.ok(
      target.width >= 44 - 0.5,
      `${target.name} width is ${target.width} px, expected at least 44`,
    );
  }
}

function assertNoHorizontalOverflow(layout) {
  assert.ok(
    layout.scrollWidth <= layout.innerWidth,
    `document scrollWidth ${layout.scrollWidth} > viewport ${layout.innerWidth}`,
  );
}

/** Distance from a cluster's bottom to the portrait pill band (12px + 44px). */
function pillClearance(layout, name) {
  return layout.innerHeight - 56 - layout.rects[name].bottom;
}

/** Portrait: both clusters centred at 75 %, clear of the pills and every band. */
function assertPortraitLayout(layout) {
  assertVisible(layout);
  assert.equal(layout.media.landscape, false, 'portrait context matched landscape');
  assert.equal(layout.media.coarse, true, 'portrait context is not coarse');
  assertHalfHeight(layout, 'pad', 0.75);
  assertHalfHeight(layout, 'face', 0.75);
  for (const name of ['pad', 'face']) {
    const clearance = pillClearance(layout, name);
    assert.ok(
      clearance >= 4,
      `${name} leaves only ${clearance.toFixed(1)} px above the pills`,
    );
  }
  for (const name of ['pad', 'face', 'select', 'start', 'tools', 'canvas']) {
    assertInsideViewport(layout, name);
  }
  for (const [first, second] of [
    ['pad', 'select'],
    ['pad', 'tools'],
    ['face', 'start'],
    ['face', 'tools'],
    ['pad', 'face'],
    ['canvas', 'pad'],
    ['canvas', 'face'],
  ]) {
    assertSeparated(layout, first, second);
  }
  assertTargets(layout);
  assertNoHorizontalOverflow(layout);
}

/** Short portrait: 75 % would reach the pills, so the clamp has to bind. */
function assertShortPortraitLayout(layout) {
  assertVisible(layout);
  assert.equal(layout.media.landscape, false, 'portrait context matched landscape');
  assert.equal(layout.media.coarse, true, 'portrait context is not coarse');
  for (const name of ['pad', 'face']) {
    assert.ok(
      layout.rects[name].y + layout.rects[name].height / 2 <=
        layout.innerHeight * 0.75 - 4,
      `${name} is still at 75 % — the short-portrait clamp did not bind`,
    );
    const clearance = pillClearance(layout, name);
    assert.ok(
      clearance >= 15.5,
      `${name} leaves only ${clearance.toFixed(1)} px above the pills`,
    );
    // Both clusters are 120 px on this 320 px-wide, short screen.
    assertBottomGap(layout, name, 72);
  }
  for (const name of ['pad', 'face', 'select', 'start', 'tools', 'canvas']) {
    assertInsideViewport(layout, name);
  }
  for (const [first, second] of [
    ['pad', 'select'],
    ['pad', 'tools'],
    ['face', 'start'],
    ['face', 'tools'],
    ['pad', 'face'],
    ['canvas', 'pad'],
    ['canvas', 'face'],
  ]) {
    assertSeparated(layout, first, second);
  }
  assertTargets(layout);
  assertNoHorizontalOverflow(layout);
}

test('390×844 portrait centres both clusters at 75 % of the height', async () => {
  const { context, page } = await bootTouch({ width: 390, height: 844 });
  try {
    assertPortraitLayout(await readLayout(page));
  } finally {
    await context.close();
  }
});

test('320×568 portrait centres both clusters at 75 % and clears the pills', async () => {
  const { context, page } = await bootTouch({ width: 320, height: 568 });
  try {
    assertPortraitLayout(await readLayout(page));
  } finally {
    await context.close();
  }
});

test('320×480 short portrait clamps both clusters above the pill band', async () => {
  const { context, page } = await bootTouch({ width: 320, height: 480 });
  try {
    assertShortPortraitLayout(await readLayout(page));
  } finally {
    await context.close();
  }
});

/** Landscape touch: 58 % centre, still clear of the bottom and top bands. */
function assertLandscapeLayout(layout) {
  assertVisible(layout);
  assert.equal(layout.media.landscape, true, 'landscape media query did not match');
  assert.equal(layout.media.fine, false, 'landscape context reports a fine pointer');
  assert.equal(layout.media.coarse, true, 'landscape context is not coarse');
  assertHalfHeight(layout, 'pad', 0.58);
  assertHalfHeight(layout, 'face', 0.58);
  for (const name of ['pad', 'face', 'select', 'start', 'tools']) {
    assertInsideViewport(layout, name);
  }
  for (const [first, second] of [
    ['pad', 'select'],
    ['pad', 'tools'],
    ['face', 'start'],
    ['face', 'tools'],
    ['pad', 'face'],
  ]) {
    assertSeparated(layout, first, second);
  }
  for (const name of ['pad', 'face']) {
    assert.ok(
      layout.innerHeight - layout.rects[name].bottom > 48,
      `${name} leaves less than a 48 px bottom gap`,
    );
  }
  assertTargets(layout);
  assertNoHorizontalOverflow(layout);
}

test('1024×768 touch landscape places both clusters at 58 % of the height', async () => {
  const { context, page } = await bootTouch({ width: 1024, height: 768 });
  try {
    assertLandscapeLayout(await readLayout(page));
  } finally {
    await context.close();
  }
});

test('844×390 touch landscape places both clusters at 58 % and fits the viewport', async () => {
  const { context, page } = await bootTouch({ width: 844, height: 390 });
  try {
    assertLandscapeLayout(await readLayout(page));
  } finally {
    await context.close();
  }
});

/** Short landscape: 58 % would reach the pills, so the clamp has to bind. */
function assertShortLandscapeLayout(layout) {
  assertVisible(layout);
  assert.equal(layout.media.landscape, true, 'landscape media query did not match');
  assert.equal(layout.media.fine, false, 'landscape context reports a fine pointer');
  assert.equal(layout.media.coarse, true, 'landscape context is not coarse');

  // Select/Start pills: 16 px from the bottom, 44 px tall.
  const pillTop = layout.innerHeight - 60;
  for (const name of ['pad', 'face']) {
    const rect = layout.rects[name];
    assert.ok(
      rect.bottom <= pillTop - 4,
      `${name} bottom ${rect.bottom} is within 4 px of the pill band at ${pillTop}`,
    );
    assert.ok(
      rect.y + rect.height / 2 <= layout.innerHeight * 0.58 - 4,
      `${name} is still at 58 % — the short-landscape clamp did not bind`,
    );
  }

  for (const name of ['pad', 'face', 'select', 'start', 'tools']) {
    assertInsideViewport(layout, name);
  }
  for (const [first, second] of [
    ['pad', 'select'],
    ['pad', 'tools'],
    ['face', 'start'],
    ['face', 'tools'],
    ['pad', 'face'],
  ]) {
    assertSeparated(layout, first, second);
  }
  assertTargets(layout);
  assertNoHorizontalOverflow(layout);
}

test('640×280 short touch landscape clamps both clusters above the pill band', async () => {
  const { context, page } = await bootTouch({ width: 640, height: 280 });
  try {
    assertShortLandscapeLayout(await readLayout(page));
  } finally {
    await context.close();
  }
});

test('desktop 1280×800 with a fine pointer keeps both clusters centred at 50 %', async () => {
  const { context, page } = await bootDesktop();
  try {
    const layout = await readLayout(page);
    assertVisible(layout);
    assert.equal(layout.media.landscape, true, 'desktop context is not landscape');
    assert.equal(layout.media.fine, true, 'desktop context is not a fine pointer');
    assertHalfHeight(layout, 'pad', 0.5, 1);
    assertHalfHeight(layout, 'face', 0.5, 1);
    assertTargets(layout);
    assertNoHorizontalOverflow(layout);
  } finally {
    await context.close();
  }
});
