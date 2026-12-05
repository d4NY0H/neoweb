/**
 * Cue sheet + selected track files → streaming VFS.
 *
 * Nothing here reads track data: the VFS maps virtual paths to the user's
 * `File` handles, and the engine reads sectors from them on demand. Only the
 * (tiny) cue sheet is read, normalised and handed over as a new Blob.
 */

import { loadDiscModule } from '../assets';

/** A cue sheet is a few KB; anything far bigger is not one. */
const MAX_CUE_BYTES = 1 << 20;

export interface DiscVfs {
  /** Virtual cue path under the engine's `/disc` root. */
  discPath: string;
  /** Virtual path -> File/Blob handle. */
  files: Map<string, Blob>;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** `FILE` references of a cue sheet, in order of appearance. */
function parseCueFiles(text: string): string[] {
  const files: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*FILE\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(line);
    if (match) files.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return files.filter(Boolean);
}

/**
 * Assemble the VFS from a cue sheet and the Blobs its references resolved to.
 * The cue is normalised first (basenames, per-file relative INDEX times): the
 * core computes byte offsets inside each track file and gets multi-file cues
 * with absolute disc positions wrong otherwise.
 */
async function buildCueVfs(
  cueName: string,
  cueText: string,
  tracks: ReadonlyMap<string, Blob>,
): Promise<DiscVfs> {
  const module = await loadDiscModule();
  if (!module) throw new Error('The disc helper module could not be loaded.');

  const files = new Map<string, Blob>();
  const owners = new Map<string, string>();
  for (const [reference, blob] of tracks) {
    const name = basename(reference);
    const owner = owners.get(name);
    if (owner !== undefined && owner !== reference) {
      throw new Error(
        `The cue sheet references two different files named “${name}” (“${owner}” and “${reference}”). Give the tracks unique names.`,
      );
    }
    owners.set(name, reference);
    files.set(`/disc/${name}`, blob);
  }

  const discPath = `/disc/${basename(cueName)}`;
  files.set(discPath, new Blob([module.normalizeCueSheet(cueText)]));
  return { discPath, files };
}

/**
 * Build the VFS from files the user selected together: one `.cue` plus every
 * track it references. File pickers carry no directory structure, so tracks
 * are matched by basename (case-insensitive).
 */
export async function buildVfsFromFiles(selection: readonly File[]): Promise<DiscVfs> {
  const cues = selection.filter((file) => /\.cue$/i.test(file.name));
  const cue = cues[0];
  if (!cue) {
    throw new Error('No .cue sheet selected. Select the .cue and all its track files together.');
  }
  if (cues.length > 1) {
    throw new Error('More than one .cue sheet selected. Select the files of a single disc.');
  }
  if (cue.size > MAX_CUE_BYTES) {
    throw new Error(`“${cue.name}” is too large to be a cue sheet.`);
  }

  const text = await cue.text();
  const references = parseCueFiles(text);
  if (!references.length) {
    throw new Error(`“${cue.name}” references no track files.`);
  }

  const byName = new Map(selection.map((file) => [file.name.toLowerCase(), file]));
  const tracks = new Map<string, Blob>();
  const missing = new Set<string>();
  for (const reference of references) {
    const file = byName.get(basename(reference).toLowerCase());
    if (file) tracks.set(reference, file);
    else missing.add(basename(reference));
  }
  if (missing.size) {
    const names = [...missing];
    const shown = names.slice(0, 5).join(', ');
    const rest = names.length > 5 ? ` and ${names.length - 5} more` : '';
    throw new Error(
      `${names.length} track file(s) missing: ${shown}${rest}. Select the .cue and all its tracks together.`,
    );
  }
  return buildCueVfs(cue.name, text, tracks);
}
