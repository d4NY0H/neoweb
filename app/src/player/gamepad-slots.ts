/**
 * Player slot assignment for connected controllers.
 *
 * The browser's pad index says nothing about the player number: a lone
 * controller may sit at index 1-3. Each controller therefore takes the lowest
 * free slot when it is first seen and keeps it until it disconnects; the other
 * controllers never move up.
 *
 * Keep this module import-free: Node runs it directly in tests.
 */

export const GAMEPAD_SLOT_COUNT = 4;

/** The part of a `Gamepad` that identifies a controller. */
export interface SlotPad {
  readonly id: string;
  readonly connected: boolean;
}

export class GamepadSlots {
  /** Controller key per slot, or null when the slot is free. */
  private readonly keys: (string | null)[] = new Array<string | null>(
    GAMEPAD_SLOT_COUNT,
  ).fill(null);

  /**
   * Update the assignment from a `navigator.getGamepads()` snapshot and return
   * the connected pads by player slot. A controller is identified by its index
   * and id. Controllers beyond the last slot are left out until one frees up.
   */
  assign<T extends SlotPad>(pads: ArrayLike<T | null | undefined>): (T | null)[] {
    const present = new Map<string, T>();
    for (let index = 0; index < pads.length; index++) {
      const pad = pads[index];
      if (pad?.connected) present.set(`${index}:${pad.id}`, pad);
    }

    // Free the slots of disconnected controllers before seating new ones.
    this.keys.forEach((key, slot) => {
      if (key !== null && !present.has(key)) this.keys[slot] = null;
    });
    for (const key of present.keys()) {
      if (this.keys.includes(key)) continue;
      const free = this.keys.indexOf(null);
      if (free < 0) break;
      this.keys[free] = key;
    }

    return this.keys.map((key) => (key === null ? null : (present.get(key) ?? null)));
  }
}
