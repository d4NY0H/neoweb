/**
 * SharedArrayBuffer audio ring between the emulator worker (producer) and an
 * AudioWorklet on the main thread (consumer). One producer, one consumer;
 * indices are in stereo frames and advanced with Atomics.
 *
 * Layout: [writeFrames, readFrames, underruns, consumedFrames] as Int32, then interleaved
 * Int16 L/R samples. Capacity is two seconds of audio.
 */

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
    let r = Atomics.load(this.control, 1);
    // On an audio-state transition the producer moves the read cursor forward
    // (flush). Detect it here so the flushed gap is not misreported as an
    // underrun.
    if (r !== this.lastRead) this.hadData = false;
    const startRead = r;
    const w = Atomics.load(this.control, 0);
    let starved = false;
    let consumed = 0;
    for (let i = 0; i < L.length; i++) {
      if (r < w) {
        const idx = (r % this.cap) * 2;
        L[i] = this.data[idx] / 32768;
        R[i] = this.data[idx + 1] / 32768;
        r++;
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
    Atomics.compareExchange(this.control, 1, startRead, r);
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
      await context.audioWorklet.addModule(url);
      loadedWorkletContexts.add(context);
    } catch (error) {
      await context.close();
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
