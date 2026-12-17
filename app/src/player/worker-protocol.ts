/**
 * Message contract between the main-thread proxy (`worker-engine.ts`) and the
 * emulator worker (`engine-worker.ts`). Both sides post and receive only
 * through these unions, so a renamed or reshaped message fails the typecheck
 * on the side that was not updated. Types only: nothing here exists at run time.
 */

import type { GeolithEngineEvent, GeolithOptions } from '../engine-types';

/**
 * Real `AudioContextState` plus WebKit's `interrupted`. The main thread
 * forwards the live state; only `running` produces audio.
 */
export type WorkerAudioState = AudioContextState | 'interrupted';

/** `?renderer=` present-path hint: WebGL2 vs 2D fallback. */
export type WorkerRenderer = 'auto' | 'webgl2' | '2d-desync' | '2d';

/** Boot message: canvas or frame ring, audio ring, assets and options. */
export interface WorkerInitMessage {
  type: 'init';
  /** Transferred canvas; null with `presentation: 'main'`. */
  canvas: OffscreenCanvas | null;
  jsUrl: string;
  wasmUrl: string;
  sampleRate: number;
  /** Audio ring SAB, laid out as `AUDIO_RING` in `ring-layout.ts`. */
  ringSab: SharedArrayBuffer;
  audioState: WorkerAudioState;
  assets: {
    rom: Uint8Array;
    bios: Uint8Array;
    bios2?: Uint8Array | undefined;
  };
  vfs?: { discPath: string; files: Map<string, Blob> } | undefined;
  options: GeolithOptions;
  storageNamespace?: string | undefined;
  /**
   * `offscreen`: draw into a canvas transferred from the main thread.
   * `main`: render into a worker-owned OffscreenCanvas and publish frames
   * through a SharedArrayBuffer ring; the main thread blits them. Used on
   * WebKit, where a transferred OffscreenCanvas does not always composite.
   */
  presentation?: 'offscreen' | 'main' | undefined;
  /** Frame ring SAB (`FRAME_RING` layout); required with `presentation: 'main'`. */
  frameSab?: SharedArrayBuffer | undefined;
  renderer?: WorkerRenderer | undefined;
}

/** Main thread → worker. */
export type WorkerRequest =
  | WorkerInitMessage
  | { type: 'pad'; port: number; mask: number }
  | { type: 'sys'; mask: number }
  | { type: 'key'; code: string; down: boolean }
  | { type: 'gamepad'; masks: number[]; sys: number }
  | { type: 'audio-state'; state: WorkerAudioState }
  | { type: 'start' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'reset' }
  /** Reserved for a future trackball OSD; the worker ignores it today. */
  | { type: 'axis'; dx: number; dy: number }
  | { type: 'stats-request'; id: number }
  | { type: 'state-save'; id: number }
  /** `data.buffer` is transferred. */
  | { type: 'state-load'; id: number; data: Uint8Array }
  | { type: 'flush-savedata' }
  | { type: 'destroy' };

/** Worker → main thread. */
export type WorkerReply =
  | { type: 'engine-event'; event: GeolithEngineEvent }
  | { type: 'loaded' }
  | { type: 'ready' }
  /** Fatal: boot, start or core failure (the text of the Error). */
  | { type: 'error'; message: string }
  /** Sent after `destroy` once the final savedata write settled. */
  | { type: 'exited' }
  /** The SDK asked its AudioContext stand-in to resume. */
  | { type: 'resume-audio' }
  | { type: 'stats'; id: number; stats: Record<string, unknown> | null }
  /** `data.buffer` is transferred. */
  | { type: 'state-saved'; id: number; data: Uint8Array }
  | { type: 'state-loaded'; id: number }
  | { type: 'state-error'; id: number; message: string };
