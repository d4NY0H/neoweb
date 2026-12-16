#!/usr/bin/env node
/* Headless CDDA speed check: boot a Neo Geo CD disc at several output sample
   rates and require the CD audio to be consumed at the same speed at each.

   The core pulls CDDA on demand from the mixer, so playing CD music too fast
   reads the disc faster. The check counts reads of the disc image (MEMFS
   read calls) per emulated second in a window where CD music plays and
   requires every rate to match the 44100 Hz run within 2 %. It needs a disc
   whose music is playing in that window without input; the free homebrew
   Tumble Pop CHD plays its attract music from about frame 3600 on.

   Usage:
     node scripts/cdda-rate-test.mjs <disc.chd> <bios.zip> [frames] [window] [rates]

   frames defaults to 7200 (~2 min emulated), window to the last 3000 frames,
   rates to 44100,48000,96000. The assets are user-supplied and must not be
   committed; the check stays out of `npm test` for that reason.
*/

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const discPath = process.argv[2];
const biosPath = process.argv[3];
const FRAMES = Number(process.argv[4] ?? 7200);
const WINDOW = Number(process.argv[5] ?? 3000);
const RATES = (process.argv[6] ?? '44100,48000,96000').split(',').map(Number);
const SYSTEM = 5; // SYSTEM_CDZ
const FPS = 59.599484; // FRAMERATE_AES, used by all CD systems
const TOLERANCE = 0.02;
const MIN_READS = 100; // a window without CD music reads (almost) nothing

if (!discPath || !biosPath || !/\.chd$/i.test(discPath) || WINDOW > FRAMES) {
  console.error(
    'usage: node scripts/cdda-rate-test.mjs <disc.chd> <bios.zip> [frames] [window] [rates]',
  );
  process.exit(2);
}

const require = createRequire(import.meta.url);
const cjsCopy = path.join(root, '.tmp/geolith.cddarate.cjs');
fs.mkdirSync(path.dirname(cjsCopy), { recursive: true });
fs.copyFileSync(path.join(root, 'dist/geolith/geolith.js'), cjsCopy);
const createGeolithModule = require(cjsCopy);
const disc = await import(pathToFileURL(path.join(root, 'dist/geolith/geolith.disc.js')).href);

const rawBios = new Uint8Array(fs.readFileSync(biosPath));
const discBytes = new Uint8Array(fs.readFileSync(discPath));
const bios = await disc.normalizeBiosZip(rawBios, 'cdz', 'main');

async function run(rate) {
  const mod = await createGeolithModule({
    locateFile: (p) => path.join(root, 'dist/geolith', p),
  });
  mod._geowasm_set_loglevel(3);
  mod._geowasm_setup(SYSTEM, 0, rate, 0);
  mod._geowasm_set_dips(0, 0);
  let ptr = mod._malloc(bios.length);
  mod.HEAPU8.set(bios, ptr);
  const biosOk = mod._geowasm_load_bios(ptr, bios.length);
  mod._free(ptr);
  if (!biosOk) throw new Error('BIOS load failed');

  try {
    mod.FS.mkdir('/disc');
  } catch {
    // already exists
  }
  mod.FS.writeFile('/disc/disc.chd', discBytes);
  const name = new TextEncoder().encode('disc.chd\0');
  ptr = mod._malloc(name.length);
  mod.HEAPU8.set(name, ptr);
  const opened = mod._geowasm_disc_open(ptr);
  mod._free(ptr);
  if (!opened) throw new Error('disc open failed');

  let reads = 0;
  const origRead = mod.FS.read;
  mod.FS.read = function (stream, ...rest) {
    if (stream?.path?.endsWith('.chd')) reads++;
    return origRead.call(this, stream, ...rest);
  };

  mod._geowasm_reset(1);
  let samps = 0;
  let windowReads = 0;
  for (let f = 0; f < FRAMES; f++) {
    if (f === FRAMES - WINDOW) windowReads = reads;
    const n = mod._geowasm_exec();
    if (f >= FRAMES - WINDOW) samps += n;
  }
  windowReads = reads - windowReads;
  return {
    rate,
    perSecond: (windowReads * FPS) / WINDOW,
    windowReads,
    framesPerExec: samps / 2 / WINDOW,
  };
}

let failed = false;
let base = null;
for (const rate of RATES) {
  const r = await run(rate);
  if (base === null) base = r;
  const ratio = r.perSecond / base.perSecond;
  const ok = r.windowReads >= MIN_READS && Math.abs(ratio - 1) <= TOLERANCE;
  if (!ok) failed = true;
  console.log(
    `${String(rate).padStart(6)} Hz: ${r.windowReads} disc reads in ${WINDOW} frames ` +
      `(${r.perSecond.toFixed(2)}/s, x${ratio.toFixed(4)} of ${base.rate} Hz), ` +
      `${r.framesPerExec.toFixed(1)} output frames/exec ${ok ? 'ok' : 'FAIL'}`,
  );
}
discBytes.fill(0);
if (failed) {
  console.error(
    `CDDA RATE TEST FAIL: CD reads per emulated second differ by more than ` +
      `${TOLERANCE * 100} % (or fewer than ${MIN_READS} reads: no CD music in the window)`,
  );
  process.exit(1);
}
console.log('CDDA RATE TEST PASS');
