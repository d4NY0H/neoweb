/**
 * Pure menu-navigation helpers for the options menu.
 *
 * Deliberately import-free and side-effect free: the view uses them to move
 * focus, the gamepad poller shares the same repeat and direction decisions, and
 * a node:test file imports this module directly (Node strips the types but
 * cannot resolve the app's extensionless imports, so the test imports the
 * explicit `.ts` path).
 */

export type MenuMove = 'prev' | 'next';

/** Hold time before a held direction starts repeating. */
export const MENU_REPEAT_DELAY_MS = 350;

/** Time between repeat moves while a direction stays held. */
export const MENU_REPEAT_INTERVAL_MS = 120;

/**
 * Analogue stick hysteresis for menu navigation. A stick must reach ENTER to
 * start moving and fall back to RELEASE to stop: one threshold would flip
 * null↔direction on a stick resting on it and move the focus on every sample.
 */
export const MENU_STICK_ENTER = 0.5;
export const MENU_STICK_RELEASE = 0.35;

/** Per-axis stick direction, with the current state for hysteresis. */
export type MenuAxisDirection = -1 | 0 | 1;

/**
 * Advance one stick axis through the enter/release thresholds. `current` is the
 * previous result. A deliberate push the other way (beyond ENTER) flips at
 * once; values in the release band keep the current direction.
 */
export function menuAxisDirection(
  axis: number,
  current: MenuAxisDirection,
): MenuAxisDirection {
  // A non-finite sample (NaN, ±Infinity) cannot be compared meaningfully: an
  // engaged axis would fail every release test and keep moving the focus.
  if (!Number.isFinite(axis)) return 0;
  if (current === 0) {
    if (axis >= MENU_STICK_ENTER) return 1;
    if (axis <= -MENU_STICK_ENTER) return -1;
    return 0;
  }
  if (current === 1) {
    if (axis <= -MENU_STICK_ENTER) return -1;
    if (axis <= MENU_STICK_RELEASE) return 0;
    return 1;
  }
  if (axis >= MENU_STICK_ENTER) return 1;
  if (axis >= -MENU_STICK_RELEASE) return 0;
  return -1;
}

export interface MenuDirectionInput {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
}

/**
 * Map a D-pad/stick state to one move: up/left go backwards, down/right go
 * forwards. The fixed priority (up, down, left, right) means two held
 * directions can never fight over the focus.
 */
export function menuMoveForInput(input: MenuDirectionInput): MenuMove | null {
  if (input.up) return 'prev';
  if (input.down) return 'next';
  if (input.left) return 'prev';
  if (input.right) return 'next';
  return null;
}

/** Arrow-key counterpart of `menuMoveForInput`, keyed by KeyboardEvent.code. */
export function menuMoveForKey(code: string): MenuMove | null {
  switch (code) {
    case 'ArrowUp':
    case 'ArrowLeft':
      return 'prev';
    case 'ArrowDown':
    case 'ArrowRight':
      return 'next';
    default:
      return null;
  }
}

/**
 * Index of the next enabled control from `current`, moving `step` places and
 * wrapping at either end. Disabled entries are skipped, so a gated Save/Load
 * never traps the focus. A `current` that is not a valid index (nothing
 * focused) starts at the first/last entry. Returns -1 when no entry is enabled.
 */
export function nextMenuIndex(
  enabled: readonly boolean[],
  current: number,
  step: 1 | -1,
): number {
  const count = enabled.length;
  if (count === 0 || !enabled.some(Boolean)) return -1;
  const start =
    current >= 0 && current < count ? current : step === 1 ? -1 : count;
  for (let offset = 1; offset <= count; offset++) {
    const index = (((start + step * offset) % count) + count) % count;
    if (enabled[index]) return index;
  }
  return -1;
}

/**
 * Hold-repeat state for one direction. The press itself fires at once; a held
 * direction then repeats after `MENU_REPEAT_DELAY_MS` and every
 * `MENU_REPEAT_INTERVAL_MS` after that. `reset()` on release, so the next press
 * moves immediately again.
 */
export class MenuRepeat {
  private held = false;
  private startedAt = 0;
  private lastAt = 0;

  reset(): void {
    this.held = false;
    this.startedAt = 0;
    this.lastAt = 0;
  }

  /** True when this sample should produce a move. */
  tick(held: boolean, now: number): boolean {
    if (!held) {
      this.reset();
      return false;
    }
    if (!this.held) {
      this.held = true;
      this.startedAt = now;
      this.lastAt = now;
      return true;
    }
    if (now - this.startedAt < MENU_REPEAT_DELAY_MS) return false;
    if (now - this.lastAt < MENU_REPEAT_INTERVAL_MS) return false;
    this.lastAt = now;
    return true;
  }
}
