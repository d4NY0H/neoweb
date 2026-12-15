/**
 * CD loading fast-forward contract pins.
 *
 * The SDK fast-forward machine is a closure inside load() and needs real CD
 * assets to exercise end to end, so the trigger decision is tested through
 * the pure helper the SDK imports (`engine/src/geolith.cdskip.ts`) and the
 * runtime rules (game-start gate, rendered frames, no events, budget/cooldown,
 * reset/error cleanup) are pinned against the source and shipped artifacts.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CORE_PATCH_PATH,
  runGitApply,
  writeSyntheticPinTree,
} from './geolith-patch-fixture.mjs';
import * as cdSkipModule from '../../engine/src/geolith.cdskip.ts';
import {
  CD_SKIP_CALM_FRAMES,
  CD_SKIP_COOLDOWN_FRAMES,
  CD_SKIP_IDLE_FRAMES,
  CD_SKIP_MAX_FRAMES,
  noteCdSkipNormalFrame,
} from '../../engine/src/geolith.cdskip.ts';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const sdk = fs.readFileSync(
  path.join(repoRoot, 'engine/src/geolith.sdk.ts'),
  'utf8',
);
const triggerSource = fs.readFileSync(
  path.join(repoRoot, 'engine/src/geolith.cdskip.ts'),
  'utf8',
);
const shim = fs.readFileSync(
  path.join(repoRoot, 'engine/scripts/shim/geo_shim.c'),
  'utf8',
);
const buildScript = fs.readFileSync(
  path.join(repoRoot, 'engine/scripts/build-geolith.sh'),
  'utf8',
);
const patch = fs.readFileSync(CORE_PATCH_PATH, 'utf8');

const baseState = (overrides = {}) => ({
  cooldown: 0,
  skippedFrames: 0,
  aborted: false,
  ...overrides,
});

test('CD fast-forward starts on the first decoded sector once the game started', () => {
  assert.equal('CD_SKIP_WARMUP_FRAMES' in cdSkipModule, false);
  assert.equal(CD_SKIP_IDLE_FRAMES, 30);
  assert.equal(CD_SKIP_MAX_FRAMES, 3600);
  assert.equal(CD_SKIP_COOLDOWN_FRAMES, 300);
  assert.equal(CD_SKIP_CALM_FRAMES, 600);

  // No warm-up streak: a decoded sector starts immediately once gameStarted.
  const immediate = noteCdSkipNormalFrame(baseState(), true, true);
  assert.equal(immediate.start, true);
  assert.equal(immediate.exhausted, false);
  assert.equal('streak' in immediate.next, false);

  // BIOS boot / CD player reads (gameStarted=false, even when the CDZ BIOS
  // has already selected vectable=1) never start fast-forward across a long
  // decoded burst.
  let state = baseState();
  for (let i = 0; i < 100; i++) {
    const result = noteCdSkipNormalFrame(state, true, false);
    assert.equal(result.start, false);
    state = result.next;
  }

  // A started game with no decoded sector on the last frame does not start.
  assert.equal(noteCdSkipNormalFrame(baseState(), false, true).start, false);

  // The game-start gate allows the very next decoded frame to start.
  assert.equal(noteCdSkipNormalFrame(baseState(), true, true).start, true);
});

test('CD fast-forward cooldown and rolling budget block the trigger', () => {
  // Cooldown takes precedence over the budget and the start gate.
  let state = baseState({
    cooldown: 2,
    skippedFrames: CD_SKIP_MAX_FRAMES,
    aborted: true,
  });
  let result = noteCdSkipNormalFrame(state, true, true);
  assert.deepEqual(
    { start: result.start, exhausted: result.exhausted, cooldown: result.next.cooldown },
    { start: false, exhausted: false, cooldown: 1 },
  );
  assert.equal(result.next.aborted, true);
  state = result.next;
  result = noteCdSkipNormalFrame(state, true, true);
  assert.equal(result.start, false);
  assert.equal(result.next.cooldown, 0);

  // Budget exhaustion enters cooldown with aborted set, never starts.
  const capped = noteCdSkipNormalFrame(
    baseState({ skippedFrames: CD_SKIP_MAX_FRAMES }),
    true,
    true,
  );
  assert.equal(capped.start, false);
  assert.equal(capped.exhausted, true);
  assert.equal(capped.next.cooldown, CD_SKIP_COOLDOWN_FRAMES);
  assert.equal(capped.next.aborted, true);

  // Decoded in-game frames resume only once the cooldown reaches zero.
  state = baseState({ cooldown: 2 });
  result = noteCdSkipNormalFrame(state, true, true);
  assert.equal(result.start, false);
  state = result.next;
  result = noteCdSkipNormalFrame(state, true, true);
  assert.equal(result.start, false);
  state = result.next;
  result = noteCdSkipNormalFrame(state, true, true);
  assert.equal(result.start, true);
});

test('SDK gates fast-forward on gameStarted and decoded, with no warm-up or events', () => {
  const slotStart = sdk.indexOf('const runCdSkipSlot = ');
  const slotEnd = sdk.indexOf('const runFrames = ', slotStart);
  assert.ok(slotStart > 0 && slotEnd > slotStart);
  const slotBody = sdk.slice(slotStart, slotEnd);
  assert.match(
    slotBody,
    /const decision = noteCdSkipNormalFrame\(\s*cdSkip,\s*mod\._geowasm_cd_sector_decoded\(\) !== 0,\s*mod\._geowasm_cd_game_started\(\) !== 0,?\s*\);/,
  );

  assert.doesNotMatch(sdk, /'cd-skip'/);
  assert.doesNotMatch(sdk, /CD_SKIP_WARMUP_FRAMES|\.streak\b|\bstreak\s*:\s*\d/);
  assert.doesNotMatch(
    triggerSource,
    /CD_SKIP_WARMUP_FRAMES|\.streak\b|\bstreak\s*:\s*\d/,
  );

  const pauseStart = sdk.lastIndexOf('    pause() {');
  const resumeStart = sdk.lastIndexOf('    resume() {');
  const resetStart = sdk.lastIndexOf('    reset() {');
  assert.ok(
    pauseStart > 0 && resumeStart > pauseStart && resetStart > resumeStart,
  );
  const pauseBody = sdk.slice(pauseStart, resumeStart);
  const resumeBody = sdk.slice(resumeStart, resetStart);
  assert.doesNotMatch(pauseBody, /cd-skip/);
  assert.doesNotMatch(resumeBody, /cd-skip/);
  assert.match(
    resumeBody,
    /if \(cdSkipAvailable && cdSkip\.active\) scheduleCdSkipPump\(\)/,
  );
});

test('fast-forward renders every frame and keeps skip_render(0) on all transitions', () => {
  assert.doesNotMatch(sdk, /clear_frame/);
  assert.doesNotMatch(shim, /geowasm_clear_frame/);

  // Shim exposes the core's vector-table getter.
  assert.match(
    shim,
    /KEEPALIVE int geowasm_cd_game_started\(void\)\s*\{\s*return geo_cd_game_started\(\);\s*\}/,
  );

  // Core patch adds the vectable getter and the game-start gate (Program RAM
  // vectors selected + at least two game vector-table PRAM pointers; the BIOS
  // copies its own vectors into Program RAM at boot, so vectable alone is not
  // enough). The behavioral proof compiles the shipped inline helper below.
  assert.match(patch, /\+\+\+ b\/src\/geo_cd\.c/);
  assert.match(patch, /\+\+\+ b\/src\/geo_cd\.h/);
  assert.match(patch, /\+int geo_cd_vector_table_is_cart\(void\) \{/);
  assert.match(patch, /\+    return vectable != 0;/);
  assert.match(patch, /\+static inline int geo_cd_game_started_pred\(/);
  assert.match(
    patch,
    /\+    return vectable != 0 && geo_cd_game_vectors_active\(pram\);/,
  );
  assert.match(
    patch,
    /\+int geo_cd_game_started\(void\) \{\n\+    return geo_cd_game_started_pred\(vectable, pram\);/,
  );

  // Build script applies tracked patches after a forced reset to the pin.
  assert.match(buildScript, /PATCH_DIR="\$\{PROJECT_DIR\}\/scripts\/patches"/);
  assert.match(buildScript, /git -C "\$\{SRC_DIR\}" reset --hard --quiet "\$\{GEOLITH_REF\}"/);
  assert.match(buildScript, /git -C "\$\{SRC_DIR\}" apply --check "\$\{patch\}"/);
  assert.match(buildScript, /git -C "\$\{SRC_DIR\}" apply --whitespace=nowarn "\$\{patch\}"/);

  const sliceBetween = (from, to) => {
    const start = sdk.indexOf(from);
    const end = sdk.indexOf(to, start);
    assert.ok(start > 0 && end > start, `expected ${from} before ${to}`);
    return sdk.slice(start, end);
  };

  // Start of fast-forward restores skip_render(0) and does not set skip 1.
  const slotBody = sliceBetween('const runCdSkipSlot = ', 'const runFrames = ');
  assert.match(slotBody, /mod\._geowasm_skip_render\(0\);/);
  assert.doesNotMatch(slotBody, /_geowasm_skip_render\(1\)/);
  assert.doesNotMatch(slotBody, /clear/i);

  // The pump renders every emulated frame (skip_render 0), never frozen.
  const pumpBody = sliceBetween('const runCdSkipPump = ', 'const scheduleCdSkipPump = ');
  assert.match(pumpBody, /mod\._geowasm_skip_render\(0\);/);
  assert.doesNotMatch(pumpBody, /_geowasm_skip_render\(1\)/);
  assert.ok(
    pumpBody.indexOf('_geowasm_skip_render(0)') <
      pumpBody.indexOf('_geowasm_exec()'),
  );

  // Reset, finish and error paths restore skip_render(0).
  const resetBody = sliceBetween('const resetCdSkip = ', 'const finishCdSkip = ');
  const finishBody = sliceBetween('const finishCdSkip = ', 'const abortCdSkipOnError = ');
  const abortBody = sliceBetween('const abortCdSkipOnError = ', 'const runCdSkipPump = ');
  assert.match(resetBody, /mod\._geowasm_skip_render\(0\);/);
  assert.match(finishBody, /mod\._geowasm_skip_render\(0\);/);
  assert.match(abortBody, /mod\._geowasm_skip_render\(0\);/);
  assert.match(abortBody, /emit\(\{ type: 'error', error: failure \}\);/);
});

test('SDK keeps rolling budget, cooldown, idle, reset and silence pacing', () => {
  for (const symbol of [
    'CD_SKIP_IDLE_FRAMES',
    'CD_SKIP_MAX_FRAMES',
    'CD_SKIP_COOLDOWN_FRAMES',
    'CD_SKIP_CALM_FRAMES',
    'CD_SKIP_SLICE_MS',
  ]) {
    assert.match(sdk, new RegExp(symbol));
  }
  assert.equal((sdk.match(/resetCdSkip\(\);/g) ?? []).length, 3);
  const loadBody = sdk.slice(
    sdk.indexOf('async loadState('),
    sdk.indexOf('async screenshot('),
  );
  assert.match(loadBody, /resetCdSkip\(\);/);
  const destroyBody = sdk.slice(sdk.indexOf('destroy() {'));
  assert.match(destroyBody, /resetCdSkip\(\);/);
  assert.match(sdk, /cdSkip: \{\s*active: cdSkip\.active,\s*frames: cdSkip\.frames,\s*aborted: cdSkip\.aborted,\s*\},/);
  const runFramesBody = sdk.slice(
    sdk.indexOf('const runFrames = '),
    sdk.indexOf('const renderFrame = '),
  );
  assert.match(
    runFramesBody,
    /const silence = new Int16Array\(silenceSamples\);\s*sink\.port\.postMessage\(silence, \[silence\.buffer\]\);/,
  );
});

function findCCompiler() {
  const candidates = [process.env.CC, 'cc', 'clang', 'gcc'].filter(Boolean);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0) return candidate;
  }
  return null;
}

const GAME_START_HARNESS = String.raw`
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "geo_cd.h"

static uint8_t pram[GEO_CD_PRAM_SIZE];

static void put32(unsigned off, uint32_t v) {
    pram[off] = (uint8_t)(v >> 24);
    pram[off + 1] = (uint8_t)(v >> 16);
    pram[off + 2] = (uint8_t)(v >> 8);
    pram[off + 3] = (uint8_t)v;
}

static void fill_bios_boot(void) {
    memset(pram, 0, sizeof(pram));
    /* Initial SP points into Program RAM even during BIOS boot; ignored. */
    put32(0, 0x0010f300u);
    for (unsigned off = 4; off < 0x80; off += 4)
        put32(off, 0x00c00400u + off);
}

#define CHECK(expr) do { \
    if (!(expr)) { \
        fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); \
        return 1; \
    } \
} while (0)

int main(void) {
    fill_bios_boot();
    CHECK(geo_cd_game_started_pred(0, pram) == 0);
    CHECK(geo_cd_game_started_pred(1, pram) == 0);

    /* A single stray PRAM pointer at the old bus-error-only slot is not enough. */
    put32(0x08, 0x00080018u);
    CHECK(geo_cd_game_started_pred(1, pram) == 0);
    CHECK(geo_cd_game_started_pred(0, pram) == 0);

    /* Two exception vectors in PRAM, with vectable selected, start the gate. */
    put32(0x10, 0x00080100u);
    CHECK(geo_cd_game_started_pred(1, pram) == 1);
    CHECK(geo_cd_game_started_pred(0, pram) == 0);

    /* Vector 2 zero and other exceptions on shared BIOS ROM handlers still
       count when at least two remaining slots are PRAM pointers. */
    put32(0x08, 0u);
    put32(0x0c, 0x00c0a100u);
    put32(0x14, 0x00c0a100u);
    put32(0x18, 0x00080200u);
    CHECK(geo_cd_game_started_pred(1, pram) == 1);

    /* Initial PC at 0x4 and VBlank at 0x68 pointing into PRAM counts. */
    fill_bios_boot();
    put32(0x04, 0x00080000u);
    put32(0x68, 0x0008047au);
    CHECK(geo_cd_game_started_pred(1, pram) == 1);

    /* Out-of-PRAM pointers do not count: zero, low/vector-table addresses,
       exact 2 MiB boundary, BIOS ROM, top of address space. */
    fill_bios_boot();
    put32(0x08, 0x00000000u);
    put32(0x0c, 0x0000007fu);
    put32(0x10, 0x00200000u);
    put32(0x14, 0x00c00408u);
    put32(0x18, 0xffffffffu);
    CHECK(geo_cd_game_started_pred(1, pram) == 0);
    put32(0x08, 0x00000080u);
    put32(0x0c, 0x001fffffu);
    CHECK(geo_cd_game_started_pred(1, pram) == 1);

    /* Big-endian M68K vectors at the table offsets; byte-swapped little-endian
       bytes in the same slots are not PRAM pointers. */
    fill_bios_boot();
    pram[0x08] = 0x34; pram[0x09] = 0x12; pram[0x0a] = 0x08; pram[0x0b] = 0x00;
    pram[0x0c] = 0x34; pram[0x0d] = 0x12; pram[0x0e] = 0x08; pram[0x0f] = 0x00;
    CHECK(geo_cd_game_started_pred(1, pram) == 0);
    pram[0x08] = 0x00; pram[0x09] = 0x08; pram[0x0a] = 0x12; pram[0x0b] = 0x34;
    pram[0x0c] = 0x00; pram[0x0d] = 0x08; pram[0x0e] = 0x34; pram[0x0f] = 0x56;
    CHECK(geo_cd_game_started_pred(1, pram) == 1);

    /* Only the 32-entry table (0x04..0x7C) is sampled; pointers past it are
       ignored, while the last table slot counts. */
    fill_bios_boot();
    put32(0x80, 0x00080000u);
    put32(0x84, 0x00080100u);
    CHECK(geo_cd_game_started_pred(1, pram) == 0);
    put32(0x7c, 0x00080000u);
    CHECK(geo_cd_game_started_pred(1, pram) == 0);
    put32(0x78, 0x00080100u);
    CHECK(geo_cd_game_started_pred(1, pram) == 1);

    memset(pram, 0, sizeof(pram));
    CHECK(geo_cd_game_started_pred(0, pram) == 0);
    CHECK(geo_cd_game_started_pred(1, pram) == 0);

    puts("OK");
    return 0;
}
`;

test('patched game-start predicate compiles and runs the shipped C logic', (t) => {
  const compiler = findCCompiler();
  if (!compiler) {
    t.skip('no host C compiler (cc/clang/gcc) available');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neoweb-core-patch-'));
  try {
    writeSyntheticPinTree(tmp);
    const check = runGitApply(tmp, true);
    assert.equal(check.status, 0, `git apply --check failed: ${check.stderr}`);
    const apply = runGitApply(tmp);
    assert.equal(apply.status, 0, `git apply failed: ${apply.stderr}`);

    // The build script resets the checkout before applying; a raw second
    // apply must fail instead of silently stacking the patch.
    const second = runGitApply(tmp, true);
    assert.notEqual(second.status, 0, 'raw second apply must be rejected');

    const harness = path.join(tmp, 'predicate_test.c');
    fs.writeFileSync(harness, GAME_START_HARNESS);
    const binary = path.join(tmp, 'predicate_test');
    const compile = spawnSync(
      compiler,
      [
        '-std=c11',
        '-Wall',
        '-Wextra',
        '-Werror',
        `-I${path.join(tmp, 'src')}`,
        harness,
        '-o',
        binary,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(compile.status, 0, `C harness compile failed: ${compile.stderr}`);
    const run = spawnSync(binary, [], { encoding: 'utf8' });
    assert.equal(run.status, 0, `C harness failed: ${run.stderr || run.stdout}`);
    assert.match(run.stdout, /^OK$/m);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('shipped fast-forward artifacts match the new contract', () => {
  const builtLoader = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.js'),
    'utf8',
  );
  assert.doesNotMatch(builtLoader, /geowasm_clear_frame/);
  assert.match(builtLoader, /geowasm_cd_game_started/);

  const shippedSdk = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.sdk.js'),
    'utf8',
  );
  assert.match(shippedSdk, /from '\.\/geolith\.cdskip\.js'/);
  assert.match(
    shippedSdk,
    /noteCdSkipNormalFrame\(cdSkip, mod\._geowasm_cd_sector_decoded\(\) !== 0, mod\._geowasm_cd_game_started\(\) !== 0\)/,
  );
  assert.match(shippedSdk, /mod\._geowasm_skip_render\(0\);/);
  assert.doesNotMatch(shippedSdk, /geowasm_clear_frame/);
  assert.doesNotMatch(shippedSdk, /'cd-skip'/);
  assert.doesNotMatch(
    shippedSdk,
    /CD_SKIP_WARMUP_FRAMES|\.streak\b|\bstreak\s*:\s*\d/,
  );

  const shippedTrigger = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.cdskip.js'),
    'utf8',
  );
  assert.match(shippedTrigger, /export function noteCdSkipNormalFrame\(/);
  assert.match(shippedTrigger, /start: gameStarted && decoded/);
  assert.doesNotMatch(
    shippedTrigger,
    /CD_SKIP_WARMUP_FRAMES|\.streak\b|\bstreak\s*:\s*\d/,
  );

  const wasm = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.wasm'),
  );
  assert.equal(
    wasm.includes(Buffer.from('geowasm_clear_frame')),
    false,
    'old clear_frame export stays removed',
  );
  assert.equal(
    wasm.includes(Buffer.from('geowasm_cd_game_started')),
    true,
    'game_started shim export is in the shipped wasm',
  );
});
