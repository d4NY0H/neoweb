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
  GeolithOptions,
} from '../engine-types';
import { startRingAudio, replaceRingSink, reopenRingAudio } from './audio-ring';
import type { RingAudio } from './audio-ring';
import {
  AUDIO_LIVENESS_SAMPLE_MS,
  AudioLivenessLatch,
} from './audio-liveness';
import {
  createFrameRing,
  FRAME_BYTES,
  FRAME_HEADER_BYTES,
  type FrameRing,
} from './frame-ring';
import { AUDIO_RING, FRAME_RING } from './ring-layout';
import type { WorkerReply, WorkerRequest } from './worker-protocol';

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
  options: GeolithOptions;
  storageNamespace?: string;
  onEvent: (event: GeolithEngineEvent) => void;
  onError: (error: Error) => void;
  /**
   * The ring consumer froze for 3 s while the context still reported
   * `running`. The engine has already stopped watching and stayed running;
   * the view pauses the game and offers recovery.
   */
  onAudioStalled?: () => void;
}

/** How long a save/load may wait for the worker before it fails loudly. */
const STATE_REQUEST_TIMEOUT_MS = 15000;

/**
 * Upper bound for the final savedata write after destroy(). The worker
 * answers `exited` once its OPFS writes settled (milliseconds normally); the
 * cap only stops a wedged worker from living on forever.
 */
const EXIT_FLUSH_TIMEOUT_MS = 10000;

/**
 * Settles when the previous game's worker has finished its last savedata
 * write (or was terminated). The next game waits for it before booting, so it
 * cannot restore the save files while the old session is still writing them.
 */
let previousWorkerExit: Promise<void> = Promise.resolve();

/**
 * How long one recovery rung may go without ring progress before the next rung
 * is tried: three watchdog samples, so a healthy node (which consumes every
 * render quantum, ~2.7 ms) passes easily and a dead one fails fast. Combined
 * with the 2 s resume bound and the 6 s addModule race, the whole ladder is
 * bounded at roughly 10 s in the worst case.
 */
const AUDIO_RECOVERY_PROBE_MS = AUDIO_LIVENESS_SAMPLE_MS * 3;

/** Poll interval inside a recovery probe. */
const AUDIO_RECOVERY_POLL_MS = 60;

/** A wedged `resume()` must fail the rung instead of hanging the overlay. */
const AUDIO_RESUME_TIMEOUT_MS = 2000;

export interface AudioRecoveryResult {
  /** True when the ring consumer is demonstrably delivering frames again. */
  ok: boolean;
  /**
   * The player paused the game while the attempt was running (menu, hidden
   * tab). The attempt stopped without touching the audio graph; there is no
   * failure to report and the overlay/badge state stays as it was.
   */
  aborted: boolean;
  /** User-facing reason when `ok` is false and `aborted` is false, else null. */
  reason: string | null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Errors carry the `neoweb:` prefix for logs; the overlay does not. */
function audioReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^neoweb:\s*/, '');
}

/**
 * Resume an AudioContext, but never wait on a wedged one: a `resume()` that
 * never settles would otherwise leave the overlay on "Restarting the audio
 * path…" with the actions disabled for good.
 */
async function resumeWithTimeout(context: AudioContext): Promise<void> {
  if (context.state === 'running') return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      context.resume(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('the audio context did not resume within 2 s')),
          AUDIO_RESUME_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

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
  /** The worker script, probed when the worker fails before it booted. */
  private readonly scriptUrl: string | null;
  private readonly canvas: HTMLCanvasElement;
  /** Replaced by the recovery ladder (new node or new context, same ring). */
  private audio: RingAudio;
  private readonly onEvent: (event: GeolithEngineEvent) => void;
  private readonly onError: (error: Error) => void;
  private readonly onAudioStalled: () => void;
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
  /**
   * The worker posted `loaded`. Until then it holds no started core (start()
   * before `loaded` is a no-op in the worker), so it has no savedata to write.
   */
  private loadedSeen = false;
  private running = false;
  private paused = false;
  private destroyed = false;
  /** Why state calls must fail at once (worker crash or destroy), else null. */
  private deadReason: string | null = null;
  /** Latch for a `running` context with a frozen ring consumer. */
  private readonly liveness = new AudioLivenessLatch();
  private audioWatchdog: ReturnType<typeof setTimeout> | null = null;
  /**
   * The watchdog must stay quiet after the player accepted silence (continue
   * without sound) or after a failed recovery; only an explicit retry restarts
   * it. Otherwise the game would pause again three seconds later, forever.
   */
  private audioWatchdogSuppressed = false;
  /**
   * The stall overlay is up and the game is paused for it. `resume()` alone
   * must not lift that freeze; only the ladder or continueWithoutAudio() does.
   */
  private audioStalled = false;
  /** One recovery attempt at a time (overlay button, badge retry). */
  private recoveringAudio = false;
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
    audio: RingAudio,
    config: WorkerEngineConfig,
    scriptUrl: string | null = null,
  ) {
    this.worker = worker;
    this.scriptUrl = scriptUrl;
    this.canvas = canvas;
    this.audio = audio;
    this.presentation = config.presentation ?? 'offscreen';
    this.frameRing = this.presentation === 'main' ? createFrameRing() : null;
    this.onEvent = config.onEvent;
    this.onError = config.onError;
    this.onAudioStalled = config.onAudioStalled ?? (() => {});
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
    // Audio is ready and the sink consumes silence from creation, so samples
    // taken during boot arm the latch; they cannot count towards a stall until
    // start() clears `paused`. Seed a baseline synchronously first: the first
    // timer tick is 250 ms away and a real advance in between must be visible.
    this.liveness.sample({
      consumed: Atomics.load(this.audio.ring.control, AUDIO_RING.consumed) >>> 0,
      running: this.audio.context.state === 'running',
      paused: true,
      hidden: document.visibilityState === 'hidden',
      nowMs: performance.now(),
    });
    this.startAudioWatchdog();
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

    this.post(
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
      const seq = Atomics.load(ring.control, FRAME_RING.seq);
      if (seq !== this.frameSeq) {
        const width = Atomics.load(ring.control, FRAME_RING.width);
        const height = Atomics.load(ring.control, FRAME_RING.height);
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
    this.post({ type: 'start' });
  }

  pause(): void {
    if (!this.running || this.paused) return;
    this.paused = true;
    this.post({ type: 'pause' });
    this.suspendAudioContext();
  }

  private suspendAudioContext(): void {
    // destroy() may close the context before suspend() settles; a rejection
    // there is expected and must not surface as an unhandled rejection.
    void this.audio.context.suspend().catch(() => {});
  }

  resume(): void {
    // Resuming frames alone is not enough when the consumer is dead: the
    // picture would return on the wall-clock fallback while the sound stayed
    // off, and nothing would offer recovery. The stall path goes through
    // resumeAudioPipeline(); continueWithoutAudio() clears the stall for
    // players who accept silence.
    if (this.audioStalled) return;
    this.resumeFrames();
  }

  private resumeFrames(): void {
    if (!this.running || !this.paused) return;
    this.paused = false;
    this.post({ type: 'resume' });
    // Mirror resumeAudio(): the worker only sees state changes through
    // `syncAudioState`, so nudge it in case the event is missed.
    void this.audio.context
      .resume()
      .then(() => this.syncAudioState())
      .catch(() => {});
  }

  /** True while the audio watchdog has latched a dead ring consumer. */
  isAudioStalled(): boolean {
    return this.audioStalled;
  }

  /**
   * The player accepts silence: stop watching and let the game run. The badge
   * retries later through resumeAudioPipeline().
   */
  continueWithoutAudio(): void {
    this.stopAudioWatchdog();
    this.audioWatchdogSuppressed = true;
    this.audioStalled = false;
    this.liveness.reset();
  }

  /**
   * Recovery ladder for a dead ring consumer. No loops: one pass, then the
   * caller reports the reason and keeps its overlay/badge.
   *
   * 1. resume the existing AudioContext (interruption, missed state);
   * 2. a new worklet node on the same context and ring (processor died);
   * 3. a new AudioContext on the same ring SAB (whole context unusable), refused
   *    when the device changed sample rate.
   *
   * Each rung is judged by ring progress, not by construction succeeding: a
   * node can be created in a context whose processor is dead. The frame loop is
   * **not** resumed for the attempt: the worklet consumes silence on its own,
   * and a failed retry must not advance the game behind an overlay that says it
   * is paused. On success the stall freeze is lifted (only if the game was
   * paused for it); on failure the game stays as it was. A pause the player
   * asks for while the attempt runs (menu, hidden tab) aborts it untouched.
   */
  async resumeAudioPipeline(): Promise<AudioRecoveryResult> {
    if (this.destroyed) {
      return { ok: false, aborted: false, reason: 'the game is closing' };
    }
    if (this.deadReason) {
      return { ok: false, aborted: false, reason: audioReason(this.deadReason) };
    }
    if (!this.running) {
      return { ok: false, aborted: false, reason: 'the game is not running' };
    }
    if (this.recoveringAudio) {
      return {
        ok: false,
        aborted: false,
        reason: 'audio recovery is already running',
      };
    }
    this.recoveringAudio = true;
    const wasPaused = this.paused;
    this.stopAudioWatchdog();
    this.liveness.reset();
    try {
      // Rung 1: resume the context itself. The frame loop stays as it is.
      let reason = 'the audio graph did not deliver frames';
      if (this.recoveryInterrupted(wasPaused)) return this.audioAborted();
      try {
        await resumeWithTimeout(this.audio.context);
        this.syncAudioState();
        if (await this.waitForRingProgress(AUDIO_RECOVERY_PROBE_MS)) {
          return this.audioRecovered(wasPaused);
        }
      } catch (error) {
        reason = audioReason(error);
      }

      // Rung 2: a new sink node on the same context and ring.
      if (this.destroyed) {
        return { ok: false, aborted: false, reason: 'the game is closing' };
      }
      if (this.recoveryInterrupted(wasPaused)) return this.audioAborted();
      try {
        this.audio = replaceRingSink(this.audio);
        if (await this.waitForRingProgress(AUDIO_RECOVERY_PROBE_MS)) {
          return this.audioRecovered(wasPaused);
        }
        reason = 'a new audio worklet did not deliver frames';
      } catch (error) {
        reason = audioReason(error);
      }

      // Rung 3: a new context on the same ring SAB.
      if (this.destroyed) {
        return { ok: false, aborted: false, reason: 'the game is closing' };
      }
      if (this.recoveryInterrupted(wasPaused)) return this.audioAborted();
      try {
        await this.rebuildAudioContext();
        if (this.recoveryInterrupted(wasPaused)) return this.audioAborted();
        await resumeWithTimeout(this.audio.context);
        this.syncAudioState();
        if (await this.waitForRingProgress(AUDIO_RECOVERY_PROBE_MS)) {
          return this.audioRecovered(wasPaused);
        }
        reason = 'a new audio context did not deliver frames';
      } catch (error) {
        reason = audioReason(error);
      }

      // Failed: never re-arm the watchdog on its own (that would pause again
      // three seconds later, forever) and keep the frames frozen only if the
      // player was paused for the overlay. A badge retry runs from a running
      // game: leave it running and let the badge stay the retry entry point.
      this.audioWatchdogSuppressed = true;
      if (wasPaused) {
        this.audioStalled = true;
        // The ladder resumed the context to probe it; the game is still paused
        // (pause() would no-op here because this.paused is already true).
        this.suspendAudioContext();
      }
      return { ok: false, aborted: false, reason };
    } finally {
      this.recoveringAudio = false;
    }
  }

  /**
   * True when the player paused the game after the ladder started. The pause
   * that owns the overlay (`wasPaused`) is not one of these: the ladder has to
   * resume the context to probe it.
   */
  private recoveryInterrupted(wasPaused: boolean): boolean {
    // A hidden tab counts even for the overlay: the attempt must never leave a
    // running game (or a resumed context) behind an invisible tab.
    if (document.visibilityState === 'hidden') return true;
    return !wasPaused && this.paused;
  }

  /**
   * Honour a pause that started mid-retry: stop touching the graph and leave
   * the current context suspended, so a retry can never resume a game the
   * player paused. The view reports nothing; the state is unchanged.
   */
  private audioAborted(): AudioRecoveryResult {
    // Nothing may stay live in a hidden tab or behind a new pause. pause() is a
    // no-op when the overlay already froze the game; the suspend covers a
    // context the ladder resumed before the abort.
    this.pause();
    this.suspendAudioContext();
    // A later permanent stall must still be detectable. A watchdog suppressed
    // by continue-without-sound or an earlier failure stays suppressed.
    this.startAudioWatchdog();
    return { ok: false, aborted: true, reason: null };
  }

  private audioRecovered(wasPaused: boolean): AudioRecoveryResult {
    // A pause or a hidden tab that landed during the final probe wins: never
    // resume frames into a hidden tab or behind a pause the player asked for.
    if (this.recoveryInterrupted(wasPaused)) return this.audioAborted();
    this.audioStalled = false;
    this.audioWatchdogSuppressed = false;
    this.liveness.reset();
    this.startAudioWatchdog();
    // Only now lift the stall freeze: the game was kept frozen for the whole
    // attempt so a failure could not advance it behind the overlay.
    if (wasPaused) this.resumeFrames();
    this.syncAudioState();
    return { ok: true, aborted: false, reason: null };
  }

  /**
   * Watch the ring's consumed counter until it moves or the budget runs out.
   * A live worklet advances it every render quantum; a dead one never does.
   */
  private async waitForRingProgress(ms: number): Promise<boolean> {
    const control = this.audio.ring.control;
    const start = Atomics.load(control, AUDIO_RING.consumed) >>> 0;
    const deadline = performance.now() + ms;
    while (performance.now() < deadline) {
      await delay(AUDIO_RECOVERY_POLL_MS);
      if (this.destroyed) return false;
      if ((Atomics.load(control, AUDIO_RING.consumed) >>> 0) !== start) return true;
    }
    return false;
  }

  /**
   * Rung 3: build a new context on the existing ring. The swap is the last
   * step; on any failure the previous graph is reconnected and stays current.
   * The caller decides whether to resume the new context (a player pause must
   * leave it suspended).
   */
  private async rebuildAudioContext(): Promise<void> {
    const previous = this.audio;
    previous.context.removeEventListener('statechange', this.syncAudioState);
    previous.node.disconnect();
    let next: RingAudio | null = null;
    try {
      next = await reopenRingAudio(previous.ring);
      if (this.destroyed) {
        // destroy() ran while the module loaded: never leak a live context.
        throw new Error('neoweb: the game is closing');
      }
    } catch (error) {
      if (next) {
        next.node.disconnect();
        void next.context.close().catch(() => {});
      }
      try {
        previous.node.connect(previous.context.destination);
      } catch {
        // The old graph is gone too; the caller reports the failure.
      }
      previous.context.addEventListener('statechange', this.syncAudioState);
      throw error;
    }
    next.context.addEventListener('statechange', this.syncAudioState);
    this.audio = next;
    this.syncAudioState();
    void previous.context.close().catch(() => {});
  }

  private startAudioWatchdog(): void {
    if (
      this.destroyed ||
      this.audioWatchdogSuppressed ||
      this.audioWatchdog !== null
    ) {
      return;
    }
    this.audioWatchdog = setTimeout(this.sampleAudioLiveness, AUDIO_LIVENESS_SAMPLE_MS);
  }

  private stopAudioWatchdog(): void {
    if (this.audioWatchdog === null) return;
    clearTimeout(this.audioWatchdog);
    this.audioWatchdog = null;
  }

  /**
   * One watchdog sample. Self-rescheduling instead of `setInterval`, so the
   * latch always sees samples at least one interval apart.
   */
  private sampleAudioLiveness = (): void => {
    this.audioWatchdog = null;
    if (
      this.destroyed ||
      this.deadReason !== null ||
      this.audioWatchdogSuppressed ||
      this.audioStalled
    ) {
      return;
    }
    const result = this.liveness.sample({
      consumed: Atomics.load(this.audio.ring.control, AUDIO_RING.consumed) >>> 0,
      running: this.audio.context.state === 'running',
      // The menu, a hidden tab and a user pause all suspend the context; the
      // latch must be inert there rather than count towards a stall.
      paused: this.paused || !this.running,
      hidden: document.visibilityState === 'hidden',
      nowMs: performance.now(),
    });
    if (result.tripped) {
      this.audioStalled = true;
      this.onAudioStalled();
      return;
    }
    this.audioWatchdog = setTimeout(this.sampleAudioLiveness, AUDIO_LIVENESS_SAMPLE_MS);
  };

  reset(): void {
    this.post({ type: 'reset' });
  }

  setPadMask(port: 0 | 1 | 2 | 3, mask: number): void {
    this.post({ type: 'pad', port, mask });
  }

  setSystemMask(mask: number): void {
    this.post({ type: 'sys', mask });
  }

  setGamepadState(masks: number[], sys: number): void {
    this.post({ type: 'gamepad', masks, sys });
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
      this.post({ type: 'state-save', id });
    });
  }

  /**
   * Send a state to the worker. When `data` spans its whole ArrayBuffer, that
   * buffer is transferred, not copied (a CD state is about 7.8 MB), and
   * `data` is detached afterwards; the caller passes bytes it just read from
   * IndexedDB and does not use them again (a retry reads the record anew). A
   * view into a larger or shared buffer is copied first, so it never detaches
   * memory the caller still owns. A refused request (game not running, or a
   * failed post) leaves `data` untouched.
   */
  loadState(data: Uint8Array): Promise<void> {
    const unavailable = this.stateUnavailable('load');
    if (unavailable) return Promise.reject(unavailable);
    const id = ++this.stateId;
    const buffer = data.buffer;
    const payload =
      buffer instanceof ArrayBuffer &&
      data.byteOffset === 0 &&
      data.byteLength === buffer.byteLength
        ? data
        : data.slice();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.stateWaiters.delete(id)) {
          reject(new Error('neoweb: load state request timed out'));
        }
      }, STATE_REQUEST_TIMEOUT_MS);
      this.stateWaiters.set(id, { resolve: () => resolve(), reject, timer });
      try {
        this.post(
          { type: 'state-load', id, data: payload },
          [payload.buffer as ArrayBuffer],
        );
      } catch (error) {
        // A detached or untransferable buffer throws here, before anything
        // reached the worker: settle now instead of waiting for the timeout.
        clearTimeout(timer);
        this.stateWaiters.delete(id);
        reject(error);
      }
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.deadReason = 'neoweb: the emulator worker stopped';
    this.stopAudioWatchdog();
    this.failStateWaiters(this.deadReason);
    if (this.frameRaf) {
      cancelAnimationFrame(this.frameRaf);
      this.frameRaf = 0;
    }
    this.post({ type: 'destroy' });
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
    previousWorkerExit = this.terminateAfterFlush();
  }

  /**
   * Terminate the worker once it reports `exited`, which it sends only after
   * its final savedata write settled; a crash or the timeout ends it too.
   * A worker that never reported `loaded` (boot still running, or boot
   * failed with `error`) never started a core, so there is nothing to write
   * and it ends at once. A fatal error after `loaded` (start failure, crash)
   * still waits: the core may hold unsaved changes.
   */
  private terminateAfterFlush(): Promise<void> {
    const worker = this.worker;
    if (!this.loadedSeen) {
      worker.terminate();
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (timer !== null) clearTimeout(timer);
        worker.removeEventListener('message', onExitMessage);
        worker.removeEventListener('error', finish);
        worker.terminate();
        resolve();
      };
      const onExitMessage = (event: MessageEvent<WorkerReply>): void => {
        if (event.data?.type === 'exited') finish();
      };
      worker.addEventListener('message', onExitMessage);
      worker.addEventListener('error', finish);
      timer = setTimeout(finish, EXIT_FLUSH_TIMEOUT_MS);
    });
  }

  /**
   * Ask the worker to write changed savedata now (tab hidden or unloading).
   * Fire and forget: nothing can wait for it while the page goes away.
   */
  flushSavedata(): void {
    if (this.destroyed) return;
    this.post({ type: 'flush-savedata' });
  }

  /**
   * Async pacer/audio telemetry from the worker, enriched with the main-side
   * ring occupancy and AudioContext state.
   */
  async getLatencyStats(): Promise<Record<string, unknown> | null> {
    const id = ++this.statsId;
    const stats = await new Promise<Record<string, unknown> | null>((resolve) => {
      this.statsWaiters.set(id, resolve);
      this.post({ type: 'stats-request', id });
      setTimeout(() => {
        if (this.statsWaiters.delete(id)) resolve(null);
      }, 1000);
    });
    const read = Atomics.load(this.audio.ring.control, AUDIO_RING.read) >>> 0;
    const write = Atomics.load(this.audio.ring.control, AUDIO_RING.write) >>> 0;
    const queued = (write - read) >>> 0;
    return {
      ...(stats ?? {}),
      presentation: this.presentation,
      presentedFrames: this.presentedFrames,
      audioState: this.audio.context.state,
      audioStalled: this.audioStalled,
      paused: this.paused,
      mainSampleRate: this.audio.context.sampleRate,
      ringWrite: write,
      ringRead: read,
      ringConsumed: Atomics.load(this.audio.ring.control, AUDIO_RING.consumed) >>> 0,
      ringQueuedFrames: queued,
      ringQueuedMs: (queued / this.audio.context.sampleRate) * 1000,
      ringUnderruns: Atomics.load(this.audio.ring.control, AUDIO_RING.underruns),
    };
  }

  // ------------------------------------------------------------- internals

  /** The only way to talk to the worker: the protocol type checks each message. */
  private post(message: WorkerRequest, transfer: Transferable[] = []): void {
    this.worker.postMessage(message, transfer);
  }

  private onMessage = (event: MessageEvent<WorkerReply>): void => {
    const message = event.data;
    switch (message.type) {
      case 'engine-event':
        this.onEvent(message.event);
        return;
      case 'loaded':
        this.loadedSeen = true;
        this.resolveLoaded();
        return;
      case 'ready':
        return;
      case 'error':
        if (this.loadedSeen) {
          // A started core failed (start error or a core trap): it never runs
          // again, so state calls fail at once and the watchdog stops.
          this.deadReason ??= message.message;
          this.stopAudioWatchdog();
          this.failStateWaiters(this.deadReason);
        }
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
        // The worker destroyed the core, so its state calls must fail too and
        // the watchdog has nothing left to watch.
        this.deadReason ??= 'neoweb: the emulator worker stopped';
        this.stopAudioWatchdog();
        return;
      default:
        return;
    }
  };

  private onWorkerError = (event: ErrorEvent): void => {
    const error = new Error(event.message || 'emulator worker crashed');
    // The worker is gone for good: fail state calls immediately instead of
    // letting them sit until the timeout, and stop the audio watchdog so it
    // cannot raise the audio overlay over the error one.
    this.deadReason = 'neoweb: the emulator worker crashed';
    this.stopAudioWatchdog();
    this.failStateWaiters(this.deadReason);
    // A script that never ran gives a bare error event. If the file is gone
    // (an old tab after a deploy), say so instead of "crashed".
    if (!this.loadedSeen && !event.message && this.scriptUrl) {
      void workerScriptMissing(this.scriptUrl).then((missing) => {
        const reported = missing ? new Error(UPDATED_RELOAD_MESSAGE) : error;
        this.rejectLoaded(reported);
        if (!this.destroyed) this.onError(reported);
      });
      return;
    }
    this.rejectLoaded(error);
    this.onError(error);
  };

  private onWorkerMessageError = (): void => {
    const message = 'emulator worker sent an uncloneable message';
    this.deadReason = `neoweb: the ${message}`;
    this.stopAudioWatchdog();
    this.failStateWaiters(this.deadReason);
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
    this.post({
      type: 'audio-state',
      state: this.audio.context.state,
    });
  };

  private resumeAudio = (): void => {
    // A paused game must stay silent. Resuming on a stray tap in the options
    // menu would replay the ring's pre-pause tail for a split second; only an
    // explicit resume() may restart the clock. A stalled consumer is just as
    // inert: resuming the context cannot revive it, and the overlay owns that
    // decision (resumeAudioPipeline / continueWithoutAudio).
    if (this.paused || this.audioStalled) return;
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
    this.post({ type: 'key', code: event.code, down: true });
  };

  private relayKeyUp = (event: KeyboardEvent): void => {
    this.heldKeys.delete(event.code);
    this.post({ type: 'key', code: event.code, down: false });
  };

  /** A key held across Alt-Tab would otherwise stick in the worker. */
  private releaseKeysOnBlur = (): void => {
    for (const code of this.heldKeys) {
      this.post({ type: 'key', code, down: false });
    }
    this.heldKeys.clear();
  };

}

/**
 * Create the module worker. Returns the script URL too, so a failed boot can
 * tell a missing file (an old tab after a deploy) from a crash.
 *
 * Production builds name the worker by its content hash, so the URL is
 * already unique per release and the browser may cache it; the site's
 * service worker (`coi-sw.js`) adds the isolation headers to every response,
 * a revalidated 304 included. The dev server keeps a unique query per boot:
 * there the URL is stable across edits, and a second `new Worker(sameUrl)`
 * revalidates the cached script, which some servers answer with a 304
 * without CORP/COEP headers that WebKit then rejects. (A Blob bootstrap would
 * work in production but breaks Vite's dev worker module graph under COEP.)
 */
function createEngineWorker(): { worker: Worker; url: string } {
  const url = new URL(engineWorkerUrl, document.baseURI);
  if (import.meta.env.DEV) {
    url.searchParams.set(
      'v',
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    );
  }
  return { worker: new Worker(url, { type: 'module' }), url: url.href };
}

/**
 * A worker that failed before it booted: was its script missing? An open tab
 * still names the previous release's hashed worker file, which a deploy
 * removed. Anything but a clear 404/410 keeps the original error.
 */
async function workerScriptMissing(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    return response.status === 404 || response.status === 410;
  } catch {
    return false;
  }
}

/** Shown when the tab still runs a release whose worker file is gone. */
export const UPDATED_RELOAD_MESSAGE =
  'neoweb was updated since this page was opened. Reload the page to start the game.';

export async function createWorkerEngine(
  config: WorkerEngineConfig,
): Promise<WorkerEngine> {
  const audio = await startRingAudio(config.audioContext);
  // Bounded by EXIT_FLUSH_TIMEOUT_MS; normally already settled.
  await previousWorkerExit;
  const { worker, url } = createEngineWorker();
  const engine = new WorkerEngine(worker, config.canvas, audio, config, url);
  try {
    await engine.init(config);
  } catch (error) {
    engine.destroy();
    throw error;
  }
  return engine;
}
