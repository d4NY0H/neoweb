/**
 * Bounded content sample for the quick-save fingerprint.
 *
 * Lives outside the player view so the cue and CHD branches can be tested with
 * small in-memory files; `save-state.ts` stays import-free.
 */

import { CONTENT_SAMPLE_BYTES, contentDigest } from './save-state.ts';

/** A cue sheet describes the disc and is small enough to hash whole. */
const CUE_NAME = /\.cue$/i;

/**
 * Digest of `file` for the save key.
 *
 * A cartridge's bytes are already in `loaded` (the player read them to boot), so
 * no second read happens. A disc is streamed: the cue sheet is read whole, while
 * a CHD is only sampled at both ends, so a large image costs two 256 KiB reads
 * rather than a full deserialisation.
 */
export async function gameContentDigest(
  file: File | null,
  options: { streamed: boolean; loaded?: Uint8Array },
): Promise<number> {
  if (!file) return 0;
  if (!options.streamed) {
    return contentDigest(options.loaded ?? new Uint8Array(0));
  }
  if (CUE_NAME.test(file.name)) {
    return contentDigest(new Uint8Array(await file.arrayBuffer()));
  }
  const head = new Uint8Array(
    await file.slice(0, CONTENT_SAMPLE_BYTES).arrayBuffer(),
  );
  const tailStart = Math.max(
    CONTENT_SAMPLE_BYTES,
    file.size - CONTENT_SAMPLE_BYTES,
  );
  const tail = new Uint8Array(await file.slice(tailStart).arrayBuffer());
  if (tail.length === 0) return contentDigest(head);
  const sample = new Uint8Array(head.length + tail.length);
  sample.set(head, 0);
  sample.set(tail, head.length);
  return contentDigest(sample);
}
