/**
 * Host-side gamepad polling.
 *
 * The app owns gamepad polling in both engine modes (the SDK is loaded with
 * `gamepads: false`), so the same code can open the options menu with
 * Start+Select and suppress those two bits while the combo is pending. Every
 * controller may open, navigate and close the menu; the combo is timed and
 * latched per pad, so two pads cannot make it up between them.
 *
 * One poller runs for the whole session. While the options menu, or an error or
 * audio overlay, is open it sends no game masks at all and drives that dialog's
 * navigation instead; when it closes, a leak latch drops input until every mapped button is released, so
 * the A that activated a menu item cannot fire in the game.
 *
 * Player numbers come from `GamepadSlots`, not from the browser's pad index.
 */

import {
  MenuRepeat,
  menuAxisDirection,
  menuMoveForInput,
  type MenuAxisDirection,
  type MenuMove,
} from './menu-nav';
import { GamepadSlots } from './gamepad-slots';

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

/** Shared by all pollers, so player numbers survive closing a game. */
const slots = new GamepadSlots();

/** What the poller remembers about one controller. */
interface PadState {
  readonly key: string;
  comboSince: number;
  /** The combo may not fire (again) before both buttons were released. */
  comboLatched: boolean;
  readonly menuRepeat: MenuRepeat;
  menuDirection: MenuMove | null;
  /** Hysteresis state of the left stick, per axis. */
  menuStickX: MenuAxisDirection;
  menuStickY: MenuAxisDirection;
  /** A direction held when the pad was first seen waits for its release. */
  menuDirectionBlocked: boolean;
  menuActivateHeld: boolean;
  menuCloseHeld: boolean;
  menuStartHeld: boolean;
  /** Start/Select must be released once after the gesture that opened. */
  menuStartArmed: boolean;
}

interface SeatedPad {
  /** Player slot, 0 is player 1. */
  readonly slot: number;
  readonly pad: Gamepad;
  readonly state: PadState;
}

function isDown(pad: Gamepad, index: number): boolean {
  return !!pad.buttons[index]?.pressed;
}

/** The menu direction the pad points at; advances the stick hysteresis. */
function readMenuDirection(pad: Gamepad, state: PadState): MenuMove | null {
  // The stick keeps its direction until it falls below the release threshold,
  // so a stick resting near the game dead zone cannot cycle the focus.
  state.menuStickX = menuAxisDirection(pad.axes[0] ?? 0, state.menuStickX);
  state.menuStickY = menuAxisDirection(pad.axes[1] ?? 0, state.menuStickY);
  return menuMoveForInput({
    up: isDown(pad, 12) || state.menuStickY === -1,
    down: isDown(pad, 13) || state.menuStickY === 1,
    left: isDown(pad, 14) || state.menuStickX === -1,
    right: isDown(pad, 15) || state.menuStickX === 1,
  });
}

/**
 * No synthetic edge from a button already held when the menu opens (the
 * Start+Select gesture itself) or when a pad appears.
 */
function baselineMenuButtons(pad: Gamepad, state: PadState): void {
  state.menuActivateHeld = isDown(pad, 0);
  state.menuCloseHeld = isDown(pad, 1);
  state.menuStartHeld = isDown(pad, 9);
  state.menuStartArmed = !isDown(pad, 9) && !isDown(pad, 4);
}

function createPadState(key: string, pad: Gamepad): PadState {
  const state: PadState = {
    key,
    comboSince: 0,
    // A combo already held when the pad appears does not open the menu.
    comboLatched: isDown(pad, 9) && isDown(pad, 4),
    menuRepeat: new MenuRepeat(),
    menuDirection: null,
    menuStickX: 0,
    menuStickY: 0,
    menuDirectionBlocked: false,
    menuActivateHeld: false,
    menuCloseHeld: false,
    menuStartHeld: false,
    menuStartArmed: false,
  };
  baselineMenuButtons(pad, state);
  state.menuDirectionBlocked = readMenuDirection(pad, state) !== null;
  return state;
}

export class GamepadPoller {
  private active = false;
  private handle = 0;
  private lastKey = '';
  /** Menu mode: game masks are not sent and the pads drive the menu. */
  private menuMode = false;
  /** Leaving the menu: drop input until every mapped button is released. */
  private leakLatched = false;
  /** Per player slot; replaced when another controller takes the slot. */
  private padStates: (PadState | null)[] = [];

  constructor(
    private readonly sink: GamepadStateSink,
    private readonly onMenuCombo: () => void,
    private readonly menu: GamepadMenuSink,
  ) {}

  start(): void {
    if (this.active) return;
    this.active = true;
    this.lastKey = '';
    // Fresh state latches a combo that is still held from before.
    this.padStates = [];
    this.seatedPads();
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
    this.lastKey = '';
    this.leakLatched = !open;
    for (const { pad, state } of this.seatedPads()) {
      const start = isDown(pad, 9);
      const select = isDown(pad, 4);
      state.comboSince = 0;
      state.menuRepeat.reset();
      state.menuDirection = null;
      state.menuStickX = 0;
      state.menuStickY = 0;
      state.menuDirectionBlocked = false;
      if (open) {
        baselineMenuButtons(pad, state);
        // A button of the opening gesture has to be released with the other
        // one before this pad's combo counts again.
        state.comboLatched = start || select;
      } else if (start && select) {
        // Held while the menu closes: it must not reopen it.
        state.comboLatched = true;
      }
    }
  }

  /** Connected, seated pads with their state, in player order. */
  private seatedPads(): SeatedPad[] {
    const seated: SeatedPad[] = [];
    this.readSlots().forEach((pad, slot) => {
      if (!pad) {
        this.padStates[slot] = null;
        return;
      }
      const key = `${pad.index}:${pad.id}`;
      let state = this.padStates[slot];
      if (state?.key !== key) {
        state = createPadState(key, pad);
        this.padStates[slot] = state;
      }
      seated.push({ slot, pad, state });
    });
    return seated;
  }

  /** Connected pads by player slot (index 0 is player 1). */
  private readSlots(): (Gamepad | null)[] {
    return slots.assign(this.readPads());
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
    const pads = this.seatedPads();
    if (this.menuMode) {
      this.pollMenu(pads);
      return;
    }

    const masks = [0, 0, 0, 0];
    let sys = 0;
    for (const { slot: p, pad } of pads) {
      const btn = (i: number): boolean => isDown(pad, i);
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

    const now = performance.now();
    for (const { slot, pad, state } of pads) {
      const start = isDown(pad, 9);
      const select = isDown(pad, 4);
      if (!start || !select) {
        state.comboSince = 0;
        if (!start && !select) state.comboLatched = false;
        continue;
      }
      // Suppress Start/Select while the combo is held so the game does not
      // see an accidental pause/start press.
      masks[slot] &= ~0x300;
      if (!state.comboSince) state.comboSince = now;
      if (!state.comboLatched && now - state.comboSince >= COMBO_HOLD_MS) {
        state.comboLatched = true;
        state.comboSince = 0;
        this.onMenuCombo();
        if (this.menuMode) break;
      }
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
   * Menu mode: D-pad/left stick move the focus, A activates, B/Start close, on
   * any pad. Edges and hold-repeat are tracked per pad, so one player's held
   * button does not mask another's.
   * No mask is sent while the menu is open. Availability can change while the
   * menu is up, so the view re-reads the live DOM for every move.
   */
  private pollMenu(pads: SeatedPad[]): void {
    const now = performance.now();
    // Read every pad before calling the menu: a call may close it. Several
    // pads acting in the same frame count once.
    let move: MenuMove | null = null;
    let activatePressed = false;
    let closePressed = false;
    let startPressed = false;
    for (const { pad, state } of pads) {
      let direction = readMenuDirection(pad, state);
      if (!direction) state.menuDirectionBlocked = false;
      if (state.menuDirectionBlocked) direction = null;
      if (direction !== state.menuDirection) {
        // A fresh direction (or a release) starts a new press edge; a
        // direction that was already null was reset when it let go.
        if (state.menuDirection !== null) state.menuRepeat.reset();
        state.menuDirection = direction;
      }
      if (!direction) state.menuRepeat.reset();
      else if (state.menuRepeat.tick(true, now)) move ??= direction;

      const activate = isDown(pad, 0);
      const back = isDown(pad, 1);
      const start = isDown(pad, 9);
      const select = isDown(pad, 4);
      // The opening Start+Select gesture (or a held Start) must be released
      // once before Start can close the menu it just opened.
      if (!start && !select) {
        state.menuStartArmed = true;
        state.comboLatched = false;
      } else if (start && select) {
        state.comboLatched = true;
      }
      activatePressed ||= activate && !state.menuActivateHeld;
      closePressed ||= back && !state.menuCloseHeld;
      startPressed ||= start && !state.menuStartHeld && state.menuStartArmed;
      state.menuActivateHeld = activate;
      state.menuCloseHeld = back;
      state.menuStartHeld = start;
    }

    if (move) this.menu.move(move);
    if (!this.menuMode) return;
    if (activatePressed) this.menu.activate();
    if (!this.menuMode) return;
    if (closePressed) this.menu.close();
    if (!this.menuMode) return;
    if (startPressed) this.menu.close();
  }
}
