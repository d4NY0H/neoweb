import type {
  AssetData,
  EngineConfig,
  EngineEvent,
  EngineInstance,
  InputPreset,
  KeyMap,
} from '@wasm-gaming/engine-specs';
import { manifest } from './geolith.manifest.js';
import {
  decideCdAuxBios,
  extractDiscZipToFs,
  newestUniBios,
  normalizeBiosZip,
  prepareUniBiosZip,
  type EmscriptenFS,
  type UniBiosVersion,
} from './geolith.disc.js';
import {
  CD_SKIP_SLICE_MS,
  cdSkipFrameAudible,
  noteCdSkipNormalFrame,
  noteCdSkipPumpFrame,
} from './geolith.cdskip.js';
import { paceAudioClock } from './geolith.pacer.js';
import { hasDirections, neutralizeOpposites } from './geolith.socd.js';
import {
  DEFAULT_GEOLITH_OPTIONS,
  GEOLITH_INPUT_MODE_IDS,
  GEOLITH_LOG_LEVEL_IDS,
  GEOLITH_REGION_IDS,
  GEOLITH_SYSTEM_IDS,
  type GeolithOptions,
  type GeolithRegion,
  type GeolithSystem,
} from './geolith.options.js';

export { manifest };

/**
 * Shape of the Emscripten module produced by scripts/build-geolith.sh
 * (`-sMODULARIZE -sEXPORT_NAME=createGeolithModule`, heap views + ccall
 * exported). All engine entry points are flat C exports from
 * scripts/shim/geo_shim.c — no SDL, no main loop, no ASYNCIFY: the SDK
 * drives one `_geowasm_exec()` per emulated frame.
 */
type GeolithModule = {
  HEAPU8: Uint8Array;
  HEAP16: Int16Array;
  /** Emscripten MEMFS, exported for CD disc staging (see geolith.disc.ts). */
  FS: EmscriptenFS;
  _malloc(size: number): number;
  _free(ptr: number): void;
  _geowasm_set_loglevel(level: number): void;
  _geowasm_setup(system: number, region: number, samplerate: number, unihw: number): void;
  _geowasm_load_bios(ptr: number, size: number): number;
  _geowasm_load_bios_aux(ptr: number, size: number): number;
  _geowasm_load_rom(ptr: number, size: number): number;
  /** Why the shim refused the last ROM: 0 none/core, 1 not a .neo, 2 truncated. */
  _geowasm_load_rom_error(): number;
  _geowasm_neo_flags(): number;
  _geowasm_disc_open_auto(): number;
  _geowasm_disc_open_vfs(cuepath: number): number;
  _geowasm_cd_sector_decoded(): number;
  _geowasm_cd_clear_sector_decoded(): void;
  _geowasm_vfs_install(): void;
  _geowasm_vfs_uninstall(): void;
  _geowasm_reset(hard: number): void;
  _geowasm_exec(): number;
  _geowasm_audio_ptr(): number;
  _geowasm_skip_render(skip: number): void;
  _geowasm_frame_rgba(x: number, y: number, w: number, h: number): number;
  _geowasm_frame_xrgb(x: number, y: number): number;
  _geowasm_frame_pitch(): number;
  _geowasm_input(port: number, mask: number): void;
  _geowasm_input_sys(mask: number): void;
  _geowasm_input_axis(dx: number, dy: number): void;
  _geowasm_set_input_mode(mode: number): void;
  _geowasm_set_dips(freeplay: number, settingmode: number): void;
  _geowasm_set_memcard(inserted: number, wp: number): void;
  _geowasm_set_palette(raw: number): void;
  _geowasm_set_adpcm_wrap(wrap: number): void;
  _geowasm_set_overclock(oc: number): void;
  _geowasm_state_size(): number;
  _geowasm_state_save(): number;
  _geowasm_state_load(ptr: number): number;
  _geowasm_savedata_ptr(type: number): number;
  _geowasm_savedata_size(): number;
  _geowasm_savedata_restore(type: number, ptr: number, size: number): number;
  _geowasm_cartram_present(): number;
};

type GeolithModuleFactory = (
  overrides: Record<string, unknown>,
) => Promise<GeolithModule>;

/**
 * Instance returned by this SDK: the published engine contract plus the
 * additive virtual-input API used by touch/OSD hosts. Kept as a separate
 * exported type so the base `EngineInstance` contract stays untouched.
 */
/** Host-provided disc files for the streaming VFS path. */
export interface GeolithVfsDisc {
  /**
   * Virtual disc path opened by the core, e.g. "/disc/game.cue" or
   * "/disc/game.chd". Keys in `files` use the same root; for a CHD the map can
   * contain just that single file.
   */
  discPath: string;
  /** Normalized virtual path -> File/Blob (worker only, read via FileReaderSync). */
  files: Map<string, Blob>;
}

export type GeolithEngineInstance = EngineInstance & {
  /**
   * Additive virtual joystick mask for `port` (0–3). The mask uses the
   * active-high shim layout: 0 up, 1 down, 2 left, 3 right, 4 A, 5 B,
   * 6 C, 7 D, 8 start, 9 select. ORed with keyboard/gamepad state.
   */
  setPadMask(port: number, mask: number): void;
  /** Additive virtual system-button mask (0 coin1, 1 coin2, 2 service, 3 test). */
  setSystemMask(mask: number): void;
  /**
   * Forward one physical key event (KeyboardEvent.code) through the engine's
   * active keymap. Used by the host when the core runs in a worker and cannot
   * receive `window` events itself. Returns whether the code is mapped.
   */
  setKey(code: string, down: boolean): boolean;
  /** Replace the polled gamepad masks (host-side polling in worker mode). */
  setGamepadState(masks: number[], sys: number): void;
  /** Pacer/audio telemetry for the latency harness and support overlay. */
  getLatencyStats(): {
    prefillFrames: number;
    underruns: number;
    framesProduced: number;
    audioQueueMs: number;
    audioState: string;
    sampleRate: number;
    framerate: number;
    /** Port 1 mask last sent to the core (after the opposite-direction filter). */
    p1Mask: number;
    /** Port 2 mask last sent to the core. */
    p2Mask: number;
    p1KeyMask: number;
    p1PadMask: number;
    p1VirtualMask: number;
    /** Which present path is active (A/B runs). */
    presenter: GeolithPresenterKind;
    /** True when the `desynchronized` context attribute was honoured. */
    desynchronized: boolean;
    /** Effective options that actually reached the SDK (CD option off on cartridges). */
    coreOptions: {
      cdSkipLoading: boolean;
      overclock: boolean;
    };
    /** Region the core runs (`options.region`). */
    region: GeolithRegion;
    /**
     * Universe BIOS version the core runs (`4.0`, `3.3`, `2.3o`, ...), picked
     * as the newest in the archive; null on every other system.
     */
    uniBios: string | null;
    /** CD loading fast-forward state machine telemetry. */
    cdSkip: {
      active: boolean;
      /** Frames of the running fast-forward (0 when none runs). */
      frames: number;
      /**
       * Length in frames of the last fast-forward that ended (finished,
       * aborted or stopped by a core fault); 0 before the first one.
       */
      lastFrames: number;
      aborted: boolean;
    };
    vfs: {
      reads: number;
      bytes: number;
      errors: number;
      opens: number;
      seeks: number;
      fileReads: number;
      ms: number;
      maxMs: number;
      handles: number;
      files: number;
    } | null;
  };
  /**
   * Write the battery-backed regions (NVRAM, cartridge SRAM, memory card, CD
   * backup RAM) that changed since they were last written. The bytes are
   * captured synchronously; the promise settles once every queued write has
   * finished or failed. Never rejects: failures surface as a
   * `savedata-error` event. `destroy()` emits `exit` only after its own final
   * write settled, so a host that must keep the thread alive can wait for it.
   */
  flushSavedata(): Promise<void>;
};

// geo.h framerates: MVS/UNI run at the MVS rate; AES and the CD systems at
// the AES rate (matches geo_mixer_init()).
const FRAMERATE_AES = 59.599484;
const FRAMERATE_MVS = 59.185606;

// geo_neo.h database flags for special-controller games.
const DB_MAHJONG = 0x01;
const DB_IRRMAZE = 0x02;
const DB_VLINER = 0x04;

// geo.h geo_memtype values for battery-backed regions we persist.
const MEMTYPE_NVRAM = 4;
const MEMTYPE_CARTRAM = 5;
const MEMTYPE_MEMCARD = 7;
const MEMTYPE_CDBRAM = 9;

const SAVEDATA_FILES: Array<{ type: number; file: string }> = [
  { type: MEMTYPE_NVRAM, file: 'nvram.bin' },
  { type: MEMTYPE_CARTRAM, file: 'cartram.bin' },
  { type: MEMTYPE_MEMCARD, file: 'memcard.bin' },
  { type: MEMTYPE_CDBRAM, file: 'cdbram.bin' },
];

// The active input device, resolved after ROM load (mirrors the shim's
// shim_params_input decision).
type InputDevice = 'js' | 'mahjong' | 'vliner' | 'irrmaze';

/**
 * Default keyboard bindings (KeyboardEvent.code → control), following the
 * MAME/FBNeo arcade conventions: 1/2 start, 5/6 coin, 9 service, F2 test.
 */
const DEFAULT_KEYMAP: Record<string, string> = {
  'p1.up': 'ArrowUp',
  'p1.down': 'ArrowDown',
  'p1.left': 'ArrowLeft',
  'p1.right': 'ArrowRight',
  'p1.a': 'KeyZ',
  'p1.b': 'KeyX',
  'p1.c': 'KeyC',
  'p1.d': 'KeyV',
  'p1.start': 'Digit1',
  'p1.select': 'Digit3',
  'p2.up': 'KeyI',
  'p2.down': 'KeyK',
  'p2.left': 'KeyJ',
  'p2.right': 'KeyL',
  'p2.a': 'KeyG',
  'p2.b': 'KeyH',
  'p2.c': 'KeyB',
  'p2.d': 'KeyN',
  'p2.start': 'Digit2',
  'p2.select': 'Digit4',
  'sys.coin1': 'Digit5',
  'sys.coin2': 'Digit6',
  'sys.service': 'Digit9',
  'sys.test': 'F2',
};

/** Mahjong panel: tiles A–N on their letter keys, calls on the row above. */
const MAHJONG_KEYMAP: Record<string, string> = {
  'p1.pon': 'KeyO',
  'p1.chi': 'KeyP',
  'p1.kan': 'BracketLeft',
  'p1.reach': 'BracketRight',
  'p1.ron': 'Backslash',
  'p1.start': 'Digit1',
  'p1.select': 'Digit3',
  'sys.coin1': 'Digit5',
  'sys.coin2': 'Digit6',
  'sys.service': 'Digit9',
  'sys.test': 'F2',
};
for (let i = 0; i < 14; i++) {
  const letter = String.fromCharCode(65 + i); // A..N
  MAHJONG_KEYMAP[`p1.mj${letter.toLowerCase()}`] = `Key${letter}`;
}

const VLINER_KEYMAP: Record<string, string> = {
  'p1.up': 'ArrowUp',
  'p1.down': 'ArrowDown',
  'p1.left': 'ArrowLeft',
  'p1.right': 'ArrowRight',
  'p1.big': 'KeyZ',
  'p1.small': 'KeyX',
  'p1.dup': 'KeyC',
  'p1.start': 'Digit1',
  'p1.operator': 'KeyO',
  'p1.clearcredit': 'KeyP',
  'p1.hopperout': 'KeyU',
  'sys.coin1': 'Digit5',
  'sys.coin2': 'Digit6',
  'sys.service': 'Digit9',
  'sys.test': 'F2',
};

/** Trackball movement comes from the mouse; buttons on the keyboard. */
const IRRMAZE_KEYMAP: Record<string, string> = {
  'p1.lefta': 'KeyZ',
  'p1.leftb': 'KeyX',
  'p1.righta': 'KeyC',
  'p1.rightb': 'KeyV',
  'p1.start': 'Digit1',
  'sys.coin1': 'Digit5',
  'sys.coin2': 'Digit6',
  'sys.service': 'Digit9',
  'sys.test': 'F2',
};

/** Extra P3/P4 bindings layered on top of DEFAULT_KEYMAP in 4-player mode. */
const FOURP_EXTRA_KEYMAP: Record<string, string> = {
  'p3.up': 'KeyT',
  'p3.down': 'KeyF',
  'p3.left': 'KeyR',
  'p3.right': 'KeyY',
  'p3.a': 'Digit7',
  'p3.b': 'Digit8',
  'p3.start': 'F3',
  'p4.up': 'Numpad8',
  'p4.down': 'Numpad5',
  'p4.left': 'Numpad4',
  'p4.right': 'Numpad6',
  'p4.a': 'Numpad1',
  'p4.b': 'Numpad2',
  'p4.start': 'F4',
};

// Extra codes always accepted on top of the active map (QoL aliases).
const KEYMAP_ALIASES: Record<string, string> = {
  Enter: 'p1.start',
  ShiftRight: 'p1.select',
};

// Control-name → bit index within a player's active-high mask, per device.
// Port -1 marks system buttons (coin/service/test).
const JS_BITS: Record<string, number> = {
  up: 0, down: 1, left: 2, right: 3,
  a: 4, b: 5, c: 6, d: 7,
  start: 8, select: 9,
};
const MAHJONG_BITS: Record<string, number> = {
  mja: 0, mjb: 1, mjc: 2, mjd: 3, mje: 4, mjf: 5, mjg: 6,
  mjh: 7, mji: 8, mjj: 9, mjk: 10, mjl: 11, mjm: 12, mjn: 13,
  pon: 14, chi: 15, kan: 16, reach: 17, ron: 18,
  select: 19, start: 20,
};
const VLINER_BITS: Record<string, number> = {
  up: 0, down: 1, left: 2, right: 3,
  big: 4, small: 5, dup: 6, start: 7,
  operator: 8, clearcredit: 9, hopperout: 10,
};
const IRRMAZE_BITS: Record<string, number> = {
  lefta: 0, leftb: 1, righta: 2, rightb: 3, start: 4,
};
const SYS_BITS: Record<string, number> = {
  coin1: 0, coin2: 1, service: 2, test: 3,
};

const DEVICE_BITS: Record<InputDevice, Record<string, number>> = {
  js: JS_BITS,
  mahjong: MAHJONG_BITS,
  vliner: VLINER_BITS,
  irrmaze: IRRMAZE_BITS,
};

const DEVICE_KEYMAPS: Record<InputDevice, Record<string, string>> = {
  js: DEFAULT_KEYMAP,
  mahjong: MAHJONG_KEYMAP,
  vliner: VLINER_KEYMAP,
  irrmaze: IRRMAZE_KEYMAP,
};

/** AudioWorklet processor: a simple SPSC float ring fed int16 chunks. */
const WORKLET_SOURCE = `
class GeolithSink extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 32768; // frames
    this.buf = new Float32Array(this.cap * 2);
    this.r = 0;
    this.w = 0;
    this.consumed = 0;
    this.lastPost = 0;
    this.underruns = 0;
    this.hadData = false;
    this.port.onmessage = (e) => {
      if (e.data === 'flush') {
        this.r = 0;
        this.w = 0;
        this.hadData = false;
        return;
      }
      const s = e.data; // Int16Array, interleaved stereo
      const frames = s.length >> 1;
      for (let i = 0; i < frames; i++) {
        if (this.w - this.r >= this.cap) break; // full: drop excess
        const idx = (this.w % this.cap) * 2;
        this.buf[idx] = s[i * 2] / 32768;
        this.buf[idx + 1] = s[i * 2 + 1] / 32768;
        this.w++;
      }
    };
  }
  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    const n = L.length;
    let starved = false;
    for (let i = 0; i < n; i++) {
      if (this.r < this.w) {
        const idx = (this.r % this.cap) * 2;
        L[i] = this.buf[idx];
        R[i] = this.buf[idx + 1];
        this.r++;
        this.hadData = true;
      } else {
        L[i] = 0;
        R[i] = 0;
        if (this.hadData) starved = true;
      }
    }
    if (starved) this.underruns++;
    this.consumed += n;
    if (this.consumed - this.lastPost >= 256) {
      this.port.postMessage({ consumed: this.consumed, underruns: this.underruns });
      this.lastPost = this.consumed;
    }
    return true;
  }
}
registerProcessor('geolith-sink', GeolithSink);
`;

const scriptLoadCache = new Map<string, Promise<void>>();

/**
 * Contexts whose `'geolith-sink'` processor is already registered. A host may
 * hand us a pre-unlocked context; re-registering the processor would throw.
 */
const loadedWorkletContexts = new WeakSet<AudioContext>();

/**
 * A blocked worklet (embedded/restricted browser) never settles `addModule`;
 * fail fast with a clear error instead of hanging on "Loading engine…".
 * The value is duplicated in the app's ring helper: the two packages build
 * independently.
 */
const WORKLET_ADD_MODULE_TIMEOUT_MS = 6000;

const WORKLET_TIMEOUT_MESSAGE =
  'Audio could not start: the browser did not load the audio worklet within 6 s.';

class WorkletModuleTimeoutError extends Error {
  constructor(message: string = WORKLET_TIMEOUT_MESSAGE) {
    super(message);
    this.name = 'WorkletModuleTimeoutError';
  }
}

/**
 * Resolve/reject like `load`, but reject with a timeout error after the fixed
 * 6 s budget. A load that settles after the timeout is swallowed so it cannot
 * become an unhandled rejection.
 */
function raceWorkletModuleLoad(load: Promise<unknown>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      load.catch(() => {});
      reject(new WorkletModuleTimeoutError());
    }, WORKLET_ADD_MODULE_TIMEOUT_MS);
    load.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** True in a dedicated worker (no DOM); the SDK then uses ES module import. */
const isWorkerScope = typeof document === 'undefined';

/** requestAnimationFrame equivalent; workers use a 4 ms timer loop. */
const hostRaf = (callback: (now: number) => void): number => {
  if (typeof requestAnimationFrame === 'function') {
    return requestAnimationFrame(callback);
  }
  return setTimeout(() => callback(performance.now()), 4) as unknown as number;
};

const hostCancelRaf = (handle: number): void => {
  if (typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(handle);
  } else {
    clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
  }
};

/** Main-thread loader: inject the classic Emscripten script tag. */
function loadClassicScriptOnce(src: string): Promise<void> {
  const cached = scriptLoadCache.get(src);
  if (cached) return cached;

  const p = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`geolith: failed to load script: ${src}`));
    document.head.appendChild(script);
  });

  scriptLoadCache.set(src, p);
  return p;
}

/**
 * Load the Emscripten factory in either environment.
 *
 * - main thread: classic `<script>` tag, factory on globalThis;
 * - worker: dynamic `import()` of the generated `geolith.esm.js` wrapper
 *   (module workers only — importScripts is illegal there), factory from the
 *   module namespace.
 */
async function loadEngineFactory(src: string): Promise<GeolithModuleFactory> {
  if (isWorkerScope) {
    const namespace = (await import(/* @vite-ignore */ src)) as {
      createGeolithModule?: GeolithModuleFactory;
    };
    if (typeof namespace.createGeolithModule !== 'function') {
      throw new Error(
        `geolith: worker could not load the Emscripten factory from ${src} (expected an ESM wrapper exporting createGeolithModule)`,
      );
    }
    return namespace.createGeolithModule;
  }

  await loadClassicScriptOnce(src);
  const g = globalThis as { createGeolithModule?: GeolithModuleFactory };
  if (typeof g.createGeolithModule !== 'function') {
    throw new Error(`geolith: ${src} did not expose createGeolithModule`);
  }
  return g.createGeolithModule;
}

/** Normalize a virtual VFS path to a leading-slash, dot-free POSIX path. */
export function normalizeVfsPath(path: string): string {
  const out: string[] = [];
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return `/${out.join('/')}`;
}

type VfsHost = {
  files: Map<string, Blob>;
  handles: Map<number, { blob: Blob; pos: number; size: number }>;
  next: number;
  normalize: (path: string) => string;
  debug: {
    reads: number;
    bytes: number;
    errors: number;
    opens: number;
    seeks: number;
    fileReads: number;
    ms: number;
    maxMs: number;
  };
};

function toUint8(x: AssetData | undefined | unknown): Uint8Array | null {
  if (x == null) return null;
  if (typeof x === 'string') return new TextEncoder().encode(x);
  if (x instanceof Uint8Array) return x;
  if (x instanceof ArrayBuffer) return new Uint8Array(x);
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
  throw new TypeError('geolith: asset must be Uint8Array | ArrayBuffer | string');
}

/**
 * Read the member names out of a zip's central directory. Names are all that
 * is needed to tell one MAME BIOS set from another, so nothing is inflated
 * here — the core's miniz still does the real extraction.
 */
function listZipNames(zip: Uint8Array): Set<string> {
  const names = new Set<string>();
  if (zip.length < 22) return names;
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);

  // The end-of-central-directory record trails a comment of up to 64 KiB.
  let eocd = -1;
  const limit = Math.max(0, zip.length - 22 - 0xffff);
  for (let i = zip.length - 22; i >= limit; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return names;

  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let i = 0; i < count && off + 46 <= zip.length; i++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break; // central file header
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    names.add(decoder.decode(zip.subarray(off + 46, off + 46 + nameLen)));
    off += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/**
 * Infer the cartridge system from the BIOS zip, so dropping in neogeo.zip or
 * aes.zip works without also setting `options.system`.
 *
 * `sfix.sfix` + `sm1.sm1` are the MVS-only ROMs that separate an arcade set
 * from a console one. The Universe BIOS needs them too (geo.c treats
 * SYSTEM_UNI as MVS-class), so `uni` can only win on an MVS set — every
 * aes.zip also ships uni-bios_*.rom, and those alone are not enough to boot.
 * Any Universe BIOS version counts (`newestUniBios`): old sets often carry
 * only a 3.x.
 *
 * Returns null for anything else (CD sets, unrecognised zips); the caller
 * then keeps its configured default.
 */
function detectCartSystem(bios: Uint8Array): GeolithSystem | null {
  const names = listZipNames(bios);
  if (names.has('sfix.sfix') && names.has('sm1.sm1')) {
    return newestUniBios(names) ? 'uni' : 'mvs';
  }
  if (names.has('neo-epo.bin') || names.has('neo-po.bin')) return 'aes';
  return null;
}

function resolveCanvas(config: EngineConfig): HTMLCanvasElement | OffscreenCanvas {
  const c =
    (config as { canvasEl?: HTMLCanvasElement | OffscreenCanvas }).canvasEl ??
    (config as { canvas?: HTMLCanvasElement | OffscreenCanvas }).canvas;
  if (c) return c;

  const attachTo = (config as { attachTo?: HTMLElement }).attachTo;
  if (attachTo) {
    const existing = attachTo.querySelector('canvas');
    if (existing) return existing;
    const created = document.createElement('canvas');
    attachTo.appendChild(created);
    return created;
  }
  throw new Error('geolith: config.canvasEl or config.attachTo is required');
}

function isNotFound(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'NotFoundError';
}

/**
 * The OPFS directory for `namespace`. Returns null only when it does not
 * exist yet (`create: false`); every other failure (no OPFS, private mode,
 * security error) throws, so a caller can tell "no saves yet" from "saves
 * could not be read".
 */
async function opfsDir(
  namespace: string,
  create: boolean,
): Promise<FileSystemDirectoryHandle | null> {
  const storage = navigator.storage as StorageManager | undefined;
  if (typeof storage?.getDirectory !== 'function') {
    throw new Error('this browser has no private file storage (OPFS)');
  }
  try {
    const root = await storage.getDirectory();
    const engineDir = await root.getDirectoryHandle('geolith', { create });
    return await engineDir.getDirectoryHandle(namespace, { create });
  } catch (error) {
    if (!create && isNotFound(error)) return null;
    throw error;
  }
}

/** Old (Safari 15.2–16.3) sync access handles return promises from these. */
type SyncAccessHandleLike = {
  write(buffer: Uint8Array, options?: { at?: number }): number;
  truncate(size: number): void | Promise<void>;
  flush(): void | Promise<void>;
  close(): void | Promise<void>;
};

/**
 * Replace one OPFS file with `bytes`.
 *
 * `createWritable()` writes to a swap file that replaces the original only on
 * `close()`, so an interrupted write keeps the old save. Safari before 26 has
 * no `createWritable()` but offers `createSyncAccessHandle()` in dedicated
 * workers since 15.2 (MDN browser-compat-data); that path writes in place,
 * which is why it writes the full region first and truncates afterwards (the
 * regions have a fixed size, so the truncate is a no-op for a valid file).
 * On a main thread without `createWritable()` there is no way to write OPFS,
 * and the error says so instead of failing silently.
 */
async function writeOpfsFile(
  dir: FileSystemDirectoryHandle,
  name: string,
  bytes: Uint8Array,
): Promise<void> {
  const handle = await dir.getFileHandle(name, { create: true });
  const writableHandle = handle as FileSystemFileHandle & {
    createWritable?: () => Promise<FileSystemWritableFileStream>;
    createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
  };
  if (typeof writableHandle.createWritable === 'function') {
    const writable = await writableHandle.createWritable();
    try {
      await writable.write(bytes as Uint8Array<ArrayBuffer>);
      await writable.close();
    } catch (error) {
      await writable.abort().catch(() => {});
      throw error;
    }
    return;
  }
  if (typeof writableHandle.createSyncAccessHandle === 'function') {
    const access = await writableHandle.createSyncAccessHandle();
    try {
      const written = access.write(bytes, { at: 0 });
      if (written !== bytes.length) {
        throw new Error(`short write (${written} of ${bytes.length} bytes)`);
      }
      await access.truncate(bytes.length);
      await access.flush();
    } finally {
      await access.close();
    }
    return;
  }
  throw new Error('this browser cannot write files here (no createWritable)');
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Copy bytes into the WASM heap; returns the pointer (caller frees). */
function heapAlloc(mod: GeolithModule, bytes: Uint8Array): number {
  const ptr = mod._malloc(bytes.length);
  mod.HEAPU8.set(bytes, ptr);
  return ptr;
}

/**
 * Remove everything that was staged into the engine filesystem. The caller
 * drops the instance afterwards, but being explicit frees the memory right
 * away even if something still holds a reference for a moment.
 */
function clearStagedDisc(mod: GeolithModule): void {
  const fs = mod.FS;
  if (!fs?.readdir || !fs.unlink) return;
  try {
    for (const name of fs.readdir('/disc')) {
      if (name === '.' || name === '..') continue;
      try {
        fs.unlink(`/disc/${name}`);
      } catch {
        // already gone
      }
    }
    fs.rmdir?.('/disc');
  } catch {
    // no disc was staged
  }
}

/**
 * Optional host presentation hook (worker video path).
 *
 * When set, the SDK calls it once per presented frame instead of drawing into
 * its own canvas. The host uses this to move frames to a main-thread canvas
 * when a transferred `OffscreenCanvas` cannot be composited (WebKit), or to a
 * SAB frame ring. The `ImageData` object is reused between frames; copy it
 * synchronously if you keep it.
 */
export type GeolithFrameSink = (frame: ImageData) => void;

/** Video presenter selected at load time (present-path experiments). */
export type GeolithRenderer = 'auto' | 'webgl2' | '2d-desync' | '2d';
export type GeolithPresenterKind = 'webgl2-desync' | 'webgl2' | '2d-desync' | '2d';

interface FramePresenter {
  kind: GeolithPresenterKind;
  /** True when the browser honours the `desynchronized` context attribute. */
  desynchronized: boolean;
  /** Upload the current visible crop from the wasm heap and present it. */
  present(heap: Uint8Array, xrgbPtr: number, rowLengthPx: number): void;
  dispose(): void;
}

const WEBGL_VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = vec2((a_pos.x + 1.0) * 0.5, 1.0 - (a_pos.y + 1.0) * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

/* The LSPC buffer is XRGB8888; on little-endian memory that is B,G,R,X, so a
   plain RGBA upload samples as BGR and the shader swizzles it back. This avoids
   the per-frame CPU conversion into ImageData (see geowasm_frame_rgba). */
const WEBGL_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
uniform sampler2D u_frame;
in vec2 v_uv;
out vec4 out_color;
void main() {
  out_color = vec4(texture(u_frame, v_uv).bgr, 1.0);
}`;

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('geolith: could not create a WebGL shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? 'unknown error';
    gl.deleteShader(shader);
    throw new Error(`geolith: WebGL shader compile failed: ${log}`);
  }
  return shader;
}

/**
 * WebGL2 presenter: uploads the raw XRGB crop into a texture and draws a
 * full-screen quad. `desynchronized` lets Chromium bypass the compositor queue
 *; when the attribute is not honoured this is still a cheaper present path
 * than `putImageData` on some GPUs. Returns null when WebGL2 is unavailable.
 */
function createWebglPresenter(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  crop: { w: number; h: number },
): FramePresenter | null {
  const gl = (canvas as HTMLCanvasElement).getContext('webgl2', {
    desynchronized: true,
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
  }) as WebGL2RenderingContext | null;
  if (!gl || gl.isContextLost()) return null;

  const vertex = compileShader(gl, gl.VERTEX_SHADER, WEBGL_VERTEX_SHADER);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, WEBGL_FRAGMENT_SHADER);
  const program = gl.createProgram();
  if (!program) throw new Error('geolith: could not create a WebGL program');
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? 'unknown error';
    gl.deleteProgram(program);
    throw new Error(`geolith: WebGL program link failed: ${log}`);
  }

  gl.useProgram(program);

  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );
  const position = gl.getAttribLocation(program, 'a_pos');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  const texture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA8,
    crop.w,
    crop.h,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    null,
  );
  gl.uniform1i(gl.getUniformLocation(program, 'u_frame'), 0);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.viewport(0, 0, crop.w, crop.h);

  const desynchronized = gl.getContextAttributes()?.desynchronized === true;

  return {
    kind: desynchronized ? 'webgl2-desync' : 'webgl2',
    desynchronized,
    present(heap: Uint8Array, xrgbPtr: number, rowLengthPx: number): void {
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rowLengthPx);
      const bytes = (crop.h - 1) * rowLengthPx * 4 + crop.w * 4;
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        crop.w,
        crop.h,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        heap.subarray(xrgbPtr, xrgbPtr + bytes),
      );
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    },
    dispose(): void {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}

export async function load(
  config: EngineConfig & {
    vfs?: GeolithVfsDisc;
    presentFrame?: GeolithFrameSink;
    /** Present path hint; the host passes it from `?renderer=` (A/B runs). */
    renderer?: GeolithRenderer;
    /**
     * Context the host created synchronously inside a user gesture (Safari
     * suspends contexts created after an `await`). The engine takes ownership
     * and closes it on `destroy()`. Falls back to a fresh context.
     */
    audioContext?: AudioContext | null;
  },
): Promise<GeolithEngineInstance> {
  const { assets, onEvent } = config;

  const emit = (e: EngineEvent): void => {
    try {
      onEvent?.(e);
    } catch {
      // host callback must not break the engine runtime
    }
  };

  const vfsDisc = config.vfs;
  let romBytes = toUint8(assets?.rom ?? assets?.data);
  if (!romBytes && !vfsDisc) {
    throw new Error(
      'geolith: no ROM provided — pass assets.rom (a .neo cartridge image, or a zip of .cue/.bin for the CD systems)',
    );
  }
  if (!romBytes) romBytes = new Uint8Array(0);
  let biosBytes = toUint8(assets?.bios);
  if (!biosBytes) {
    throw new Error(
      'geolith: no BIOS provided — pass assets.bios (MAME neogeo.zip for MVS/Universe, aes.zip for AES, neocd.zip/neocdz.zip for CD)',
    );
  }

  // An explicit options.system always wins; otherwise the BIOS zip picks the
  // system, since a set that cannot supply the required ROMs would only fail
  // in the core. DEFAULT_GEOLITH_OPTIONS.system is the last resort.
  const requested = config.options as GeolithOptions | undefined;
  const opts: Required<GeolithOptions> = {
    ...DEFAULT_GEOLITH_OPTIONS,
    ...requested,
    system:
      requested?.system ??
      detectCartSystem(biosBytes) ??
      DEFAULT_GEOLITH_OPTIONS.system,
  };

  const isCd = GEOLITH_SYSTEM_IDS[opts.system] >= 3;
  if (vfsDisc && !isCd) {
    throw new Error('geolith: vfs disc files are only supported for CD systems');
  }

  // Arcade-board features (trackball, 4-player NEO-FTC1B) key off the board,
  // not the BIOS: the Universe BIOS also runs on MVS hardware when it is told
  // to detect it. Same test the shim uses to idle the coin 3/4 status bits.
  const isMvsHw =
    opts.system === 'mvs' || (opts.system === 'uni' && opts.unihw === 'mvs');

  let bios2Bytes = toUint8(assets?.bios2);

  // The core loads exactly uni-bios_4_0.rom. Any version is valid: the newest
  // member is handed over under that name in an in-memory copy, and the
  // caller's bytes stay as they are.
  let uniBios: UniBiosVersion | null = null;
  if (opts.system === 'uni') {
    const prepared = prepareUniBiosZip(biosBytes);
    biosBytes = prepared.zip;
    uniBios = prepared.bios;
  }

  // CD BIOS archives are often re-packed from MAME sets, and the member names
  // decide which core ROMs get loaded. Validate them here, so a wrong archive
  // fails with a precise message instead of a silent `load_bios = 0` inside the
  // core.
  if (isCd) {
    biosBytes = await normalizeBiosZip(biosBytes, opts.system, 'main');
    if (opts.system === 'cdf' || opts.system === 'cdt') {
      // Correct MAME neocd.zip sets include 000-lo.lo, which the core's main
      // BIOS loader extracts. A main archive missing it is rejected unless a
      // supplied second BIOS provides it through the aux load path.
      const plan = decideCdAuxBios(opts.system, biosBytes, !!bios2Bytes);
      if (!plan.ok) throw new Error(plan.message);
      if (bios2Bytes) {
        bios2Bytes = await normalizeBiosZip(bios2Bytes, opts.system, 'aux');
      }
    } else if (bios2Bytes) {
      bios2Bytes = await normalizeBiosZip(bios2Bytes, opts.system, 'aux');
    }
  }

  // Visible crop: the LSPC's active picture is 320x240 at y=16 inside a
  // 320x264 buffer; masking `m` pixels per edge yields the standard
  // 304x224 picture at m=8 (mirrors upstream overscan settings).
  const m = Math.max(0, Math.min(16, opts.overscanMask));
  const crop = { x: m, y: 16 + m, w: 320 - 2 * m, h: 240 - 2 * m };

  const canvas = resolveCanvas(config);
  canvas.width = crop.w;
  canvas.height = crop.h;
  if ('style' in canvas) {
    canvas.style.imageRendering = opts.renderFilter === 'pixelated' ? 'pixelated' : 'auto';
  }
  // A frame sink (main-thread blit path) needs ImageData every frame, so it
  // always uses the 2D path. Otherwise try WebGL2 first, then 2D.
  const frameSink = config.presentFrame;
  // Measurement result: the WebGL2/2d-desync tiers did not beat plain 2D on
  // macOS Chrome or the A55, so 'auto' is no longer the default. `auto` keeps
  // the trial order (WebGL2-desync -> 2D-desync -> 2D) for experiments.
  const requestedRenderer = config.renderer ?? '2d';
  const webglPresenter =
    !frameSink &&
    requestedRenderer !== '2d' &&
    requestedRenderer !== '2d-desync'
      ? createWebglPresenter(canvas, crop)
      : null;
  let ctx2d:
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null = null;
  let imageData: ImageData | null = null;
  let presenterKind: GeolithPresenterKind;
  let presenterDesynchronized = false;

  if (webglPresenter) {
    presenterKind = webglPresenter.kind;
    presenterDesynchronized = webglPresenter.desynchronized;
  } else {
    // `auto` falls back to the 2D desynchronized hint before plain 2D; an
    // explicit `renderer=webgl2` failure falls back to plain 2D for honesty
    // in A/B runs.
    const desync2d =
      !frameSink &&
      (requestedRenderer === 'auto' || requestedRenderer === '2d-desync');
    ctx2d = canvas.getContext(
      '2d',
      desync2d ? { desynchronized: true } : undefined,
    ) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx2d) throw new Error('geolith: could not acquire a 2d canvas context');
    imageData = ctx2d.createImageData(crop.w, crop.h);
    const honored = (
      ctx2d as {
        getContextAttributes?: () => { desynchronized?: boolean } | null;
      }
    ).getContextAttributes?.()?.desynchronized === true;
    presenterDesynchronized = desync2d && honored;
    presenterKind = presenterDesynchronized ? '2d-desync' : '2d';
  }

  // ---------------------------------------------------------------- audio
  // Reusing a host context means its worklet module may already be registered;
  // adding the module twice would throw (duplicate processor name).
  const audioCtx =
    config.audioContext && config.audioContext.state !== 'closed'
      ? config.audioContext
      : new AudioContext();
  const sampleRate = Math.round(audioCtx.sampleRate);
  const framerate =
    opts.system === 'mvs' || opts.system === 'uni' ? FRAMERATE_MVS : FRAMERATE_AES;

  if (!loadedWorkletContexts.has(audioCtx)) {
    const workletUrl = URL.createObjectURL(
      new Blob([WORKLET_SOURCE], { type: 'application/javascript' }),
    );
    try {
      await raceWorkletModuleLoad(audioCtx.audioWorklet.addModule(workletUrl));
      loadedWorkletContexts.add(audioCtx);
    } catch (error) {
      if (error instanceof WorkletModuleTimeoutError) {
        // close() can wait on the still-pending module, so never await it here.
        void audioCtx.close().catch(() => {});
      } else {
        await audioCtx.close();
      }
      throw error;
    } finally {
      URL.revokeObjectURL(workletUrl);
    }
  }

  const sink = new AudioWorkletNode(audioCtx, 'geolith-sink', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });
  const gain = audioCtx.createGain();
  gain.gain.value = Math.max(0, Math.min(1, opts.volume));
  sink.connect(gain).connect(audioCtx.destination);

  let enqueuedFrames = 0;
  let consumedFrames = 0;
  let lastUnderruns = 0;
  sink.port.onmessage = (
    e: MessageEvent<number | { consumed: number; underruns: number }>,
  ) => {
    if (typeof e.data === 'number') {
      consumedFrames = e.data;
    } else {
      consumedFrames = e.data.consumed;
      lastUnderruns = e.data.underruns;
    }
  };

  // --------------------------------------------------------------- module
  const jsUrl = config.jsUrl ?? new URL('./geolith.js', import.meta.url).href;
  const wasmUrl = config.wasmUrl ?? new URL('./geolith.wasm', jsUrl).href;

  const createGeolithModule = await loadEngineFactory(jsUrl);
  const mod = await createGeolithModule({
    locateFile(path: string): string {
      if (path.endsWith('.wasm')) return wasmUrl;
      return new URL(path, jsUrl).href;
    },
  });

  // ----------------------------------------------------------------- boot
  // Install the host VFS before any content/setup so the core never caches
  // the stdio table. Only the CD VFS path uses it; cartridge loads are memory.
  let vfsInstalled = false;
  if (vfsDisc) {
    if (
      typeof (globalThis as { FileReaderSync?: unknown }).FileReaderSync !==
      'function'
    ) {
      throw new Error(
        'geolith: loose disc files need the worker path (FileReaderSync) — run the engine in a worker',
      );
    }
    const host: VfsHost = {
      files: vfsDisc.files,
      handles: new Map(),
      next: 1,
      normalize: normalizeVfsPath,
      debug: {
        reads: 0,
        bytes: 0,
        errors: 0,
        opens: 0,
        seeks: 0,
        fileReads: 0,
        ms: 0,
        maxMs: 0,
      },
    };
    (globalThis as { __neowebVfs?: VfsHost }).__neowebVfs = host;
    mod._geowasm_vfs_install();
    vfsInstalled = true;
  }

  // Before setup: geowasm_setup installs the log callback and starts logging.
  mod._geowasm_set_loglevel(GEOLITH_LOG_LEVEL_IDS[opts.logLevel]);
  mod._geowasm_setup(
    GEOLITH_SYSTEM_IDS[opts.system],
    GEOLITH_REGION_IDS[opts.region],
    sampleRate,
    GEOLITH_SYSTEM_IDS[opts.unihw],
  );
  mod._geowasm_set_input_mode(GEOLITH_INPUT_MODE_IDS[opts.inputMode]);
  mod._geowasm_set_dips(opts.freeplay ? 1 : 0, opts.settingMode ? 1 : 0);
  mod._geowasm_set_memcard(opts.memcard ? 1 : 0, opts.memcardWriteProtect ? 1 : 0);
  mod._geowasm_set_palette(opts.rawPalette ? 1 : 0);
  mod._geowasm_set_adpcm_wrap(opts.adpcmWrap ? 1 : 0);
  // Effective options are booleans so the stats report exactly what reached
  // the core.
  const overclock = opts.overclock === true;
  mod._geowasm_set_overclock(overclock ? 1 : 0);

  // Effective CD option: never rely on the app to enforce the system rule;
  // only CD systems can enable loading skips.
  const cdSkipAvailable = isCd && opts.cdSkipLoading === true;

  const biosPtr = heapAlloc(mod, biosBytes);
  const biosOk = mod._geowasm_load_bios(biosPtr, biosBytes.length);
  mod._free(biosPtr);
  if (!biosOk) {
    const expected = isCd
      ? opts.system === 'cdf' || opts.system === 'cdt' ? 'neocd.zip' : 'neocdz.zip'
      : opts.system === 'aes' ? 'aes.zip' : 'neogeo.zip';
    throw new Error(
      `geolith: BIOS load failed — expecting a MAME-format ${expected} (with correct ROM names/CRCs inside)`,
    );
  }

  let neoFlags = 0;
  if (isCd) {
    // CD front/top loaders load 000-lo.lo through the auxiliary path when a
    // second BIOS was supplied; correct neocd.zip sets already include it, so
    // normally the main archive supplies it.
    if (bios2Bytes && (opts.system === 'cdf' || opts.system === 'cdt')) {
      const auxPtr = heapAlloc(mod, bios2Bytes);
      const auxOk = mod._geowasm_load_bios_aux(auxPtr, bios2Bytes.length);
      mod._free(auxPtr);
      if (!auxOk) throw new Error('geolith: auxiliary BIOS (neocdz.zip) load failed');
    }
    if (vfsDisc) {
      // Read the cue/tracks directly from the host's File/Blob objects via
      // FileReaderSync. Nothing is staged into MEMFS and the image never has
      // to fit in the wasm heap.
      const discPath = normalizeVfsPath(vfsDisc.discPath);
      if (!vfsDisc.files.has(discPath)) {
        throw new Error(`geolith: disc file missing from the supplied disc files: ${discPath}`);
      }
      const pathBytes = new TextEncoder().encode(`${discPath}\0`);
      const pathPtr = heapAlloc(mod, pathBytes);
      const opened = mod._geowasm_disc_open_vfs(pathPtr);
      mod._free(pathPtr);
      if (!opened) {
        throw new Error(
          'geolith: disc open via VFS failed — the .cue could not be read (expects MODE1/2352 ' +
            'or MODE2/2352 tracks plus their referenced files)',
        );
      }
    } else {
      // Stage the disc's files into MEMFS from JS and open the cue sheet. The
      // members are streamed in chunks, so a 763 MB image costs one copy in
      // the wasm heap — the old miniz path allocated the whole ZIP a second
      // time and silently skipped members it could not decode (zip64).
      if (!mod.FS) {
        throw new Error(
          'geolith: runtime filesystem missing — rebuild the engine (FORCE_FILESYSTEM/FS export)',
        );
      }
      try {
        await extractDiscZipToFs(mod.FS, romBytes, '/disc');
      } catch (err) {
        throw new Error(`geolith: could not stage the disc image — ${(err as Error).message}`);
      }
      if (!mod._geowasm_disc_open_auto()) {
        throw new Error(
          'geolith: disc open failed — the .cue could not be read (expects MODE1/2352 or ' +
            'MODE2/2352 tracks plus their .bin files)',
        );
      }
    }
  } else {
    // The core aliases ROM regions directly into this buffer; never freed.
    const romPtr = heapAlloc(mod, romBytes);
    if (!mod._geowasm_load_rom(romPtr, romBytes.length)) {
      // The shim checks the header and the region sizes before the core
      // parses the image (the core aliases every region into this buffer).
      const reason = mod._geowasm_load_rom_error();
      if (reason === 2) {
        throw new Error(
          'geolith: the .neo file is truncated — it holds less ROM data than its header lists (incomplete download or copy?)',
        );
      }
      if (reason === 1) {
        throw new Error('geolith: not a .neo file — the NEO header is missing or incomplete');
      }
      throw new Error('geolith: ROM load failed — is this a valid .neo file?');
    }
    neoFlags = mod._geowasm_neo_flags();
    // The Irritating Maze wants its own aux BIOS (irrmaze.zip) on MVS. A
    // failed aux load also unloads the main BIOS in the core
    // (geo_bios_load_aux -> geo_bios_unload), so the game cannot run on.
    if (neoFlags & DB_IRRMAZE && bios2Bytes) {
      const auxPtr = heapAlloc(mod, bios2Bytes);
      const auxOk = mod._geowasm_load_bios_aux(auxPtr, bios2Bytes.length);
      mod._free(auxPtr);
      if (!auxOk) {
        throw new Error(
          'geolith: The Irritating Maze BIOS (irrmaze.zip) could not be loaded — expecting a MAME-format irrmaze.zip with an intact 236-bios.sp1',
        );
      }
    }
  }

  // The caller's ZIP/ROM buffer is no longer needed: cartridge data is aliased
  // inside the wasm heap, disc files were copied into MEMFS. Dropping the JS
  // reference here matters for CD images (a 374 MB zip would otherwise stay
  // reachable through this closure for the whole session).
  romBytes = new Uint8Array(0);

  // ---------------------------------------------------------- persistence
  const persistEnabled = config.persist !== null && typeof navigator !== 'undefined';
  const namespace = config.storageNamespace ?? 'default';

  // The regions this system really uses, as upstream geo_savedata_load/save
  // decide: NVRAM on MVS/Universe BIOS only, cartridge SRAM and memory card on
  // cartridge systems, backup RAM on CD systems. The rest is left alone on
  // disk, so an AES or CD session cannot rewrite an arcade NVRAM file.
  const systemId = GEOLITH_SYSTEM_IDS[opts.system];
  const savedataApplies = (type: number): boolean => {
    switch (type) {
      case MEMTYPE_NVRAM:
        return systemId === 1 || systemId === 2;
      case MEMTYPE_CARTRAM:
        return !isCd && mod._geowasm_cartram_present() !== 0;
      case MEMTYPE_MEMCARD:
        return !isCd;
      case MEMTYPE_CDBRAM:
        return isCd;
      default:
        return false;
    }
  };

  /**
   * The battery-backed regions a save state carries, as geo_state_save_raw
   * writes them: NVRAM and the memory card always, cartridge SRAM when the
   * cartridge has it, CD backup RAM on CD systems. Wider than
   * `savedataApplies`, which only names the regions persisted to OPFS.
   */
  const batteryRegionTypes = (): number[] => {
    const types = [MEMTYPE_NVRAM, MEMTYPE_MEMCARD];
    if (mod._geowasm_cartram_present() !== 0) types.push(MEMTYPE_CARTRAM);
    if (isCd) types.push(MEMTYPE_CDBRAM);
    return types;
  };

  const readSavedataRegion = (type: number): Uint8Array | null => {
    const ptr = mod._geowasm_savedata_ptr(type);
    const size = mod._geowasm_savedata_size();
    if (!ptr || !size) return null;
    return mod.HEAPU8.slice(ptr, ptr + size);
  };

  /**
   * Per region: `blocked` when a file exists that could not be restored (a
   * write would replace it with whatever the core holds, usually zeros);
   * `queued` is what the disk will hold once the queued writes finish, the
   * baseline for "changed"; `written` is what is confirmed on disk.
   */
  type SavedataSlot = {
    type: number;
    file: string;
    blocked: boolean;
    queued: Uint8Array | null;
    written: Uint8Array | null;
  };
  const savedataSlots: SavedataSlot[] = [];
  // Set when the save directory itself could not be read: nothing is written
  // in this session, so no unread save can be replaced.
  let savedataStorageBlocked = false;
  let persistChain: Promise<void> = Promise.resolve();
  let savedataFailing = false;
  let savedataClosed = false;
  /**
   * Set once a core call threw (a WebAssembly trap such as `unreachable` or an
   * out-of-bounds access). The core's state is undefined from then on: no
   * frame runs again, nothing is written to the save files (the last good
   * write stays on disk) and the state calls refuse.
   */
  let coreFault: Error | null = null;

  /**
   * One event per transition into failure (and again after a later success),
   * not one per 15 s timer tick.
   */
  const reportSavedataError = (message: string): void => {
    console.warn(`geolith: ${message}`);
    if (savedataFailing) return;
    savedataFailing = true;
    emit({ type: 'savedata-error', message } as unknown as EngineEvent);
  };

  const errorMessage = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

  const restoreSavedata = async (): Promise<void> => {
    if (!persistEnabled) return;
    let dir: FileSystemDirectoryHandle | null;
    try {
      dir = await opfsDir(namespace, false);
    } catch (error) {
      savedataStorageBlocked = true;
      reportSavedataError(
        `saves are unavailable in this session: ${errorMessage(error)}`,
      );
      return;
    }
    for (const { type, file } of SAVEDATA_FILES) {
      if (!savedataApplies(type)) continue;
      const slot: SavedataSlot = { type, file, blocked: false, queued: null, written: null };
      savedataSlots.push(slot);
      if (!dir) continue;
      let bytes: Uint8Array;
      try {
        const handle = await dir.getFileHandle(file);
        bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
      } catch (error) {
        if (isNotFound(error)) continue; // no save yet
        slot.blocked = true;
        reportSavedataError(
          `${file} could not be read and is left untouched: ${errorMessage(error)}`,
        );
        continue;
      }
      // An empty file holds nothing worth keeping (a write that never got
      // its data); treat it like a missing one.
      if (bytes.length === 0) continue;
      const ptr = heapAlloc(mod, bytes);
      const ok = mod._geowasm_savedata_restore(type, ptr, bytes.length);
      mod._free(ptr);
      if (!ok) {
        slot.blocked = true;
        reportSavedataError(
          `${file} has an unexpected size (${bytes.length} bytes) and is left untouched`,
        );
      }
    }
    // The baseline is what the core now holds: the restored file, or the
    // power-on content for a region without a file. Only a change from it
    // is written, so an unchanged region never rewrites a newer file that
    // another tab or game wrote to the shared namespace meanwhile.
    for (const slot of savedataSlots) {
      if (slot.blocked) continue;
      slot.queued = readSavedataRegion(slot.type);
      slot.written = slot.queued;
    }
  };

  const writeSavedata = async (
    pending: Array<{ slot: SavedataSlot; bytes: Uint8Array }>,
  ): Promise<void> => {
    let dir: FileSystemDirectoryHandle | null;
    try {
      dir = await opfsDir(namespace, true);
      if (!dir) throw new Error('save directory missing');
    } catch (error) {
      for (const { slot } of pending) slot.queued = slot.written;
      reportSavedataError(`saves could not be written: ${errorMessage(error)}`);
      return;
    }
    let failed = false;
    for (const { slot, bytes } of pending) {
      try {
        await writeOpfsFile(dir, slot.file, bytes);
        slot.written = bytes;
      } catch (error) {
        failed = true;
        // Retry on the next flush: make the region count as changed again,
        // unless a newer snapshot is already queued behind this one.
        if (slot.queued === bytes) slot.queued = slot.written;
        reportSavedataError(
          `${slot.file} could not be written: ${errorMessage(error)}`,
        );
      }
    }
    if (!failed) savedataFailing = false;
  };

  /**
   * Snapshot the changed regions now and queue one write for them behind any
   * write still in flight (a sync access handle is exclusive, and two
   * interleaved writes must not land out of order). Returns the queue tail.
   */
  const persistSavedata = (): Promise<void> => {
    if (
      !persistEnabled ||
      savedataStorageBlocked ||
      savedataClosed ||
      coreFault !== null
    ) {
      return persistChain;
    }
    const pending: Array<{ slot: SavedataSlot; bytes: Uint8Array }> = [];
    for (const slot of savedataSlots) {
      if (slot.blocked) continue;
      const bytes = readSavedataRegion(slot.type);
      if (!bytes) continue;
      if (slot.queued && sameBytes(bytes, slot.queued)) continue;
      slot.queued = bytes;
      pending.push({ slot, bytes });
    }
    if (pending.length === 0) return persistChain;
    persistChain = persistChain.then(() => writeSavedata(pending));
    return persistChain;
  };

  await restoreSavedata();

  // Power-on after BIOS+ROM are mapped (the 68K reads its vectors from ROM).
  mod._geowasm_reset(1);

  // ---------------------------------------------------------------- input
  // Resolve the active device the same way the shim does.
  const device: InputDevice = (() => {
    if (isCd) return 'js';
    if (
      opts.inputMode === 'mahjong' ||
      (opts.inputMode === 'auto' && neoFlags & DB_MAHJONG)
    )
      return 'mahjong';
    if (neoFlags & DB_IRRMAZE && isMvsHw) return 'irrmaze';
    if (neoFlags & DB_VLINER) return 'vliner';
    return 'js';
  })();
  const fourPlayer =
    device === 'js' &&
    opts.inputMode === '4p' &&
    isMvsHw &&
    (opts.region === 'jp' || opts.region === 'as');

  const keyMasks = [0, 0, 0, 0];
  const padMasks = [0, 0, 0, 0];
  // External (virtual) input, used by touch/OSD layers. ORed with the
  // keyboard and gamepad masks below so all sources can be held at once.
  const virtMasks = [0, 0, 0, 0];
  let virtSysMask = 0;
  let keySysMask = 0;
  let padSysMask = 0;
  const sentMasks = [-1, -1, -1, -1];
  let sentSysMask = -1;
  let codeToControl = new Map<string, { port: number; bit: number }>();

  const filterOpposites = hasDirections(device);
  const pushInputs = (): void => {
    for (let p = 0; p < 4; p++) {
      const combined = keyMasks[p] | padMasks[p] | virtMasks[p];
      const mask = filterOpposites ? neutralizeOpposites(combined) : combined;
      if (mask !== sentMasks[p]) {
        sentMasks[p] = mask;
        mod._geowasm_input(p, mask);
      }
    }
    const sys = keySysMask | padSysMask | virtSysMask;
    if (sys !== sentSysMask) {
      sentSysMask = sys;
      mod._geowasm_input_sys(sys);
    }
  };

  const buildKeymap = (map: Record<string, string>): void => {
    codeToControl = new Map();
    const bits = DEVICE_BITS[device];
    const bind = (action: string, code: string): void => {
      const dot = action.indexOf('.');
      if (dot < 0 || !code) return;
      const scope = action.slice(0, dot);
      const name = action.slice(dot + 1);
      if (scope === 'sys') {
        const bit = SYS_BITS[name];
        if (bit !== undefined) codeToControl.set(code, { port: -1, bit });
        return;
      }
      const port = { p1: 0, p2: 1, p3: 2, p4: 3 }[scope];
      const bit = bits[name];
      if (port !== undefined && bit !== undefined)
        codeToControl.set(code, { port, bit });
    };
    for (const [action, code] of Object.entries(map)) bind(action, code);
    for (const [code, action] of Object.entries(KEYMAP_ALIASES)) {
      if (!codeToControl.has(code)) bind(action, code);
    }
  };
  const defaultKeymap = (): Record<string, string> =>
    fourPlayer
      ? { ...DEFAULT_KEYMAP, ...FOURP_EXTRA_KEYMAP }
      : DEVICE_KEYMAPS[device];
  buildKeymap(defaultKeymap());

  const applyKey = (code: string, down: boolean): boolean => {
    const ctl = codeToControl.get(code);
    if (!ctl) return false;
    const bit = 1 << ctl.bit;
    if (ctl.port === -1) {
      keySysMask = down ? keySysMask | bit : keySysMask & ~bit;
    } else {
      keyMasks[ctl.port] = down
        ? keyMasks[ctl.port] | bit
        : keyMasks[ctl.port] & ~bit;
    }
    pushInputs();
    return true;
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.repeat) return;
    if (applyKey(e.code, true)) e.preventDefault();
  };
  const onKeyUp = (e: KeyboardEvent): void => {
    if (applyKey(e.code, false)) e.preventDefault();
  };
  globalThis.addEventListener('keydown', onKeyDown);
  globalThis.addEventListener('keyup', onKeyUp);

  // Trackball (The Irritating Maze): mouse movement over the canvas.
  let mouseDx = 0;
  let mouseDy = 0;
  const onMouseMove = (e: MouseEvent): void => {
    mouseDx += e.movementX;
    mouseDy += e.movementY;
  };
  if (device === 'irrmaze' && 'addEventListener' in canvas) {
    (canvas as HTMLCanvasElement).addEventListener('mousemove', onMouseMove);
  }
  const TRACKBALL_SCALE = 256;

  /**
   * Gamepad polling (standard mapping): d-pad/left stick → directions,
   * face buttons → A/B/C/D, start(9) → start, select(8) → coin, LB(4) →
   * select. Only wired for joystick-style devices.
   */
  const pollGamepads = (): void => {
    if (!opts.gamepads || device !== 'js' || !navigator.getGamepads) return;
    const pads = navigator.getGamepads();
    const maxPads = fourPlayer ? 4 : 2;
    let sys = 0;
    let changed = false;
    for (let p = 0; p < maxPads; p++) {
      const pad = pads[p];
      let mask = 0;
      if (pad && pad.connected) {
        const btn = (i: number): boolean => !!pad.buttons[i]?.pressed;
        const ax = (i: number): number => pad.axes[i] ?? 0;
        if (btn(12) || ax(1) < -0.4) mask |= 0x01; // up
        if (btn(13) || ax(1) > 0.4) mask |= 0x02; // down
        if (btn(14) || ax(0) < -0.4) mask |= 0x04; // left
        if (btn(15) || ax(0) > 0.4) mask |= 0x08; // right
        if (btn(0)) mask |= 0x10; // A
        if (btn(1)) mask |= 0x20; // B
        if (btn(2)) mask |= 0x40; // C
        if (btn(3)) mask |= 0x80; // D
        if (btn(9)) mask |= 0x100; // start
        if (btn(4)) mask |= 0x200; // select (LB)
        if (btn(8)) sys |= p % 2 === 0 ? 0x01 : 0x02; // coin (back/select)
      }
      if (mask !== padMasks[p]) {
        padMasks[p] = mask;
        changed = true;
      }
    }
    if (sys !== padSysMask) {
      padSysMask = sys;
      changed = true;
    }
    if (changed) pushInputs();
  };

  // ------------------------------------------------------------ main loop
  // Audio-clock deadline pacer: `AudioContext.currentTime`
  // is the frame deadline, not a buffer-feedback loop. Prefill 2 frames
  // (~34 ms) instead of the old ~90 ms queue and adapt to 3 after the first
  // underrun. Catch-up is capped at 2 frames so a stall cannot inject a
  // multi-frame main-thread burst. The decision lives in geolith.pacer.ts so
  // the stall fallback is unit-tested; it runs on the wall clock after
  // STALL_MS without audio progress and re-anchors (flush + prefill) when the
  // audio clock returns.
  const MAX_CATCHUP = 2;
  const PREFILL_MIN = 2;
  const PREFILL_MAX = 3;
  /**
   * Silence after which a `running` audio clock is treated as stalled. Above
   * the 34-51 ms prefill jitter, below the point where a freeze is invisible.
   */
  const STALL_MS = 100;

  let rafId = 0;
  let running = false;
  let paused = false;
  let wallClockFrames = 0;
  let wallClockStart = 0;
  let fpsCount = 0;
  let fpsWindowStart = 0;
  let persistTimer: ReturnType<typeof setInterval> | null = null;

  // Browsers may refuse to start audio without a user gesture; retry on the
  // next interaction if the context comes up suspended. A paused game is the
  // exception: resuming there would replay the queued pre-pause tail, so only
  // an explicit resume() may start the audio clock again. Safari reports
  // system interruptions as a non-standard `interrupted` state, which also
  // needs a resume attempt.
  const resumeAudio = (): void => {
    if (paused) return;
    const state: string = audioCtx.state;
    if (state === 'suspended' || state === 'interrupted') {
      void audioCtx.resume().catch(() => {});
    }
  };
  globalThis.addEventListener('pointerdown', resumeAudio);
  globalThis.addEventListener('keydown', resumeAudio);

  // Any suspension — our own pause, an OS interruption, a route change —
  // leaves the frames the sink already received. Drop them while the context
  // is not running, so a later resume starts from silence. This covers
  // resumptions the app does not trigger itself, which a pause-time flush
  // alone would miss. (Worker mode has no element state to observe here; the
  // ring is flushed there instead.)
  const flushSinkOnSuspend = (): void => {
    if (audioCtx.state === 'running') return;
    sink.port.postMessage('flush');
    enqueuedFrames = consumedFrames;
  };
  if (typeof audioCtx.addEventListener === 'function') {
    audioCtx.addEventListener('statechange', flushSinkOnSuspend);
  }

  let prefillFrames = PREFILL_MIN;
  let framesProduced = 0;
  let audioClockZero = 0;
  let underrunsSeen = 0;
  let audioWasRunning = false;
  let lastAudioSeconds = 0;
  let lastProgressMs = 0;
  let stalled = false;

  // ---------------------------------------------- CD loading fast-forward
  // Fast-forward CD loading and CD data reads in unthrottled task-sized
  // slices. There is no CD-player-vs-game distinction: any decoded CD data
  // sector starts fast-forward immediately on the next displayed slot (no
  // warm-up, cooldown or budget). Fast-forward keeps running through load
  // bursts; once a frame decodes no data sector it ends at the first frame
  // that produces sound (that frame's audio is played, not discarded), or
  // after 30 consecutive frames with no decoded data sector if the game stays
  // silent.
  // Fast-forward renders every emulated frame into vbuf (`skip_render` stays
  // 0, nothing clears or freezes the framebuffer): the 60 Hz display tick
  // presents the latest loading animation/progress frame at high speed while
  // the pump runs ahead. Fast-forward audio is discarded (except the one
  // audible frame that ends it); each displayed tick emits one frame of
  // silence so the pacer and audio ring keep their real-time cadence.
  // The emulation runs in its own yielding pump so it is sped up by CPU
  // throughput rather than a fixed per-display-tick budget (a 6 ms budget at
  // 60 Hz ran one frame per tick on slow devices: no speedup and a stalled
  // audio clock). Each 6 ms slice yields through a MessageChannel message: a
  // separate task, so input, pause, worker messages, timers and rAF are still
  // serviced between slices, but without the ~4 ms clamp of a nested
  // `setTimeout(0)`, which left the pump idle about 40 % of the time. The
  // 30-frame idle threshold bridges the measured
  // 20-frame silent sector gap during a real CD load (tumblepop); the
  // measured loads are silent, so the sound check does not cut them short.
  //
  // Fast-forward emits no engine events (no badge); state is exposed through
  // `getLatencyStats().cdSkip` for diagnostics. Pausing only suspends the
  // pump, so it does not end the fast-forward. reset/loadState/destroy clear
  // the state and restore `skip_render(0)`.
  const cdSkip = {
    active: false,
    idle: 0,
    frames: 0,
    /** Kept past the end of a run so the stats can still report it. */
    lastFrames: 0,
    aborted: false,
  };

  // Created on the first fast-forward and closed by destroy(). A queued
  // message cannot be withdrawn, so cancelling bumps the token and the stale
  // message is ignored when it arrives.
  let skipPumpChannel: MessageChannel | null = null;
  let skipPumpToken = 0;
  let skipPumpScheduled = false;

  const cancelCdSkipPump = (): void => {
    skipPumpScheduled = false;
    skipPumpToken++;
  };

  const resetCdSkip = (): void => {
    if (!cdSkipAvailable) return;
    const wasActive = cdSkip.active;
    // Clear skip_render unconditionally: the core does not serialize it, but
    // an active in-memory JS fast-forward may have left the flag set.
    mod._geowasm_skip_render(0);
    if (wasActive) cdSkip.lastFrames = cdSkip.frames;
    cdSkip.active = false;
    cdSkip.idle = 0;
    cdSkip.frames = 0;
    cdSkip.aborted = wasActive;
    mod._geowasm_cd_clear_sector_decoded();
  };

  const finishCdSkip = (aborted: boolean): void => {
    if (!cdSkipAvailable) return;
    mod._geowasm_skip_render(0);
    mod._geowasm_cd_clear_sector_decoded();
    cdSkip.lastFrames = cdSkip.frames;
    cdSkip.active = false;
    cdSkip.idle = 0;
    cdSkip.frames = 0;
    cdSkip.aborted = aborted;
  };

  /**
   * A core call threw: stop for good instead of calling into a broken core
   * again. The frame loop, the fast-forward pump and the savedata timer end,
   * and one `error` event reports it (the old loop had already scheduled its
   * next frame and threw again on every tick, with no event at all).
   */
  const failCore = (error: unknown, where: string): void => {
    if (coreFault) return;
    const detail = error instanceof Error ? error.message || error.name : String(error);
    coreFault = new Error(`geolith: the emulator core stopped (${detail})`);
    if (rafId) hostCancelRaf(rafId);
    rafId = 0;
    cancelCdSkipPump();
    if (persistTimer) clearInterval(persistTimer);
    persistTimer = null;
    if (cdSkipAvailable) {
      // Plain flag setters; a failure here must not hide the original one.
      try {
        mod._geowasm_skip_render(0);
        mod._geowasm_cd_clear_sector_decoded();
      } catch {
        // keep the original failure
      }
    }
    if (cdSkip.active) cdSkip.lastFrames = cdSkip.frames;
    cdSkip.aborted = cdSkip.active;
    cdSkip.active = false;
    cdSkip.idle = 0;
    cdSkip.frames = 0;
    console.error(`geolith: core call failed in the ${where}`, error);
    emit({ type: 'error', error: coreFault });
  };

  const assertCoreUsable = (): void => {
    if (coreFault) throw coreFault;
  };

  const runCdSkipPump = (): void => {
    skipPumpScheduled = false;
    if (!cdSkipAvailable || !cdSkip.active || !running || paused) return;
    const deadline = performance.now() + CD_SKIP_SLICE_MS;
    do {
      mod._geowasm_cd_clear_sector_decoded();
      // Render every emulated frame so the display tick shows the latest
      // loading animation/progress frame instead of a frozen or blank vbuf.
      mod._geowasm_skip_render(0);
      const samps = mod._geowasm_exec();
      cdSkip.frames++;
      const decoded = mod._geowasm_cd_sector_decoded() !== 0;
      // A decoded frame never ends fast-forward, so only frames after the
      // load has paused need their samples scanned.
      const ptr = mod._geowasm_audio_ptr() >> 1;
      const audible =
        !decoded && samps > 0 && cdSkipFrameAudible(mod.HEAP16, ptr, samps);
      const step = noteCdSkipPumpFrame(cdSkip.idle, decoded, audible);
      cdSkip.idle = step.idle;
      if (step.keepAudio && audioCtx.state === 'running') {
        // First audible frame after loading: play it, so the start of the
        // title/level music is not lost. It counts as a produced frame, so
        // the pacer runs one frame less and the queue depth stays unchanged.
        const chunk = mod.HEAP16.slice(ptr, ptr + samps);
        sink.port.postMessage(chunk, [chunk.buffer]);
        enqueuedFrames += samps >> 1;
        framesProduced++;
      }
      if (step.finish) {
        finishCdSkip(false);
        return;
      }
    } while (performance.now() < deadline);
    scheduleCdSkipPump();
  };

  const onCdSkipPumpMessage = (event: MessageEvent<number>): void => {
    if (event.data !== skipPumpToken || !skipPumpScheduled) return;
    try {
      runCdSkipPump();
    } catch (error) {
      failCore(error, 'CD fast-forward pump');
    }
  };

  const scheduleCdSkipPump = (): void => {
    if (!cdSkipAvailable || !cdSkip.active || !running || paused || coreFault) return;
    if (skipPumpScheduled) return;
    if (!skipPumpChannel) {
      skipPumpChannel = new MessageChannel();
      skipPumpChannel.port1.onmessage = onCdSkipPumpMessage;
    }
    skipPumpScheduled = true;
    skipPumpChannel.port2.postMessage(skipPumpToken);
  };

  // Returns true when this displayed slot was consumed by fast-forwarding.
  const runCdSkipSlot = (): boolean => {
    if (!cdSkipAvailable) return false;
    if (cdSkip.active) return true;
    const decision = noteCdSkipNormalFrame(
      mod._geowasm_cd_sector_decoded() !== 0,
    );
    if (!decision.start) return false;
    mod._geowasm_skip_render(0);
    cdSkip.active = true;
    cdSkip.idle = 0;
    cdSkip.frames = 0;
    cdSkip.aborted = false;
    scheduleCdSkipPump();
    return true;
  };

  const runFrames = (count: number): void => {
    const silenceSamples = Math.round(sampleRate / framerate) * 2;
    for (let i = 0; i < count; i++) {
      if (runCdSkipSlot()) {
        // Keep the audio clock/ring fed while a multi-tick skip is in
        // progress: one fresh frame of silence per displayed slot.
        if (audioCtx.state === 'running') {
          const silence = new Int16Array(silenceSamples);
          sink.port.postMessage(silence, [silence.buffer]);
          enqueuedFrames += silenceSamples >> 1;
        }
        fpsCount++;
        continue;
      }
      if (cdSkipAvailable) {
        mod._geowasm_cd_clear_sector_decoded();
      }
      mod._geowasm_skip_render(i < count - 1 ? 1 : 0);
      const samps = mod._geowasm_exec();
      if (samps > 0 && audioCtx.state === 'running') {
        const ptr = mod._geowasm_audio_ptr();
        const chunk = mod.HEAP16.slice(ptr >> 1, (ptr >> 1) + samps);
        sink.port.postMessage(chunk, [chunk.buffer]);
        enqueuedFrames += samps >> 1;
      }
      fpsCount++;
    }
  };

  const renderFrame = (): void => {
    if (webglPresenter) {
      webglPresenter.present(
        mod.HEAPU8,
        mod._geowasm_frame_xrgb(crop.x, crop.y),
        mod._geowasm_frame_pitch() >> 2,
      );
      return;
    }
    const ptr = mod._geowasm_frame_rgba(crop.x, crop.y, crop.w, crop.h);
    const target = imageData;
    const context = ctx2d;
    if (!target || !context) throw new Error('geolith: 2D presenter is not initialised');
    target.data.set(mod.HEAPU8.subarray(ptr, ptr + crop.w * crop.h * 4));
    if (frameSink) {
      frameSink(target);
    } else {
      context.putImageData(target, 0, 0);
    }
  };

  /**
   * Underruns come from the worklet (message) on the main thread and from the
   * SAB counter in worker mode. They only tune the prefill; never the clock.
   */
  const readUnderruns = (): number => {
    const shim = audioCtx as AudioContext & { underruns?: number };
    return shim.underruns ?? lastUnderruns;
  };

  /**
   * Start the audio deadline at the current audio clock and prefill the queue.
   * Called on the first running tick after start/resume, whenever the context
   * transitions from suspended to running, and when the audio clock comes back
   * after a stall (`reanchor`). `audioSeconds` is read once per tick by the
   * caller so every decision uses the same clock sample.
   */
  const calibrateAudioClock = (audioSeconds: number, wallMs: number): void => {
    audioClockZero = audioSeconds;
    framesProduced = 0;
    wallClockStart = 0;
    wallClockFrames = 0;
    lastAudioSeconds = audioSeconds;
    lastProgressMs = wallMs;
    stalled = false;
    underrunsSeen = readUnderruns();
    if (audioCtx.state === 'running') {
      sink.port.postMessage('flush');
      runFrames(prefillFrames);
      framesProduced += prefillFrames;
      renderFrame();
    }
  };

  const tick = (now: number): void => {
    if (!running || paused || coreFault) return;
    rafId = hostRaf(tick);
    try {
      runTick(now);
    } catch (error) {
      failCore(error, 'frame loop');
    }
  };

  const runTick = (now: number): void => {
    pollGamepads();
    if (device === 'irrmaze') {
      mod._geowasm_input_axis(mouseDx * TRACKBALL_SCALE, mouseDy * TRACKBALL_SCALE);
      mouseDx = 0;
      mouseDy = 0;
    }

    const audioRunning = audioCtx.state === 'running';
    const audioSeconds = audioCtx.currentTime;
    if (audioRunning && !audioWasRunning) calibrateAudioClock(audioSeconds, now);
    audioWasRunning = audioRunning;

    const decision = paceAudioClock({
      audioSeconds,
      wallMs: now,
      framesProduced,
      framerate,
      prefillFrames,
      lastAudioSeconds,
      lastProgressMs,
      running: audioRunning,
      paused,
      stallMs: STALL_MS,
      maxCatchup: MAX_CATCHUP,
      audioClockZero,
      stalled,
      wallStartMs: wallClockStart,
      wallFrames: wallClockFrames,
    });
    if (decision.reanchor) calibrateAudioClock(audioSeconds, now);
    if (decision.frames > 0) {
      runFrames(decision.frames);
      renderFrame();
    }
    framesProduced = decision.framesProduced;
    audioClockZero = decision.audioClockZero;
    lastAudioSeconds = decision.lastAudioSeconds;
    lastProgressMs = decision.lastProgressMs;
    stalled = decision.stalled;
    wallClockStart = decision.wallStartMs;
    wallClockFrames = decision.wallFrames;

    const underruns = readUnderruns();
    if (underruns > underrunsSeen) {
      underrunsSeen = underruns;
      prefillFrames = Math.min(PREFILL_MAX, prefillFrames + 1);
    }

    if (!fpsWindowStart) fpsWindowStart = now;
    if (now - fpsWindowStart >= 1000) {
      emit({ type: 'frame', fps: (fpsCount * 1000) / (now - fpsWindowStart) });
      fpsWindowStart = now;
      fpsCount = 0;
    }
  };

  const startLoop = (): void => {
    if (rafId) hostCancelRaf(rafId);
    wallClockStart = 0;
    audioWasRunning = false;
    rafId = hostRaf(tick);
  };

  const setInput = (map: InputPreset | KeyMap): void => {
    if (typeof map === 'string') {
      buildKeymap(defaultKeymap());
    } else {
      buildKeymap({ ...defaultKeymap(), ...map });
    }
  };

  const instance: GeolithEngineInstance = {
    start() {
      if (running || coreFault) return;
      running = true;
      paused = false;
      resumeAudio();
      startLoop();
      if (persistEnabled) {
        persistTimer = setInterval(() => void persistSavedata(), 15000);
      }
      emit({ type: 'ready' });
    },
    pause() {
      if (!running || paused) return;
      paused = true;
      hostCancelRaf(rafId);
      rafId = 0;
      // The statechange listener drops the queued pre-pause frames.
      void audioCtx.suspend().catch(() => {});
      void persistSavedata();
    },
    resume() {
      if (!running || !paused) return;
      paused = false;
      // A stopped core stays still: no audio, no frame loop.
      if (coreFault) return;
      // A system interruption may still be active; ignore the rejection and
      // let the next user-gesture retry or another resume finish the job.
      void audioCtx.resume().catch(() => {});
      startLoop();
      if (cdSkipAvailable && cdSkip.active) scheduleCdSkipPump();
    },
    reset() {
      if (coreFault) return;
      resetCdSkip();
      mod._geowasm_reset(1);
    },
    setInput,
    setPadMask(port: number, mask: number): void {
      if (port < 0 || port > 3) return;
      virtMasks[port] = mask >>> 0;
      pushInputs();
    },
    setSystemMask(mask: number): void {
      virtSysMask = mask >>> 0;
      pushInputs();
    },
    setKey(code: string, down: boolean): boolean {
      return applyKey(code, down);
    },
    setGamepadState(masks: number[], sys: number): void {
      for (let p = 0; p < 4; p++) padMasks[p] = (masks[p] ?? 0) >>> 0;
      padSysMask = sys >>> 0;
      pushInputs();
    },
    getLatencyStats() {
      return {
        prefillFrames,
        underruns: readUnderruns(),
        framesProduced,
        audioQueueMs:
          (audioCtx as AudioContext & { queueMs?: number }).queueMs ??
          ((enqueuedFrames - consumedFrames) / sampleRate) * 1000,
        audioState: audioCtx.state,
        sampleRate,
        framerate,
        // What the core received last, after the opposite-direction filter.
        p1Mask: Math.max(sentMasks[0], 0),
        p2Mask: Math.max(sentMasks[1], 0),
        p1KeyMask: keyMasks[0],
        p1PadMask: padMasks[0],
        p1VirtualMask: virtMasks[0],
        presenter: presenterKind,
        desynchronized: presenterDesynchronized,
        coreOptions: {
          cdSkipLoading: cdSkipAvailable,
          overclock,
        },
        region: opts.region,
        uniBios: uniBios?.label ?? null,
        cdSkip: {
          active: cdSkip.active,
          frames: cdSkip.frames,
          lastFrames: cdSkip.lastFrames,
          aborted: cdSkip.aborted,
        },
        vfs: (() => {
          const host = (globalThis as { __neowebVfs?: VfsHost }).__neowebVfs;
          return host
            ? {
                ...host.debug,
                handles: host.handles.size,
                files: host.files.size,
              }
            : null;
        })(),
      };
    },
    async saveState(): Promise<Uint8Array> {
      assertCoreUsable();
      const size = mod._geowasm_state_size();
      const ptr = mod._geowasm_state_save();
      if (!ptr || !size) throw new Error('geolith: failed to save state');
      return mod.HEAPU8.slice(ptr, ptr + size);
    },
    async loadState(data: Uint8Array): Promise<void> {
      assertCoreUsable();
      const size = mod._geowasm_state_size();
      if (data.length !== size) {
        throw new Error(
          `geolith: state size mismatch (got ${data.length}, expected ${size})`,
        );
      }
      // A quick save also holds the battery-backed regions, but loading one
      // must not roll back in-game saves made since (high scores, memory card,
      // CD backup RAM): keep what the core holds now. The core serialises
      // these regions as plain byte blocks and derives nothing from them on
      // load (geo_state_load_raw, geo_cd_state_load), so writing the current
      // bytes back over the loaded ones is safe for the core; the state
      // format stays unchanged.
      const kept = batteryRegionTypes().map((type) => ({
        type,
        bytes: readSavedataRegion(type),
      }));
      const ptr = heapAlloc(mod, data);
      let ok = 0;
      try {
        ok = mod._geowasm_state_load(ptr);
      } catch (error) {
        failCore(error, 'state load');
        throw coreFault ?? error;
      } finally {
        try {
          mod._free(ptr);
        } catch {
          // A trapped core can throw again here; keep the "core stopped" error.
        }
      }
      if (!ok) throw new Error('geolith: failed to load state');
      for (const { type, bytes } of kept) {
        if (!bytes) continue;
        const keptPtr = heapAlloc(mod, bytes);
        const restored = mod._geowasm_savedata_restore(type, keptPtr, bytes.length);
        mod._free(keptPtr);
        if (!restored) {
          throw new Error(`geolith: could not keep battery RAM region ${type} across the state load`);
        }
      }
      // A saved state carries the core's serialized sector_decoded flag, and
      // an active in-memory JS fast-forward may still be running; resetting
      // clears the JS state and decoded flag (and restores skip_render(0)) so
      // the restored game cannot snap into a stale trigger.
      resetCdSkip();
    },
    async purgeStorage(): Promise<{ data: boolean; settings: boolean }> {
      let data = false;
      try {
        const root = await navigator.storage.getDirectory();
        const engineDir = await root.getDirectoryHandle('geolith');
        await engineDir.removeEntry(namespace, { recursive: true });
        data = true;
      } catch {
        // nothing persisted for this namespace
      }
      return { data, settings: false };
    },
    destroy() {
      running = false;
      paused = false;
      resetCdSkip();
      cancelCdSkipPump();
      if (skipPumpChannel) {
        // Closing drops a queued message; an open port would also keep a
        // Node host alive.
        skipPumpChannel.port1.close();
        skipPumpChannel.port2.close();
        skipPumpChannel = null;
      }
      if (rafId) hostCancelRaf(rafId);
      rafId = 0;
      if (persistTimer) clearInterval(persistTimer);
      persistTimer = null;
      // Capture the final savedata before anything is torn down, then stop
      // taking snapshots; `exit` waits for the queued writes below.
      const savedataFlushed = persistSavedata();
      savedataClosed = true;
      globalThis.removeEventListener('keydown', onKeyDown);
      globalThis.removeEventListener('keyup', onKeyUp);
      globalThis.removeEventListener('pointerdown', resumeAudio);
      globalThis.removeEventListener('keydown', resumeAudio);
      if (typeof audioCtx.removeEventListener === 'function') {
        audioCtx.removeEventListener('statechange', flushSinkOnSuspend);
      }
      if ('removeEventListener' in canvas) {
        (canvas as HTMLCanvasElement).removeEventListener('mousemove', onMouseMove);
      }
      sink.disconnect();
      gain.disconnect();
      void audioCtx.close();
      if (vfsInstalled) {
        mod._geowasm_vfs_uninstall();
        vfsInstalled = false;
        delete (globalThis as { __neowebVfs?: VfsHost }).__neowebVfs;
      }
      // Drop the staged disc image from MEMFS (~760 MB for a full CD) and let
      // the wasm module itself become collectable.
      clearStagedDisc(mod);
      // `exit` means the savedata is on disk (or its failure was reported):
      // a worker host terminates its thread on it.
      void savedataFlushed.then(() => emit({ type: 'exit' }));
    },
    flushSavedata(): Promise<void> {
      return persistSavedata();
    },
  };

  return instance;
}

export default { manifest, load };
