/**
 * Host-side gamepad polling.
 *
 * The app owns gamepad polling in both engine modes (the SDK is loaded with
 * `gamepads: false`), so the same code can open the options menu with
 * Start+Select and suppress those two bits while the combo is pending.
 *
 * One poller runs for the whole session. While the options menu is open it
 * sends no game masks at all and drives menu navigation instead; when the menu
 * closes, a leak latch drops input until every mapped button is released, so
 * the A that activated a menu item cannot fire in the game.
 */

import {
  MenuRepeat,
  menuAxisDirection,
  menuMoveForInput,
  type MenuAxisDirection,
  type MenuMove,
} from './menu-nav';

export interface GamepadStateSink {
  setGamepadState(masks: number[], sys: number): void;
}

/** What the poller may do to the menu while it is open. */
export interface GamepadMenuSink {
  move(direction: MenuMove): void;
  activate(): void;
  close(): void;
}

const COMBO_HOLD_MS = 500;

export class GamepadPoller {
  private active = false;
  private handle = 0;
  private lastKey = '';
  private comboSince = 0;
  private comboLatched = false;
  /** Menu mode: game masks are not sent and the pad drives the menu. */
  private menuMode = false;
  /** Leaving the menu: drop input until every mapped button is released. */
  private leakLatched = false;
  private readonly menuRepeat = new MenuRepeat();
  private menuDirection: MenuMove | null = null;
  /** Hysteresis state of the left stick, per axis. */
  private menuStickX: MenuAxisDirection = 0;
  private menuStickY: MenuAxisDirection = 0;
  private menuActivateHeld = false;
  private menuCloseHeld = false;
  private menuStartHeld = false;
  /** Start/Select must be released once after the gesture that opened. */
  private menuStartArmed = false;
  /** True once an opening Start+Select hold has been released inside the menu. */
  private comboArmed = true;

  constructor(
    private readonly sink: GamepadStateSink,
    private readonly onMenuCombo: () => void,
    private readonly menu: GamepadMenuSink,
  ) {}

  start(): void {
    if (this.active) return;
    this.active = true;
    this.lastKey = '';
    const pads = this.readPads();
    const pad = pads[0];
    // Do not immediately re-open the menu when the buttons are still held
    // from the gesture that opened it.
    this.comboLatched = !!pad?.buttons[9]?.pressed && !!pad?.buttons[4]?.pressed;
    this.comboSince = 0;
    const loop = (): void => {
      if (!this.active) return;
      this.handle = requestAnimationFrame(loop);
      this.poll();
    };
    this.handle = requestAnimationFrame(loop);
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    cancelAnimationFrame(this.handle);
    this.handle = 0;
  }

  destroy(): void {
    this.stop();
  }

  /**
   * Switch between game input and menu navigation. Entering menu mode sends no
   * further game masks; leaving it latches until the pad is released, so a held
   * A/B/Start never reaches the game.
   */
  setMenuMode(open: boolean): void {
    if (this.menuMode === open) return;
    this.menuMode = open;
    this.menuDirection = null;
    this.menuStickX = 0;
    this.menuStickY = 0;
    this.menuRepeat.reset();
    this.lastKey = '';
    this.comboSince = 0;
    const pad = this.readPads()[0];
    const held = (index: number): boolean => !!pad?.buttons[index]?.pressed;
    if (open) {
      // No synthetic edge from a button already held when the menu opened (the
      // Start+Select gesture itself).
      this.menuActivateHeld = held(0);
      this.menuCloseHeld = held(1);
      this.menuStartHeld = held(9);
      this.menuStartArmed = !held(9) && !held(4);
      this.comboArmed = !held(9) && !held(4);
      this.leakLatched = false;
      return;
    }
    this.menuActivateHeld = false;
    this.menuCloseHeld = false;
    this.menuStartHeld = false;
    this.menuStartArmed = false;
    this.leakLatched = true;
    // A Start+Select hold that opened this menu and was never released must not
    // reopen it on close; the game-mode release below lifts the latch. A combo
    // that was released while the menu was up may open it again at once — but
    // not when the same combo press is what closed the menu.
    this.comboLatched = !this.comboArmed || (held(9) && held(4));
    this.comboSince = 0;
  }

  private readPads(): (Gamepad | null)[] {
    if (typeof navigator.getGamepads !== 'function') return [];
    try {
      return Array.from(navigator.getGamepads());
    } catch {
      return [];
    }
  }

  private poll(): void {
    const pads = this.readPads();
    if (this.menuMode) {
      this.pollMenu(pads);
      return;
    }

    const masks = [0, 0, 0, 0];
    let sys = 0;
    for (let p = 0; p < 4; p++) {
      const pad = pads[p];
      if (!pad?.connected) continue;
      const btn = (i: number): boolean => !!pad.buttons[i]?.pressed;
      const ax = (i: number): number => pad.axes[i] ?? 0;
      let mask = 0;
      if (btn(12) || ax(1) < -0.4) mask |= 0x001;
      if (btn(13) || ax(1) > 0.4) mask |= 0x002;
      if (btn(14) || ax(0) < -0.4) mask |= 0x004;
      if (btn(15) || ax(0) > 0.4) mask |= 0x008;
      if (btn(0)) mask |= 0x010;
      if (btn(1)) mask |= 0x020;
      if (btn(2)) mask |= 0x040;
      if (btn(3)) mask |= 0x080;
      if (btn(9)) mask |= 0x100;
      if (btn(4)) mask |= 0x200;
      if (btn(8)) sys |= p % 2 === 0 ? 0x01 : 0x02;
      masks[p] = mask;
    }

    // Snapshot the physical mapped input before the combo suppression below:
    // a still-held Start/Select is a mapped button and must keep the leak latch
    // closed even though the combo clears their mask bits.
    const inputHeld = masks.some((mask) => mask !== 0) || sys !== 0;

    const pad = pads[0];
    const start = !!pad?.buttons[9]?.pressed;
    const select = !!pad?.buttons[4]?.pressed;
    if (start && select) {
      // Suppress Start/Select while the combo is held so the game does not
      // see an accidental pause/start press.
      masks[0] &= ~0x300;
      const now = performance.now();
      if (!this.comboSince) this.comboSince = now;
      if (!this.comboLatched && now - this.comboSince >= COMBO_HOLD_MS) {
        this.comboLatched = true;
        this.comboSince = 0;
        this.onMenuCombo();
      }
    } else {
      this.comboSince = 0;
      if (!start && !select) this.comboLatched = false;
    }

    // Opening the menu switched this poller to menu mode; the opening frame's
    // mask must not reach the game either.
    if (this.menuMode) return;

    // A menu close must not leak a still-held button into the game. Keep the
    // engine's last mask frozen until every mapped button is up again; a
    // freshly released pad sends the all-zero mask below. The combo above runs
    // first so the latch can never swallow the only way to reopen the menu.
    //
    // Menu mode sent no mask at all, so the core kept the last one it received:
    // a button released while the menu was open stays down there until every
    // mapped button has been released after the close, when the latch sends the
    // zero mask. That pause is safer than dropping a button the player is
    // genuinely holding.
    if (this.leakLatched) {
      if (inputHeld) {
        this.lastKey = '';
        return;
      }
      this.leakLatched = false;
    }

    const key = `${masks.join(',')}|${sys}`;
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.sink.setGamepadState(masks, sys);
  }

  /**
   * Menu mode: D-pad/left stick move the focus, A activates, B/Start close.
   * No mask is sent while the menu is open. Availability can change while the
   * menu is up, so the view re-reads the live DOM for every move.
   */
  private pollMenu(pads: (Gamepad | null)[]): void {
    const now = performance.now();
    const pad = pads.find((candidate) => candidate?.connected) ?? null;
    const btn = (i: number): boolean => !!pad?.buttons[i]?.pressed;
    const ax = (i: number): number => pad?.axes[i] ?? 0;

    // The stick keeps its direction until it falls below the release threshold,
    // so a stick resting near the game dead zone cannot cycle the focus.
    this.menuStickX = menuAxisDirection(ax(0), this.menuStickX);
    this.menuStickY = menuAxisDirection(ax(1), this.menuStickY);
    const direction = menuMoveForInput({
      up: btn(12) || this.menuStickY === -1,
      down: btn(13) || this.menuStickY === 1,
      left: btn(14) || this.menuStickX === -1,
      right: btn(15) || this.menuStickX === 1,
    });
    if (direction !== this.menuDirection) {
      // A fresh direction (or a release) starts a new press edge; a direction
      // that was already null was reset when it let go.
      if (this.menuDirection !== null) this.menuRepeat.reset();
      this.menuDirection = direction;
    }
    if (direction) {
      if (this.menuRepeat.tick(true, now)) this.menu.move(direction);
    } else {
      this.menuRepeat.reset();
    }
    if (!this.menuMode) return;

    const activate = btn(0);
    const back = btn(1);
    const start = btn(9);
    const select = btn(4);
    // The opening Start+Select gesture (or a held Start) must be released once
    // before Start can close the menu it just opened.
    if (!start && !select) {
      this.menuStartArmed = true;
      this.comboArmed = true;
    }
    const activatePressed = activate && !this.menuActivateHeld;
    const closePressed = back && !this.menuCloseHeld;
    const startPressed = start && !this.menuStartHeld && this.menuStartArmed;
    this.menuActivateHeld = activate;
    this.menuCloseHeld = back;
    this.menuStartHeld = start;

    if (activatePressed) this.menu.activate();
    if (!this.menuMode) return;
    if (closePressed) this.menu.close();
    if (!this.menuMode) return;
    if (startPressed) this.menu.close();
  }
}
