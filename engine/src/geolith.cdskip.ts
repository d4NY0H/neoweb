/**
 * Pure CD loading fast-forward trigger decision for the SDK main loop.
 *
 * Any decoded CD data sector starts fast-forward immediately: there is no
 * game-start distinction (BIOS boot, CD player and game loads all benefit from
 * rendered fast-forward) and no warm-up, cooldown or frame budget. The caller
 * keeps fast-forward running until 30 consecutive frames decode no CD data
 * sector, and owns the core calls, timers and events.
 *
 * This module is deliberately free of imports and DOM types so `node --test`
 * can exercise the same decision the SDK ships.
 */

/** Consecutive skipped frames without a decoded sector that finish a skip. */
export const CD_SKIP_IDLE_FRAMES = 30;
/** Timer-pump slice length in milliseconds. */
export const CD_SKIP_SLICE_MS = 6;

export interface CdSkipTriggerResult {
  /** Start an active fast-forward on this displayed slot. */
  start: boolean;
}

/**
 * Advance the trigger for one normal (non-skipped) displayed frame.
 *
 * `decoded` reports whether the last normal frame decoded a CD data sector.
 */
export function noteCdSkipNormalFrame(decoded: boolean): CdSkipTriggerResult {
  return { start: decoded };
}
