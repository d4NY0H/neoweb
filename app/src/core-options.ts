/**
 * Pre-game core options: validation, defaults, persistence and the effective
 * mapping shared by the landing UI and the engine boot.
 *
 * Deliberately import-free so Node 26 can load this module directly in the
 * unit tests (`app/tests/core-options.test.mjs`).
 */

export interface CoreOptions {
  cdSkipLoading: boolean;
  cdSpeedHack: boolean;
  overclock: boolean;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const CORE_OPTIONS_STORAGE_KEY = 'neoweb.coreOptions';

export const CORE_OPTIONS_VERSION = 1;

export const DEFAULT_CORE_OPTIONS: Readonly<CoreOptions> = {
  cdSkipLoading: false,
  cdSpeedHack: false,
  overclock: false,
};

export const CORE_OPTION_LABELS = {
  title: 'Core options',
  cdGroup: 'CD',
  hacksGroup: 'Hacks',
  cdSkipLoading: 'Skip CD loading (experimental)',
  cdSkipLoadingNote:
    'Fast-forwards CD loading screens. Experimental: may also trigger on streamed data during play.',
  cdSpeedHack: 'CD speed hack',
  cdSpeedHackNote: 'Not available with CD Universe BIOS (cdu).',
  overclock: 'Overclock (hack)',
  overclockNote:
    'Hack: disables the 68K clock divider. Timing changes and some games may run too fast or glitch.',
} as const;

const CD_OPTION_SYSTEMS: ReadonlySet<string> = new Set([
  'cdf',
  'cdt',
  'cdz',
  'cdu',
]);

export function isCdOptionAvailable(system: string): boolean {
  return CD_OPTION_SYSTEMS.has(system);
}

function booleanOrFalse(value: unknown): boolean {
  return typeof value === 'boolean' ? value : false;
}

/**
 * Keep only the three known booleans, falling back per field to false.
 * Anything that is not a plain object (including arrays and null) is the
 * default set.
 */
export function sanitizeCoreOptions(value: unknown): CoreOptions {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ...DEFAULT_CORE_OPTIONS };
  }
  const record = value as Record<string, unknown>;
  return {
    cdSkipLoading: booleanOrFalse(record.cdSkipLoading),
    cdSpeedHack: booleanOrFalse(record.cdSpeedHack),
    overclock: booleanOrFalse(record.overclock),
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
    cdSpeedHack: clean.cdSpeedHack,
    overclock: clean.overclock,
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
 * The single effective mapping shared by the landing display and the engine
 * boot: non-CD systems force both CD options off, `cdu` forces the speed hack
 * off, and overclock passes through unchanged.
 */
export function effectiveCoreOptions(
  options: CoreOptions,
  system: string,
): CoreOptions {
  const cd = isCdOptionAvailable(system);
  return {
    cdSkipLoading: cd && options.cdSkipLoading === true,
    cdSpeedHack: cd && system !== 'cdu' && options.cdSpeedHack === true,
    overclock: options.overclock === true,
  };
}

/**
 * Whether a switch must render disabled for the given system. CD switches are
 * disabled for cartridge systems (where the group is hidden too); the speed
 * hack is disabled for `cdu`; overclock is always available.
 */
export function coreSwitchDisabled(
  key: keyof CoreOptions,
  system: string,
): boolean {
  if (key === 'overclock') return false;
  if (!isCdOptionAvailable(system)) return true;
  return key === 'cdSpeedHack' && system === 'cdu';
}
