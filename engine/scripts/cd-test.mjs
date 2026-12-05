#!/usr/bin/env node
/* Headless Neo Geo CD test: stage a cue/bin zip into MEMFS via the same JS
   ingestion code the SDK uses, boot the CDZ BIOS, run frames and dump frames.

   Usage:
     node scripts/cd-test.mjs <disc.zip|disc.chd> <bios.zip|neocdz.zip> [system] [frames]

   system defaults to 5 (CDZ); frames defaults to 3000 (~50 s of emulated time).
   Frames are written to /tmp/cdtest-out/frame_<n>.ppm for inspection.

   The assets are user-supplied and must not be committed.
*/

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const discPath = process.argv[2];
const biosPath = process.argv[3];
const system = Number(process.argv[4] ?? 5); // SYSTEM_CDZ
const FRAMES = Number(process.argv[5] ?? 3000);
const bios2Path = process.argv[6]; // cdf/cdt: neocdz.zip supplying 000-lo.lo
if (!discPath || !biosPath) {
  console.error('usage: node scripts/cd-test.mjs <disc.zip> <bios.zip> [system] [frames]');
  process.exit(2);
}

const SAMPLERATE = 48000;
const OUT_DIR = '/tmp/cdtest-out';
const SYSTEM_NAMES = { 3: 'cdf', 4: 'cdt', 5: 'cdz', 6: 'cdu' };

/* package.json declares "type": "module": require() the UMD loader via a .cjs
   copy so locateFile still resolves the wasm from dist/geolith. */
const require = createRequire(import.meta.url);
const cjsCopy = path.join(root, '.tmp/geolith.cdtest.cjs');
fs.mkdirSync(path.dirname(cjsCopy), { recursive: true });
fs.copyFileSync(path.join(root, 'dist/geolith/geolith.js'), cjsCopy);
const createGeolithModule = require(cjsCopy);

const disc = await import(
  pathToFileURL(path.join(root, 'dist/geolith/geolith.disc.js')).href
);

function writePpm(file, rgba, w, h) {
  const header = Buffer.from(`P6\n${w} ${h}\n255\n`);
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  fs.writeFileSync(file, Buffer.concat([header, rgb]));
}

async function main() {
  const mod = await createGeolithModule({
    locateFile: (p) => path.join(root, 'dist/geolith', p),
  });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const rawBios = new Uint8Array(fs.readFileSync(biosPath));
  const bios = await disc.normalizeBiosZip(
    rawBios,
    SYSTEM_NAMES[system] ?? 'cdz',
    'main',
  );
  console.log(`bios: ${rawBios.length} -> ${bios.length} bytes (normalised)`);

  mod._geowasm_set_loglevel(1);
  mod._geowasm_setup(system, 0 /* US */, SAMPLERATE, 0);
  mod._geowasm_set_dips(0, 0);

  const biosPtr = mod._malloc(bios.length);
  mod.HEAPU8.set(bios, biosPtr);
  const biosOk = mod._geowasm_load_bios(biosPtr, bios.length);
  mod._free(biosPtr);
  if (!biosOk) throw new Error('BIOS load failed');
  console.log('bios loaded');

  if (bios2Path) {
    const rawAux = new Uint8Array(fs.readFileSync(bios2Path));
    const aux = await disc.normalizeBiosZip(rawAux, SYSTEM_NAMES[system] ?? 'cdf', 'aux');
    const auxPtr = mod._malloc(aux.length);
    mod.HEAPU8.set(aux, auxPtr);
    const auxOk = mod._geowasm_load_bios_aux(auxPtr, aux.length);
    mod._free(auxPtr);
    if (!auxOk) throw new Error('auxiliary BIOS load failed');
    console.log('auxiliary bios loaded');
  }

  let opened = 0;
  if (/\.chd$/i.test(discPath)) {
    // CHD: stage the single file into MEMFS and open it directly (the core
    // detects the `.chd` extension and wires geo_chd through geo_vfs/stdio).
    const bytes = new Uint8Array(fs.readFileSync(discPath));
    const chdName = path.basename(discPath);
    try {
      mod.FS.mkdir('/disc');
    } catch {
      // already exists
    }
    const tStage = Date.now();
    mod.FS.writeFile(`/disc/${chdName}`, bytes);
    console.log(`staged chd ${bytes.length} bytes in ${Date.now() - tStage} ms`);
    const nameBytes = new TextEncoder().encode(`${chdName}\0`);
    const namePtr = mod._malloc(nameBytes.length);
    mod.HEAPU8.set(nameBytes, namePtr);
    opened = mod._geowasm_disc_open(namePtr);
    mod._free(namePtr);
    bytes.fill(0);
  } else {
    const zip = new Uint8Array(fs.readFileSync(discPath));
    console.log(`disc zip: ${zip.length} bytes, uncompressed ${disc.zipUncompressedSize(zip)}`);
    const tStage = Date.now();
    const names = await disc.extractDiscZipToFs(mod.FS, zip, '/disc');
    zip.fill(0); // drop the JS copy's pages early
    console.log(`staged ${names.length} file(s) in ${Date.now() - tStage} ms: ${names.join(', ')}`);
    opened = mod._geowasm_disc_open_auto();
  }

  if (!opened) throw new Error('disc open failed');
  console.log('disc opened; resetting');
  mod._geowasm_reset(1);

  const expectedSamps = Math.floor(SAMPLERATE / 59.599484) * 2;
  let samps = 0;
  const checkpoints = new Set([60, 300, 900, 1800, FRAMES]);
  const t0 = Date.now();
  for (let f = 1; f <= FRAMES; f++) {
    samps += mod._geowasm_exec();
    if (checkpoints.has(f)) {
      // Re-read HEAPU8 every time: memory growth invalidates cached views.
      const ptr = mod._geowasm_frame_rgba(8, 24, 304, 224);
      const frame = mod.HEAPU8.subarray(ptr, ptr + 304 * 224 * 4);
      const colors = new Set();
      let nonBlack = 0;
      for (let i = 0; i < frame.length; i += 4) {
        const v = (frame[i] << 16) | (frame[i + 1] << 8) | frame[i + 2];
        colors.add(v);
        if (v !== 0) nonBlack++;
      }
      const aptr = mod._geowasm_audio_ptr();
      const audioSamp = mod._geowasm_exec(); // one extra frame: cheap energy probe
      const nSamp = audioSamp;
      const audio = mod.HEAP16.subarray(aptr >> 1, (aptr >> 1) + nSamp);
      let energy = 0;
      for (let i = 0; i < audio.length; i++) energy += Math.abs(audio[i]);
      const hex = [...colors]
        .slice(0, 5)
        .map((v) => v.toString(16).padStart(6, '0'))
        .join(',');
      console.log(
        `frame ${f}: ${colors.size} colours, ${nonBlack} non-black pixels, ` +
          `audio energy ${energy} (e.g. ${hex})`,
      );
      writePpm(path.join(OUT_DIR, `frame_${String(f).padStart(4, '0')}.ppm`), frame, 304, 224);
    }
  }
  const ms = Date.now() - t0;
  const avg = samps / FRAMES;
  console.log(
    `ran ${FRAMES} frames in ${ms} ms (${Math.round((FRAMES / ms) * 1000)} fps), ` +
      `${avg.toFixed(1)} int16/frame (expected ~${expectedSamps})`,
  );
  if (Math.abs(avg - expectedSamps) > 8) throw new Error('audio rate mismatch');
  if (ms > FRAMES * 16.9) throw new Error('emulation slower than realtime');
  console.log(`SMOKE TEST PASS — frames in ${OUT_DIR}`);
}

main().catch((err) => {
  console.error('CD TEST FAIL:', err.message);
  process.exit(1);
});
