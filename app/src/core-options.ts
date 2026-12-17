/**
 * Pre-game core options: validation, defaults, persistence and the effective
 * mapping used for the engine boot. The landing UI always shows and edits the
 * stored raw preference for every system.
 *
 * Deliberately import-free so Node 26 can load this module directly in the
 * unit tests (`app/tests/core-options.test.mjs`).
 */

/** Hardware region; mirrors `GeolithRegion` (import-free copy). */
export type CoreRegion = 'us' | 'jp' | 'eu' | 'as';

export interface CoreOptions {
  cdSkipLoading: boolean;
  overclock: boolean;
  /** Hardware region; USA by default. */
  region: CoreRegion;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const CORE_OPTIONS_STORAGE_KEY = 'neoweb.coreOptions';

export const CORE_OPTIONS_VERSION = 1;

export const DEFAULT_CORE_OPTIONS: Readonly<CoreOptions> = {
  cdSkipLoading: false,
  overclock: false,
  region: 'us',
};

/** Selector order: USA (default), Japan, Europe, Asia. */
export const CORE_REGIONS: readonly CoreRegion[] = ['us', 'jp', 'eu', 'as'];

export const CORE_REGION_LABELS: Readonly<Record<CoreRegion, string>> = {
  us: 'USA',
  jp: 'Japan',
  eu: 'Europe',
  as: 'Asia',
};

export function isCoreRegion(value: unknown): value is CoreRegion {
  return (CORE_REGIONS as readonly unknown[]).includes(value);
}

export const CORE_OPTION_LABELS = {
  title: 'Core options',
  cdGroup: 'CD',
  hacksGroup: 'Hacks',
  cdSkipLoading: 'Fast CD loading (experimental)',
  cdSkipLoadingNote:
    'Fast-forwards CD loading screens with loading progress still visible at high speed. Experimental: may also fast-forward CD data reads during play.',
  overclock: 'Overclock (hack)',
  overclockNote:
    'Hack: disables the 68K clock divider. Timing changes and some games may run too fast or glitch.',
  regionGroup: 'Region',
  region: 'Hardware region',
  regionNote:
    'Changes language and content in many games. MVS and AES need the BIOS ROM of this region (see “BIOS expected”).',
  regionUniNote:
    'Universe BIOS: set the region in its own menu. The hardware runs as USA.',
  regionCdNote:
    'CD systems: sets the console’s country code. Europe and Asia use the same code.',
  regionCduNote:
    'CD Universe BIOS: sets the console’s country code (Europe and Asia use the same code) and the BIOS region until the BIOS has saved its own setting.',
} as const;

const CD_OPTION_SYSTEMS: ReadonlySet<string> = new Set([
  'cdf',
  'cdt',
  'cdz',
  'cdu',
]);

function isCdOptionAvailable(system: string): boolean {
  return CD_OPTION_SYSTEMS.has(system);
}

function booleanOrFalse(value: unknown): boolean {
  return typeof value === 'boolean' ? value : false;
}

/**
 * Keep only the known fields: the two booleans fall back to false and the
 * region to USA, per field. Unknown keys (including the retired
 * `cdSpeedHack`) are ignored. Anything that is not a plain object (including
 * arrays and null) is the default set. Records written before the region
 * existed load as USA.
 */
export function sanitizeCoreOptions(value: unknown): CoreOptions {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ...DEFAULT_CORE_OPTIONS };
  }
  const record = value as Record<string, unknown>;
  return {
    cdSkipLoading: booleanOrFalse(record.cdSkipLoading),
    overclock: booleanOrFalse(record.overclock),
    region: isCoreRegion(record.region) ? record.region : DEFAULT_CORE_OPTIONS.region,
  };
}

/** Parse stored JSON; malformed or non-object input yields the defaults. */
export function parseCoreOptions(json: string | null): CoreOptions {
  if (typeof json !== 'string' || json.length === 0) {
    return { ...DEFAULT_CORE_OPTIONS };
  }
  try {
    return sanitizeCoreOptions(JSON.parse(json));
  } catch {
    return { ...DEFAULT_CORE_OPTIONS };
  }
}

export function serializeCoreOptions(options: CoreOptions): string {
  const clean = sanitizeCoreOptions(options);
  return JSON.stringify({
    version: CORE_OPTIONS_VERSION,
    cdSkipLoading: clean.cdSkipLoading,
    overclock: clean.overclock,
    region: clean.region,
  });
}

function defaultStorage(): KeyValueStorage | null {
  try {
    return typeof globalThis.localStorage === 'undefined'
      ? null
      : globalThis.localStorage;
  } catch {
    return null;
  }
}

/**
 * Read persisted options. Any storage failure (private mode, blocked cookies,
 * missing storage) is treated as "nothing stored" and never throws.
 */
export function readCoreOptions(
  storage: KeyValueStorage | null = defaultStorage(),
): CoreOptions {
  if (!storage) return { ...DEFAULT_CORE_OPTIONS };
  try {
    return parseCoreOptions(storage.getItem(CORE_OPTIONS_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_CORE_OPTIONS };
  }
}

/** Persist options; storage failures are swallowed so the UI keeps working. */
export function writeCoreOptions(
  options: CoreOptions,
  storage: KeyValueStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(CORE_OPTIONS_STORAGE_KEY, serializeCoreOptions(options));
  } catch {
    // Ignore quota/security errors.
  }
}

/**
 * Whether the region selector applies to a system. The core ignores the
 * region for the cartridge Universe BIOS (it loads the same BIOS ROM for
 * every region and the BIOS keeps its own region setting), so neoweb runs
 * that system as USA hardware and disables the selector there.
 */
export function regionSelectable(system: string): boolean {
  return system !== 'uni';
}

/**
 * The single effective mapping used by the engine boot (and player stats):
 * non-CD systems force CD loading fast-forward off; the stored preference is
 * left untouched for the next system switch. Overclock passes through
 * unchanged. All CD systems, including `cdu`, support the option. The region
 * is USA on the Universe BIOS (see `regionSelectable`) and the stored choice
 * everywhere else.
 */
export function effectiveCoreOptions(
  options: CoreOptions,
  system: string,
): CoreOptions {
  const cd = isCdOptionAvailable(system);
  return {
    cdSkipLoading: cd && options.cdSkipLoading === true,
    overclock: options.overclock === true,
    region:
      regionSelectable(system) && isCoreRegion(options.region)
        ? options.region
        : DEFAULT_CORE_OPTIONS.region,
  };
}
