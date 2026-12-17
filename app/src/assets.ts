/**
 * Local asset handling: read files from the pickers/drop zone as bytes and do
 * cheap sanity checks before the engine is asked to boot. Nothing is uploaded
 * anywhere — every file stays in this tab as an ArrayBuffer.
 */

import { isCdSystem, type GeolithSystem } from './engine-types';
import {
  DEV_ENGINE_NONCE,
  engineAssetUrl,
  engineAssetVersion,
} from './engine-urls';
import { APP_VERSION } from './version';
import {
  CD_MAIN_MEMBERS,
  classifyBiosMembers,
  normalizeBiosMemberNames,
  newestUniBios,
} from './player/bios-members';

export type AssetSlot = 'rom' | 'bios' | 'bios2';

export type AssetKind = 'neo-cartridge' | 'cd-disc-chd' | 'cd-disc-files' | 'bios-zip';

export interface AssetInspection {
  slot: AssetSlot;
  fileName: string;
  /** Size in bytes. */
  size: number;
  /** Classified type; only meaningful when `error` is null. */
  kind: AssetKind | null;
  /** Human-readable problem, or null when the header looks sane. */
  error: string | null;
}

/** TerraOnion NeoSD `.neo` images begin with the literal "NEO\x01" header. */
const NEO_MAGIC = [0x4e, 0x45, 0x4f, 0x01] as const;

/** Zip local-file-header magic: "PK\x03\x04". */
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;

/** MAME CHD v5 header magic: "MComprHD". */
const CHD_MAGIC = [0x4d, 0x43, 0x6f, 0x6d, 0x70, 0x72, 0x48, 0x44] as const;

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

/** True when `bytes` starts with the `.neo` magic ("NEO\x01"). */
export function isNeoImage(bytes: Uint8Array): boolean {
  return startsWith(bytes, NEO_MAGIC);
}

/** True when `bytes` starts with the zip local-file-header magic ("PK\x03\x04"). */
export function isZipArchive(bytes: Uint8Array): boolean {
  return startsWith(bytes, ZIP_MAGIC);
}

/** True when `bytes` starts with the CHD header magic ("MComprHD"). */
export function isChdImage(bytes: Uint8Array): boolean {
  return startsWith(bytes, CHD_MAGIC);
}

/** Lower-case file extension including the dot, or '' when there is none. */
export function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot <= 0 ? '' : fileName.slice(dot).toLowerCase();
}

/** Human-readable byte count (e.g. "18.0 MB"). */
export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = size / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  const unit = units[unitIndex] ?? 'GB';
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

async function readMagic(file: File): Promise<Uint8Array> {
  const head = await file.slice(0, 8).arrayBuffer();
  return new Uint8Array(head);
}

/**
 * Read the first four bytes and validate the file against its slot. Only the
 * header is read, so this is cheap enough to run the moment a file is picked.
 */
export async function inspectAsset(
  slot: AssetSlot,
  file: File,
): Promise<AssetInspection> {
  const base: AssetInspection = {
    slot,
    fileName: file.name,
    size: file.size,
    kind: null,
    error: null,
  };

  let magic: Uint8Array;
  try {
    magic = await readMagic(file);
  } catch (error) {
    console.warn('[neoweb] could not read file header', file.name, error);
    return {
      ...base,
      error: `Could not read “${file.name}”. The file may have moved or access was denied.`,
    };
  }

  if (slot === 'rom') {
    const extension = extensionOf(file.name);
    if (extension === '.cue') {
      // The selection as a whole (cue + tracks) is validated by cue-vfs.ts.
      return { ...base, kind: 'cd-disc-files' };
    }
    if (extension === '.chd' || isChdImage(magic)) {
      if (!isChdImage(magic)) {
        return {
          ...base,
          error: `“${file.name}” does not look like a .chd disc image (expected the "MComprHD" header).`,
        };
      }
      return { ...base, kind: 'cd-disc-chd' };
    }
    if (extension === '.neo' || isNeoImage(magic)) {
      if (!isNeoImage(magic)) {
        return {
          ...base,
          error: `“${file.name}” does not look like a .neo cartridge image (expected the "NEO\\x01" header). Convert a MAME ROM set with NeoBuilder.`,
        };
      }
      return { ...base, kind: 'neo-cartridge' };
    }
    if (extension === '.zip' || isZipArchive(magic)) {
      return {
        ...base,
        error: `“${file.name}” is a zip archive, which is not supported for games. For CD, unpack it first (on iPhone/iPad: tap it in Files) and select the .cue with all its tracks, or use a .chd. Cartridges need a .neo file.`,
      };
    }
    return {
      ...base,
      error: `Unsupported ROM file “${file.name}”. Choose a .neo cartridge image, or for CD a .cue with its tracks or a .chd.`,
    };
  }

  // BIOS slots: the engine always wants a MAME-format zip archive.
  if (!isZipArchive(magic)) {
    return {
      ...base,
      error: `“${file.name}” is not a .zip archive. A MAME-format BIOS zip is required (neogeo.zip, aes.zip, neocd.zip or neocdz.zip).`,
    };
  }
  // A disc image in a BIOS slot is a common mix-up: catch it right away
  // instead of failing later with a "member missing" error.
  if (file.size > MAX_BIOS_ZIP_BYTES) {
    return {
      ...base,
      error: `“${file.name}” is a large archive and looks like a disc image. Use the ROM slot for it; a BIOS slot expects a MAME BIOS zip (a few MB).`,
    };
  }
  const memberNames = await readZipMemberNames(file);
  if (memberNames?.some((name) => /\.(cue|iso|chd)$/i.test(name))) {
    return {
      ...base,
      error: `“${file.name}” contains a disc image (.cue/.iso/.chd). Put it in the ROM slot; a BIOS slot expects a MAME BIOS zip.`,
    };
  }
  return { ...base, kind: 'bios-zip' };
}

/** Read a picked/dropped file fully into memory. Never leaves the browser. */
export async function readAssetBytes(file: File): Promise<Uint8Array> {
  try {
    return new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    console.warn('[neoweb] could not read file', file.name, error);
    throw new Error(
      `Could not read “${file.name}”. The file may have moved or the browser denied access.`,
    );
  }
}

export interface SelectedFiles {
  rom: File | null;
  bios: File | null;
  bios2: File | null;
  /** Cue + track files selected together (`rom` is then the cue). */
  disc: File[];
}

/* ------------------------------------------------------- dropped file routing */

/** Subset of engine/geolith.disc.ts that the app needs for zip inspection. */
type DiscModule = {
  readZipEntries(zip: Uint8Array): Array<{ name: string }>;
  normalizeCueSheet(text: string): string;
  normalizeBiosZip(
    zip: Uint8Array,
    system: string,
    role?: 'main' | 'aux',
  ): Promise<Uint8Array>;
};

let discModulePromise: Promise<DiscModule | null> | undefined;
let discModuleGeneration = 0;

/** Lazily load the engine's pure-JS zip/disc helpers (no wasm involved). */
export function loadDiscModule(): Promise<DiscModule | null> {
  if (!discModulePromise) {
    const generation = ++discModuleGeneration;
    discModulePromise = (async () => {
      try {
        // Versioned like every engine file (see engine-urls.ts).
        const url = engineAssetUrl(
          `${import.meta.env.BASE_URL}engine/geolith.disc.js`,
          document.baseURI,
          engineAssetVersion(import.meta.env.DEV, APP_VERSION, DEV_ENGINE_NONCE),
        );
        return (await import(/* @vite-ignore */ url)) as DiscModule;
      } catch (error) {
        console.warn('[neoweb] disc helper module unavailable', error);
        // Do not cache a failed load forever: a later pick may retry it. Only
        // clear our own load, never a newer one started after a watchdog reset.
        if (generation === discModuleGeneration) discModulePromise = undefined;
        return null;
      }
    })();
  }
  return discModulePromise;
}

/**
 * Abandon a module load that never settled, so the next check starts a fresh
 * import instead of awaiting the same hung promise. The browser caches the
 * module URL, so a retry after a non-hung load is cheap.
 */
export function resetDiscModuleLoad(): void {
  discModuleGeneration++;
  discModulePromise = undefined;
}

/** Successful member-name reads only; unreadable zips stay retryable. */
const memberNameCache = new WeakMap<File, string[]>();

/**
 * Member names of a zip, read through the engine's zip reader.
 *
 * Successful reads are cached per File: switching the hardware selector
 * re-inspects the same selection, and a BIOS zip may be tens of megabytes.
 * Failures are never cached so a later attempt can retry.
 */
export async function readZipMemberNames(file: File): Promise<string[] | null> {
  // Never pull a disc-sized archive into memory just to list its names.
  if (file.size > MAX_BIOS_ZIP_BYTES) return null;
  const cached = memberNameCache.get(file);
  if (cached) return cached;
  const module = await loadDiscModule();
  if (!module) return null;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const names = module.readZipEntries(bytes).map((entry) => entry.name);
    memberNameCache.set(file, names);
    return names;
  } catch {
    return null;
  }
}

/** Zips larger than this are not BIOS sets and are never read into memory. */
export const MAX_BIOS_ZIP_BYTES = 32 * 1024 * 1024;

type BiosKind = 'front' | 'neocdz' | 'cart' | 'irrmaze' | 'stray';

export interface BiosPair {
  /** Main BIOS zip (or the only one). */
  main: File | null;
  /** Second BIOS: irrmaze.zip for The Irritating Maze; a neocdz.zip auxiliary is kept only as a defensive fallback when a cdf/cdt main lacks 000-lo.lo. */
  aux: File | null;
  /** A picked file that is not a BIOS (a game, a disc image, a huge archive). */
  stray: File | null;
  /** Later picks of a BIOS role already filled in this selection. */
  ignored: File[];
  /** False when the new selection held no BIOS at all (only a stray file). */
  picked: boolean;
  /**
   * How many files from this pick landed in `main`/`aux`. Everything else in
   * the pick (a stray, a duplicate, a discarded second main family) was not
   * added and is what a drop summary must count.
   */
  added: number;
}

/** Classify a zip once per File object; the same files are re-routed often. */
const biosKindCache = new WeakMap<File, BiosKind>();

async function biosKind(file: File): Promise<BiosKind> {
  const cached = biosKindCache.get(file);
  if (cached) return cached;

  const extension = extensionOf(file.name);
  let kind: BiosKind;
  if (extension !== '.zip' && extension !== '') {
    kind = 'stray';
  } else if (file.size > MAX_BIOS_ZIP_BYTES) {
    kind = 'stray';
  } else {
    const memberKind = classifyBiosMembers(await readZipMemberNames(file));
    // An unreadable or unknown zip keeps the old main-BIOS fallback. A
    // readable unknown zip is now reported on cartridge systems too
    // (`checkBiosForSystem`), as well as by the CD engine member check.
    kind =
      memberKind === 'disc'
        ? 'stray'
        : memberKind === 'unknown'
          ? 'cart'
          : memberKind;
  }
  biosKindCache.set(file, kind);
  return kind;
}

/**
 * Route the picked files into the two BIOS slots from their contents alone.
 *
 * Deliberately independent of the hardware selector: a front/top-loader set
 * plus a neocdz set is kept as main + auxiliary in either order (defensive
 * fallback; MAME neocd.zip includes 000-lo.lo), even while the selector still
 * says "Universe BIOS" — the system is derived afterwards.
 *
 * `existing` keeps the complementary slot across picks, so the second CD zip
 * can be added later. A new main family (a cartridge set after a CD set, or
 * the other way round) replaces the old one.
 *
 * A second zip for a role that this same pick already filled is not silently
 * dropped: it comes back in `ignored` so the row can report it.
 */
export async function routeBiosFiles(
  files: readonly File[],
  existing: readonly File[] = [],
): Promise<BiosPair> {
  const picked = new Map<BiosKind, File>();
  const ignored: File[] = [];
  let stray: File | null = null;
  for (const file of files) {
    const kind = await biosKind(file);
    if (kind === 'stray') {
      stray = stray ?? file;
      continue;
    }
    if (picked.has(kind)) {
      // Two zips of the same role: keep the first and report the rest.
      ignored.push(file);
      continue;
    }
    picked.set(kind, file);
  }

  const kinds = new Map<BiosKind, File>();
  for (const file of existing) {
    const kind = await biosKind(file);
    if (kind !== 'stray' && !kinds.has(kind)) kinds.set(kind, file);
  }

  // A new main family replaces the old one, but only across families: a new
  // front/top set keeps an existing neocdz set so the pair can complete.
  const pickedMainKind = picked.has('front')
    ? 'front'
    : picked.has('cart')
      ? 'cart'
      : picked.has('neocdz')
        ? 'neocdz'
        : null;
  if (pickedMainKind === 'cart') {
    kinds.delete('front');
    kinds.delete('neocdz');
  } else if (pickedMainKind === 'front') {
    // Keep an existing neocdz set as the defensive auxiliary second BIOS.
    kinds.delete('cart');
  } else if (pickedMainKind === 'neocdz' && !kinds.has('front')) {
    kinds.delete('cart');
  }
  // A new CD main (front/top or neocdz) replaces an old Irritating Maze
  // auxiliary; a cartridge main keeps it, because that is the pairing the
  // "second BIOS without main" hint asks the user to complete.
  if (
    (pickedMainKind === 'front' || pickedMainKind === 'neocdz') &&
    !picked.has('irrmaze')
  ) {
    kinds.delete('irrmaze');
  }

  // Overlay the new pick last, so files picked together never cancel each other.
  for (const [kind, file] of picked) kinds.set(kind, file);

  const front = kinds.get('front') ?? null;
  const neocdz = kinds.get('neocdz') ?? null;
  const cart = kinds.get('cart') ?? null;
  const irrmaze = kinds.get('irrmaze') ?? null;

  const hasPicked = picked.size > 0;
  let main: File | null = null;
  let aux: File | null = null;
  if (front && neocdz) {
    main = front;
    aux = neocdz;
  } else if (front) {
    main = front;
    aux = irrmaze;
  } else if (cart) {
    main = cart;
    aux = irrmaze;
  } else if (neocdz) {
    main = neocdz;
    aux = irrmaze;
  } else if (irrmaze) {
    aux = irrmaze;
  }

  // Count what actually landed in a slot. A stray, a duplicate and a picked
  // file from a second main family that this pick discarded are not added.
  const added = [...picked.values()].filter(
    (file) => file === main || file === aux,
  ).length;
  return { main, aux, stray, ignored, picked: hasPicked, added };
}

/**
 * Pick the system that matches the selected files: a disc image implies a CD
 * system (CDZ when the BIOS is neocdz.zip, front loader when it is neocd.zip),
 * a .neo image implies a cartridge, and the BIOS name decides aes vs mvs/uni.
 * Returns null when nothing can be inferred (keep the current setting).
 */
export async function detectSystemForFiles(
  files: SelectedFiles,
  current: GeolithSystem,
): Promise<GeolithSystem | null> {
  const rawBiosNames = files.bios ? await readZipMemberNames(files.bios) : null;
  const biosNames = normalizeBiosMemberNames(rawBiosNames);
  // Any Universe BIOS version selects uni, the way the engine picks it.
  const hasUniBios = newestUniBios(rawBiosNames) !== null;
  const hasNeocdBin = biosNames.includes('neocd.bin');
  const hasFrontTop = biosNames.some((n) => CD_MAIN_MEMBERS.includes(n));

  const romExtension = extensionOf(files.rom?.name ?? '');
  if (files.disc.length > 0 || romExtension === '.cue' || romExtension === '.chd') {
    if (hasFrontTop) return 'cdf';
    if (hasNeocdBin) return 'cdz';
    return isCdSystem(current) ? null : 'cdz';
  }

  if (files.rom) {
    if (extensionOf(files.rom.name) === '.neo') {
      // MAME neogeo.zip also carries the AES ROMs (neo-epo.bin/neo-po.bin), so
      // the MVS-only sfix/sm1 pair has to win over the AES markers.
      if (biosNames.includes('sfix.sfix') && biosNames.includes('sm1.sm1')) {
        return hasUniBios ? 'uni' : 'mvs';
      }
      if (biosNames.includes('neo-epo.bin') || biosNames.includes('neo-po.bin')) return 'aes';
      return isCdSystem(current) ? 'uni' : null;
    }
  }

  if (biosNames.length) {
    if (biosNames.includes('sfix.sfix') && biosNames.includes('sm1.sm1')) {
      return hasUniBios ? 'uni' : 'mvs';
    }
    if (biosNames.includes('neo-epo.bin') || biosNames.includes('neo-po.bin')) return 'aes';
    if (hasFrontTop) return 'cdf';
    if (hasNeocdBin) return 'cdz';
  }
  return null;
}
