/**
 * Quick-save slot rules: game fingerprint, the stored metadata/record shapes,
 * the core-version gate and the storage/eviction constants.
 *
 * Import-free on purpose: Node runs this module directly in the unit tests and
 * the browser bundle imports the same functions, so the gate the tests check is
 * the gate the app enforces.
 *
 * One save per game and region. The key is a fingerprint over the system,
 * the region (left out for USA, so keys written before regions existed stay
 * valid), the selected files (role, name, size, last-modified) and a bounded
 * sample of the game content, so picking the same cartridge and BIOS again
 * matches while a different game, BIOS, system, region or patched ROM does
 * not. The core itself refuses a state from another region or system
 * (`geo_state_load_raw`), which is why the region is part of the key. The
 * state format is tied to the Geolith core: a metadata record carries the
 * core version that wrote the bytes and is never loaded by another core. The
 * core reports a size mismatch itself when handed foreign bytes; the app gate
 * is version-only.
 *
 * The Universe BIOS system leaves the BIOS file out of the key (see
 * `saveStateKeys()`): every Universe BIOS version runs the same game, so a
 * save follows the game to another neogeo.zip. Its record carries the BIOS
 * version it ran instead. Loading it under another version still works but
 * shows a notice; a record without the field (written before it existed)
 * loads without one.
 */

/**
 * Oldest saves are evicted once this many records exist. A record is one
 * game in one region, so a game saved in two regions takes two places. The
 * cap bounds storage (up to ~7.8 MB per CD state), and switching regions is
 * rare, so the cap stays at five records rather than growing per region.
 */
export const MAX_SAVED_GAMES = 5;

/** Bytes sampled from each end of the game content for `contentDigest()`. */
export const CONTENT_SAMPLE_BYTES = 256 * 1024;

/** IndexedDB database and stores holding quick saves (one record per game). */
export const STATE_DB_NAME = 'neoweb-states';
/** v2 adds the `meta` store; v1 databases upgrade in place. */
export const STATE_DB_VERSION = 2;
export const STATE_STORE_NAME = 'states';
/** Fingerprint-keyed metadata without the state bytes, read on menu open. */
export const STATE_META_STORE_NAME = 'meta';

/** The part a selected file plays in the game. */
export type SaveStateRole = 'rom' | 'bios' | 'bios2' | 'disc';

/** Fingerprint input: the fields every selected `File` exposes. */
export interface SaveStateFile {
  role: SaveStateRole;
  name: string;
  size: number;
  lastModified: number;
}

/**
 * Everything needed to decide whether Load is available, without reading the
 * (up to ~7.8 MB) state bytes.
 */
export interface SaveStateMeta {
  /** IndexedDB key and game identity, see `fingerprint()`. */
  fingerprint: string;
  /** Human-readable game name (the menu title). */
  label: string;
  system: string;
  /** Geolith core that wrote the bytes; the load gate compares it. */
  coreVersion: string;
  /** neoweb release that wrote the bytes, diagnostic only. */
  appVersion: string;
  /** Epoch milliseconds; eviction removes the oldest. */
  savedAt: number;
  /** Region the core ran (`us` when absent: records from before regions). */
  region?: string;
  /**
   * Universe BIOS version the core ran (`4.0`, `3.3`, ...), only on the
   * Universe BIOS system. Absent on older records and other systems.
   */
  uniBios?: string;
}

export interface SaveStateRecord extends SaveStateMeta {
  bytes: Uint8Array;
  /**
   * `hashStateBytes(bytes)` at save time. Absent on records written before it
   * existed, which load without the check.
   */
  bytesHash?: number;
}

export const DAMAGED_STATE_MESSAGE =
  'This save state is damaged and cannot be loaded. It was kept; saving again replaces it.';

export interface SaveStateExpectation {
  /** Core version currently running. */
  coreVersion: string;
}

export type SaveStateCompatibility =
  | { ok: true }
  | { ok: false; reason: 'core-mismatch'; message: string };

export type StateStoreErrorCode = 'unavailable' | 'quota' | 'read' | 'write';

export const NO_SAVE_HINT = 'No save state for this game yet.';

/** Same display name the player title uses (extension and separators gone). */
export function saveLabel(fileName: string): string {
  return fileName.replace(/\.(neo|cue|chd)$/i, '').replace(/[-_]/g, ' ') || 'Unknown game';
}

function fnv1a(hash: number, bytes: Uint8Array, start: number, end: number): number {
  for (let index = start; index < end; index++) {
    hash ^= bytes[index];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Bounded content component of the game fingerprint.
 *
 * FNV-1a over up to `CONTENT_SAMPLE_BYTES` from the start and from the end,
 * mixed with the total length. A 30 MB cartridge costs ~512 KiB of hashing
 * instead of 30 MB, and two ROMs with identical name, size and mtime but
 * different sampled bytes get different keys. The trade-off is deliberate:
 * edits strictly inside the unsampled middle are not seen (the size is still
 * part of the fingerprint metadata).
 */
export function contentDigest(bytes: Uint8Array): number {
  const head = Math.min(bytes.length, CONTENT_SAMPLE_BYTES);
  const tailStart = Math.max(head, bytes.length - CONTENT_SAMPLE_BYTES);
  let hash = 0x811c9dc5;
  hash = fnv1a(hash, bytes, 0, head);
  hash = fnv1a(hash, bytes, tailStart, bytes.length);
  hash ^= bytes.length;
  return Math.imul(hash, 0x01000193) >>> 0;
}

/**
 * FNV-1a over all state bytes, to notice a stored state that changed although
 * its length did not. A damage check, not a protection against tampering.
 */
export function hashStateBytes(bytes: Uint8Array): number {
  return fnv1a(0x811c9dc5, bytes, 0, bytes.length);
}

/** False only when the record carries a hash its bytes do not match. */
export function stateBytesIntact(
  record: Pick<SaveStateRecord, 'bytes' | 'bytesHash'>,
): boolean {
  return (
    record.bytesHash === undefined ||
    record.bytesHash === hashStateBytes(record.bytes)
  );
}

/**
 * Stable game identity. Roles and file metadata are serialised and sorted, so
 * selection order does not matter and a changed file (size or mtime) is a
 * different game. The system is part of the key: the same ROM on aes and mvs
 * does not share a save. So is the region the core runs, except USA: a USA
 * key is exactly the key from before regions existed, so those saves stay
 * valid. `digest` comes from `contentDigest()` and separates same-metadata
 * files with different bytes.
 */
export function fingerprint(
  system: string,
  files: readonly SaveStateFile[],
  digest: number,
  region = 'us',
): string {
  const rows = files
    .map((file) => JSON.stringify([file.role, file.name, file.size, file.lastModified]))
    .sort();
  // A file row always starts with `[`, so the region entry cannot collide.
  const regionPart = region === 'us' ? [] : [`region:${region}`];
  return JSON.stringify([system, digest >>> 0, ...regionPart, ...rows]);
}

/** Where a game's quick save lives, see `saveStateKeys()`. */
export interface SaveStateKeys {
  /** Key every new save is written under. */
  key: string;
  /**
   * Older key that may still hold this game's save, or null. Read as a
   * fallback and deleted when the game is saved under `key`.
   */
  legacyKey: string | null;
}

/**
 * The quick-save keys for a game. Every system except the Universe BIOS uses
 * `fingerprint()` over all selected files, unchanged. The Universe BIOS
 * system leaves the BIOS file out, so picking a neogeo.zip with another
 * Universe BIOS version finds the same save (and the load shows the version
 * notice). Its saves written before that change sit under the key with the
 * BIOS file, which stays readable as `legacyKey`.
 */
export function saveStateKeys(
  system: string,
  files: readonly SaveStateFile[],
  digest: number,
  region = 'us',
): SaveStateKeys {
  const withBios = fingerprint(system, files, digest, region);
  if (system !== 'uni' || !files.some((file) => file.role === 'bios')) {
    return { key: withBios, legacyKey: null };
  }
  const key = fingerprint(
    system,
    files.filter((file) => file.role !== 'bios'),
    digest,
    region,
  );
  return { key, legacyKey: withBios };
}

/**
 * The save to offer when a game has one under its key and one under its
 * legacy key: the newer one, and the current key on a tie. Either may be
 * null.
 */
export function pickSaveMeta<T extends Pick<SaveStateMeta, 'savedAt'>>(
  current: T | null,
  legacy: T | null,
): T | null {
  if (!legacy) return current;
  if (!current) return legacy;
  return legacy.savedAt > current.savedAt ? legacy : current;
}

/**
 * Notice for loading a Universe BIOS state under another BIOS version, or
 * null. Only both versions known and different give a notice: a record from
 * before the field existed loads without one.
 */
export function uniBiosNotice(
  recordVersion: string | undefined,
  currentVersion: string | null,
): string | null {
  if (typeof recordVersion !== 'string' || currentVersion === null) return null;
  if (recordVersion === currentVersion) return null;
  return (
    `State loaded. It was saved with Universe BIOS ${recordVersion}; ` +
    `this game now runs ${currentVersion}. If it misbehaves, reset the game.`
  );
}

export function coreVersionMismatchMessage(
  recordVersion: string,
  currentVersion: string,
): string {
  return (
    `This save state is from Geolith ${recordVersion}, but this build runs ` +
    `Geolith ${currentVersion}. It was kept and cannot be loaded.`
  );
}

/**
 * Can this save load on the running core? Version-only; a same-version record
 * whose bytes do not fit is rejected by the core with its own size message.
 */
export function checkCompatibility(
  meta: Pick<SaveStateMeta, 'coreVersion'>,
  expected: SaveStateExpectation,
): SaveStateCompatibility {
  if (meta.coreVersion !== expected.coreVersion) {
    return {
      ok: false,
      reason: 'core-mismatch',
      message: coreVersionMismatchMessage(meta.coreVersion, expected.coreVersion),
    };
  }
  return { ok: true };
}

/**
 * Hint shown under the Save/Load row. `null` means the record can load; any
 * string also means Load stays disabled.
 */
export function loadStateHint(
  meta: Pick<SaveStateMeta, 'coreVersion'> | null,
  expected: SaveStateExpectation,
): string | null {
  if (!meta) return NO_SAVE_HINT;
  const compatibility = checkCompatibility(meta, expected);
  return compatibility.ok ? null : compatibility.message;
}

/**
 * Fingerprints to delete so that `incoming` plus the kept records fit in
 * `max` games. Oldest `savedAt` goes first; the incoming record is never a
 * victim, and ties break on the fingerprint so the choice is deterministic.
 */
export function evictionVictims(
  records: readonly Pick<SaveStateMeta, 'fingerprint' | 'savedAt'>[],
  incoming: string,
  max = MAX_SAVED_GAMES,
): string[] {
  const others = records
    .filter((record) => record.fingerprint !== incoming)
    .sort((left, right) =>
      left.savedAt === right.savedAt
        ? left.fingerprint < right.fingerprint
          ? -1
          : left.fingerprint > right.fingerprint
            ? 1
            : 0
        : left.savedAt - right.savedAt,
    );
  const excess = others.length - Math.max(0, max - 1);
  return excess > 0
    ? others.slice(0, excess).map((record) => record.fingerprint)
    : [];
}

/** Structural guard for metadata read back from IndexedDB. */
export function isSaveStateMeta(value: unknown): value is SaveStateMeta {
  if (typeof value !== 'object' || value === null) return false;
  const meta = value as Record<string, unknown>;
  return (
    typeof meta.fingerprint === 'string' &&
    typeof meta.label === 'string' &&
    typeof meta.system === 'string' &&
    typeof meta.coreVersion === 'string' &&
    typeof meta.appVersion === 'string' &&
    typeof meta.savedAt === 'number' &&
    (meta.region === undefined || typeof meta.region === 'string') &&
    (meta.uniBios === undefined || typeof meta.uniBios === 'string')
  );
}

/** Structural guard for a full record read back from IndexedDB. */
export function isSaveStateRecord(value: unknown): value is SaveStateRecord {
  return (
    isSaveStateMeta(value) &&
    (value as { bytes?: unknown }).bytes instanceof Uint8Array
  );
}

/** User-facing text for a storage failure (toast and Load hint). */
export function stateStorageMessage(code: StateStoreErrorCode): string {
  switch (code) {
    case 'unavailable':
      return 'Save states are unavailable: this browser blocks site storage or you are in private mode.';
    case 'quota':
      return 'Not enough browser storage for this save state. Free up space in your browser, then try again.';
    case 'read':
      return 'Could not read the save state from browser storage.';
    case 'write':
      return 'Could not write the save state to browser storage.';
  }
}
