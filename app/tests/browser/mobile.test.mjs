/**
 * Mobile behaviour: pointer media defaults, multi-touch, double-tap, the
 * pseudo-fullscreen fallback, the degraded-landscape notice and the face
 * button highlight.
 *
 * The context is real Chromium mobile emulation (390×844, DPR 3, touch), not a
 * narrow desktop window: see `newMobilePage`/`assertMobileMediaEmulation` in
 * helpers.mjs. Touch gestures go through CDP `Input.dispatchTouchEvent` so the
 * app sees trusted pointer events with `pointerType: 'touch'`, the same path a
 * phone uses. No fixed sleeps: every wait is tied to a DOM state.
 *
 * Player cases boot the shared in-memory cartridge + BIOS fixture; no ROM or
 * BIOS file is committed or read from the developer's machine.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  assertMobileMediaEmulation,
  baseUrl,
  bootSyntheticCartridge,
  chooseSyntheticCartridge,
  launchChromium,
  newMobilePage,
  newPage,
} from './helpers.mjs';

let browser;
let context;
let page;
let cdp;

before(async () => {
  browser = await launchChromium();
});

after(async () => {
  await browser?.close();
});

beforeEach(async () => {
  ({ context, page } = await newMobilePage(browser));
  cdp = await context.newCDPSession(page);
});

afterEach(async () => {
  await context?.close();
  context = undefined;
  cdp = undefined;
});

async function openLanding(target = page) {
  await target.goto(`${baseUrl}/`);
  await target.locator('[data-action="start-windowed"]').waitFor();
}

async function boot() {
  await openLanding();
  await chooseSyntheticCartridge(page);
  await bootSyntheticCartridge(page);
}

async function centerOf(selector) {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box, `no bounding box for ${selector}`);
  return {
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
  };
}

function touchPoint({ x, y }, id) {
  return { x, y, id, radiusX: 5, radiusY: 5, force: 1 };
}

async function touchStart(points) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: points,
  });
}

async function touchEnd(points) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: points,
  });
}

async function tap({ x, y }) {
  const point = touchPoint({ x, y }, 1);
  await touchStart([point]);
  await touchEnd([point]);
}

async function osdVisible() {
  return page
    .locator('[data-player]')
    .evaluate((element) => element.classList.contains('nw-osd-visible'));
}

async function osdDisplay() {
  return page
    .locator('[data-osd]')
    .evaluate((element) => getComputedStyle(element).display);
}

test('coarse pointer shows the OSD, fine pointer hides it, and the choice persists', async () => {
  // newMobilePage already asserted pointer: coarse / no hover.
  await boot();
  assert.equal(await osdVisible(), true);
  assert.equal(await osdDisplay(), 'block');

  // The menu switch is the user-facing default override; it persists.
  await page.locator('[data-osd-action="menu"]').click();
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
  await page.locator('[data-switch="controls"]').click();
  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.osd.force')),
    'off',
  );

  // A fresh landing visit in the same profile must restore the preference.
  await boot();
  assert.equal(await osdVisible(), false);
  assert.equal(await osdDisplay(), 'none');
  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.osd.force')),
    'off',
  );

  // A fine pointer has no stored override in its own context: default hidden.
  const desktop = await newPage(browser);
  try {
    await openLanding(desktop.page);
    await chooseSyntheticCartridge(desktop.page);
    await bootSyntheticCartridge(desktop.page);
    assert.equal(
      await desktop.page
        .locator('[data-player]')
        .evaluate((element) => element.classList.contains('nw-osd-visible')),
      false,
    );
    assert.equal(
      await desktop.page
        .locator('[data-osd]')
        .evaluate((element) => getComputedStyle(element).display),
      'none',
    );
  } finally {
    await desktop.context.close();
  }
});

test('two face buttons held by two fingers stay independent when one lifts', async () => {
  await boot();
  const a = await centerOf('.nw-face__btn--a');
  const b = await centerOf('.nw-face__btn--b');
  const pointA = touchPoint(a, 1);
  const pointB = touchPoint(b, 2);

  await touchStart([pointA, pointB]);
  await page.waitForFunction(
    () => document.querySelectorAll('.nw-face__btn.is-pressed').length === 2,
  );

  const pressed = async () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('.nw-face__btn'))
        .filter((button) => button.classList.contains('is-pressed'))
        .map((button) => button.dataset.action),
    );
  assert.deepEqual((await pressed()).sort(), ['a', 'b']);
  // 0x10 = A, 0x20 = B in the virtual pad mask.
  assert.equal(
    await page.evaluate(() => window.__neoweb.getInputMask()),
    0x30,
  );

  // Lift only A. B keeps its pointer, its bit and its pressed state.
  await touchEnd([pointA]);
  await page.waitForFunction(
    () => document.querySelectorAll('.nw-face__btn.is-pressed').length === 1,
  );
  assert.deepEqual(await pressed(), ['b']);
  assert.equal(
    await page.evaluate(() => window.__neoweb.getInputMask()),
    0x20,
  );

  await touchEnd([pointB]);
  await page.waitForFunction(
    () => !document.querySelector('.nw-face__btn.is-pressed'),
  );
  assert.equal(
    await page.evaluate(() => window.__neoweb.getInputMask()),
    0,
  );
});

test('double-tap on the picture opens the menu while the OSD is hidden', async () => {
  await page.addInitScript(() => {
    localStorage.setItem('neoweb.osd.force', 'off');
  });
  await boot();
  assert.equal(await osdVisible(), false);

  const picture = await centerOf('.nw-canvas');
  await tap(picture);
  await tap(picture);

  const menu = page.locator('[data-menu]');
  await menu.waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), true);
});

test('the menu backdrop closes on a tap but not after a drag from the card', async () => {
  // The OSD menu button opens it here, independent of the double-tap path.
  await boot();
  const menu = page.locator('[data-menu]');
  const openWithTool = async () => {
    await page.locator('[data-osd-action="menu"]').click();
    await menu.waitFor({ state: 'visible' });
  };

  await openWithTool();

  // A tap that starts and ends on the backdrop dismisses the menu.
  await menu.click({ position: { x: 5, y: 5 } });
  await page.waitForFunction(
    () => document.querySelector('[data-menu]')?.hidden === true,
    undefined,
    { timeout: 2000 },
  );
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), false);

  // A press that starts on the card and ends on the backdrop is not a backdrop
  // tap; its trailing click must not dismiss the menu.
  await openWithTool();
  const card = await centerOf('.nw-menu__card');
  await page.mouse.move(card.x + 20, card.y + 20);
  await page.mouse.down();
  await page.mouse.move(5, 5, { steps: 5 });
  await page.mouse.up();
  assert.equal(await menu.isVisible(), true);
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), true);
});

test('missing Fullscreen API uses pseudo-fullscreen and leaves no stuck class', async () => {
  await page.addInitScript(() => {
    delete Element.prototype.requestFullscreen;
    delete Element.prototype.webkitRequestFullscreen;
  });
  await boot();
  assert.equal(
    await page.evaluate(() => 'requestFullscreen' in Element.prototype),
    false,
  );

  const app = page.locator('#app');
  const fullscreenButton = page.locator('[data-osd-action="fullscreen"]');

  await fullscreenButton.click();
  await page.waitForFunction(() =>
    document.getElementById('app')?.classList.contains('pseudo-fullscreen'),
  );
  const viewport = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const box = await app.boundingBox();
  assert.ok(box, 'pseudo-fullscreen root has no box');
  assert.ok(Math.abs(box.width - viewport.width) <= 1, 'fallback is not full width');
  assert.ok(
    Math.abs(box.height - viewport.height) <= 1,
    'fallback is not full height',
  );

  // The tool button exits the fallback again.
  await fullscreenButton.click();
  await page.waitForFunction(
    () => !document.getElementById('app')?.classList.contains('pseudo-fullscreen'),
  );
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), false);

  // Re-enter, then leave the player: no class may survive the unmount.
  await fullscreenButton.click();
  await page.waitForFunction(() =>
    document.getElementById('app')?.classList.contains('pseudo-fullscreen'),
  );
  await page.locator('[data-osd-action="menu"]').click();
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
  await page.locator('[data-menu-action="close"]').click();
  await page.locator('[data-action="start-windowed"]').waitFor();

  assert.equal(
    await page.evaluate(() =>
      document.getElementById('app')?.classList.contains('pseudo-fullscreen'),
    ),
    false,
  );
  // Close steps back onto the hash-less entry Start was pressed on.
  assert.equal(new URL(page.url()).hash, '');
});

test('landscape below 640px hides pad/face, keeps tools and shows the rotate toast', async () => {
  await context.close();
  ({ context, page } = await newMobilePage(browser, {
    viewport: { width: 568, height: 320 },
  }));
  cdp = await context.newCDPSession(page);
  await assertMobileMediaEmulation(page);
  await boot();

  const display = (selector) =>
    page.locator(selector).evaluate((element) => getComputedStyle(element).display);
  assert.equal(await display('.nw-pad'), 'none');
  assert.equal(await display('.nw-face'), 'none');
  assert.notEqual(await display('.nw-tools'), 'none');

  const toast = page.locator('[data-toast]');
  assert.equal(await toast.isVisible(), true);
  assert.match(await toast.textContent(), /Rotate to portrait for touch controls/);
});

test('pressing A highlights exactly one face button and releases cleanly', async () => {
  await boot();
  const a = touchPoint(await centerOf('.nw-face__btn--a'), 1);
  const shadowOfA = () =>
    page.evaluate(() =>
      getComputedStyle(document.querySelector('.nw-face__btn--a')).boxShadow,
    );
  const shadowBefore = await shadowOfA();

  await touchStart([a]);
  await page.waitForFunction(
    () => document.querySelectorAll('.nw-face__btn.is-pressed').length === 1,
  );
  // The pressed button must actually paint the ring, not only carry a class.
  await page.waitForFunction(
    (before) =>
      getComputedStyle(document.querySelector('.nw-face__btn--a')).boxShadow !==
      before,
    shadowBefore,
    { timeout: 2000 },
  );

  const state = await page.evaluate(() => ({
    clusterActive: document
      .querySelector('.nw-face')
      ?.classList.contains('is-active'),
    buttons: Array.from(document.querySelectorAll('.nw-face__btn')).map(
      (button) => ({
        action: button.dataset.action,
        pressed: button.classList.contains('is-pressed'),
        active: button.classList.contains('is-active'),
      }),
    ),
  }));
  assert.equal(state.clusterActive, false);
  assert.deepEqual(
    state.buttons.map((button) => `${button.action}:${button.pressed}:${button.active}`),
    ['a:true:false', 'b:false:false', 'c:false:false', 'd:false:false'],
  );

  await touchEnd([a]);
  await page.waitForFunction(
    (before) =>
      !document.querySelector('.nw-face__btn.is-pressed') &&
      getComputedStyle(document.querySelector('.nw-face__btn--a')).boxShadow ===
        before,
    shadowBefore,
    { timeout: 2000 },
  );
  assert.equal(
    await page.evaluate(() =>
      document.querySelectorAll('.nw-face__btn.is-pressed, .nw-face__btn.is-active')
        .length,
    ),
    0,
  );
});

test('every OSD group and face button sits on its own compositing layer', async () => {
  // Owner report: on Chrome for Android (Samsung A55) pressing one face button
  // made its neighbours flicker over the running canvas. The fix pins each OSD
  // group and each face button to its own layer up front. Headless Chromium
  // cannot show the flicker; this guards the CSS that prevents it.
  await boot();
  const layers = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-osd] > *, .nw-face__btn')).map(
      (element) => ({
        name: element.className.split(' ')[0],
        willChange: getComputedStyle(element).willChange,
      }),
    ),
  );
  assert.ok(layers.length >= 8, `expected the OSD groups, got ${layers.length}`);
  for (const layer of layers) {
    assert.equal(layer.willChange, 'transform', `${layer.name} has no own layer`);
  }
  // The d-pad no longer blurs the canvas behind it every frame; its own layer
  // comes from the shared OSD rule instead.
  assert.equal(
    await page.evaluate(() => getComputedStyle(document.querySelector('.nw-pad')).backdropFilter),
    'none',
  );
});
