/**
 * CD loading fast-forward contract pins.
 *
 * The SDK fast-forward machine is a closure inside load() and needs real CD
 * assets to exercise end to end, so the trigger decision is tested through
 * the pure helper the SDK imports (`engine/src/geolith.cdskip.ts`) and the
 * runtime rules (always-on decoded-sector trigger, rendered frames, no events,
 * idle-30 end, pump error guard, reset/error cleanup) are pinned against the
 * source and shipped artifacts.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as cdSkipModule from '../../engine/src/geolith.cdskip.ts';
import {
  CD_SKIP_IDLE_FRAMES,
  CD_SKIP_SLICE_MS,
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
const optionsSource = fs.readFileSync(
  path.join(repoRoot, 'engine/src/geolith.options.ts'),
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

test('CD fast-forward starts immediately on any decoded data sector', () => {
  assert.equal('CD_SKIP_WARMUP_FRAMES' in cdSkipModule, false);
  assert.equal('CD_SKIP_MAX_FRAMES' in cdSkipModule, false);
  assert.equal('CD_SKIP_COOLDOWN_FRAMES' in cdSkipModule, false);
  assert.equal('CD_SKIP_CALM_FRAMES' in cdSkipModule, false);
  assert.equal(CD_SKIP_IDLE_FRAMES, 30);
  assert.equal(CD_SKIP_SLICE_MS, 6);

  // A decoded sector starts on the very next slot, with no state or gate:
  // BIOS boot, CD player and game reads all count.
  assert.deepEqual(noteCdSkipNormalFrame(true), { start: true });
  for (let i = 0; i < 100; i++) {
    assert.equal(noteCdSkipNormalFrame(true).start, true);
  }
  assert.deepEqual(noteCdSkipNormalFrame(false), { start: false });

  // Dead fields and safeguards stay gone from the pure helper.
  assert.doesNotMatch(
    triggerSource,
    /gameStarted|game_started|vectable|skippedFrames|calmFrames|state\.cooldown|exhausted/i,
  );
  assert.doesNotMatch(
    triggerSource,
    /CD_SKIP_WARMUP_FRAMES|CD_SKIP_MAX_FRAMES|CD_SKIP_COOLDOWN_FRAMES|CD_SKIP_CALM_FRAMES|\.streak\b|\bstreak\s*:\s*\d/,
  );
});

test('SDK triggers on decoded sectors with no gate, safeguards or events', () => {
  const slotStart = sdk.indexOf('const runCdSkipSlot = ');
  const slotEnd = sdk.indexOf('const runFrames = ', slotStart);
  assert.ok(slotStart > 0 && slotEnd > slotStart);
  const slotBody = sdk.slice(slotStart, slotEnd);
  assert.match(
    slotBody,
    /const decision = noteCdSkipNormalFrame\(\s*mod\._geowasm_cd_sector_decoded\(\) !== 0,?\s*\);/,
  );

  assert.doesNotMatch(sdk, /_geowasm_cd_game_started|geowasm_cd_game_started/);
  assert.doesNotMatch(sdk, /'cd-skip'/);
  assert.doesNotMatch(
    sdk,
    /CD_SKIP_WARMUP_FRAMES|CD_SKIP_MAX_FRAMES|CD_SKIP_COOLDOWN_FRAMES|CD_SKIP_CALM_FRAMES/,
  );
  assert.doesNotMatch(
    sdk,
    /cdSkip\.(cooldown|skippedFrames|calmFrames)|noteCdSkipCalmFrame/,
  );
  assert.doesNotMatch(sdk, /\.streak\b|\bstreak\s*:\s*\d/);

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

test('fast-forward renders every frame, ends on idle-30 and leaves no core patch', () => {
  assert.doesNotMatch(sdk, /clear_frame/);
  assert.doesNotMatch(shim, /geowasm_clear_frame/);
  assert.doesNotMatch(shim, /geowasm_cd_game_started|geo_cd_game_started/);
  assert.match(
    shim,
    /KEEPALIVE int geowasm_cd_sector_decoded\(void\)\s*\{\s*return geo_cd_sector_decoded_this_frame\(\);\s*\}/,
  );
  assert.match(
    shim,
    /KEEPALIVE void geowasm_cd_clear_sector_decoded\(void\)\s*\{\s*geo_cd_clear_sector_decoded\(\);\s*\}/,
  );

  // Clean upstream core build: forced reset to the pin, no patch directory or
  // git-apply step.
  assert.match(
    buildScript,
    /git -C "\$\{SRC_DIR\}" checkout --quiet --force --detach "\$\{GEOLITH_REF\}"/,
  );
  assert.match(
    buildScript,
    /git -C "\$\{SRC_DIR\}" reset --hard --quiet "\$\{GEOLITH_REF\}"/,
  );
  assert.doesNotMatch(buildScript, /PATCH_DIR|scripts\/patches|git -C .* apply /);
  assert.equal(
    fs.existsSync(path.join(repoRoot, 'engine/scripts/patches')),
    false,
  );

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

  // The pump renders every emulated frame (skip_render 0), never frozen, and
  // ends after 30 consecutive frames without a decoded data sector.
  const pumpBody = sliceBetween('const runCdSkipPump = ', 'const scheduleCdSkipPump = ');
  assert.match(pumpBody, /mod\._geowasm_skip_render\(0\);/);
  assert.doesNotMatch(pumpBody, /_geowasm_skip_render\(1\)/);
  assert.ok(
    pumpBody.indexOf('_geowasm_skip_render(0)') <
      pumpBody.indexOf('_geowasm_exec()'),
  );
  assert.match(
    pumpBody,
    /const decoded = mod\._geowasm_cd_sector_decoded\(\) !== 0;\s*cdSkip\.idle = decoded \? 0 : cdSkip\.idle \+ 1;\s*if \(cdSkip\.idle >= CD_SKIP_IDLE_FRAMES\) \{\s*finishCdSkip\(false\);\s*return;\s*\}/,
  );
  assert.doesNotMatch(pumpBody, /CD_SKIP_MAX_FRAMES|skippedFrames|budget/i);

  // Reset, finish and error paths restore skip_render(0); the pump error guard
  // clears active/decoded, emits an error and logs without leaving a stuck
  // active fast-forward.
  const resetBody = sliceBetween('const resetCdSkip = ', 'const finishCdSkip = ');
  const finishBody = sliceBetween('const finishCdSkip = ', 'const abortCdSkipOnError = ');
  const abortBody = sliceBetween('const abortCdSkipOnError = ', 'const runCdSkipPump = ');
  assert.match(resetBody, /mod\._geowasm_skip_render\(0\);/);
  assert.match(resetBody, /const wasActive = cdSkip\.active;/);
  assert.match(resetBody, /cdSkip\.active = false;/);
  assert.match(resetBody, /cdSkip\.aborted = wasActive;/);
  assert.match(finishBody, /mod\._geowasm_skip_render\(0\);/);
  assert.match(finishBody, /cdSkip\.active = false;/);
  assert.match(abortBody, /mod\._geowasm_skip_render\(0\);/);
  assert.match(abortBody, /mod\._geowasm_cd_clear_sector_decoded\(\);/);
  assert.match(abortBody, /cdSkip\.active = false;/);
  assert.match(abortBody, /cdSkip\.aborted = true;/);
  assert.match(abortBody, /emit\(\{ type: 'error', error: failure \}\);/);
  assert.match(abortBody, /console\.error\('geolith: CD fast-forward pump failed', failure\);/);
  assert.doesNotMatch(abortBody, /cooldown/i);
});

test('SDK keeps idle/slice, lifecycle cleanup, stats and silence pacing', () => {
  for (const symbol of ['CD_SKIP_IDLE_FRAMES', 'CD_SKIP_SLICE_MS']) {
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
  assert.match(
    sdk,
    /cdSkip: \{\s*active: cdSkip\.active,\s*frames: cdSkip\.frames,\s*aborted: cdSkip\.aborted,\s*\},/,
  );
  const runFramesBody = sdk.slice(
    sdk.indexOf('const runFrames = '),
    sdk.indexOf('const renderFrame = '),
  );
  assert.match(
    runFramesBody,
    /const silence = new Int16Array\(silenceSamples\);\s*sink\.port\.postMessage\(silence, \[silence\.buffer\]\);/,
  );
  assert.doesNotMatch(runFramesBody, /noteCdSkipCalmFrame/);
});

test('CD fast-forward option description matches always-on behavior', () => {
  assert.match(optionsSource, /fast-forwards CD loading/);
  assert.match(optionsSource, /loading[\s\S]{0,120}progress rendered at high speed/);
  assert.match(optionsSource, /CD data reads\s*\n?\s*\*?\s*during play|CD data reads during play/);
  assert.doesNotMatch(
    optionsSource,
    /game has started|after the game|in-game CD loading|streamed data/i,
  );
});

test('shipped fast-forward artifacts match the new contract', () => {
  const builtLoader = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.js'),
    'utf8',
  );
  assert.doesNotMatch(builtLoader, /geowasm_clear_frame/);
  assert.doesNotMatch(builtLoader, /geowasm_cd_game_started/);

  const shippedSdk = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.sdk.js'),
    'utf8',
  );
  assert.match(shippedSdk, /from '\.\/geolith\.cdskip\.js'/);
  assert.match(
    shippedSdk,
    /noteCdSkipNormalFrame\(mod\._geowasm_cd_sector_decoded\(\) !== 0,?\)/,
  );
  assert.match(shippedSdk, /mod\._geowasm_skip_render\(0\);/);
  assert.doesNotMatch(shippedSdk, /geowasm_clear_frame/);
  assert.doesNotMatch(shippedSdk, /geowasm_cd_game_started/);
  assert.doesNotMatch(shippedSdk, /'cd-skip'/);
  assert.doesNotMatch(
    shippedSdk,
    /cdSkip\.(cooldown|skippedFrames|calmFrames)|noteCdSkipCalmFrame/,
  );
  assert.doesNotMatch(
    shippedSdk,
    /CD_SKIP_WARMUP_FRAMES|CD_SKIP_MAX_FRAMES|CD_SKIP_COOLDOWN_FRAMES|CD_SKIP_CALM_FRAMES|\.streak\b|\bstreak\s*:\s*\d/,
  );

  const shippedTrigger = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.cdskip.js'),
    'utf8',
  );
  assert.match(shippedTrigger, /export function noteCdSkipNormalFrame\(decoded\)/);
  assert.match(shippedTrigger, /start: decoded/);
  assert.match(shippedTrigger, /CD_SKIP_IDLE_FRAMES = 30/);
  assert.match(shippedTrigger, /CD_SKIP_SLICE_MS = 6/);
  assert.doesNotMatch(
    shippedTrigger,
    /CD_SKIP_WARMUP_FRAMES|CD_SKIP_MAX_FRAMES|CD_SKIP_COOLDOWN_FRAMES|CD_SKIP_CALM_FRAMES|\.streak\b|\bstreak\s*:\s*\d/,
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
    false,
    'game_started shim export is removed from the shipped wasm',
  );
  assert.equal(
    wasm.includes(Buffer.from('geowasm_cd_sector_decoded')),
    true,
    'sector_decoded shim export is in the shipped wasm',
  );
});
