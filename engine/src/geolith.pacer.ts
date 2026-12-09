/**
 * Pure frame-pacing decision for the SDK main loop.
 *
 * The pacer normally uses the audio clock (`AudioContext.currentTime`) as the
 * frame deadline. That clock can stop while the context still reports
 * `running`: a worklet processor error, an OS audio route change, or a Safari
 * interruption it never reported all leave `currentTime` frozen. The pacer
 * then stays behind `framesProduced`, renders nothing and the picture freezes.
 *
 * This module owns the decision (frame count, clock source, re-anchor) and is
 * deliberately free of imports and DOM types so `node --test` can exercise the
 * same code the SDK ships. The caller performs the side effects: flushing the
 * sink, prefilling and rendering.
 */

/** Which clock produced this tick's frame count. */
export type PacerSource = 'audio' | 'wall' | 'idle';

/** Pacing state carried from one tick to the next. */
export interface PacerState {
  /** Audio-clock seconds at which progress was last observed. */
  lastAudioSeconds: number;
  /** Scheduler timestamp (ms) of that observation. */
  lastProgressMs: number;
  /** True while the audio clock has stopped and the pacer runs on the wall clock. */
  stalled: boolean;
  /** Wall-clock anchor of a fallback run (0 means not started). */
  wallStartMs: number;
  /** Wall-clock frame deadline already accounted for. */
  wallFrames: number;
}

export interface PacerInput extends PacerState {
  /** `AudioContext.currentTime`, read once for this tick. */
  audioSeconds: number;
  /** Scheduler timestamp for this tick (same time base as `performance.now()`). */
  wallMs: number;
  /** Frames the current audio deadline has already accounted for. */
  framesProduced: number;
  /** Emulated frames per second. */
  framerate: number;
  /** Frames rendered ahead of the deadline at start/resume. */
  prefillFrames: number;
  /** True while the audio context reports `running`. */
  running: boolean;
  /** True while the engine is paused; the pacer must not advance. */
  paused: boolean;
  /** Silence after which a `running` clock is treated as stalled. */
  stallMs: number;
  /** Largest burst one tick may render. */
  maxCatchup: number;
  /** Audio-clock value the current `framesProduced` baseline starts at. */
  audioClockZero: number;
}

export interface PacerResult extends PacerState {
  /** Frames to render this tick. */
  frames: number;
  /** Clock the frame count came from. */
  source: PacerSource;
  /**
   * The caller must flush the sink and prefill again before the next tick.
   * `frames` is 0 on this tick; the prefill replaces the stale queue.
   */
  reanchor: boolean;
  /** Frame baseline to carry into the next tick. */
  framesProduced: number;
  /** Audio-clock zero to carry into the next tick. */
  audioClockZero: number;
}

/**
 * Smallest audio-clock advance that counts as progress. One emulated frame
 * would be wrong: a 120/240 Hz display schedules ticks faster than a frame,
 * so a healthy clock would look frozen every tick. Real progress is quantised
 * by the 128-frame render quantum (2.7 ms at 48 kHz), comfortably above this.
 */
const MIN_AUDIO_PROGRESS_SECONDS = 0.001;

const clampFrames = (frames: number, maxCatchup: number): number =>
  Math.max(0, Math.min(maxCatchup, frames));

export function paceAudioClock(input: PacerInput): PacerResult {
  const state: PacerState = {
    lastAudioSeconds: input.lastAudioSeconds,
    lastProgressMs: input.lastProgressMs,
    stalled: input.stalled,
    wallStartMs: input.wallStartMs,
    wallFrames: input.wallFrames,
  };
  const result = (
    frames: number,
    source: PacerSource,
    reanchor: boolean,
    framesProduced: number,
    audioClockZero: number,
  ): PacerResult => ({
    ...state,
    frames,
    source,
    reanchor,
    framesProduced,
    audioClockZero,
  });
  const idle = (): PacerResult =>
    result(0, 'idle', false, input.framesProduced, input.audioClockZero);
  const wallPace = (): PacerResult => {
    // A stall anchors at the last audio progress, which may legitimately be 0;
    // only the non-running fallback needs an automatic anchor.
    if (!state.stalled && !state.wallStartMs) {
      state.wallStartMs = input.wallMs;
      state.wallFrames = 0;
    }
    const due = Math.floor(
      ((input.wallMs - state.wallStartMs) / 1000) * input.framerate,
    );
    const frames = clampFrames(due - state.wallFrames, input.maxCatchup);
    state.wallFrames = due;
    return result(
      frames,
      'wall',
      false,
      input.framesProduced,
      input.audioClockZero,
    );
  };

  if (input.paused) return idle();

  if (!input.running) {
    // Existing fallback for blocked audio (suspended/interrupted): start the
    // wall clock at the first blocked tick. A later resume calibrates.
    state.stalled = false;
    return wallPace();
  }

  // Compare against the last *observed progress*, not the previous tick, so a
  // clock that advances in sub-tick steps still counts as healthy.
  if (input.audioSeconds - state.lastAudioSeconds > MIN_AUDIO_PROGRESS_SECONDS) {
    if (state.stalled) {
      // Audio is back. Re-anchor instead of taking max(audio, wall): the stale
      // queue must be flushed and the deadline restarted, or the catch-up
      // would fill the ring and drop chunks. The caller prefills on this tick.
      state.stalled = false;
      state.lastAudioSeconds = input.audioSeconds;
      state.lastProgressMs = input.wallMs;
      state.wallStartMs = 0;
      state.wallFrames = 0;
      return result(
        0,
        'audio',
        true,
        input.prefillFrames,
        input.audioSeconds,
      );
    }
    state.lastAudioSeconds = input.audioSeconds;
    state.lastProgressMs = input.wallMs;
  }

  if (!state.stalled && input.wallMs - state.lastProgressMs >= input.stallMs) {
    state.stalled = true;
    // Catch up from the moment the clock stopped, not from now, so the picture
    // does not stay one stall length behind. The catch-up cap bounds the burst.
    state.wallStartMs = state.lastProgressMs;
    state.wallFrames = 0;
  }

  if (state.stalled) return wallPace();

  const due =
    input.prefillFrames +
    Math.floor((input.audioSeconds - input.audioClockZero) * input.framerate);
  const frames = clampFrames(due - input.framesProduced, input.maxCatchup);
  return result(
    frames,
    'audio',
    false,
    input.framesProduced + frames,
    input.audioClockZero,
  );
}
