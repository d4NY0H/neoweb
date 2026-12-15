/**
 * Pure CD loading-skip trigger decision for the SDK main loop.
 *
 * The core sets `geo_cd_sector_decoded_this_frame()` for any decoded data
 * sector, including short incidental CD-player setup bursts (measured ~20 and
 * ~6 decoded frames, separated by a short gap). A real game load is a
 * sustained ~733-frame burst. Starting a skip on the first decoded frame
 * flashed the badge and stalled normal rendering for those tiny reads, so the
 * trigger requires `CD_SKIP_WARMUP_FRAMES` consecutive decoded display frames
 * first.
 *
 * This module is deliberately free of imports and DOM types so `node --test`
 * can exercise the same decision the SDK ships. The caller owns the core
 * calls, timers and events.
 */

/**
 * Consecutive decoded normal frames required before a skip may start.
 * Above the measured 20- and 6-frame incidental bursts and far below the
 * ~733-frame real game load, which still skips ~96% after this warm-up.
 */
export const CD_SKIP_WARMUP_FRAMES = 30;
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
  /** Consecutive decoded normal frames ending at the last displayed frame. */
  streak: number;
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
 * `decoded` reports whether the last normal frame decoded a CD data sector.
 * Cooldown and the rolling-budget cap are checked before the warm-up streak so
 * a blocked or cooling-down frame can never start a skip. A start resets the
 * streak; finishing, resetting or failing a skip is handled by the caller.
 */
export function noteCdSkipNormalFrame(
  state: CdSkipTriggerState,
  decoded: boolean,
): CdSkipTriggerResult {
  const streak = decoded ? state.streak + 1 : 0;
  if (state.cooldown > 0) {
    return {
      start: false,
      exhausted: false,
      next: {
        cooldown: state.cooldown - 1,
        skippedFrames: state.skippedFrames,
        streak,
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
        streak,
        aborted: true,
      },
    };
  }
  const start = streak >= CD_SKIP_WARMUP_FRAMES;
  return {
    start,
    exhausted: false,
    next: {
      cooldown: state.cooldown,
      skippedFrames: state.skippedFrames,
      streak: start ? 0 : streak,
      aborted: state.aborted,
    },
  };
}
