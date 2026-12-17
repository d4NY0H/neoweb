/**
 * Video frame ring for worker → main-thread presentation.
 *
 * A transferred `OffscreenCanvas` is the zero-copy path (Chromium). WebKit
 * does not reliably composite worker-drawn content into a transferred canvas
 * in every build (seen in Playwright WebKit; real Safari happened to work),
 * so the worker can instead publish frames through this SharedArrayBuffer ring
 * and the main thread blits them with `putImageData`.
 *
 * Layout: `Int32Array(8)` control block (sequence, width, height, 5 reserved;
 * named in `ring-layout.ts`) followed by three RGBA buffers. The producer writes into the
 * buffer the consumer is not reading and then bumps the sequence with an
 * atomic store; the consumer only reads frames whose sequence it observed.
 * Three buffers give the consumer two full frame intervals to copy before the
 * producer can reuse the buffer it is reading, so frames are never torn.
 */

import { FRAME_RING } from './ring-layout';

/** Control block size; keep the pixel buffers 4-byte aligned. */
export const FRAME_HEADER_BYTES = FRAME_RING.controlWords * 4;
/** Largest frame the LSPC crop can produce (320×264 XRGB8888). */
export const FRAME_MAX_W = 320;
export const FRAME_MAX_H = 264;
export const FRAME_BYTES = FRAME_MAX_W * FRAME_MAX_H * 4;
/** Triple buffering: consumer reads buffer seq % 3. */
export const FRAME_BUFFERS = 3;

export interface FrameRing {
  sab: SharedArrayBuffer;
  control: Int32Array;
  views: Uint8ClampedArray[];
}

function makeRing(sab: SharedArrayBuffer): FrameRing {
  if (sab.byteLength < FRAME_HEADER_BYTES + FRAME_BUFFERS * FRAME_BYTES) {
    throw new Error('geolith: frame ring is too small');
  }
  const views = Array.from({ length: FRAME_BUFFERS }, (_, index) =>
    new Uint8ClampedArray(sab, FRAME_HEADER_BYTES + index * FRAME_BYTES, FRAME_BYTES),
  );
  return { sab, control: new Int32Array(sab, 0, FRAME_RING.controlWords), views };
}

/** Main-thread side: allocate the ring and transfer the SAB to the worker. */
export function createFrameRing(): FrameRing {
  return makeRing(new SharedArrayBuffer(FRAME_HEADER_BYTES + FRAME_BUFFERS * FRAME_BYTES));
}

/** Worker side: map an existing SAB. */
export function frameRingFromSab(sab: SharedArrayBuffer): FrameRing {
  return makeRing(sab);
}

/**
 * Publish one frame. The `ImageData` is reused by the engine between frames,
 * so it is copied synchronously into the ring.
 */
export function publishFrame(ring: FrameRing, frame: ImageData): number {
  const { control, views } = ring;
  const seq = Atomics.load(control, FRAME_RING.seq);
  const target = views[(seq + 1) % FRAME_BUFFERS];
  if (!target) return seq;
  const length = Math.min(target.length, frame.data.length);
  target.set(frame.data.subarray(0, length));
  Atomics.store(control, FRAME_RING.width, frame.width);
  Atomics.store(control, FRAME_RING.height, frame.height);
  Atomics.store(control, FRAME_RING.seq, seq + 1);
  return seq + 1;
}
