/**
 * Local asset handling: read files from the pickers/drop zone as bytes and do
 * cheap sanity checks before the engine is asked to boot. Nothing is uploaded
 * anywhere — every file stays in this tab as an ArrayBuffer.
 */

import { isCdSystem, type GeolithSystem } from './engine-types';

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

/**
 * Guess which slot a dropped file belongs in. Dragging is a convenience: ROMs
 * are `.neo`; zips fill the BIOS slots first, then the CD ROM slot, then the
 * optional second BIOS. Anything ambiguous can be corrected with the pickers.
 */
export function guessSlotForDrop(
  file: File,
  system: GeolithSystem,
  selected: SelectedFiles,
): AssetSlot {
  if (extensionOf(file.name) === '.neo') return 'rom';
  if (!selected.bios) return 'bios';
  if (isCdSystem(system) && !selected.bios2) return 'bios2';
  if (!selected.rom) return 'rom';
  return 'bios2';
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

/** Lazily load the engine's pure-JS zip/disc helpers (no wasm involved). */
export function loadDiscModule(): Promise<DiscModule | null> {
  if (!discModulePromise) {
    discModulePromise = (async () => {
      try {
        const url = new URL(
          `${import.meta.env.BASE_URL}engine/geolith.disc.js`,
          document.baseURI,
        ).href;
        return (await import(/* @vite-ignore */ url)) as DiscModule;
      } catch (error) {
        console.warn('[neoweb] disc helper module unavailable', error);
        return null;
      }
    })();
  }
  return discModulePromise;
}

/** Member names of a zip, read through the engine's zip reader. */
export async function readZipMemberNames(file: File): Promise<string[] | null> {
  // Never pull a disc-sized archive into memory just to list its names.
  if (file.size > MAX_BIOS_ZIP_BYTES) return null;
  const module = await loadDiscModule();
  if (!module) return null;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return module.readZipEntries(bytes).map((entry) => entry.name);
  } catch {
    return null;
  }
}

/** Zips larger than this are not BIOS sets and are never read into memory. */
export const MAX_BIOS_ZIP_BYTES = 32 * 1024 * 1024;

const DISC_MEMBER_RE = /\.(cue|iso|chd)$/i;
const CD_MAIN_MEMBERS = ['front-sp1.bin', 'top-sp1.bin'];
const AUX_MEMBERS = ['000-lo.lo', '236-bios.sp1'];

function memberNames(names: string[] | null): string[] {
  return (names ?? []).map((n) => {
    const i = n.lastIndexOf('/');
    return (i >= 0 ? n.slice(i + 1) : n).toLowerCase();
  });
}

/**
 * Classify a dropped file into a slot. Unlike a "first empty slot" heuristic
 * this actually looks inside the archive: a disc zip, a flat neocd.zip, a
 * neocdz.zip and a cartridge BIOS all have different members, so a multi-file
 * drop lands in the right slots regardless of order.
 */
export async function classifyDroppedFile(
  file: File,
  _system: GeolithSystem,
): Promise<AssetSlot> {
  const extension = extensionOf(file.name);
  if (extension === '.neo') return 'rom';
  if (extension !== '.zip' && extension !== '') return 'bios';

  // Big archives are disc images; reading a 700 MB image just to list names
  // would be wasteful.
  if (file.size > MAX_BIOS_ZIP_BYTES) return 'rom';

  const names = memberNames(await readZipMemberNames(file));
  if (names.length === 0) return 'bios';

  if (names.some((n) => DISC_MEMBER_RE.test(n))) return 'rom';

  // CDZ BIOS: neocdz.zip carries neocd.bin. For the front/top loaders that set
  // is the *auxiliary* BIOS (it also carries 000-lo.lo), while their main BIOS
  // is neocd.zip with front-sp1.bin / top-sp1.bin.
  if (names.includes('neocd.bin')) return 'bios';
  if (names.some((n) => CD_MAIN_MEMBERS.includes(n))) return 'bios';
  if (names.some((n) => AUX_MEMBERS.includes(n))) return 'bios2';
  return 'bios';
}

/**
 * Route one dropped file. Same rules as `assignDroppedFiles`, but aware of the
 * current selection so the two CD BIOS zips do not overwrite each other: with
 * neocd.zip already in BIOS, a dropped neocdz.zip belongs in BIOS2.
 */
export async function routeSingleDroppedFile(
  file: File,
  system: GeolithSystem,
  selected: SelectedFiles,
): Promise<AssetSlot> {
  const slot = await classifyDroppedFile(file, system);
  if (
    slot === 'bios' &&
    (system === 'cdf' || system === 'cdt') &&
    selected.bios &&
    !selected.bios2
  ) {
    const names = memberNames(await readZipMemberNames(file));
    const existing = memberNames(await readZipMemberNames(selected.bios));
    const canBeAux =
      names.includes('neocd.bin') && !names.some((n) => CD_MAIN_MEMBERS.includes(n));
    const existingIsMain = existing.some((n) => CD_MAIN_MEMBERS.includes(n));
    if (canBeAux && existingIsMain) return 'bios2';
  }
  return slot;
}

export interface DropAssignment {
  file: File;
  slot: AssetSlot;
}

/**
 * Route a multi-file drop into the ROM / BIOS / BIOS2 slots. Collisions are
 * resolved by moving the later file to a free slot; for the CD front/top
 * loaders a main and an auxiliary BIOS that arrived in the wrong slots are
 * swapped instead of being rejected.
 */
export async function assignDroppedFiles(
  files: File[],
  system: GeolithSystem,
): Promise<DropAssignment[]> {
  const classified: Array<{ file: File; slot: AssetSlot }> = [];
  for (const file of files) {
    classified.push({ file, slot: await classifyDroppedFile(file, system) });
  }

  // A drop is a new selection: each file takes its classified slot even when
  // that slot already held a file (dragging a new game should replace the old
  // one). Only files that claim the *same* slot within one drop spill over.
  const order: AssetSlot[] = ['rom', 'bios', 'bios2'];
  const claimed = new Map<AssetSlot, File>();
  const assignments: DropAssignment[] = [];
  for (const candidate of classified) {
    let slot: AssetSlot | null = claimed.has(candidate.slot)
      ? (order.find((candidate) => !claimed.has(candidate)) ?? null)
      : candidate.slot;
    if (!slot) break;
    claimed.set(slot, candidate.file);
    assignments.push({ file: candidate.file, slot });
  }

  // cdf/cdt: neocdz.zip (neocd.bin + 000-lo.lo) is the aux set and neocd.zip
  // (front/top-sp1.bin) is the main one. Swap if the drop order got them mixed.
  if (system === 'cdf' || system === 'cdt') {
    const main = assignments.find((a) => a.slot === 'bios');
    const aux = assignments.find((a) => a.slot === 'bios2');
    if (main && aux) {
      const mainNames = memberNames(await readZipMemberNames(main.file));
      const auxNames = memberNames(await readZipMemberNames(aux.file));
      const mainIsAux =
        mainNames.includes('neocd.bin') && !mainNames.some((n) => CD_MAIN_MEMBERS.includes(n));
      const auxIsMain = auxNames.some((n) => CD_MAIN_MEMBERS.includes(n));
      if (mainIsAux && auxIsMain) {
        main.slot = 'bios2';
        aux.slot = 'bios';
        assignments.sort((a, b) => (a.slot < b.slot ? -1 : 1));
      }
    }
  }
  return assignments;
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
  const biosNames = files.bios ? memberNames(await readZipMemberNames(files.bios)) : [];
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
        return biosNames.includes('uni-bios_4_0.rom') ? 'uni' : 'mvs';
      }
      if (biosNames.includes('neo-epo.bin') || biosNames.includes('neo-po.bin')) return 'aes';
      return isCdSystem(current) ? 'uni' : null;
    }
  }

  if (biosNames.length) {
    if (biosNames.includes('sfix.sfix') && biosNames.includes('sm1.sm1')) {
      return biosNames.includes('uni-bios_4_0.rom') ? 'uni' : 'mvs';
    }
    if (biosNames.includes('neo-epo.bin') || biosNames.includes('neo-po.bin')) return 'aes';
    if (hasFrontTop) return 'cdf';
    if (hasNeocdBin) return 'cdz';
  }
  return null;
}
