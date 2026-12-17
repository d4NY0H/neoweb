/**
 * Control-block layouts of the two SharedArrayBuffer rings between the
 * emulator worker and the main thread. Every producer and consumer indexes the
 * control words through these names: the worker (`engine-worker.ts`), the
 * main-thread proxy (`worker-engine.ts`), the ring helpers (`audio-ring.ts`,
 * `frame-ring.ts`) and the AudioWorklet source, which cannot import and gets
 * the values interpolated into its source text.
 *
 * Import-free on purpose: `tests/ring-layout.test.mjs` pins the values, and
 * Node's ESM loader cannot resolve the app's extensionless imports.
 */

/** Audio ring: Int32 control words, then interleaved Int16 L/R samples. */
export const AUDIO_RING = {
  /** Producer's frame cursor (worker), unsigned 32-bit. */
  write: 0,
  /** Consumer's frame cursor (worklet); the producer moves it on a flush. */
  read: 1,
  /** Quanta in which the worklet ran dry after it had data. */
  underruns: 2,
  /** Frames the worklet output (data or silence); the worker's audio clock. */
  consumed: 3,
  /**
   * Id of the one worklet processor allowed to consume (main thread only).
   * A replaced processor sees a different id and stops before it touches the
   * ring, so a revived old node cannot advance the cursors next to its
   * successor.
   */
  consumer: 4,
  /** Number of Int32 control words before the sample data. */
  controlWords: 5,
  /** Byte offset of the sample data. */
  controlBytes: 20,
} as const;

/** Frame ring: Int32 control words, then the RGBA frame buffers. */
export const FRAME_RING = {
  /** Sequence of the newest published frame; buffer index is `seq % buffers`. */
  seq: 0,
  /** Width of the newest frame in pixels. */
  width: 1,
  /** Height of the newest frame in pixels. */
  height: 2,
  /** Number of Int32 control words (3..7 are reserved). */
  controlWords: 8,
} as const;
