/**
 * Host-side gamepad polling.
 *
 * The app owns gamepad polling in both engine modes (the SDK is loaded with
 * `gamepads: false`), so the same code can open the options menu with
 * Start+Select and suppress those two bits while the combo is pending.
 */

export interface GamepadStateSink {
  setGamepadState(masks: number[], sys: number): void;
}

const COMBO_HOLD_MS = 500;

export class GamepadPoller {
  private active = false;
  private handle = 0;
  private lastKey = '';
  private comboSince = 0;
  private comboLatched = false;

  constructor(
    private readonly sink: GamepadStateSink,
    private readonly onMenuCombo: () => void,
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

    const key = `${masks.join(',')}|${sys}`;
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.sink.setGamepadState(masks, sys);
  }
}
