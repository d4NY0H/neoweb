/**
 * SharedArrayBuffer audio ring between the emulator worker (producer) and an
 * AudioWorklet on the main thread (consumer). One producer, one consumer;
 * indices are in stereo frames and advanced with Atomics.
 *
 * Layout: [writeFrames, readFrames, underruns, consumedFrames, consumerId] as
 * Int32 (named in `ring-layout.ts`), then interleaved Int16 L/R samples. Capacity is two
 * seconds of audio.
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
import { AUDIO_RING } from './ring-layout';

export const RING_CAPACITY_SECONDS = 2;

export interface AudioRing {
  sab: SharedArrayBuffer;
  control: Int32Array;
  data: Int16Array;
  capacityFrames: number;
  /**
   * Rate the ring was sized for. The emulator's setup has this rate baked in,
   * so a replacement AudioContext must report the same value.
   */
  sampleRate: number;
}

export function createAudioRing(sampleRate: number): AudioRing {
  const capacityFrames = Math.max(4096, Math.round(sampleRate * RING_CAPACITY_SECONDS));
  const sab = new SharedArrayBuffer(AUDIO_RING.controlBytes + capacityFrames * 2 * 2);
  return {
    sab,
    control: new Int32Array(sab, 0, AUDIO_RING.controlWords),
    data: new Int16Array(sab, AUDIO_RING.controlBytes),
    capacityFrames,
    sampleRate,
  };
}

// The worklet source runs from a Blob and cannot import: the control-word
// indices are interpolated from AUDIO_RING (tests/ring-layout.test.mjs checks
// that no literal index is left in it).
const RING_WORKLET_SOURCE = `
class NeowebRingSink extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const sab = options.processorOptions.sab;
    this.control = new Int32Array(sab, 0, ${AUDIO_RING.controlWords});
    this.data = new Int16Array(sab, ${AUDIO_RING.controlBytes});
    this.cap = this.data.length >> 1;
    this.hadData = false;
    this.lastRead = 0;
    this.id = options.processorOptions.consumerId;
    this.retired = false;
  }
  process(inputs, outputs) {
    // Only the current consumer may move the cursors. A replaced processor
    // (recovery rung 2 or 3) sees a newer id and retires for good on its next
    // quantum, before it reads anything, returning false so the node can be
    // collected. A new processor can run before its id is published: it stays
    // alive and silent until then.
    const newer = (Atomics.load(this.control, ${AUDIO_RING.consumer}) - this.id) | 0;
    if (this.retired || newer > 0) {
      this.retired = true;
      return false;
    }
    if (newer < 0) return true;
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    // Unsigned cursors: the 32-bit wrap is harmless because the queued
    // distance is at most the two-second capacity.
    const storedRead = Atomics.load(this.control, ${AUDIO_RING.read});
    const startRead = storedRead >>> 0;
    // On an audio-state transition the producer moves the read cursor forward
    // (flush). Detect it here so the flushed gap is not misreported as an
    // underrun.
    if (startRead !== this.lastRead) this.hadData = false;
    const w = Atomics.load(this.control, ${AUDIO_RING.write}) >>> 0;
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
    Atomics.compareExchange(this.control, ${AUDIO_RING.read}, storedRead, r);
    this.lastRead = r;
    Atomics.store(
      this.control,
      ${AUDIO_RING.consumed},
      Atomics.load(this.control, ${AUDIO_RING.consumed}) + consumed,
    );
    if (starved) Atomics.add(this.control, ${AUDIO_RING.underruns}, 1);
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
 * Register the sink module on a context, at most once per context. A context
 * that never settles `addModule` is closed here (the 6 s race is the caller's
 * timeout), so a failed load cannot leave a half-open context behind.
 */
async function ensureRingWorklet(context: AudioContext): Promise<void> {
  if (loadedWorkletContexts.has(context)) return;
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

/**
 * Construct the sink node for a ring on an already-loaded context and make it
 * the ring's only consumer. The id is published only after construction
 * succeeded, so a failed replacement leaves the old consumer in charge; once
 * published, every earlier processor retires on its next quantum, before it
 * reads the ring (`AUDIO_RING.consumer`).
 */
function createRingSink(context: AudioContext, ring: AudioRing): AudioWorkletNode {
  const consumerId = (Atomics.load(ring.control, AUDIO_RING.consumer) + 1) | 0;
  const node = new AudioWorkletNode(context, 'neoweb-ring-sink', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions: { sab: ring.sab, consumerId },
  });
  Atomics.store(ring.control, AUDIO_RING.consumer, consumerId);
  return node;
}

function connectRingSink(context: AudioContext, ring: AudioRing): AudioWorkletNode {
  const node = createRingSink(context, ring);
  node.connect(context.destination);
  return node;
}

/**
 * Drop the queued backlog: move the read cursor to the write head, which the
 * worklet treats as a flush rather than an underrun. Used when a sink is
 * replaced so it cannot replay up to two seconds of stale audio (the producer
 * does the same on resume).
 */
function flushRing(ring: AudioRing): void {
  Atomics.store(
    ring.control,
    AUDIO_RING.read,
    Atomics.load(ring.control, AUDIO_RING.write),
  );
}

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
  await ensureRingWorklet(context);
  return { context, node: connectRingSink(context, ring), ring };
}

/**
 * Recovery rung 2: a fresh sink node on the same context and ring.
 *
 * A processor that stopped (throw, swallowed interruption) leaves the context
 * reporting `running` while the ring consumer is frozen; a new node on the
 * same context is the cheapest way back. The module is already registered, so
 * this is synchronous. The old node stays connected if construction fails.
 * The old processor is not only disconnected: a disconnected node can keep
 * running (its `process()` returns true), so the new consumer id retires it
 * before the new node reads the ring.
 */
export function replaceRingSink(audio: RingAudio): RingAudio {
  const node = createRingSink(audio.context, audio.ring);
  audio.node.disconnect();
  flushRing(audio.ring);
  node.connect(audio.context.destination);
  return { ...audio, node };
}

/**
 * Recovery rung 3: a new AudioContext on the same ring SAB.
 *
 * The ring layout and its sample rate are baked into the emulator setup, so a
 * device that changed rate cannot be reused: refuse instead of playing at the
 * wrong pitch. The caller resumes the new context (rung 1 already proved a
 * resume works) and drives its own probe.
 */
export async function reopenRingAudio(ring: AudioRing): Promise<RingAudio> {
  const context = new AudioContext({ latencyHint: 'interactive' });
  if (context.sampleRate !== ring.sampleRate) {
    const message =
      `neoweb: the audio device changed sample rate ` +
      `(${ring.sampleRate} Hz → ${context.sampleRate} Hz); ` +
      `audio cannot restart without a reload`;
    void context.close().catch(() => {});
    throw new Error(message);
  }
  try {
    await ensureRingWorklet(context);
  } catch (error) {
    // ensureRingWorklet already closed the context it failed to load.
    throw error;
  }
  const node = createRingSink(context, ring);
  flushRing(ring);
  node.connect(context.destination);
  return { context, node, ring };
}
