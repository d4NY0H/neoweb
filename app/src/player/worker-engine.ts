/**
 * Main-thread proxy for the emulator worker.
 *
 * Owns the OffscreenCanvas transfer, the main-thread AudioContext + SAB ring
 * sink, the keyboard/gamepad relay and the worker lifecycle. The SDK itself
 * runs in `engine-worker.ts`; this class exposes the same surface the player
 * uses for the main-thread path, so the view does not care which one is active.
 */

import engineWorkerUrl from './engine-worker.ts?worker&url';
import type {
  GeolithEngine,
  GeolithEngineEvent,
  GeolithSystem,
} from '../engine-types';
import { startRingAudio } from './audio-ring';
import {
  createFrameRing,
  FRAME_BYTES,
  FRAME_HEADER_BYTES,
  type FrameRing,
} from './frame-ring';

export interface WorkerEngineAssets {
  rom: Uint8Array;
  bios: Uint8Array;
  bios2?: Uint8Array;
}

export interface WorkerEngineConfig {
  canvas: HTMLCanvasElement;
  jsUrl: string;
  wasmUrl: string;
  assets: WorkerEngineAssets;
  audioContext?: AudioContext | null;
  /** Loose disc files for the VFS path (worker only). */
  vfs?: { discPath: string; files: Map<string, Blob> };
  /**
   * `offscreen` (default): transfer the canvas, the worker draws straight into
   * it — zero-copy. `main`: keep the canvas on the main thread and blit frames
   * from a SAB ring; the fallback for WebKit builds that do not composite a
   * transferred OffscreenCanvas reliably.
   */
  presentation?: 'offscreen' | 'main';
  /** Present-path hint passed to the SDK (`?renderer=`, A/B runs). */
  renderer?: 'auto' | 'webgl2' | '2d-desync' | '2d';
  options: { system: GeolithSystem; region: 'us' };
  storageNamespace?: string;
  onEvent: (event: GeolithEngineEvent) => void;
  onError: (error: Error) => void;
}

type OutMessage =
  | { type: 'engine-event'; event: GeolithEngineEvent }
  | { type: 'loaded' }
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | { type: 'exited' }
  | { type: 'resume-audio' }
  | { type: 'stats'; id: number; stats: Record<string, unknown> | null }
  | { type: 'state-saved'; id: number; data: Uint8Array }
  | { type: 'state-loaded'; id: number }
  | { type: 'state-error'; id: number; message: string };

/** How long a save/load may wait for the worker before it fails loudly. */
const STATE_REQUEST_TIMEOUT_MS = 15000;

/** All APIs needed for the worker path must be present. */
export function canUseWorker(): boolean {
  return (
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined' &&
    typeof SharedArrayBuffer !== 'undefined' &&
    typeof AudioContext !== 'undefined' &&
    typeof HTMLCanvasElement !== 'undefined' &&
    typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function' &&
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true
  );
}

function transferableBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes;
  }
  return bytes.slice();
}

export class WorkerEngine implements GeolithEngine {
  private readonly worker: Worker;
  private readonly canvas: HTMLCanvasElement;
  private readonly audio: Awaited<ReturnType<typeof startRingAudio>>;
  private readonly onEvent: (event: GeolithEngineEvent) => void;
  private readonly onError: (error: Error) => void;
  private readonly frameRing: FrameRing | null;
  private frameCtx: CanvasRenderingContext2D | null = null;
  private frameImage: ImageData | null = null;
  private frameSeq = 0;
  private frameRaf = 0;
  private presentedFrames = 0;
  private readonly presentation: 'offscreen' | 'main';
  private readonly loaded: Promise<void>;
  private resolveLoaded!: () => void;
  private rejectLoaded!: (error: Error) => void;
  private running = false;
  private paused = false;
  private destroyed = false;
  /** Why state calls must fail at once (worker crash or destroy), else null. */
  private deadReason: string | null = null;
  private readonly heldKeys = new Set<string>();
  private statsId = 0;
  private readonly statsWaiters = new Map<
    number,
    (stats: Record<string, unknown> | null) => void
  >();
  private stateId = 0;
  private readonly stateWaiters = new Map<
    number,
    {
      resolve: (bytes: Uint8Array) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(
    worker: Worker,
    canvas: HTMLCanvasElement,
    audio: Awaited<ReturnType<typeof startRingAudio>>,
    config: WorkerEngineConfig,
  ) {
    this.worker = worker;
    this.canvas = canvas;
    this.audio = audio;
    this.presentation = config.presentation ?? 'offscreen';
    this.frameRing = this.presentation === 'main' ? createFrameRing() : null;
    this.onEvent = config.onEvent;
    this.onError = config.onError;
    this.loaded = new Promise<void>((resolve, reject) => {
      this.resolveLoaded = resolve;
      this.rejectLoaded = reject;
    });

    worker.addEventListener('message', this.onMessage);
    worker.addEventListener('error', this.onWorkerError);
    worker.addEventListener('messageerror', this.onWorkerMessageError);
    this.audio.context.addEventListener('statechange', this.syncAudioState);
    window.addEventListener('pointerdown', this.resumeAudio);
    window.addEventListener('keydown', this.resumeAudio);
    window.addEventListener('keydown', this.relayKeyDown);
    window.addEventListener('keyup', this.relayKeyUp);
    window.addEventListener('blur', this.releaseKeysOnBlur);
  }

  /** Transfer the canvas (or frame ring) + assets and wait for the worker. */
  async init(config: WorkerEngineConfig): Promise<void> {
    // The worker-side SDK cannot touch element styles; the engine default is
    // pixelated, so set it before the canvas leaves this thread.
    this.canvas.style.imageRendering = 'pixelated';
    const mainPresentation = this.presentation === 'main';
    const offscreen = mainPresentation ? null : this.canvas.transferControlToOffscreen();

    const rom = transferableBytes(config.assets.rom);
    const bios = transferableBytes(config.assets.bios);
    const bios2 = config.assets.bios2
      ? transferableBytes(config.assets.bios2)
      : undefined;
    const transfer: Transferable[] = [rom.buffer as ArrayBuffer, bios.buffer as ArrayBuffer];
    if (offscreen) transfer.push(offscreen);
    if (bios2) transfer.push(bios2.buffer as ArrayBuffer);

    this.worker.postMessage(
      {
        type: 'init',
        canvas: offscreen,
        presentation: this.presentation,
        frameSab: this.frameRing?.sab,
        renderer: config.renderer,
        jsUrl: config.jsUrl,
        wasmUrl: config.wasmUrl,
        sampleRate: this.audio.context.sampleRate,
        ringSab: this.audio.ring.sab,
        audioState: this.audio.context.state,
        assets: { rom, bios, bios2 },
        vfs: config.vfs,
        options: config.options,
        storageNamespace: config.storageNamespace,
      },
      transfer,
    );

    if (mainPresentation) this.startFrameLoop();
    await this.loaded;
  }

  /**
   * Main-thread presentation loop: blit the newest worker frame when its
   * sequence changed. Runs off rAF so it lines up with the browser's paint.
   */
  private startFrameLoop(): void {
    const ring = this.frameRing;
    if (!ring) return;
    const consume = (): void => {
      if (this.destroyed) return;
      const seq = Atomics.load(ring.control, 0);
      if (seq !== this.frameSeq) {
        const width = Atomics.load(ring.control, 1);
        const height = Atomics.load(ring.control, 2);
        if (width > 0 && height > 0) {
          if (
            !this.frameCtx ||
            !this.frameImage ||
            this.frameImage.width !== width ||
            this.frameImage.height !== height
          ) {
            this.canvas.width = width;
            this.canvas.height = height;
            this.frameCtx = this.canvas.getContext('2d');
            this.frameImage = this.frameCtx?.createImageData(width, height) ?? null;
          }
          if (this.frameCtx && this.frameImage) {
            const view = new Uint8ClampedArray(
              ring.sab,
              FRAME_HEADER_BYTES + (seq % ring.views.length) * FRAME_BYTES,
              width * height * 4,
            );
            this.frameImage.data.set(view);
            this.frameCtx.putImageData(this.frameImage, 0, 0);
            this.frameSeq = seq;
            this.presentedFrames++;
          }
        }
      }
      this.frameRaf = requestAnimationFrame(consume);
    };
    this.frameRaf = requestAnimationFrame(consume);
  }

  start(): void {
    if (this.destroyed || this.running) return;
    this.running = true;
    this.paused = false;
    this.worker.postMessage({ type: 'start' });
  }

  pause(): void {
    if (!this.running || this.paused) return;
    this.paused = true;
    this.worker.postMessage({ type: 'pause' });
    // destroy() may close the context before suspend() settles; a rejection
    // there is expected and must not surface as an unhandled rejection.
    void this.audio.context.suspend().catch(() => {});
  }

  resume(): void {
    if (!this.running || !this.paused) return;
    this.paused = false;
    this.worker.postMessage({ type: 'resume' });
    // Mirror resumeAudio(): the worker only sees state changes through
    // `syncAudioState`, so nudge it in case the event is missed.
    void this.audio.context
      .resume()
      .then(() => this.syncAudioState())
      .catch(() => {});
  }

  reset(): void {
    this.worker.postMessage({ type: 'reset' });
  }

  setPadMask(port: 0 | 1 | 2 | 3, mask: number): void {
    this.worker.postMessage({ type: 'pad', port, mask });
  }

  setSystemMask(mask: number): void {
    this.worker.postMessage({ type: 'sys', mask });
  }

  setGamepadState(masks: number[], sys: number): void {
    this.worker.postMessage({ type: 'gamepad', masks, sys });
  }

  /**
   * Ask the worker for a state. Rejects when the game is not running: a saved
   * state of a never-started core is empty and must not reach storage.
   */
  saveState(): Promise<Uint8Array> {
    const unavailable = this.stateUnavailable('save');
    if (unavailable) return Promise.reject(unavailable);
    const id = ++this.stateId;
    return new Promise<Uint8Array>((resolve, reject) => {
      this.stateWaiters.set(id, {
        resolve,
        reject,
        timer: setTimeout(() => {
          if (this.stateWaiters.delete(id)) {
            reject(new Error('neoweb: save state request timed out'));
          }
        }, STATE_REQUEST_TIMEOUT_MS),
      });
      this.worker.postMessage({ type: 'state-save', id });
    });
  }

  /**
   * Send a state back to the worker. The caller's `data` is copied and the
   * copy transferred, so the IndexedDB record stays intact for a retry.
   */
  loadState(data: Uint8Array): Promise<void> {
    const unavailable = this.stateUnavailable('load');
    if (unavailable) return Promise.reject(unavailable);
    const id = ++this.stateId;
    const copy = data.slice();
    return new Promise<void>((resolve, reject) => {
      this.stateWaiters.set(id, {
        resolve: () => resolve(),
        reject,
        timer: setTimeout(() => {
          if (this.stateWaiters.delete(id)) {
            reject(new Error('neoweb: load state request timed out'));
          }
        }, STATE_REQUEST_TIMEOUT_MS),
      });
      this.worker.postMessage(
        { type: 'state-load', id, data: copy },
        [copy.buffer as ArrayBuffer],
      );
    });
  }

  screenshot(): Promise<Blob> {
    return Promise.reject(new Error('neoweb: screenshots are not wired in worker mode yet'));
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.deadReason = 'neoweb: the emulator worker stopped';
    this.failStateWaiters(this.deadReason);
    if (this.frameRaf) {
      cancelAnimationFrame(this.frameRaf);
      this.frameRaf = 0;
    }
    this.worker.postMessage({ type: 'destroy' });
    this.audio.context.removeEventListener('statechange', this.syncAudioState);
    window.removeEventListener('pointerdown', this.resumeAudio);
    window.removeEventListener('keydown', this.resumeAudio);
    window.removeEventListener('keydown', this.relayKeyDown);
    window.removeEventListener('keyup', this.relayKeyUp);
    window.removeEventListener('blur', this.releaseKeysOnBlur);
    this.worker.removeEventListener('message', this.onMessage);
    this.worker.removeEventListener('error', this.onWorkerError);
    this.worker.removeEventListener('messageerror', this.onWorkerMessageError);
    void this.audio.context.close();
    // Give the worker a moment to persist savedata before terminating it.
    setTimeout(() => this.worker.terminate(), 1500);
  }

  /**
   * Async pacer/audio telemetry from the worker, enriched with the main-side
   * ring occupancy and AudioContext state.
   */
  async getLatencyStats(): Promise<Record<string, unknown> | null> {
    const id = ++this.statsId;
    const stats = await new Promise<Record<string, unknown> | null>((resolve) => {
      this.statsWaiters.set(id, resolve);
      this.worker.postMessage({ type: 'stats-request', id });
      setTimeout(() => {
        if (this.statsWaiters.delete(id)) resolve(null);
      }, 1000);
    });
    const read = Atomics.load(this.audio.ring.control, 1) >>> 0;
    const write = Atomics.load(this.audio.ring.control, 0) >>> 0;
    const queued = (write - read) >>> 0;
    return {
      ...(stats ?? {}),
      presentation: this.presentation,
      presentedFrames: this.presentedFrames,
      audioState: this.audio.context.state,
      mainSampleRate: this.audio.context.sampleRate,
      ringWrite: write,
      ringRead: read,
      ringConsumed: Atomics.load(this.audio.ring.control, 3) >>> 0,
      ringQueuedFrames: queued,
      ringQueuedMs: (queued / this.audio.context.sampleRate) * 1000,
      ringUnderruns: Atomics.load(this.audio.ring.control, 2),
    };
  }

  // ------------------------------------------------------------- internals

  private onMessage = (event: MessageEvent<OutMessage>): void => {
    const message = event.data;
    switch (message.type) {
      case 'engine-event':
        this.onEvent(message.event);
        return;
      case 'loaded':
        this.resolveLoaded();
        return;
      case 'ready':
        return;
      case 'error':
        this.rejectLoaded(new Error(message.message));
        this.onError(new Error(message.message));
        return;
      case 'resume-audio':
        // The worker's start/resume can overtake a pause that already landed
        // on this side; a paused game must not resume the context again.
        if (!this.paused && !this.destroyed) {
          void this.audio.context.resume().catch(() => {});
        }
        return;
      case 'stats': {
        const resolve = this.statsWaiters.get(message.id);
        if (resolve) {
          this.statsWaiters.delete(message.id);
          resolve(message.stats);
        }
        return;
      }
      case 'state-saved': {
        const waiter = this.stateWaiters.get(message.id);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.stateWaiters.delete(message.id);
          waiter.resolve(message.data);
        }
        return;
      }
      case 'state-loaded': {
        const waiter = this.stateWaiters.get(message.id);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.stateWaiters.delete(message.id);
          waiter.resolve(new Uint8Array(0));
        }
        return;
      }
      case 'state-error': {
        const waiter = this.stateWaiters.get(message.id);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.stateWaiters.delete(message.id);
          waiter.reject(new Error(message.message));
        }
        return;
      }
      case 'exited':
        return;
      default:
        return;
    }
  };

  private onWorkerError = (event: ErrorEvent): void => {
    const error = new Error(event.message || 'emulator worker crashed');
    // The worker is gone for good: fail state calls immediately instead of
    // letting them sit until the timeout.
    this.deadReason = 'neoweb: the emulator worker crashed';
    this.rejectLoaded(error);
    this.failStateWaiters(this.deadReason);
    this.onError(error);
  };

  private onWorkerMessageError = (): void => {
    const message = 'emulator worker sent an uncloneable message';
    this.failStateWaiters(`neoweb: the ${message}`);
    this.onError(new Error(message));
  };

  /** Immediate failure for a save/load on a stopped or crashed worker. */
  private stateUnavailable(action: 'save' | 'load'): Error | null {
    if (this.deadReason) return new Error(this.deadReason);
    if (!this.running) {
      return new Error(`neoweb: ${action} state needs a running game`);
    }
    return null;
  }

  /** Fail every pending save/load with one reason (destroy, crash, timeout). */
  private failStateWaiters(message: string): void {
    for (const waiter of this.stateWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
    this.stateWaiters.clear();
  }

  private syncAudioState = (): void => {
    this.worker.postMessage({
      type: 'audio-state',
      state: this.audio.context.state,
    });
  };

  private resumeAudio = (): void => {
    // A paused game must stay silent. Resuming on a stray tap in the options
    // menu would replay the ring's pre-pause tail for a split second; only an
    // explicit resume() may restart the clock.
    if (this.paused) return;
    // Safari reports system interruptions (calls, Siri) as a non-standard
    // `interrupted` state; a resume there can still fail until the
    // interruption ends, hence the catch.
    const state = this.audio.context.state as string;
    if (state === 'suspended' || state === 'interrupted') {
      void this.audio.context
        .resume()
        // The worker only learns the new state from a statechange event. Nudge
        // it explicitly, so a missed event cannot leave it discarding audio
        // while the context is already running.
        .then(() => this.syncAudioState())
        .catch(() => {});
    }
  };

  private relayKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat) return;
    // The engine's own handler used to prevent arrow scrolling.
    if (event.code.startsWith('Arrow')) event.preventDefault();
    this.heldKeys.add(event.code);
    this.worker.postMessage({ type: 'key', code: event.code, down: true });
  };

  private relayKeyUp = (event: KeyboardEvent): void => {
    this.heldKeys.delete(event.code);
    this.worker.postMessage({ type: 'key', code: event.code, down: false });
  };

  /** A key held across Alt-Tab would otherwise stick in the worker. */
  private releaseKeysOnBlur = (): void => {
    for (const code of this.heldKeys) {
      this.worker.postMessage({ type: 'key', code, down: false });
    }
    this.heldKeys.clear();
  };

}

/**
 * Create the module worker with a unique query string.
 *
 * Why: with COOP/COEP, a second `new Worker(sameUrl)` revalidates the cached
 * script and some static servers answer 304 without CORP/COEP headers; WebKit
 * then rejects the worker. A fresh URL guarantees a 200 with the isolation
 * headers. (A Blob bootstrap would work in production but breaks Vite's dev
 * worker module graph under COEP.)
 */
function createEngineWorker(): Worker {
  const url = new URL(engineWorkerUrl, document.baseURI);
  url.searchParams.set(
    'v',
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  );
  return new Worker(url, { type: 'module' });
}

export async function createWorkerEngine(
  config: WorkerEngineConfig,
): Promise<WorkerEngine> {
  const audio = await startRingAudio(config.audioContext);
  const worker = createEngineWorker();
  const engine = new WorkerEngine(worker, config.canvas, audio, config);
  try {
    await engine.init(config);
  } catch (error) {
    engine.destroy();
    throw error;
  }
  return engine;
}
