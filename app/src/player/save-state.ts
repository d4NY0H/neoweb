/**
 * Quick-save slot rules: game fingerprint, the stored metadata/record shapes,
 * the core-version gate and the storage/eviction constants.
 *
 * Import-free on purpose: Node runs this module directly in the unit tests and
 * the browser bundle imports the same functions, so the gate the tests check is
 * the gate the app enforces.
 *
 * One save per game. The key is a fingerprint over the system, the selected
 * files (role, name, size, last-modified) and a bounded sample of the game
 * content, so picking the same cartridge and BIOS again matches while a
 * different game, BIOS, system or patched ROM does not. The state
 * format is tied to the Geolith core: a metadata record carries the core version
 * that wrote the bytes and is never loaded by another core. The core reports a
 * size mismatch itself when handed foreign bytes; the app gate is version-only.
 */

/** Oldest saves are evicted once this many games have one. */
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
}

export interface SaveStateRecord extends SaveStateMeta {
  bytes: Uint8Array;
}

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
 * Stable game identity. Roles and file metadata are serialised and sorted, so
 * selection order does not matter and a changed file (size or mtime) is a
 * different game. The system is part of the key: the same ROM on aes and mvs
 * does not share a save. `digest` comes from `contentDigest()` and separates
 * same-metadata files with different bytes.
 */
export function fingerprint(
  system: string,
  files: readonly SaveStateFile[],
  digest: number,
): string {
  const rows = files
    .map((file) => JSON.stringify([file.role, file.name, file.size, file.lastModified]))
    .sort();
  return JSON.stringify([system, digest >>> 0, ...rows]);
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
    typeof meta.savedAt === 'number'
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
