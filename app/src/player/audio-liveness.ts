/**
 * Audio liveness latch: detect an AudioContext that still reports `running`
 * while its ring consumer has stopped.
 *
 * The pacer already has a 100 ms wall-clock fallback, so a dead worklet keeps
 * the picture alive instead of freezing it. That fallback is deliberately
 * transient: it is unlatched, blind to pause/visibility and recovers the moment
 * frames return. This module is the other half — a latch that stays quiet for
 * transient stalls and only trips after three seconds of a *running* context
 * with a frozen consumer, armed only once the consumer has actually worked.
 *
 * The caller owns the sampling timer and all side effects (pause, overlay,
 * recovery ladder). This module is free of imports and DOM types so
 * `node --test` exercises the same code the app ships.
 */

/** Watchdog cadence; also the sample spacing the latch expects. */
export const AUDIO_LIVENESS_SAMPLE_MS = 250;

/** Consecutive still samples before a stall is treated as permanent (3 s). */
export const AUDIO_LIVENESS_SAMPLES = 12;

/**
 * Samples closer together than half the interval are ignored. A 250 ms timer
 * that fires a few milliseconds early must still count (otherwise the 3 s
 * would stretch to 6 s), but a duplicate call from an event listener must not
 * advance the latch.
 */
const MIN_SAMPLE_GAP_MS = AUDIO_LIVENESS_SAMPLE_MS / 2;

export interface AudioLivenessInput {
  /**
   * The ring's consumed-frame counter (`Atomics.load(ring.control, 3) >>> 0`).
   * Its absolute value is irrelevant; only changes count as progress.
   */
  consumed: number;
  /** True while the AudioContext reports `running` (not suspended/interrupted). */
  running: boolean;
  /** True while the game is paused (menu, hidden tab, user pause, stall freeze). */
  paused: boolean;
  /** True while the document is hidden. */
  hidden: boolean;
  /** `performance.now()` for this sample, same time base for every call. */
  nowMs: number;
}

export interface AudioLivenessResult {
  /** The consumer has been frozen for the whole latch; sample again after recovery. */
  tripped: boolean;
  /** A real advance has been seen at least once, so a stall is meaningful. */
  armed: boolean;
  /** Consecutive still samples counted so far (0 when healthy). */
  stillSamples: number;
}

/**
 * The latch state machine:
 *
 * ```
 * disarmed --baseline--> disarmed --advance--> armed --12 still--> tripped
 * armed/tripped --advance--> armed (still 0, cleared)
 * any --paused | hidden | not running--> still 0, tripped cleared
 * ```
 *
 * `reset()` returns to the initial state; the caller uses it on destroy and
 * before a recovery attempt. Arming is sticky: a pause does not forget that the
 * consumer once worked, it only stops counting.
 */
export class AudioLivenessLatch {
  private armed = false;
  private tripped = false;
  private stillSamples = 0;
  /** Consumed-frame counter at the last judged sample; null before the first. */
  private lastConsumed: number | null = null;
  /** `nowMs` of the last judged sample, for the duplicate guard. */
  private lastSampleMs: number | null = null;

  get isArmed(): boolean {
    return this.armed;
  }

  get isTripped(): boolean {
    return this.tripped;
  }

  reset(): void {
    this.armed = false;
    this.tripped = false;
    this.stillSamples = 0;
    this.lastConsumed = null;
    this.lastSampleMs = null;
  }

  /**
   * Feed one watchdog sample. Pure apart from the latch's own counters: the
   * result is a function of the state plus this input only.
   */
  sample(input: AudioLivenessInput): AudioLivenessResult {
    if (input.paused || input.hidden || !input.running) {
      // The context cannot be judged while it is not producing audio, and a
      // menu round-trip or a hidden tab must never count towards a stall.
      this.clear(input.consumed, input.nowMs);
      return this.result();
    }

    if (
      this.lastSampleMs !== null &&
      input.nowMs - this.lastSampleMs < MIN_SAMPLE_GAP_MS
    ) {
      // A duplicate sample from an event listener, not a new observation.
      return this.result();
    }
    this.lastSampleMs = input.nowMs;

    if (this.lastConsumed === null) {
      // First observation: a baseline, not evidence of progress.
      this.lastConsumed = input.consumed;
      return this.result();
    }

    if (input.consumed !== this.lastConsumed) {
      this.lastConsumed = input.consumed;
      this.armed = true;
      this.stillSamples = 0;
      this.tripped = false;
      return this.result();
    }

    if (!this.armed) {
      // A consumer that has never advanced cannot be declared dead: the game
      // may not have started producing yet. This is the documented residual
      // gap (a worklet that is dead from boot is not detected).
      return this.result();
    }

    this.stillSamples++;
    if (this.stillSamples >= AUDIO_LIVENESS_SAMPLES) {
      this.stillSamples = AUDIO_LIVENESS_SAMPLES;
      this.tripped = true;
    }
    return this.result();
  }

  private clear(consumed: number, nowMs: number): void {
    // An advance seen at any point proves the consumer works, even if it
    // happens while the game is still starting or the context is being
    // suspended (the worklet consumes silence from the moment it is created).
    // A consumer that never advanced cannot arm this way.
    if (this.lastConsumed !== null && consumed !== this.lastConsumed) {
      this.armed = true;
    }
    this.lastConsumed = consumed;
    this.stillSamples = 0;
    this.tripped = false;
    this.lastSampleMs = nowMs;
  }

  private result(): AudioLivenessResult {
    return {
      tripped: this.tripped,
      armed: this.armed,
      stillSamples: this.stillSamples,
    };
  }
}
