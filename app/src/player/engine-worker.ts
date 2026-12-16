/**
 * Emulator worker: boots the Geolith SDK off the main thread with an
 * OffscreenCanvas and a SharedArrayBuffer audio ring.
 *
 * This is a **module** worker. It loads the Emscripten factory from the
 * generated `geolith.esm.js` wrapper (the original loader is a classic script,
 * which cannot be imported as an ES module), and Vite bundles this file plus
 * the SDK sources into a single worker script.
 *
 * The SDK itself is environment-aware (dynamic import instead of a DOM script
 * tag, a timer loop instead of rAF, and the virtual clock/audio shims below
 * instead of a real AudioContext).
 */

import {
  load,
  normalizeVfsPath,
  type GeolithEngineInstance,
} from '../../../engine/src/geolith.sdk';
import {
  frameRingFromSab,
  publishFrame as publishFrameToRing,
  type FrameRing,
} from './frame-ring';

const CONTROL_WRITE = 0;
const CONTROL_READ = 1;
const CONTROL_UNDERRUNS = 2;
const CONTROL_CONSUMED = 3;

/**
 * Real `AudioContextState` plus WebKit's `interrupted`. The main thread
 * forwards the live state; only `running` produces audio.
 */
type AudioState = AudioContextState | 'interrupted';

const scope = globalThis as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<WorkerInMessage>) => void,
  ): void;
};

type WorkerInMessage =
  | {
      type: 'init';
      canvas: OffscreenCanvas;
      jsUrl: string;
      wasmUrl: string;
      sampleRate: number;
      ringSab: SharedArrayBuffer;
      audioState: AudioState;
      assets: {
        rom: Uint8Array;
        bios: Uint8Array;
        bios2?: Uint8Array;
      };
      vfs?: { discPath: string; files: Map<string, Blob> };
      options: Record<string, unknown>;
      storageNamespace?: string;
      /**
       * `offscreen`: draw into a canvas transferred from the main thread.
       * `main`: render into a worker-owned OffscreenCanvas and publish frames
       * through a SharedArrayBuffer ring; the main thread blits them. Used on
       * WebKit, where a transferred OffscreenCanvas does not always composite.
       */
      presentation?: 'offscreen' | 'main';
      frameSab?: SharedArrayBuffer;
      /** Present-path hint (`?renderer=`): WebGL2 vs 2D fallback. */
      renderer?: 'auto' | 'webgl2' | '2d-desync' | '2d';
    }
  | { type: 'pad'; port: number; mask: number }
  | { type: 'sys'; mask: number }
  | { type: 'key'; code: string; down: boolean }
  | { type: 'gamepad'; masks: number[]; sys: number }
  | { type: 'audio-state'; state: AudioState }
  | { type: 'start' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'reset' }
  | { type: 'axis'; dx: number; dy: number }
  | { type: 'stats-request'; id: number }
  | { type: 'state-save'; id: number }
  | { type: 'state-load'; id: number; data: Uint8Array }
  | { type: 'flush-savedata' }
  | { type: 'destroy' };

let ringControl: Int32Array | null = null;
let ringData: Int16Array | null = null;
let ringCapacity = 0;

let frameRing: FrameRing | null = null;
let presentedFrames = 0;
let sampleRate = 48000;
let audioState: AudioState = 'suspended';

function post(message: unknown, transfer?: Transferable[]): void {
  scope.postMessage(message, transfer);
}

/**
 * Producer side of the SAB ring. Drops the chunk if the consumer is behind.
 * `read`/`write` are the ring's frame cursor; only the worklet moves `read`,
 * except for `flushRing()` below, which runs on any audio-state transition.
 */
function writeRing(chunk: Int16Array): void {
  if (!ringControl || !ringData || audioState !== 'running') return;
  const frames = chunk.length >> 1;
  if (frames <= 0) return;
  // Unsigned cursors keep the 32-bit wrap harmless; see audio-ring.ts.
  const write = Atomics.load(ringControl, CONTROL_WRITE) >>> 0;
  const read = Atomics.load(ringControl, CONTROL_READ) >>> 0;
  const queued = (write - read) >>> 0;
  if (queued + frames > ringCapacity) return;
  const start = write % ringCapacity;
  const first = Math.min(frames, ringCapacity - start);
  for (let i = 0; i < first; i++) {
    const dst = (start + i) * 2;
    ringData[dst] = chunk[i * 2] ?? 0;
    ringData[dst + 1] = chunk[i * 2 + 1] ?? 0;
  }
  for (let i = first; i < frames; i++) {
    const dst = (i - first) * 2;
    ringData[dst] = chunk[i * 2] ?? 0;
    ringData[dst + 1] = chunk[i * 2 + 1] ?? 0;
  }
  Atomics.store(ringControl, CONTROL_WRITE, write + frames);
}

/**
 * Drop queued audio and start the cursor at the write head. The worklet
 * detects the moved cursor (it never rewinds it), so this neither bleeds the
 * pre-suspend backlog into the resumed stream nor counts as an underrun.
 */
function flushRing(): void {
  if (!ringControl) return;
  const write = Atomics.load(ringControl, CONTROL_WRITE) >>> 0;
  Atomics.store(ringControl, CONTROL_READ, write);
}

/**
 * Publish one rendered frame to the SAB ring (triple-buffered in frame-ring.ts;
 * the producer writes to a buffer the consumer cannot be reading, then bumps
 * the sequence with an atomic store, so the main thread never sees a torn frame).
 */
function publishFrame(frame: ImageData): void {
  if (!frameRing) return;
  publishFrameToRing(frameRing, frame);
  presentedFrames++;
}

/**
 * Minimal AudioContext stand-in. The real context (and the ring consumer)
 * lives on the main thread; this object only provides the clock and the
 * chunk sink the SDK expects.
 */
class WorkerAudioContext {
  readonly destination = {};
  readonly audioWorklet = { addModule: async (): Promise<void> => {} };

  get sampleRate(): number {
    return sampleRate;
  }

  get state(): AudioState {
    return audioState;
  }

  /**
   * Audio clock: every frame the worklet output (data or silence) / rate.
   * `read` only advances for real data, so using it would stop the clock on an
   * underrun and could deadlock the pacer; the consumed counter advances every
   * quantum. It is 32-bit in the ring, so the clock accumulates deltas instead
   * of reading it directly. A delta is clamped to what the wall clock could
   * have produced, so a counter jump (a reset, a future re-init) cannot move
   * the frame deadline by hours. The bound is not proof: after an equally long
   * stall a reset is indistinguishable from real time.
   */
  private consumedBase = 0;
  private lastConsumedRaw = 0;
  private lastConsumedAt = 0;

  get currentTime(): number {
    if (!ringControl) return 0;
    const now = performance.now();
    const elapsed = now - this.lastConsumedAt;
    this.lastConsumedAt = now;
    const raw = Atomics.load(ringControl, CONTROL_CONSUMED) >>> 0;
    const delta = (raw - this.lastConsumedRaw) >>> 0;
    this.lastConsumedRaw = raw;
    // Calls repeat within a tick, where `elapsed` is ~0 and `delta` is at most
    // one render quantum (128 frames). A jump beyond the allowance is clamped
    // rather than added in full, so the deadline cannot leap and the clock
    // cannot fall permanently behind either.
    const plausible = (elapsed / 1000) * sampleRate + 4096;
    this.consumedBase += Math.min(delta, plausible);
    return this.consumedBase / sampleRate;
  }

  /** Underruns counted by the worklet in the SAB control block. */
  get underruns(): number {
    if (!ringControl) return 0;
    return Atomics.load(ringControl, CONTROL_UNDERRUNS);
  }

  /** Audio queued ahead of the consumer, in milliseconds. */
  get queueMs(): number {
    if (!ringControl) return 0;
    const write = Atomics.load(ringControl, CONTROL_WRITE) >>> 0;
    const read = Atomics.load(ringControl, CONTROL_READ) >>> 0;
    return (((write - read) >>> 0) / sampleRate) * 1000;
  }

  createGain(): {
    gain: { value: number };
    connect<T>(destination: T): T;
    disconnect(): void;
  } {
    return {
      gain: { value: 1 },
      connect: <T>(destination: T): T => destination,
      disconnect: () => {},
    };
  }

  resume(): Promise<void> {
    post({ type: 'resume-audio' });
    return Promise.resolve();
  }

  suspend(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

class WorkerAudioNode {
  readonly port = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    /**
     * The SDK posts a `'flush'` sentinel on resume and on a stall re-anchor.
     * There is no worklet queue here; the sentinel drops the ring backlog in
     * the control block (see `flushRing`) and must not reach `writeRing` as
     * sample data.
     */
    postMessage: (chunk: Int16Array | 'flush'): void => {
      if (chunk === 'flush') {
        flushRing();
        return;
      }
      writeRing(chunk);
    },
  };

  connect<T>(destination: T): T {
    return destination;
  }

  disconnect(): void {}
}

let engine: GeolithEngineInstance | null = null;
let initializing = false;
let destroyed = false;

function mainPresentationGlobal(): boolean {
  return frameRing !== null;
}

async function initialize(message: Extract<WorkerInMessage, { type: 'init' }>): Promise<void> {
  if (engine || initializing) return;
  initializing = true;
  sampleRate = message.sampleRate;
  audioState = message.audioState;
  ringControl = new Int32Array(message.ringSab, 0, 4);
  ringData = new Int16Array(message.ringSab, 16);
  ringCapacity = ringData.length >> 1;

  const mainPresentation = message.presentation === 'main';
  let sdkCanvas = message.canvas;
  if (mainPresentation) {
    if (!message.frameSab) {
      post({ type: 'error', message: 'main presentation needs a frame ring' });
      return;
    }
    frameRing = frameRingFromSab(message.frameSab);
    // A worker-owned canvas the SDK can render into; never composited, only
    // read back by the frame sink.
    sdkCanvas = new OffscreenCanvas(1, 1);
  }

  // The SDK calls `new AudioContext()` / `new AudioWorkletNode()`; in a worker
  // these are the shims above. Set them before load() runs.
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.AudioContext = WorkerAudioContext;
  globals.AudioWorkletNode = WorkerAudioNode;

  const vfs = message.vfs
    ? {
        discPath: normalizeVfsPath(message.vfs.discPath),
        files: new Map(
          [...message.vfs.files].map(([path, blob]) => [normalizeVfsPath(path), blob]),
        ),
      }
    : undefined;

  try {
    const instance = await load({
      canvasEl: sdkCanvas as unknown as HTMLCanvasElement,
      assets: message.assets,
      vfs,
      options: message.options,
      persist: 'opfs',
      storageNamespace: message.storageNamespace,
      jsUrl: message.jsUrl,
      wasmUrl: message.wasmUrl,
      ...(mainPresentation ? { presentFrame: publishFrame } : {}),
      ...(message.renderer ? { renderer: message.renderer } : {}),
      onEvent: (event) => {
        // A core failure carries an Error, which not every browser can clone;
        // send its text as a fatal `error` the host already handles.
        if (event.type === 'error') {
          post({ type: 'error', message: errorText((event as { error?: unknown }).error) });
          return;
        }
        post({ type: 'engine-event', event });
      },
    });
    if (destroyed) {
      instance.destroy();
      return;
    }
    engine = instance;
    post({ type: 'loaded' });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    post({ type: 'error', message: text });
  } finally {
    initializing = false;
  }
}

/**
 * State bytes the worker can hand over without copying: the SDK already
 * returns an exact-sized `HEAPU8.slice()`, but never transfer a view that
 * shares a larger buffer.
 */
function transferableState(bytes: Uint8Array): Uint8Array {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Save/load run on the worker's own event loop while the SDK keeps its frame
 * timer; a cartridge state is hundreds of KB and the core's disc constant is
 * ~7.8 MB, all produced by one synchronous core call, so a save does not need
 * its own thread. The initiator waits with an id, exactly like
 * `stats-request`/`stats`.
 */
async function handleStateSave(id: number): Promise<void> {
  const instance = engine;
  if (!instance) {
    post({
      type: 'state-error',
      id,
      message: 'neoweb: save state needs a running game',
    });
    return;
  }
  // The engine contract marks the pair optional; this core implements both.
  const save = instance.saveState?.bind(instance);
  if (!save) {
    post({
      type: 'state-error',
      id,
      message: 'neoweb: this core does not support save states',
    });
    return;
  }
  try {
    const bytes = transferableState(await save());
    // destroy may have been handled while the core call was in flight.
    if (destroyed) return;
    post({ type: 'state-saved', id, data: bytes }, [bytes.buffer as ArrayBuffer]);
  } catch (error) {
    post({ type: 'state-error', id, message: errorText(error) });
  }
}

async function handleStateLoad(id: number, data: Uint8Array): Promise<void> {
  const instance = engine;
  if (!instance) {
    post({
      type: 'state-error',
      id,
      message: 'neoweb: load state needs a running game',
    });
    return;
  }
  const restore = instance.loadState?.bind(instance);
  if (!restore) {
    post({
      type: 'state-error',
      id,
      message: 'neoweb: this core does not support save states',
    });
    return;
  }
  try {
    await restore(data);
    if (destroyed) return;
    post({ type: 'state-loaded', id });
  } catch (error) {
    post({ type: 'state-error', id, message: errorText(error) });
  }
}

scope.addEventListener('message', (event) => {
  const message = event.data;
  switch (message.type) {
    case 'init':
      void initialize(message);
      break;
    case 'pad':
      engine?.setPadMask(message.port, message.mask);
      break;
    case 'sys':
      engine?.setSystemMask(message.mask);
      break;
    case 'key':
      engine?.setKey(message.code, message.down);
      break;
    case 'gamepad':
      engine?.setGamepadState(message.masks, message.sys);
      break;
    case 'audio-state': {
      const prev = audioState;
      audioState = message.state;
      // A suspended context stops the consumer, so the ring keeps the frames
      // that were queued before the pause. Drop them on the way out as well as
      // on the way back, so nothing can replay the pre-pause tail.
      if (audioState !== prev) flushRing();
      break;
    }
    case 'start':
      try {
        engine?.start();
        post({ type: 'ready' });
      } catch (error) {
        post({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    case 'pause':
      engine?.pause();
      break;
    case 'reset':
      engine?.reset();
      break;
    case 'resume':
      engine?.resume();
      break;
    case 'axis':
      // The trackball path lives in the SDK's mouse listener; worker mode does
      // not expose it yet. Kept in the protocol for future OSD additions.
      void message;
      break;
    case 'stats-request': {
      const stats = engine?.getLatencyStats();
      post({
        type: 'stats',
        id: message.id,
        stats: stats
          ? {
              ...stats,
              presentation: mainPresentationGlobal() ? 'main' : 'offscreen',
              framesPushed: presentedFrames,
            }
          : null,
      });
      break;
    }
    case 'state-save':
      void handleStateSave(message.id);
      break;
    case 'state-load':
      void handleStateLoad(message.id, message.data);
      break;
    case 'flush-savedata':
      void engine?.flushSavedata();
      break;
    case 'destroy': {
      destroyed = true;
      const instance = engine;
      engine = null;
      if (!instance) {
        // Still booting (initialize() destroys the instance when it lands,
        // with nothing changed to write) or never booted.
        post({ type: 'exited' });
        break;
      }
      // `exited` tells the host it may terminate this worker, so it must wait
      // for the final savedata write; flushSavedata() captures the bytes now,
      // before destroy() tears the core down.
      const flushed = instance.flushSavedata();
      instance.destroy();
      void flushed.then(() => post({ type: 'exited' }));
      break;
    }
    default:
      break;
  }
});
