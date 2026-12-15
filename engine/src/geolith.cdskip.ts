/**
 * Pure CD loading fast-forward trigger decision for the SDK main loop.
 *
 * The core reports decoded CD data sectors for any data read, including the
 * BIOS boot sequence and the CD player UI. Fast-forward must only engage once
 * a game has been launched, so the trigger is gated on the core's game-start
 * signal (`geo_cd_game_started()`): Program RAM vectors selected and the
 * game's own vector table active in Program RAM. It stays 0 while BIOS
 * boot/CD-player vectors point into BIOS ROM and flips once the game's vectors
 * are installed in Program RAM (before/for the game load screen).
 *
 * There is no warm-up streak: once the game has started, the first decoded
 * data sector may fast-forward immediately. The rolling skipped-frame budget
 * and the post-abort cooldown still bound repeated or streamed-data triggers.
 *
 * This module is deliberately free of imports and DOM types so `node --test`
 * can exercise the same decision the SDK ships. The caller owns the core
 * calls, timers and events.
 */

/** Consecutive skipped frames without a decoded sector that finish a skip. */
export const CD_SKIP_IDLE_FRAMES = 30;
/** Timer-pump slice length in milliseconds. */
export const CD_SKIP_SLICE_MS = 6;
/** Rolling skipped-frame budget per loading session. */
export const CD_SKIP_MAX_FRAMES = 3600;
/** Displayed normal frames after an aborted/failed skip before retrying. */
export const CD_SKIP_COOLDOWN_FRAMES = 300;
/** Calm displayed normal frames after which the rolling budget resets. */
export const CD_SKIP_CALM_FRAMES = 600;

export interface CdSkipTriggerState {
  /** Remaining cooldown normal frames; 0 means skipping is allowed. */
  cooldown: number;
  /** Rolling skipped frames in the current loading session. */
  skippedFrames: number;
  /** True after an aborted/failed skip, until the next skip starts. */
  aborted: boolean;
}

export interface CdSkipTriggerResult {
  /** Start an active skip on this displayed slot. */
  start: boolean;
  /** Budget exhaustion entered cooldown on this frame. */
  exhausted: boolean;
  /** State carried to the next normal frame. */
  next: CdSkipTriggerState;
}

/**
 * Advance the trigger state for one normal (non-skipped) displayed frame.
 *
 * `decoded` reports whether the last normal frame decoded a CD data sector;
 * `gameStarted` reports whether the core has launched a game (Program RAM
 * vectors + game vector table, not BIOS boot / CD player). Cooldown and the
 * rolling-budget cap are checked before the start gate so a blocked or
 * cooling-down frame can never start a fast-forward. Finishing, resetting or
 * failing a skip is handled by the caller.
 */
export function noteCdSkipNormalFrame(
  state: CdSkipTriggerState,
  decoded: boolean,
  gameStarted: boolean,
): CdSkipTriggerResult {
  if (state.cooldown > 0) {
    return {
      start: false,
      exhausted: false,
      next: {
        cooldown: state.cooldown - 1,
        skippedFrames: state.skippedFrames,
        aborted: state.aborted,
      },
    };
  }
  if (state.skippedFrames >= CD_SKIP_MAX_FRAMES) {
    return {
      start: false,
      exhausted: true,
      next: {
        cooldown: CD_SKIP_COOLDOWN_FRAMES,
        skippedFrames: state.skippedFrames,
        aborted: true,
      },
    };
  }
  return {
    start: gameStarted && decoded,
    exhausted: false,
    next: {
      cooldown: state.cooldown,
      skippedFrames: state.skippedFrames,
      aborted: state.aborted,
    },
  };
}
