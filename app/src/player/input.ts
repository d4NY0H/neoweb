/**
 * Engine input bridge for the on-screen controls.
 *
 * Uses the additive `setPadMask` / `setSystemMask` API exposed by the vendored
 * Geolith SDK. The engine ORs that virtual mask with keyboard and gamepad
 * state, so touch and physical inputs can be held at the same time.
 *
 * The mask layout is the shim's (active high): 0 up, 1 down, 2 left, 3 right,
 * 4 A, 5 B, 6 C, 7 D, 8 start, 9 select.
 */

import type { GeolithEngine } from '../engine-types';

export type Action =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'a'
  | 'b'
  | 'c'
  | 'd'
  | 'start'
  | 'select';

const ACTION_BIT: Record<Action, number> = {
  up: 0x001,
  down: 0x002,
  left: 0x004,
  right: 0x008,
  a: 0x010,
  b: 0x020,
  c: 0x040,
  d: 0x080,
  start: 0x100,
  select: 0x200,
};

export class EngineInput {
  private engine: GeolithEngine | null = null;
  private mask = 0;

  /**
   * Bind to a loaded engine. Throws when the engine artifact predates the
   * virtual-mask API, which points to a stale `app/public/engine/` build.
   */
  attach(engine: GeolithEngine): void {
    if (
      typeof engine.setPadMask !== 'function' ||
      typeof engine.setSystemMask !== 'function'
    ) {
      throw new Error(
        'The engine artifact does not expose setPadMask/setSystemMask. ' +
          'Rebuild with “npm run engine:build” and sync with ' +
          '“npm run engine:sync-artifacts”.',
      );
    }
    this.engine = engine;
    // Push any action that was already held before the engine finished booting.
    engine.setPadMask(0, this.mask);
  }

  detach(): void {
    this.releaseAll();
    this.engine = null;
  }

  press(action: Action): void {
    const bit = ACTION_BIT[action];
    const next = this.mask | bit;
    if (next === this.mask) return;
    this.mask = next;
    this.engine?.setPadMask(0, next);
  }

  release(action: Action): void {
    const bit = ACTION_BIT[action];
    const next = this.mask & ~bit;
    if (next === this.mask) return;
    this.mask = next;
    this.engine?.setPadMask(0, next);
  }

  releaseAll(): void {
    if (this.mask === 0) return;
    this.mask = 0;
    this.engine?.setPadMask(0, 0);
  }

  /** Current virtual P1 mask (debug/tests). */
  get maskValue(): number {
    return this.mask;
  }

  /** System-button mask reserved for v1.1 (coin/service/test). */
  setSystemMask(mask: number): void {
    this.engine?.setSystemMask(mask);
  }
}
