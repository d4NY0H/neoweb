/**
 * Neo Geo CD asset ingestion.
 *
 * The Geolith core can boot Neo Geo CD images, but the wrapper's original
 * path staged them through miniz inside the wasm heap: the whole ZIP had to
 * fit in memory twice, miniz only decodes store/deflate, and a zip of a zip
 * (a very common BIOS repack) was silently mangled. A wrapper is now rejected
 * with a clear member error instead. Everything in this module runs in
 * JavaScript:
 *
 *  - `normalizeBiosZip()` validates the member names the core expects for the
 *    selected CD system, before the bytes ever reach the core. It never opens
 *    nested archives: a wrapper zip fails the member check with a clear
 *    message, so flat MAME sets are required.
 *  - `prepareUniBiosZip()` picks the newest Universe BIOS of a cartridge set
 *    and hands it to the core under the one name the core loads.
 *  - `extractDiscZipToFs()` streams `.cue`/`.bin` members straight into the
 *    Emscripten MEMFS chunk by chunk, so a 763 MB image costs one copy in the
 *    wasm heap, not two (plus the JS copy of the ZIP the caller already has).
 *
 * Pure functions over `Uint8Array` — no DOM, no engine module — so the same
 * code is used by the SDK in the browser and by the headless CD test in Node.
 */

/* -------------------------------------------------------------- zip reader */

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipFormatError';
  }
}

export type ZipEntry = {
  name: string;
  method: number;
  flags: number;
  /** CRC-32 of the uncompressed data, from the central directory. */
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  /** Absolute offset of the member's first data byte. */
  dataOffset: number;
};

function u64(dv: DataView, off: number): number {
  // wasm32/browser files are nowhere near 2^53 bytes; low+high is exact.
  return dv.getUint32(off, true) + dv.getUint32(off + 4, true) * 0x100000000;
}

function findEndOfCentralDirectory(dv: DataView, len: number): number {
  const limit = Math.max(0, len - 22 - 0xffff);
  for (let i = len - 22; i >= limit; i--) {
    if (dv.getUint32(i, true) === SIG_EOCD) return i;
  }
  return -1;
}

/** Absolute offset of a member's data, from its local file header. */
function localDataOffset(dv: DataView, len: number, localHeaderOffset: number): number {
  if (localHeaderOffset + 30 > len) {
    throw new ZipFormatError('zip: local file header out of range');
  }
  if (dv.getUint32(localHeaderOffset, true) !== SIG_LOCAL) {
    throw new ZipFormatError('zip: bad local file header signature');
  }
  const nameLen = dv.getUint16(localHeaderOffset + 26, true);
  const extraLen = dv.getUint16(localHeaderOffset + 28, true);
  return localHeaderOffset + 30 + nameLen + extraLen;
}

/** Parse the zip64 extended-information extra field (id 0x0001). */
function zip64Extra(
  dv: DataView,
  start: number,
  end: number,
  wantSize: boolean,
): { uncompressed: number; compressed: number; offset: number } {
  let p = start;
  while (p + 4 <= end) {
    const id = dv.getUint16(p, true);
    const size = dv.getUint16(p + 2, true);
    if (p + 4 + size > end) break;
    if (id === 0x0001) {
      let q = p + 4;
      let uncompressed = 0;
      let compressed = 0;
      let offset = 0;
      if (wantSize) {
        uncompressed = u64(dv, q);
        q += 8;
        compressed = u64(dv, q);
        q += 8;
      }
      if (q + 8 <= p + 4 + size) offset = u64(dv, q);
      return { uncompressed, compressed, offset };
    }
    p += 4 + size;
  }
  return { uncompressed: 0, compressed: 0, offset: 0 };
}

/**
 * Read the central directory of a ZIP (including ZIP64), without inflating
 * anything. Throws `ZipFormatError` when the buffer is not a usable ZIP.
 */
export function readZipEntries(zip: Uint8Array): ZipEntry[] {
  if (zip.byteLength < 22) throw new ZipFormatError('zip: file too small');
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const len = zip.byteLength;

  const eocd = findEndOfCentralDirectory(dv, len);
  if (eocd < 0) throw new ZipFormatError('zip: no end-of-central-directory record');

  let totalEntries = dv.getUint16(eocd + 10, true);
  let cdOffset = dv.getUint32(eocd + 16, true);

  if (totalEntries === 0xffff || cdOffset === 0xffffffff) {
    if (eocd - 20 < 0 || dv.getUint32(eocd - 20, true) !== SIG_EOCD64_LOCATOR) {
      throw new ZipFormatError('zip: zip64 end-of-central-directory locator missing');
    }
    const eocd64 = u64(dv, eocd - 20 + 8);
    if (eocd64 + 56 > len || dv.getUint32(eocd64, true) !== SIG_EOCD64) {
      throw new ZipFormatError('zip: zip64 end-of-central-directory record missing');
    }
    totalEntries = u64(dv, eocd64 + 32);
    cdOffset = u64(dv, eocd64 + 48);
  }

  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  let off = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (off + 46 > len || dv.getUint32(off, true) !== SIG_CENTRAL) {
      throw new ZipFormatError(`zip: bad central directory entry #${i}`);
    }
    const flags = dv.getUint16(off + 8, true);
    const method = dv.getUint16(off + 10, true);
    const crc32 = dv.getUint32(off + 16, true);
    let compressedSize = dv.getUint32(off + 20, true);
    let uncompressedSize = dv.getUint32(off + 24, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    let localHeaderOffset = dv.getUint32(off + 42, true);

    const nameStart = off + 46;
    const name = decoder.decode(zip.subarray(nameStart, nameStart + nameLen));

    const zip64 = zip64Extra(
      dv,
      nameStart + nameLen,
      nameStart + nameLen + extraLen,
      uncompressedSize === 0xffffffff || compressedSize === 0xffffffff,
    );
    if (uncompressedSize === 0xffffffff) uncompressedSize = zip64.uncompressed;
    if (compressedSize === 0xffffffff) compressedSize = zip64.compressed;
    if (localHeaderOffset === 0xffffffff) localHeaderOffset = zip64.offset;

    entries.push({
      name,
      method,
      flags,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dataOffset: localDataOffset(dv, len, localHeaderOffset),
    });
    off = nameStart + nameLen + extraLen + commentLen;
  }
  return entries;
}

function compressionLabel(method: number): string {
  switch (method) {
    case METHOD_STORE:
      return 'store';
    case METHOD_DEFLATE:
      return 'deflate';
    case 12:
      return 'bzip2';
    case 14:
      return 'lzma';
    default:
      return `method ${method}`;
  }
}

/**
 * Stream one member's uncompressed bytes. Only `store` and `deflate` are
 * supported (the two methods every normal re-pack uses); bzip2/lzma get a
 * targeted re-pack error instead of a silent skip.
 */
export function zipEntryStream(
  zip: Uint8Array,
  entry: ZipEntry,
): ReadableStream<Uint8Array> {
  if (entry.flags & 1) throw new ZipFormatError('zip: encrypted members are not supported');
  const start = entry.dataOffset;
  const end = start + entry.compressedSize;
  if (end > zip.byteLength) throw new ZipFormatError(`zip: member "${entry.name}" is truncated`);
  const compressed = zip.subarray(start, end);

  const source = (): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (compressed.byteLength) controller.enqueue(compressed);
        controller.close();
      },
    });

  if (entry.method === METHOD_STORE) return source();
  if (entry.method === METHOD_DEFLATE) {
    if (typeof DecompressionStream === 'undefined') {
      throw new ZipFormatError('zip: this runtime has no DecompressionStream (deflate) support');
    }
    const inflate = new DecompressionStream('deflate-raw') as unknown as
      TransformStream<Uint8Array, Uint8Array>;
    return source().pipeThrough(inflate);
  }
  throw new ZipFormatError(
    `zip: member "${entry.name}" uses ${compressionLabel(entry.method)} compression, ` +
      'which is not supported — re-pack with `zip -0` (store) or deflate',
  );
}

/** Read one member fully into memory (cue sheets and other small members). */
export async function readZipEntryBytes(zip: Uint8Array, entry: ZipEntry): Promise<Uint8Array> {
  const reader = zipEntryStream(zip, entry).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  reader.releaseLock();
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) {
    out.set(c, p);
    p += c.byteLength;
  }
  return out;
}

function writeBytesToFs(fs: EmscriptenFS, path: string, bytes: Uint8Array): void {
  const handle = fs.open(path, 'w');
  try {
    if (bytes.byteLength) fs.write(handle, bytes, 0, bytes.byteLength);
  } finally {
    fs.close(handle);
  }
}

function msfToFrames(msf: string): number | null {
  const m = /^(\d+):(\d+):(\d+)$/.exec(msf.trim());
  if (!m) return null;
  return (Number(m[1]) * 60 + Number(m[2])) * 75 + Number(m[3]);
}

function framesToMsf(frames: number): string {
  const f = Math.max(0, frames) % 75;
  const totalSeconds = Math.floor(Math.max(0, frames) / 75);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(f).padStart(2, '0')}`;
}

/**
 * Normalise a cue sheet for the Geolith parser.
 *
 * Two things break otherwise:
 *  - `FILE` entries may point into subdirectory paths, but zip members are
 *    flattened to basenames before they are written to the engine filesystem.
 *  - In multi-file cues the `INDEX` times are absolute disc positions
 *    (Redump style), while the core computes a track's byte offset as
 *    `INDEX 01 * sectorSize` inside the track's own file. Subtracting the
 *    file's first index makes those offsets relative, which is what the parser
 *    expects (and keeps the pregap arithmetic intact).
 */
export function normalizeCueSheet(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let fileStart: number | null = null;
  let lineStartFrames: number | null = null;

  for (const line of lines) {
    const fileMatch = /^(\s*FILE\s+)(?:"([^"]+)"|(\S+))(\s+)(\S+)(.*)$/i.exec(line);
    if (fileMatch) {
      const rawName = fileMatch[2] ?? fileMatch[3] ?? '';
      const base = rawName.split(/[\\/]/).pop() ?? rawName;
      fileStart = null;
      out.push(`${fileMatch[1]}"${base}"${fileMatch[4]}${fileMatch[5]}${fileMatch[6]}`);
      continue;
    }

    const indexMatch = /^(\s*INDEX\s+)(0?[0-9]|1)(\s+)(\d+:\d+:\d+)(.*)$/i.exec(line);
    if (indexMatch) {
      const frames = msfToFrames(indexMatch[4]);
      if (frames === null) {
        out.push(line);
        continue;
      }
      lineStartFrames = frames;
      if (fileStart === null) fileStart = frames;
      const relative = framesToMsf(frames - fileStart);
      out.push(`${indexMatch[1]}${indexMatch[2]}${indexMatch[3]}${relative}${indexMatch[5]}`);
      continue;
    }

    out.push(line);
    void lineStartFrames;
  }
  return out.join('\n');
}

/* ------------------------------------------------------- BIOS normalisation */

/**
 * Member names the core's `geo_bios_load()` expects per CD system.
 *
 * For cdf/cdt the main archive carries the loader ROM; `decideCdAuxBios()`
 * checks whether `000-lo.lo` is in the main archive, since the core extracts
 * it from there when present and from the auxiliary archive only when a
 * second BIOS is supplied. Correct MAME `neocd.zip` and `neocdz.zip` sets
 * include `000-lo.lo`, so a correct CD BIOS needs no second archive.
 */
const CD_BIOS_MEMBERS: Record<string, string[]> = {
  cdf: ['front-sp1.bin'],
  cdt: ['top-sp1.bin'],
  cdz: ['neocd.bin', '000-lo.lo'],
  cdu: ['uni-bioscd33.rom', '000-lo.lo'],
};

const CD_BIOS_ARCHIVE: Record<string, string> = {
  cdf: 'neocd.zip',
  cdt: 'neocd.zip',
  cdz: 'neocdz.zip',
  cdu: 'neocdz.zip',
};

function basename(path: string): string {
  const i = path.lastIndexOf('/');
  return i >= 0 ? path.slice(i + 1) : path;
}

/**
 * Whether a flat BIOS archive contains a member, using the same exact-case
 * basename match as `normalizeBiosZip()`. Returns false for unreadable or
 * non-zip input instead of throwing.
 */
export function biosZipHasMember(zip: Uint8Array, member: string): boolean {
  try {
    return readZipEntries(zip).some((e) => basename(e.name) === member);
  } catch {
    return false;
  }
}

/**
 * Whether a cdf/cdt session needs the auxiliary BIOS load, decided from the
 * normalized main archive and whether `assets.bios2` was supplied. Correct
 * MAME neocd.zip sets include `000-lo.lo` (exact basename), so no auxiliary
 * archive is needed. A main archive missing it is rejected unless bios2
 * supplies `000-lo.lo`; when bios2 is supplied it is still validated and
 * loaded as aux, even if main has l0. Other systems are not handled here and
 * report no aux load.
 */
export type CdAuxBiosDecision =
  | { ok: true; loadAux: boolean }
  | { ok: false; message: string };

export function decideCdAuxBios(
  system: string,
  mainZip: Uint8Array,
  hasBios2: boolean,
): CdAuxBiosDecision {
  if (system !== 'cdf' && system !== 'cdt') return { ok: true, loadAux: false };
  if (hasBios2) return { ok: true, loadAux: true };
  if (biosZipHasMember(mainZip, '000-lo.lo')) {
    return { ok: true, loadAux: false };
  }
  return {
    ok: false,
    message:
      'geolith: the CD front/top loaders need 000-lo.lo — the main neocd.zip does not contain it; pass assets.bios2 = neocdz.zip (or use a MAME neocd.zip that includes 000-lo.lo)',
  };
}

/**
 * Prepare a BIOS archive for a Neo Geo CD system.
 *
 * The archive must be a flat MAME set: it verifies that the members the core
 * will look for are directly present — so the failure is a clear message here
 * instead of a silent `load_bios = 0`. An unreadable archive (no central
 * directory) is rejected rather than passed through.
 */
export async function normalizeBiosZip(
  zip: Uint8Array,
  system: string,
  role: 'main' | 'aux' = 'main',
): Promise<Uint8Array> {
  const expected =
    role === 'aux' ? ['000-lo.lo'] : (CD_BIOS_MEMBERS[system] ?? []);
  if (!expected.length) return zip;

  const names = readZipEntries(zip).map((e) => basename(e.name));
  const missing = expected.filter((m) => !names.includes(m));
  if (missing.length) {
    const archive = role === 'aux' ? 'neocdz.zip' : (CD_BIOS_ARCHIVE[system] ?? 'neocd.zip');
    const unpacked = names.length ? `found: ${names.join(', ')}` : 'the archive has no files';
    throw new Error(
      `geolith: BIOS member(s) ${missing.join(', ')} missing for system "${system}" — ` +
        `expected a MAME ${archive} that contains them (${unpacked}).`,
    );
  }
  return zip;
}

/* ------------------------------------------------------- Universe BIOS */

/**
 * The only Universe BIOS member the core's `geo_bios_load()` extracts for
 * `SYSTEM_UNI`. miniz looks it up at the archive root and ignores case.
 */
export const UNI_BIOS_CORE_MEMBER = 'uni-bios_4_0.rom';

/** `uni-bios_<major>_<minor>[o].rom`; the `o` marks an older build. */
const UNI_BIOS_MEMBER_RE = /^uni-bios_(\d+)_(\d+)(o?)\.rom$/i;

/** One Universe BIOS member of a cartridge BIOS archive. */
export type UniBiosVersion = {
  /** Member name exactly as stored in the archive. */
  member: string;
  major: number;
  minor: number;
  /** `uni-bios_X_Yo.rom`: an older build of the same version number. */
  older: boolean;
  /** Display form, e.g. `4.0` or `2.3o`. */
  label: string;
};

/**
 * Parse a root-level Universe BIOS member name. A name inside a folder is not
 * one: the core looks members up at the archive root only. The CD Universe
 * BIOS (`uni-bioscd33.rom`) does not match.
 */
export function parseUniBiosMember(name: string): UniBiosVersion | null {
  if (name.includes('/') || name.includes('\\')) return null;
  const match = UNI_BIOS_MEMBER_RE.exec(name);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const older = match[3] !== '';
  return {
    member: name,
    major,
    minor,
    older,
    label: `${major}.${minor}${older ? 'o' : ''}`,
  };
}

/**
 * The newest Universe BIOS among the member names: by major, then minor, and
 * a plain `X_Y` beats the older `X_Yo` build of the same number. Versions
 * newer than 4.0 are picked the same way. Null when there is none.
 */
export function newestUniBios(names: Iterable<string>): UniBiosVersion | null {
  let best: UniBiosVersion | null = null;
  for (const name of names) {
    const version = parseUniBiosMember(name);
    if (!version) continue;
    if (
      !best ||
      version.major > best.major ||
      (version.major === best.major && version.minor > best.minor) ||
      (version.major === best.major &&
        version.minor === best.minor &&
        best.older &&
        !version.older)
    ) {
      best = version;
    }
  }
  return best;
}

/**
 * Rebuild a zip with renamed members, copying every member's compressed bytes
 * unchanged (method, CRC and sizes come from the central directory). Members
 * mapped to null are left out. A new buffer is returned; the input is never
 * modified.
 */
function renameZipMembers(
  zip: Uint8Array,
  entries: readonly ZipEntry[],
  rename: (entry: ZipEntry) => string | null,
): Uint8Array {
  const encoder = new TextEncoder();
  const kept: { entry: ZipEntry; name: Uint8Array; utf8: boolean }[] = [];
  for (const entry of entries) {
    const name = rename(entry);
    if (name === null) continue;
    if (
      entry.compressedSize > 0xfffffffe ||
      entry.uncompressedSize > 0xfffffffe ||
      entry.dataOffset + entry.compressedSize > zip.byteLength
    ) {
      throw new ZipFormatError(`zip: member "${entry.name}" is out of range`);
    }
    kept.push({ entry, name: encoder.encode(name), utf8: /[^\x00-\x7f]/.test(name) });
  }

  let localSize = 0;
  let centralSize = 0;
  for (const { entry, name } of kept) {
    localSize += 30 + name.length + entry.compressedSize;
    centralSize += 46 + name.length;
  }
  const out = new Uint8Array(localSize + centralSize + 22);
  const dv = new DataView(out.buffer);
  const offsets: number[] = [];
  let p = 0;
  // Sizes live in the headers below, so no data descriptor (bit 3) follows.
  const flagsOf = (entry: ZipEntry, utf8: boolean): number =>
    (entry.flags & ~0x0008 & ~0x0800) | (utf8 ? 0x0800 : 0);
  for (const { entry, name, utf8 } of kept) {
    offsets.push(p);
    dv.setUint32(p, SIG_LOCAL, true);
    dv.setUint16(p + 4, 20, true);
    dv.setUint16(p + 6, flagsOf(entry, utf8), true);
    dv.setUint16(p + 8, entry.method, true);
    dv.setUint32(p + 14, entry.crc32, true);
    dv.setUint32(p + 18, entry.compressedSize, true);
    dv.setUint32(p + 22, entry.uncompressedSize, true);
    dv.setUint16(p + 26, name.length, true);
    out.set(name, p + 30);
    p += 30 + name.length;
    out.set(zip.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize), p);
    p += entry.compressedSize;
  }
  const centralStart = p;
  kept.forEach(({ entry, name, utf8 }, index) => {
    dv.setUint32(p, SIG_CENTRAL, true);
    dv.setUint16(p + 4, 20, true);
    dv.setUint16(p + 6, 20, true);
    dv.setUint16(p + 8, flagsOf(entry, utf8), true);
    dv.setUint16(p + 10, entry.method, true);
    dv.setUint32(p + 16, entry.crc32, true);
    dv.setUint32(p + 20, entry.compressedSize, true);
    dv.setUint32(p + 24, entry.uncompressedSize, true);
    dv.setUint16(p + 28, name.length, true);
    dv.setUint32(p + 42, offsets[index], true);
    out.set(name, p + 46);
    p += 46 + name.length;
  });
  dv.setUint32(p, SIG_EOCD, true);
  dv.setUint16(p + 8, kept.length, true);
  dv.setUint16(p + 10, kept.length, true);
  dv.setUint32(p + 12, p - centralStart, true);
  dv.setUint32(p + 16, centralStart, true);
  return out;
}

/**
 * Prepare a cartridge BIOS archive for the Universe BIOS system.
 *
 * Any Universe BIOS version is valid; the newest one in the archive is used.
 * The core loads exactly `uni-bios_4_0.rom`, so when the newest member has
 * another name, an in-memory copy of the archive is returned in which that
 * member carries the core's name (a `uni-bios_4_0.rom` that is not the newest
 * is left out). The member bytes are copied unchanged and the caller's buffer
 * is never modified. Throws when the archive holds no Universe BIOS.
 */
export function prepareUniBiosZip(zip: Uint8Array): {
  zip: Uint8Array;
  bios: UniBiosVersion;
} {
  const entries = readZipEntries(zip);
  const bios = newestUniBios(entries.map((entry) => entry.name));
  if (!bios) {
    const found = entries.map((entry) => entry.name);
    throw new Error(
      'geolith: no Universe BIOS (uni-bios_*.rom) in the BIOS archive — ' +
        'expected a MAME neogeo.zip that contains one ' +
        `(${found.length ? `found: ${found.join(', ')}` : 'the archive has no files'}).`,
    );
  }
  if (bios.member.toLowerCase() === UNI_BIOS_CORE_MEMBER) return { zip, bios };
  const renamed = renameZipMembers(zip, entries, (entry) => {
    if (entry.name === bios.member) return UNI_BIOS_CORE_MEMBER;
    if (entry.name.toLowerCase() === UNI_BIOS_CORE_MEMBER) return null;
    return entry.name;
  });
  return { zip: renamed, bios };
}

/* --------------------------------------------------------- disc ingestion */

/** Minimal structural view of Emscripten's `FS` runtime object. */
export type EmscriptenFS = {
  mkdir(path: string): void;
  open(path: string, flags: string): unknown;
  write(stream: unknown, buffer: Uint8Array, offset: number, length: number): void;
  close(stream: unknown): void;
  /** Cleanup hooks (Emscripten's FS), used when a CD session is destroyed. */
  readdir?(path: string): string[];
  unlink?(path: string): void;
  rmdir?(path: string): void;
};

function mkdirp(fs: EmscriptenFS, path: string): void {
  const parts = path.split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur += `/${part}`;
    try {
      fs.mkdir(cur);
    } catch {
      // already exists (or MEMFS refuses duplicates): keep going
    }
  }
}

async function writeStreamToFs(
  fs: EmscriptenFS,
  path: string,
  stream: ReadableStream<Uint8Array>,
): Promise<void> {
  const handle = fs.open(path, 'w');
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        fs.write(handle, value, 0, value.byteLength);
      }
    }
  } finally {
    reader.releaseLock();
    fs.close(handle);
  }
}

/**
 * Extract a `disc.zip` (or any zip of `.cue`/`.bin`/`.iso`) into the Emscripten
 * filesystem so `geo_disc_open()` can read it through the core's stdio VFS.
 *
 * Members are flattened to their basename, matching the shim's historical
 * behaviour: cue sheets written by `chdman`/`bchunk`/Redump reference the
 * binary by file name, and a flat layout is what the core's path resolution
 * expects. Returns the names written (for UI/error messages).
 */
export async function extractDiscZipToFs(
  fs: EmscriptenFS,
  zip: Uint8Array,
  dir = '/disc',
): Promise<string[]> {
  const entries = readZipEntries(zip);
  const files = entries.filter(
    (e) => !e.name.endsWith('/') && !e.name.startsWith('__MACOSX/'),
  );
  if (!files.length) throw new ZipFormatError('zip: archive contains no files');

  mkdirp(fs, dir);
  const written: string[] = [];
  for (const entry of files) {
    const name = basename(entry.name);
    if (!name) continue;
    const path = `${dir}/${name}`;
    if (/\.cue$/i.test(name)) {
      // Small text file: decode, normalise (basenames + relative indexes) and
      // write the result instead of the original bytes.
      const raw = await readZipEntryBytes(zip, entry);
      const text = new TextDecoder('utf-8').decode(raw);
      const rewritten = new TextEncoder().encode(normalizeCueSheet(text));
      writeBytesToFs(fs, path, rewritten);
    } else {
      await writeStreamToFs(fs, path, zipEntryStream(zip, entry));
    }
    written.push(name);
  }
  if (!written.some((n) => /\.cue$/i.test(n))) {
    throw new ZipFormatError(
      `zip: no .cue sheet inside the archive (found: ${written.join(', ') || 'nothing'}) — ` +
        'Neo Geo CD images must be a .cue plus its .bin track file(s)',
    );
  }
  return written;
}

/** Total uncompressed size of a zip's members — used for progress/limits. */
export function zipUncompressedSize(zip: Uint8Array): number {
  return readZipEntries(zip).reduce((sum, e) => sum + e.uncompressedSize, 0);
}
