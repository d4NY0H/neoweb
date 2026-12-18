/**
 * Gamepad and arrow-key navigation of the options menu.
 *
 * A synthetic standard-mapping pad replaces `navigator.getGamepads()`, so the
 * real `GamepadPoller` (rAF loop, combo timing, repeat) runs unchanged. A
 * second init script wraps `Worker.prototype.postMessage` to record the input
 * messages the app sends to the emulator worker: the menu must not feed the
 * core, and the button that resumes the game must not leak in on release.
 *
 * Menu control order in the DOM: 0 FPS, 1 Touch controls, 2 Scanlines,
 * 3 Resume, 4 Save (disabled while busy/gated), 5 Load (disabled without a
 * compatible save), 6 Fullscreen, 7 Reset game, 8 Close game.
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
  recordEngineMessages,
} from './helpers.mjs';

const A = 0;
const B = 1;
const SELECT = 4;
const START = 9;
const UP = 12;
const DOWN = 13;

const RESUME = 3;
const SAVE = 4;
const FPS = 0;
const SCANLINES = 2;
const CONTROLS = 1;
const FULLSCREEN = 6;
const RESET = 7;
const CLOSE = 8;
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
  await recordEngineMessages(page);
});

afterEach(async () => {
  await context?.close();
  context = undefined;
});

async function boot() {
  await page.goto(`${baseUrl}/`);
  await page.locator('[data-action="start-windowed"]').waitFor();
  await chooseSyntheticCartridge(page);
  await bootSyntheticCartridge(page);
}

function padDown(button) {
  return page.evaluate((index) => window.__pad.press(index), button);
}

function padUp(button) {
  return page.evaluate((index) => window.__pad.release(index), button);
}

/**
 * Let the gamepad poller (a rAF loop) see the pad state set just before: wait
 * at least three animation frames, and `ms` counted from the first of them. Its
 * callback was registered earlier and runs first in each frame, so a hold timer
 * it started on that state has run for at least `ms` when this resolves. That
 * keeps the "nothing happens" checks after it from passing too early.
 */
function settle(ms = 0) {
  return page.evaluate(
    (ms) =>
      new Promise((resolve) => {
        let frames = 0;
        let start;
        const step = () => {
          const now = performance.now();
          start ??= now;
          if (++frames >= 3 && now - start >= ms) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    ms,
  );
}

/** Press Start and Select between two polls, never one without the other. */
function pressComboAtOnce(pad) {
  return page.evaluate((pad) => {
    if (pad === 'second') {
      window.__second.buttons[9].pressed = true;
      window.__second.buttons[4].pressed = true;
    } else {
      window.__pad.press(9);
      window.__pad.press(4);
    }
  }, pad);
}

async function waitForMenuOpen() {
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
  await page.waitForFunction(() => window.__neoweb?.isMenuOpen() === true);
}

async function waitForMenuClosed() {
  await page.locator('[data-menu]').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => window.__neoweb?.isMenuOpen() === false);
}

/** Index of the focused control among all menu buttons (disabled included). */
function focusIndex() {
  return page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('[data-menu] button'));
    return buttons.indexOf(document.activeElement);
  });
}

async function waitForFocusIndex(index, timeout = 3000) {
  await page.waitForFunction(
    (expected) => {
      const buttons = Array.from(document.querySelectorAll('[data-menu] button'));
      return buttons.indexOf(document.activeElement) === expected;
    },
    index,
    { timeout },
  );
}

function clearMessages() {
  return page.evaluate(() => {
    window.__workerMessages.length = 0;
  });
}

/** Input messages that would press something in the game (or the coin slots). */
function pressedInputMessages() {
  return page.evaluate(() =>
    window.__workerMessages.filter((message) => {
      if (message.type === 'gamepad') {
        return message.masks.some((mask) => mask !== 0) || message.sys !== 0;
      }
      if (message.type === 'pad' || message.type === 'sys') {
        return message.mask !== 0;
      }
      return false;
    }),
  );
}

function gamepadMessages() {
  return page.evaluate(() =>
    window.__workerMessages.filter((message) => message.type === 'gamepad'),
  );
}

function fpsChecked() {
  return page.locator('[data-switch="fps"]').getAttribute('aria-checked');
}

/**
 * Wait for the menu's async availability refresh: Save is enabled once the
 * game is booted, Load stays disabled without a compatible record. Without
 * this the first move can race the refresh and land on a different control.
 */
async function waitForMenuAvailability() {
  await page.waitForFunction(() => {
    const save = document.querySelector('[data-menu-action="state-save"]');
    const load = document.querySelector('[data-menu-action="state-load"]');
    return save?.disabled === false && load?.disabled === true;
  });
}

function playerStatus() {
  return page.locator('[data-player] [data-status]').textContent();
}

async function openWithCombo() {
  await padDown(START);
  await padDown(SELECT);
  await waitForMenuOpen();
}

async function releaseCombo() {
  await padUp(SELECT);
  await padUp(START);
}

test('Start+Select opens; D-pad, A and hold-repeat navigate without feeding the game', async () => {
  await boot();
  await openWithCombo();

  // Opening pauses the game and starts the pad highlight on Resume.
  assert.equal(await playerStatus(), 'PAUSED');
  assert.equal(await focusIndex(), RESUME);
  assert.equal(
    await page.evaluate(() =>
      document
        .querySelector('[data-menu-action="resume"]')
        ?.classList.contains('is-pad-focus'),
    ),
    true,
  );
  // The highlight is a real ring, not only a class.
  const ring = await page
    .locator('[data-menu-action="resume"]')
    .evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        width: style.outlineWidth,
        style: style.outlineStyle,
        color: style.outlineColor,
      };
    });
  assert.deepEqual(ring, {
    width: '3px',
    style: 'solid',
    color: 'rgb(124, 200, 245)',
  });

  // The buttons that opened the menu must be released once; releasing only
  // Select while Start is still held keeps the menu up.
  await padUp(SELECT);
  await settle();
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), true);
  await padUp(START);
  await settle();

  // Only menu-mode traffic from here on.
  await clearMessages();

  // Availability has settled: Save is enabled (the game is booted), Load is
  // disabled without a compatible record.
  await waitForMenuAvailability();

  // Down from Resume lands on Save; the next Down skips the disabled Load.
  await padDown(DOWN);
  await waitForFocusIndex(SAVE);
  await padUp(DOWN);
  await padDown(DOWN);
  await waitForFocusIndex(FULLSCREEN);
  await padUp(DOWN);

  // Up from Fullscreen skips the disabled Load and lands on Save, then Resume.
  await padDown(UP);
  await waitForFocusIndex(SAVE);
  await padUp(UP);
  await padDown(UP);
  await waitForFocusIndex(RESUME);
  await padUp(UP);

  // Up from Resume walks the switches: Scanlines, Touch controls, FPS.
  for (const expected of [SCANLINES, CONTROLS, FPS]) {
    await padDown(UP);
    await waitForFocusIndex(expected);
    await padUp(UP);
  }
  assert.equal(await fpsChecked(), 'false');

  // A activates the focused switch.
  await padDown(A);
  await page.waitForFunction(
    () =>
      document.querySelector('[data-switch="fps"]')?.getAttribute('aria-checked') ===
      'true',
  );
  await padUp(A);
  assert.equal(await fpsChecked(), 'true');

  // Nothing the pad did while the menu was open reached the core, including a
  // zero mask: the poller keeps running (the focus moved) but stays silent.
  assert.deepEqual(await pressedInputMessages(), []);
  assert.equal(
    (await gamepadMessages()).length,
    0,
    'menu mode sent a gamepad message, even an all-zero one',
  );

  // Down again to Resume, then activate it while A is still held.
  for (const expected of [CONTROLS, SCANLINES, RESUME]) {
    await padDown(DOWN);
    await waitForFocusIndex(expected);
    await padUp(DOWN);
  }
  await padDown(A);
  await waitForMenuClosed();
  assert.equal(await playerStatus(), 'RUNNING');

  // The held A must not produce a pressed mask while it stays down.
  await settle(300);
  assert.deepEqual(await pressedInputMessages(), []);

  // On release the leak latch clears and the game receives the all-zero mask.
  await padUp(A);
  await page.waitForFunction(
    () => {
      const last = window.__workerMessages
        .filter((message) => message.type === 'gamepad')
        .pop();
      return Boolean(
        last &&
          last.masks.every((mask) => mask === 0) &&
          last.sys === 0,
      );
    },
    undefined,
    { timeout: 3000 },
  );
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), false);
  assert.ok((await gamepadMessages()).length > 0);
});

test('B closes at once; Start closes only after the opening gesture is released', async () => {
  await boot();
  await openWithCombo();

  // Release only Start: Select is still held, so the gate stays closed.
  await padUp(START);
  await settle();
  await padDown(START);
  await settle();
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), true);
  await padUp(START);

  // Release both: a fresh Start press now closes the menu.
  await padUp(SELECT);
  await settle();
  await padDown(START);
  await waitForMenuClosed();
  await padUp(START);
  assert.equal(await playerStatus(), 'RUNNING');

  // Re-open with the combo; B closes immediately without any barrier.
  await openWithCombo();
  await releaseCombo();
  await padDown(B);
  await waitForMenuClosed();
  await padUp(B);
  assert.equal(await playerStatus(), 'RUNNING');
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), false);

  // Closing with B while the opening combo is still held must not let the
  // never-released combo reopen the menu after its 500 ms hold.
  await openWithCombo();
  await padDown(B);
  await waitForMenuClosed();
  await settle(700);
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), false);
  await padUp(B);
  await padUp(SELECT);
  await padUp(START);
});

test('closing with Start+Select does not reopen the menu while held', async () => {
  await boot();
  await openWithCombo();
  await releaseCombo();
  // Let a poll see both released, so the Start gate arms.
  await settle();

  // With the gate armed, Start+Select pressed together closes the open menu
  // (Start is the close button). The combo is still held at that moment.
  await pressComboAtOnce('first');
  await waitForMenuClosed();

  // The close must latch the held combo: after its 500 ms hold it may not fire
  // the open gesture under the player's fingers.
  await settle(700);
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), false);
  assert.equal(await page.locator('[data-menu]').isHidden(), true);

  await padUp(SELECT);
  await padUp(START);
  assert.equal(await playerStatus(), 'RUNNING');
});

test('holding a direction repeats after the delay and moves several items', async () => {
  await boot();
  await page.keyboard.press('Escape');
  await waitForMenuOpen();
  assert.equal(await focusIndex(), RESUME);

  // Record every focus change with its timestamp while the direction is down.
  // focusin fires synchronously on each move, so the trail cannot miss the
  // short-lived intermediate stops under browser load.
  await page.evaluate(() => {
    window.__focusTrail = [];
    const menu = document.querySelector('[data-menu]');
    menu?.addEventListener('focusin', (event) => {
      const buttons = Array.from(menu.querySelectorAll('button'));
      window.__focusTrail.push({
        index: buttons.indexOf(event.target),
        at: performance.now(),
      });
    });
  });

  // Availability has settled, so the move order is deterministic: Save is
  // enabled and Load is skipped.
  await waitForMenuAvailability();

  // First move happens at once on the press: Resume → Save.
  await padDown(DOWN);
  await waitForFocusIndex(SAVE);

  // After the hold delay the direction keeps moving: Fullscreen (skipping the
  // disabled Load), Reset and Close.
  await page.waitForFunction(
    (close) => window.__focusTrail.some((entry) => entry.index === close),
    CLOSE,
    { timeout: 3000 },
  );
  await padUp(DOWN);

  const trail = await page.evaluate(() => window.__focusTrail);
  const at = (index) =>
    trail.find((entry) => entry.index === index)?.at ?? Number.NaN;
  const describe = trail.map((entry) => `${entry.index}@${Math.round(entry.at)}`).join(' ');
  assert.ok(Number.isFinite(at(SAVE)), `no first move to Save: ${describe}`);
  assert.ok(Number.isFinite(at(FULLSCREEN)), `no repeat to Fullscreen: ${describe}`);
  assert.ok(Number.isFinite(at(RESET)), `no repeat to Reset: ${describe}`);
  assert.ok(Number.isFinite(at(CLOSE)), `no repeat to Close: ${describe}`);
  // The first repeat waited for the hold delay (frame jitter allowed), the
  // later ones came after the shorter repeat interval.
  assert.ok(
    at(FULLSCREEN) - at(SAVE) >= 300,
    `repeat came too early: ${describe}`,
  );
  assert.ok(at(RESET) - at(FULLSCREEN) >= 70, `repeat interval too short: ${describe}`);
  assert.ok(at(CLOSE) - at(RESET) >= 70, `repeat interval too short: ${describe}`);
});

test('stick values around the game dead zone do not cycle the focus', async () => {
  await boot();
  await page.keyboard.press('Escape');
  await waitForMenuOpen();
  assert.equal(await focusIndex(), RESUME);

  // 0.38-0.46 is above the game's 0.4 dead zone but below the menu's 0.5 enter
  // threshold. A single threshold flipped null↔next on every sample and moved
  // the focus at once each time.
  for (const value of [0.45, 0.39, 0.46, 0.38, 0.45, 0.39]) {
    await page.evaluate((axis) => window.__pad.setAxis(1, axis), value);
    await settle();
    assert.equal(await focusIndex(), RESUME, `stick ${value} moved the focus`);
  }

  // A real push still navigates, and releasing leaves the next push immediate.
  await waitForMenuAvailability();
  await page.evaluate(() => window.__pad.setAxis(1, 0.6));
  await waitForFocusIndex(SAVE);
  await page.evaluate(() => window.__pad.setAxis(1, 0));
});

test('arrow keys move focus inside the menu and Enter activates', async () => {
  await boot();
  await page.keyboard.press('Escape');
  await waitForMenuOpen();
  assert.equal(await focusIndex(), RESUME);

  // Availability has settled: Save is enabled, Load is skipped.
  await waitForMenuAvailability();

  // Down lands on Save, the next Down skips the disabled Load, up/left go back
  // and right moves forward.
  await page.keyboard.press('ArrowDown');
  await waitForFocusIndex(SAVE);
  await page.keyboard.press('ArrowDown');
  await waitForFocusIndex(FULLSCREEN);
  await page.keyboard.press('ArrowUp');
  await waitForFocusIndex(SAVE);
  await page.keyboard.press('ArrowLeft');
  await waitForFocusIndex(RESUME);
  await page.keyboard.press('ArrowRight');
  await waitForFocusIndex(SAVE);
  await page.keyboard.press('ArrowUp');
  await waitForFocusIndex(RESUME);

  // Up to the FPS switch and toggle it with Enter.
  for (const expected of [SCANLINES, CONTROLS, FPS]) {
    await page.keyboard.press('ArrowUp');
    await waitForFocusIndex(expected);
  }
  assert.equal(await fpsChecked(), 'false');
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    () =>
      document.querySelector('[data-switch="fps"]')?.getAttribute('aria-checked') ===
      'true',
  );
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), true);
  assert.equal(
    await page.evaluate(() =>
      Boolean(document.activeElement?.closest('[data-menu]')),
    ),
    true,
  );
  // The arrow handler cancels the event, so the page cannot scroll (the player
  // is fixed, so checking scrollY would prove nothing). The synthetic event is
  // not trusted but the menu handler does not require that.
  const arrowPrevented = await page.evaluate(() => {
    const target = document.activeElement;
    if (!(target instanceof HTMLElement)) return false;
    const event = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      code: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  });
  assert.equal(arrowPrevented, true);
  // The same synthetic event moved the focus, so the handler really ran.
  await waitForFocusIndex(CONTROLS);
  // Keyboard focus uses the native ring, not the gamepad-only highlight.
  assert.equal(
    await page.evaluate(() => document.querySelectorAll('.is-pad-focus').length),
    0,
  );

  await page.keyboard.press('Escape');
  await waitForMenuClosed();
  assert.equal(await playerStatus(), 'RUNNING');
});

/** A second controller the test mutates through `window.__second`. */
function createSecondPad() {
  return page.evaluate(() => {
    window.__second = {
      id: 'Second synthetic pad (STANDARD GAMEPAD)',
      index: 1,
      connected: true,
      mapping: 'standard',
      timestamp: 0,
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
      axes: [0, 0, 0, 0],
    };
  });
}

function secondButton(button, pressed) {
  return page.evaluate(
    ({ button, pressed }) => {
      window.__second.buttons[button].pressed = pressed;
    },
    { button, pressed },
  );
}

/** Wait until the last gamepad message carries exactly these masks. */
function waitForMasks(masks) {
  return page.waitForFunction(
    (expected) => {
      const last = window.__workerMessages
        .filter((message) => message.type === 'gamepad')
        .at(-1);
      return last?.masks.join(',') === expected;
    },
    masks.join(','),
    { timeout: 3000 },
  );
}

test('a lone controller on browser index 2 is player 1 and opens the menu', async () => {
  await boot();
  await page.evaluate(() => {
    window.__padList = [null, null, window.__padList[0]];
  });
  await clearMessages();
  await padDown(A);
  await waitForMasks([0x10, 0, 0, 0]);
  await padUp(A);
  await waitForMasks([0, 0, 0, 0]);

  await padDown(START);
  await padDown(SELECT);
  await waitForMenuOpen();
});

test('player 2 keeps its slot when player 1 disconnects', async () => {
  await boot();
  await createSecondPad();
  await page.evaluate(() => {
    window.__padList = [window.__padList[0], window.__second];
  });
  await secondButton(A, true);
  await waitForMasks([0, 0x10, 0, 0]);
  await secondButton(A, false);
  await waitForMasks([0, 0, 0, 0]);

  await page.evaluate(() => {
    window.__padList = [null, window.__second];
  });
  await clearMessages();
  await secondButton(A, true);
  await waitForMasks([0, 0x10, 0, 0]);
  await secondButton(A, false);

  // Still player 2 in game, and its combo opens the menu.
  await secondButton(START, true);
  await secondButton(SELECT, true);
  await waitForMenuOpen();
  await secondButton(START, false);
  await secondButton(SELECT, false);
  await waitForFocusIndex(RESUME);
  await secondButton(B, true);
  await waitForMenuClosed();
});

/** Boot with the second controller connected as player 2. */
async function bootWithSecondPad() {
  await boot();
  await createSecondPad();
  await page.evaluate(() => {
    window.__padList = [window.__padList[0], window.__second];
  });
  await secondButton(A, true);
  await waitForMasks([0, 0x10, 0, 0]);
  await secondButton(A, false);
  await waitForMasks([0, 0, 0, 0]);
}

function isMenuOpen() {
  return page.evaluate(() => window.__neoweb.isMenuOpen());
}

test('Start and Select split across two controllers are not the combo', async () => {
  await bootWithSecondPad();
  await clearMessages();
  await padDown(START);
  await secondButton(SELECT, true);
  // Both bits reach the game: neither pad holds the combo.
  await waitForMasks([0x100, 0x200, 0, 0]);
  await settle(800);
  assert.equal(await isMenuOpen(), false);
});

test('player 2 opens the menu, both controllers drive it, nothing leaks on close', async () => {
  await bootWithSecondPad();
  await clearMessages();
  await padDown(START);
  await waitForMasks([0x100, 0, 0, 0]);
  await secondButton(START, true);
  await secondButton(SELECT, true);
  await waitForMenuOpen();
  await waitForFocusIndex(RESUME);
  const combo = await page.evaluate(() =>
    window.__workerMessages.filter((message) => message.type === 'gamepad'),
  );
  // Only the combo pad's Start/Select are suppressed, not player 1's Start.
  assert.ok(combo.every((message) => message.masks[1] === 0));
  await padUp(START);
  await secondButton(START, false);
  await secondButton(SELECT, false);

  await padDown(UP);
  await waitForFocusIndex(SCANLINES);
  await padUp(UP);
  await secondButton(DOWN, true);
  await waitForFocusIndex(RESUME);
  await secondButton(DOWN, false);

  // Player 1 closes while player 2 holds A: the A must not reach the game.
  await secondButton(A, true);
  await waitForMenuClosed();
  await clearMessages();
  await settle(300);
  assert.deepEqual(await pressedInputMessages(), []);
  await secondButton(A, false);
  await waitForMasks([0, 0, 0, 0]);

  // Closing with the other pad's combo held does not reopen the menu.
  await openWithCombo();
  await releaseCombo();
  await settle();
  // Start alone would close the menu and leave a fresh combo behind.
  await pressComboAtOnce('second');
  await waitForMenuClosed();
  await settle(800);
  assert.equal(await isMenuOpen(), false);
});

test('buttons already held on a newly connected controller do not fire', async () => {
  await boot();
  await createSecondPad();
  await secondButton(START, true);
  await secondButton(SELECT, true);
  await page.evaluate(() => {
    window.__padList = [window.__padList[0], window.__second];
  });
  await settle(800);
  assert.equal(await isMenuOpen(), false);
  await secondButton(START, false);
  await secondButton(SELECT, false);

  await page.evaluate(() => {
    window.__padList = [window.__padList[0]];
  });
  await page.keyboard.press('Escape');
  await waitForMenuOpen();
  await waitForFocusIndex(RESUME);
  await secondButton(A, true);
  await secondButton(B, true);
  await secondButton(UP, true);
  await page.evaluate(() => {
    window.__padList = [window.__padList[0], window.__second];
  });
  await settle(600);
  assert.equal(await isMenuOpen(), true);
  assert.equal(await focusIndex(), RESUME);
  // A fresh press on the same pad works.
  await secondButton(A, false);
  await secondButton(B, false);
  await secondButton(UP, false);
  await settle();
  await secondButton(B, true);
  await waitForMenuClosed();
});

const FULLSCREEN_HINT =
  'A gamepad cannot switch to full screen. Press F or tap the fullscreen button.';

function fullscreenState() {
  return page.evaluate(() => ({
    native: document.fullscreenElement !== null,
    pseudo: document.getElementById('app').classList.contains('pseudo-fullscreen'),
  }));
}

function toastText() {
  return page.evaluate(() => {
    const toast = document.querySelector('[data-toast]');
    return toast.hidden ? null : toast.textContent;
  });
}

/** Open the menu by keyboard and move the focus to its Fullscreen button. */
async function focusFullscreenItem() {
  await page.keyboard.press('Escape');
  await waitForMenuOpen();
  await waitForMenuAvailability();
  await page.keyboard.press('ArrowDown');
  await waitForFocusIndex(SAVE);
  await page.keyboard.press('ArrowDown');
  await waitForFocusIndex(FULLSCREEN);
}

/** What the menu button and the on-screen button currently offer. */
function fullscreenButtons() {
  return page.evaluate(() => {
    const menu = document.querySelector('[data-menu-action="fullscreen"]');
    const osd = document.querySelector('[data-osd-action="fullscreen"]');
    return [
      menu.textContent,
      menu.getAttribute('aria-pressed'),
      osd.getAttribute('aria-label'),
      osd.getAttribute('aria-pressed'),
    ];
  });
}

const OFFERS_ENTER = ['Fullscreen', 'false', 'Enter fullscreen', 'false'];
const OFFERS_EXIT = ['Exit fullscreen', 'true', 'Exit fullscreen', 'true'];

/** Press A from a page timer, after the last user gesture has expired (5 s). */
async function gamepadFullscreenWithoutGesture() {
  // Playwright's evaluate counts as a gesture, which would let the request
  // through, so nothing is evaluated between scheduling and the press.
  await page.evaluate((button) => {
    setTimeout(() => window.__pad.press(button), 5500);
    setTimeout(() => window.__pad.release(button), 5800);
  }, A);
  await page.waitForTimeout(6500);
  assert.deepEqual(await fullscreenState(), { native: false, pseudo: true });
  assert.equal(await toastText(), FULLSCREEN_HINT);
  // A tap would enter real fullscreen now, so neither button offers an exit.
  assert.deepEqual(await fullscreenButtons(), OFFERS_ENTER);
}

function waitForFullscreen(native, pseudo) {
  return page.waitForFunction(
    ({ native, pseudo }) =>
      (document.fullscreenElement !== null) === native &&
      document.getElementById('app').classList.contains('pseudo-fullscreen') === pseudo,
    { native, pseudo },
  );
}

for (const [name, press] of [
  ['F', () => page.keyboard.press('f')],
  ['the menu button', () => page.locator('[data-menu-action="fullscreen"]').click()],
]) {
  test(`after a refused gamepad fullscreen, ${name} once gives real fullscreen`, async () => {
    await boot();
    await focusFullscreenItem();
    await gamepadFullscreenWithoutGesture();

    await press();
    await waitForFullscreen(true, false);
    assert.deepEqual(await fullscreenButtons(), OFFERS_EXIT);
    // A second press leaves it, and the next one is an ordinary toggle.
    await press();
    await waitForFullscreen(false, false);
    await press();
    await waitForFullscreen(true, false);
  });
}

test('a refused upgrade keeps the fallback, and the next press leaves it', async () => {
  await boot();
  await focusFullscreenItem();
  await gamepadFullscreenWithoutGesture();
  await page.evaluate(() => {
    Element.prototype.requestFullscreen = () => Promise.reject(new Error('refused'));
  });

  await page.keyboard.press('f');
  await settle();
  await waitForFullscreen(false, true);
  // No upgrade left: the fallback is now an ordinary one to leave.
  assert.deepEqual(await fullscreenButtons(), OFFERS_EXIT);
  await page.keyboard.press('f');
  await waitForFullscreen(false, false);
});

test('a second gamepad press leaves the fallback', async () => {
  await boot();
  await focusFullscreenItem();
  await gamepadFullscreenWithoutGesture();

  await padDown(A);
  await waitForFullscreen(false, false);
  await padUp(A);
  assert.deepEqual(await fullscreenButtons(), OFFERS_ENTER);
  // Reopening the menu keeps the labels in step with the state.
  await page.keyboard.press('Escape');
  await waitForMenuClosed();
  await page.keyboard.press('Escape');
  await waitForMenuOpen();
  assert.deepEqual(await fullscreenButtons(), OFFERS_ENTER);
});

test('no fullscreen hint for a refused keyboard request or without the API', async () => {
  await boot();
  await focusFullscreenItem();
  await page.evaluate(() => {
    Element.prototype.requestFullscreen = () => Promise.reject(new Error('refused'));
  });
  await page.keyboard.press('Enter');
  await page.waitForFunction(() =>
    document.getElementById('app').classList.contains('pseudo-fullscreen'),
  );
  await settle();
  assert.notEqual(await toastText(), FULLSCREEN_HINT);

  // Leave the fallback, then take the API away, as on iPhone.
  await page.keyboard.press('Enter');
  await page.evaluate(() => {
    delete Element.prototype.requestFullscreen;
    delete Element.prototype.webkitRequestFullscreen;
  });
  await padDown(A);
  await page.waitForFunction(() =>
    document.getElementById('app').classList.contains('pseudo-fullscreen'),
  );
  await padUp(A);
  assert.notEqual(await toastText(), FULLSCREEN_HINT);
});
