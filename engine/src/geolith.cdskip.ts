/**
 * Pure CD loading fast-forward trigger decision for the SDK main loop.
 *
 * Any decoded CD data sector starts fast-forward immediately: there is no
 * game-start distinction and no warm-up, cooldown or frame budget. The BIOS
 * boot animation decodes no data sector and so plays at normal speed; the
 * BIOS's disc reads after it (the final logo is still on screen) are
 * fast-forwarded like game loads. Once a
 * fast-forwarded frame decodes no CD data sector, fast-forward ends at the
 * first frame that produces sound (so the start of title/level music and the
 * inputs around it are not swallowed), or after 30 consecutive frames without
 * a decoded sector when the game stays silent. The caller owns the core calls,
 * timers and events.
 *
 * This module is deliberately free of imports and DOM types so `node --test`
 * can exercise the same decision the SDK ships.
 */

/**
 * Consecutive skipped frames without a decoded sector that finish a skip when
 * no sound appears first (upper bound for a silent game start).
 */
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

export interface CdSkipPumpFrameResult {
  /** Consecutive fast-forwarded frames without a decoded data sector. */
  idle: number;
  /** End fast-forward after this frame. */
  finish: boolean;
  /** Play this frame's audio instead of discarding it (first audible frame). */
  keepAudio: boolean;
}

/**
 * Advance the end decision for one fast-forwarded frame.
 *
 * `decoded` reports whether the frame decoded a CD data sector, `audible`
 * whether its audio output contains any non-zero sample. Sound during a
 * frame that still decodes data does not end fast-forward (loading keeps its
 * speed); silence never ends it early.
 */
export function noteCdSkipPumpFrame(
  idle: number,
  decoded: boolean,
  audible: boolean,
): CdSkipPumpFrameResult {
  if (decoded) return { idle: 0, finish: false, keepAudio: false };
  const next = idle + 1;
  if (audible) return { idle: next, finish: true, keepAudio: true };
  return { idle: next, finish: next >= CD_SKIP_IDLE_FRAMES, keepAudio: false };
}

/**
 * Whether `count` int16 samples from `start` contain any non-zero value.
 *
 * Deliberately no threshold: the core outputs exact zeros while silent, and
 * real starts can be very quiet (Agony Reborn's first ~19 frames of music
 * peak at or below 16).
 */
export function cdSkipFrameAudible(
  samples: ArrayLike<number>,
  start: number,
  count: number,
): boolean {
  const end = start + count;
  for (let i = start; i < end; i++) {
    if (samples[i] !== 0) return true;
  }
  return false;
}
