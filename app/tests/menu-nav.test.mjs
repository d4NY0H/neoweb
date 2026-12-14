import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MENU_REPEAT_DELAY_MS,
  MENU_REPEAT_INTERVAL_MS,
  MENU_STICK_ENTER,
  MENU_STICK_RELEASE,
  MenuRepeat,
  menuAxisDirection,
  menuMoveForInput,
  menuMoveForKey,
  nextMenuIndex,
} from '../src/player/menu-nav.ts';

function directions(overrides = {}) {
  return {
    up: false,
    down: false,
    left: false,
    right: false,
    ...overrides,
  };
}

test('D-pad/stick directions map up/left to previous and down/right to next', () => {
  assert.equal(menuMoveForInput(directions({ up: true })), 'prev');
  assert.equal(menuMoveForInput(directions({ left: true })), 'prev');
  assert.equal(menuMoveForInput(directions({ down: true })), 'next');
  assert.equal(menuMoveForInput(directions({ right: true })), 'next');
  assert.equal(menuMoveForInput(directions()), null);
});

test('two held directions use the fixed up, down, left, right priority', () => {
  assert.equal(
    menuMoveForInput(directions({ up: true, down: true, right: true })),
    'prev',
  );
  assert.equal(
    menuMoveForInput(directions({ down: true, left: true })),
    'next',
  );
  assert.equal(
    menuMoveForInput(directions({ left: true, right: true })),
    'prev',
  );
});

test('arrow keys use the same movement and ignore other keys', () => {
  assert.equal(menuMoveForKey('ArrowUp'), 'prev');
  assert.equal(menuMoveForKey('ArrowLeft'), 'prev');
  assert.equal(menuMoveForKey('ArrowDown'), 'next');
  assert.equal(menuMoveForKey('ArrowRight'), 'next');
  assert.equal(menuMoveForKey('Tab'), null);
  assert.equal(menuMoveForKey('Enter'), null);
});

test('nextMenuIndex skips disabled entries in both directions', () => {
  // 0 enabled, 1 disabled, 2 enabled.
  const enabled = [true, false, true];
  assert.equal(nextMenuIndex(enabled, 0, 1), 2);
  assert.equal(nextMenuIndex(enabled, 2, 1), 0);
  assert.equal(nextMenuIndex(enabled, 2, -1), 0);
  assert.equal(nextMenuIndex(enabled, 0, -1), 2);
});

test('nextMenuIndex wraps over several disabled entries', () => {
  // Only 1 and 4 are enabled.
  const enabled = [false, true, false, false, true];
  assert.equal(nextMenuIndex(enabled, 1, 1), 4);
  assert.equal(nextMenuIndex(enabled, 4, 1), 1);
  assert.equal(nextMenuIndex(enabled, 1, -1), 4);
  assert.equal(nextMenuIndex(enabled, 4, -1), 1);
  // A disabled current entry still moves to the nearest enabled one.
  assert.equal(nextMenuIndex(enabled, 2, 1), 4);
  assert.equal(nextMenuIndex(enabled, 2, -1), 1);
});

test('nextMenuIndex starts at the first/last entry when nothing is focused', () => {
  const enabled = [false, true, true];
  assert.equal(nextMenuIndex(enabled, -1, 1), 1);
  assert.equal(nextMenuIndex(enabled, -1, -1), 2);
  // An out-of-range current index is treated like no focus.
  assert.equal(nextMenuIndex(enabled, 9, 1), 1);
  assert.equal(nextMenuIndex(enabled, 9, -1), 2);
});

test('nextMenuIndex reports -1 when nothing is enabled', () => {
  assert.equal(nextMenuIndex([], 0, 1), -1);
  assert.equal(nextMenuIndex([false, false, false], 1, 1), -1);
  assert.equal(nextMenuIndex([false, false, false], 1, -1), -1);
});

test('stick axes must reach the enter threshold before they move', () => {
  assert.equal(menuAxisDirection(0, 0), 0);
  assert.equal(menuAxisDirection(MENU_STICK_ENTER - 0.01, 0), 0);
  assert.equal(menuAxisDirection(MENU_STICK_ENTER, 0), 1);
  assert.equal(menuAxisDirection(-(MENU_STICK_ENTER - 0.01), 0), 0);
  assert.equal(menuAxisDirection(-MENU_STICK_ENTER, 0), -1);
});

test('stick hysteresis keeps the direction inside the release band', () => {
  // Entered at 0.5; 0.4-0.36 is the jitter band and must not release.
  assert.equal(menuAxisDirection(0.4, 1), 1);
  assert.equal(menuAxisDirection(MENU_STICK_RELEASE + 0.01, 1), 1);
  assert.equal(menuAxisDirection(MENU_STICK_RELEASE, 1), 0);
  assert.equal(menuAxisDirection(MENU_STICK_RELEASE - 0.01, 1), 0);
  assert.equal(menuAxisDirection(-0.4, -1), -1);
  assert.equal(menuAxisDirection(-MENU_STICK_RELEASE, -1), 0);
});

test('a released stick must reach the enter threshold again', () => {
  let axis = menuAxisDirection(MENU_STICK_ENTER, 0);
  axis = menuAxisDirection(0.2, axis);
  assert.equal(axis, 0);
  // Below the enter threshold: no move, even above the release threshold.
  assert.equal(menuAxisDirection(0.45, axis), 0);
  assert.equal(menuAxisDirection(MENU_STICK_ENTER, axis), 1);
});

test('a non-finite axis sample releases the focus instead of moving it', () => {
  for (const axis of [Number.NaN, Infinity, -Infinity]) {
    assert.equal(menuAxisDirection(axis, 0), 0);
    assert.equal(menuAxisDirection(axis, 1), 0);
    assert.equal(menuAxisDirection(axis, -1), 0);
  }
});

test('a deliberate push the other way flips at the enter threshold', () => {
  assert.equal(menuAxisDirection(-MENU_STICK_ENTER, 1), -1);
  assert.equal(menuAxisDirection(MENU_STICK_ENTER, -1), 1);
});

test('stick jitter around the old single threshold never moves the focus', () => {
  // These values straddle the game's 0.4 dead zone but stay inside the menu's
  // enter/release band, so the direction never engages at all.
  let axis = 0;
  const repeat = new MenuRepeat();
  let moves = 0;
  let now = 1000;
  for (const value of [0.45, 0.39, 0.46, 0.38, 0.44, 0.36]) {
    axis = menuAxisDirection(value, axis);
    now += 50;
    if (axis !== 0 && repeat.tick(true, now)) moves++;
    if (axis === 0) repeat.reset();
  }
  assert.equal(axis, 0);
  assert.equal(moves, 0);
});

test('stick jitter while engaged does not force an early repeat', () => {
  let axis = menuAxisDirection(0.6, 0);
  const repeat = new MenuRepeat();
  let moves = repeat.tick(true, 0) ? 1 : 0;
  let now = 0;
  for (const value of [0.45, 0.38, 0.44]) {
    now += 100;
    axis = menuAxisDirection(value, axis);
    assert.equal(axis, 1);
    // The direction did not change, so the repeat timer keeps running.
    if (repeat.tick(true, now)) moves++;
  }
  assert.equal(moves, 1);
  now += 60;
  if (repeat.tick(true, now)) moves++;
  assert.equal(moves, 2);
});

test('MenuRepeat fires the press at once and then holds off for the delay', () => {
  const repeat = new MenuRepeat();
  assert.equal(repeat.tick(true, 1000), true);
  assert.equal(repeat.tick(true, 1000 + MENU_REPEAT_DELAY_MS - 1), false);
  assert.equal(repeat.tick(true, 1000 + MENU_REPEAT_DELAY_MS), true);
});

test('MenuRepeat repeats every interval while the direction stays held', () => {
  const repeat = new MenuRepeat();
  const start = 5000;
  assert.equal(repeat.tick(true, start), true);
  const firstRepeat = start + MENU_REPEAT_DELAY_MS;
  assert.equal(repeat.tick(true, firstRepeat), true);
  assert.equal(repeat.tick(true, firstRepeat + MENU_REPEAT_INTERVAL_MS - 1), false);
  assert.equal(repeat.tick(true, firstRepeat + MENU_REPEAT_INTERVAL_MS), true);
  assert.equal(
    repeat.tick(true, firstRepeat + MENU_REPEAT_INTERVAL_MS * 2),
    true,
  );
});

test('MenuRepeat starts over immediately after a release', () => {
  const repeat = new MenuRepeat();
  assert.equal(repeat.tick(true, 0), true);
  assert.equal(repeat.tick(true, 400), true);
  assert.equal(repeat.tick(false, 420), false);
  assert.equal(repeat.tick(false, 500), false);
  // A fresh press on the same direction moves at once again.
  assert.equal(repeat.tick(true, 600), true);
  assert.equal(repeat.tick(true, 900), false);
  assert.equal(repeat.tick(true, 950), true);
});

test('MenuRepeat reset() drops the hold state', () => {
  const repeat = new MenuRepeat();
  assert.equal(repeat.tick(true, 1000), true);
  repeat.reset();
  assert.equal(repeat.tick(true, 1050), true);
});
