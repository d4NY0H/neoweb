/**
 * Shim audio buffer safety and build pin hygiene.
 *
 * Upstream geo_mixer.c mixes CD audio through a fixed 2048-value buffer, which
 * overflows on CD systems above ~60.6 kHz. The shim replaces that output stage
 * with buffers sized for the highest AudioContext rate; these pins keep the
 * override and its sizing in place. The overflow itself was checked with an
 * ASan build of the wasm at 96/192/768 kHz (see CHANGELOG, Unreleased).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');
const shim = read('engine/scripts/shim/geo_shim.c');
const buildScript = read('engine/scripts/build-geolith.sh');

// geo.h framerates (Geolith 0.5.1).
const FRAMERATE_AES = 59.599484;
const FRAMERATE_MVS = 59.185606;

// Mirror of geowasm_setup + shim_mixer_resamp: stereo frames per exec.
function framesPerExec(rate, framerate) {
  const mixrate = Math.floor(rate * 60 / framerate + 0.5);
  return Math.floor(mixrate / framerate);
}

test('shim CD mix buffer is sized for the highest accepted rate', () => {
  const maxRate = Number(shim.match(/#define SHIM_MAX_SAMPLERATE (\d+)/)?.[1]);
  assert.equal(maxRate, 768000);
  assert.match(
    shim,
    /#define SHIM_MAX_FRAME_SAMPS \(SHIM_MAX_SAMPLERATE \* 60 \/ 59 \/ 59 \+ 2\)/,
  );
  const maxFrames = Math.floor(Math.floor(maxRate * 60 / 59) / 59) + 2;
  for (const rate of [44100, 48000, 60623, 88200, 96000, 176400, 192000, 384000, maxRate]) {
    for (const fr of [FRAMERATE_AES, FRAMERATE_MVS]) {
      assert.ok(framesPerExec(rate, fr) <= maxFrames, `${rate} Hz @ ${fr}`);
    }
  }
  // Upstream's 1024-frame cddabuf is what overflowed above ~60.6 kHz.
  assert.ok(framesPerExec(60623, FRAMERATE_AES) <= 1024);
  assert.ok(framesPerExec(96000, FRAMERATE_AES) > 1024);

  assert.match(shim, /static int16_t abuf\[SHIM_MAX_FRAME_SAMPS \* 2\];/);
  assert.match(shim, /static int16_t shim_cddabuf\[SHIM_MAX_FRAME_SAMPS \* 2\];/);
  assert.match(shim, /geo_cd_read_cdda\(shim_cddabuf, outsamps\);/);
  assert.match(shim, /if \(outsamps > SHIM_MAX_FRAME_SAMPS\)\s*outsamps = SHIM_MAX_FRAME_SAMPS;/);
  assert.match(shim, /if \(samplerate > SHIM_MAX_SAMPLERATE\) \{/);
});

test('shim installs its own output stage after the upstream mixer init', () => {
  const setup = shim.slice(
    shim.indexOf('KEEPALIVE void geowasm_setup('),
    shim.indexOf('KEEPALIVE int geowasm_load_bios('),
  );
  const init = setup.indexOf('geo_mixer_init();');
  const swap = setup.indexOf('geo_mixer_output = &shim_mixer_resamp;');
  assert.ok(init > 0 && swap > init, 'override follows geo_mixer_init');
  assert.match(setup, /geo_mixer_deinit\(\);/);
  assert.match(setup, /shim_resampler = speex_resampler_init\(2, SHIM_SAMPLERATE_YM2610,/);
  assert.match(shim, /#define SHIM_SAMPLERATE_YM2610 56319/);
  assert.doesNotMatch(shim, /geo_mixer_set_raw\(\s*\w/, 'never re-selects an upstream output');
});

test('libchdr is force-reset to its pin like the core', () => {
  for (const dir of ['SRC_DIR', 'CHDR_DIR']) {
    const ref = dir === 'SRC_DIR' ? 'GEOLITH_REF' : 'LIBCHDR_REF';
    assert.match(
      buildScript,
      new RegExp(`git -C "\\$\\{${dir}\\}" checkout --quiet --force --detach "\\$\\{${ref}\\}"`),
    );
    assert.match(
      buildScript,
      new RegExp(`git -C "\\$\\{${dir}\\}" reset --hard --quiet "\\$\\{${ref}\\}"`),
    );
  }
});

test('the wasm is built with link-time optimisation, path-independent', () => {
  assert.match(buildScript, /^LTO="\$\{GEOLITH_LTO--flto\}"$/m);
  // Every compile (core, libchdr, shim, the separate geo_cue.o) uses CFLAGS,
  // and the link uses LDFLAGS; both need the flag or LTO silently drops out.
  for (const array of ['CFLAGS', 'LDFLAGS']) {
    assert.match(
      buildScript,
      new RegExp(`${array}=\\(\\n    "\\$\\{OPT\\}"\\n    \\$\\{LTO:\\+"\\$\\{LTO\\}"\\}\\n`),
      array,
    );
  }
  assert.match(buildScript, /emcc "\$\{CFLAGS\[@\]\}" "\$\{DRFLAC_RENAMES\[@\]\}" -c src\/geo_cue\.c/);
  assert.match(buildScript, /-ffile-prefix-map="\$\{SRC_DIR\}"=\/geolith/);
  assert.match(buildScript, /-ffile-prefix-map="\$\{CHDR_DIR\}"=\/libchdr/);
});

test('unused geowasm_disc_unzip export is gone', () => {
  assert.doesNotMatch(shim, /geowasm_disc_unzip|mz_zip_/);
  assert.doesNotMatch(read('engine/src/geolith.sdk.ts'), /disc_unzip/);
  assert.doesNotMatch(read('app/public/engine/geolith.js'), /disc_unzip/);
  assert.doesNotMatch(read('app/public/engine/geolith.esm.js'), /disc_unzip/);
  const wasm = fs.readFileSync(path.join(repoRoot, 'app/public/engine/geolith.wasm'));
  assert.equal(wasm.includes(Buffer.from('geowasm_disc_unzip')), false);
});
