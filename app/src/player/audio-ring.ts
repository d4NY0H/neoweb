/**
 * SharedArrayBuffer audio ring between the emulator worker (producer) and an
 * AudioWorklet on the main thread (consumer). One producer, one consumer;
 * indices are in stereo frames and advanced with Atomics.
 *
 * Layout: [writeFrames, readFrames, underruns, consumedFrames] as Int32, then interleaved
 * Int16 L/R samples. Capacity is two seconds of audio.
 *
 * The frame cursors are 32-bit and wrap at 2^32 frames (~24.9 hours at 48 kHz);
 * the old signed comparison broke at 2^31 (~12.4 hours). Every comparison and
 * distance therefore works on unsigned values (`>>> 0`). The queued distance
 * is always at most the two-second capacity, far below 2^31, which keeps the
 * wrap harmless. This applies to the SAB ring only: the main-thread SDK sink
 * uses plain JS numbers, which do not wrap at 32 bits.
 */

import {
  raceWorkletModuleLoad,
  WorkletModuleTimeoutError,
} from './worklet-timeout';

const CONTROL_WORDS = 4;
const CONTROL_BYTES = CONTROL_WORDS * 4;

export const RING_CAPACITY_SECONDS = 2;

export interface AudioRing {
  sab: SharedArrayBuffer;
  control: Int32Array;
  data: Int16Array;
  capacityFrames: number;
}

export function createAudioRing(sampleRate: number): AudioRing {
  const capacityFrames = Math.max(4096, Math.round(sampleRate * RING_CAPACITY_SECONDS));
  const sab = new SharedArrayBuffer(CONTROL_BYTES + capacityFrames * 2 * 2);
  return {
    sab,
    control: new Int32Array(sab, 0, CONTROL_WORDS),
    data: new Int16Array(sab, CONTROL_BYTES),
    capacityFrames,
  };
}

const RING_WORKLET_SOURCE = `
class NeowebRingSink extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const sab = options.processorOptions.sab;
    this.control = new Int32Array(sab, 0, 4);
    this.data = new Int16Array(sab, 16);
    this.cap = this.data.length >> 1;
    this.hadData = false;
    this.lastRead = 0;
  }
  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    // Unsigned cursors: the 32-bit wrap is harmless because the queued
    // distance is at most the two-second capacity.
    const storedRead = Atomics.load(this.control, 1);
    const startRead = storedRead >>> 0;
    // On an audio-state transition the producer moves the read cursor forward
    // (flush). Detect it here so the flushed gap is not misreported as an
    // underrun.
    if (startRead !== this.lastRead) this.hadData = false;
    const w = Atomics.load(this.control, 0) >>> 0;
    let r = startRead;
    let avail = (w - startRead) >>> 0;
    if (avail > this.cap) {
      // Unreachable while the producer caps the queue at the ring capacity.
      // If it ever happens, drop the backlog and resync instead of replaying
      // up to two seconds of stale audio.
      r = w;
      avail = 0;
    }
    let starved = false;
    let consumed = 0;
    for (let i = 0; i < L.length; i++) {
      if (avail > 0) {
        const idx = (r % this.cap) * 2;
        L[i] = this.data[idx] / 32768;
        R[i] = this.data[idx + 1] / 32768;
        r = (r + 1) >>> 0;
        avail--;
        this.hadData = true;
      } else {
        L[i] = 0;
        R[i] = 0;
        if (this.hadData) starved = true;
      }
      consumed++;
    }
    // A flush can land while this quantum runs. Compare-and-swap keeps the
    // producer's forward jump intact: the store only happens if the cursor is
    // still where this quantum started, so a concurrent flush always wins
    // instead of being rewound by a late store.
    Atomics.compareExchange(this.control, 1, storedRead, r);
    this.lastRead = r;
    Atomics.store(this.control, 3, Atomics.load(this.control, 3) + consumed);
    if (starved) Atomics.add(this.control, 2, 1);
    return true;
  }
}
registerProcessor('neoweb-ring-sink', NeowebRingSink);
`;

export interface RingAudio {
  context: AudioContext;
  node: AudioWorkletNode;
  ring: AudioRing;
}

const loadedWorkletContexts = new WeakSet<AudioContext>();

/**
 * Create (or reuse an already-unlocked) main-thread AudioContext and its SAB
 * ring sink. Passing a context created synchronously inside a user gesture
 * avoids Safari's post-await autoplay suspension.
 */
export async function startRingAudio(
  existingContext?: AudioContext | null,
): Promise<RingAudio> {
  const context =
    existingContext && existingContext.state !== 'closed'
      ? existingContext
      : new AudioContext({ latencyHint: 'interactive' });
  const ring = createAudioRing(context.sampleRate);
  if (!loadedWorkletContexts.has(context)) {
    const url = URL.createObjectURL(
      new Blob([RING_WORKLET_SOURCE], { type: 'application/javascript' }),
    );
    try {
      await raceWorkletModuleLoad(context.audioWorklet.addModule(url));
      loadedWorkletContexts.add(context);
    } catch (error) {
      if (error instanceof WorkletModuleTimeoutError) {
        // close() can wait on the still-pending module, so never await it here.
        void context.close().catch(() => {});
      } else {
        await context.close();
      }
      throw error;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const node = new AudioWorkletNode(context, 'neoweb-ring-sink', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions: { sab: ring.sab },
  });
  node.connect(context.destination);
  return { context, node, ring };
}
