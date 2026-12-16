/**
 * Local structural typings for the prebuilt Geolith SDK.
 *
 * The app loads `public/engine/geolith.sdk.js` with a dynamic `import()` at
 * runtime, so there is no compile-time module to import types from. These
 * interfaces mirror the public surface of `engine/src/geolith.sdk.ts` and
 * `engine/src/geolith.options.ts` (engine package v0.1.3). They are a
 * deliberately small *subset* — only what this app shell calls. Keep them in
 * sync if the engine contract changes.
 */

/** Hardware variants, mirroring `GeolithSystem` in the engine options. */
export type GeolithSystem = 'aes' | 'mvs' | 'uni' | 'cdf' | 'cdt' | 'cdz' | 'cdu';

/** Hardware region, mirroring `GeolithRegion` in the engine options. */
export type GeolithRegion = 'us' | 'jp' | 'as' | 'eu';

/** The order used by the landing page's system selector. */
export const GEOLITH_SYSTEMS: readonly GeolithSystem[] = [
  'uni',
  'mvs',
  'aes',
  'cdf',
  'cdt',
  'cdz',
  'cdu',
];

/** CD systems are experimental in the current core. */
export const CD_SYSTEMS: readonly GeolithSystem[] = ['cdf', 'cdt', 'cdz', 'cdu'];

export function isCdSystem(system: GeolithSystem): boolean {
  return CD_SYSTEMS.includes(system);
}

/** Only MVS-family hardware has coin slots; AES and the CD systems do not. */
export function hasCoinSlot(system: GeolithSystem): boolean {
  return system === 'mvs' || system === 'uni';
}

/** Short labels for the system selector. CD variants are flagged experimental. */
export const SYSTEM_LABELS: Readonly<Record<GeolithSystem, string>> = {
  uni: 'Universe BIOS (recommended)',
  mvs: 'MVS — arcade',
  aes: 'AES — home console',
  cdf: 'CD — front loader (experimental)',
  cdt: 'CD — top loader (experimental)',
  cdz: 'CDZ (experimental)',
  cdu: 'CD Universe BIOS (experimental)',
};

/** Which MAME BIOS archive and members the selected system expects. */
export const SYSTEM_BIOS_HINTS: Readonly<Record<GeolithSystem, string>> = {
  uni: 'neogeo.zip with uni-bios_4_0.rom, 000-lo.lo, sfix.sfix and sm1.sm1 (Universe BIOS 4.0 only; other versions are not supported)',
  mvs: 'neogeo.zip with sp-u2.sp1, 000-lo.lo, sfix.sfix and sm1.sm1 (US region)',
  aes: 'aes.zip with neo-epo.bin and 000-lo.lo (US region)',
  cdf: 'neocd.zip with front-sp1.bin and 000-lo.lo',
  cdt: 'neocd.zip with top-sp1.bin and 000-lo.lo',
  cdz: 'neocdz.zip with neocd.bin and 000-lo.lo',
  cdu: 'neocdz.zip with uni-bioscd33.rom and 000-lo.lo',
};

export interface GeolithOptions {
  system?: GeolithSystem;
  region?: GeolithRegion;
  /** The app polls gamepads itself (menu combo + worker mode). */
  gamepads?: boolean;
  /** CD only, experimental: fast-forward CD loading screens with visible progress (may also fast-forward CD data reads during play). */
  cdSkipLoading?: boolean;
  /** Hack: disable the 68K clock divider (all systems). */
  overclock?: boolean;
  /** Engine log verbosity (dev debugging). */
  logLevel?: 'debug' | 'info' | 'warn' | 'error' | 'off';
}

/** Asset bytes accepted by the SDK — read locally from `<input type="file">`. */
export interface GeolithAssets {
  rom: Uint8Array;
  bios: Uint8Array;
  bios2?: Uint8Array;
}

/**
 * Events emitted through `onEvent`. The SDK emits `ready`, `frame` (with
 * `fps`, once per second), `progress` during disc staging, `savedata-error`
 * and `exit` (after the final savedata write settled); future
 * engine-spec events are kept forward-compatible by treating `type` as a
 * string and logging unknown ones.
 */
export interface GeolithEngineEvent {
  type: string;
  fps?: number;
  /** `progress` events while a CD disc image is staged into engine memory. */
  phase?: string;
  done?: number;
  total?: number;
  /** Compression of the current archive ('store' | 'deflate' | 'mixed'). */
  mode?: string;
  /** `savedata-error`: why NVRAM/SRAM/memory card data was not read or written. */
  message?: string;
}

export interface GeolithVfsDisc {
  discPath: string;
  files: Map<string, Blob>;
}

export interface GeolithEngineConfig {
  canvasEl: HTMLCanvasElement;
  /** Emscripten loader and module; the SDK defaults to unversioned URLs. */
  jsUrl?: string;
  wasmUrl?: string;
  assets: GeolithAssets;
  options?: GeolithOptions;
  /** Loose disc files for the worker VFS path. */
  vfs?: GeolithVfsDisc;
  /** Present-path hint (`?renderer=`, A/B runs). */
  renderer?: 'auto' | 'webgl2' | '2d-desync' | '2d';
  /**
   * Context created synchronously inside the Start click. Safari suspends
   * contexts created after an `await`, so the host unlocks one up front and
   * hands it over; the engine closes it on `destroy()`.
   */
  audioContext?: AudioContext | null;
  onEvent?: (event: GeolithEngineEvent) => void;
}

/**
 * The instance returned by `load()`. Mirrors the members the SDK exposes
 * (`start`, `pause`, `resume`, `reset`, `setInput`, `saveState`, `loadState`,
 * `screenshot`, `purgeStorage`, `destroy`); only the ones used here are listed.
 */
export interface GeolithEngine {
  start(): void;
  pause(): void;
  resume(): void;
  reset(): void;
  /** Additive virtual P1–P4 mask, ORed with keyboard/gamepad input. */
  setPadMask(port: 0 | 1 | 2 | 3, mask: number): void;
  /** Additive virtual system-button mask (coin/service/test). */
  setSystemMask(mask: number): void;
  /** Host-polled gamepad masks, replacing the SDK's internal polling. */
  setGamepadState(masks: number[], sys: number): void;
  saveState(): Promise<Uint8Array>;
  loadState(data: Uint8Array): Promise<void>;
  screenshot(): Promise<Blob>;
  /**
   * Write changed battery-backed savedata now (tab hidden or unloading).
   * Starts the write; a page that is going away cannot wait for it.
   */
  flushSavedata(): void | Promise<void>;
  destroy(): void;
}

export interface GeolithManifest {
  id: string;
  version: string;
  name: string;
  description?: string;
}

/** Shape of the `geolith.sdk.js` module loaded at runtime. */
export interface GeolithSdkModule {
  manifest: GeolithManifest;
  load(config: GeolithEngineConfig): Promise<GeolithEngine>;
}
