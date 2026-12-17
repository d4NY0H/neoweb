/**
 * CD loading fast-forward contract pins.
 *
 * The SDK fast-forward machine is a closure inside load() and needs real CD
 * assets to exercise end to end, so the trigger decision is tested through
 * the pure helper the SDK imports (`engine/src/geolith.cdskip.ts`) and the
 * runtime rules (always-on decoded-sector trigger, rendered frames, no events,
 * first-sound end with an idle-30 upper bound, pump error guard, reset/error
 * cleanup) are pinned against the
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
  cdSkipFrameAudible,
  noteCdSkipNormalFrame,
  noteCdSkipPumpFrame,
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

// Replay a per-frame (decoded, audible) timeline through the pump decision
// the way the SDK does and return the frame index fast-forward ends on.
function replayPump(frames) {
  let idle = 0;
  for (let i = 0; i < frames.length; i++) {
    const [decoded, audible] = frames[i];
    const step = noteCdSkipPumpFrame(idle, decoded, audible);
    idle = step.idle;
    if (step.finish) return { end: i, keepAudio: step.keepAudio };
  }
  return { end: -1, keepAudio: false };
}

const run = (n, decoded, audible) => Array.from({ length: n }, () => [decoded, audible]);

test('fast-forward ends on the first audible frame after loading', () => {
  // Shape of the measured Tumble Pop CDZ load: silent bursts with silent
  // gaps up to 20 frames, then 12 silent frames and the title music.
  const tumblepop = [
    ...run(20, true, false),
    ...run(20, false, false),
    ...run(6, true, false),
    ...run(7, false, false),
    ...run(733, true, false),
    ...run(12, false, false),
    ...run(5, false, true),
  ];
  const end = replayPump(tumblepop);
  assert.equal(end.end, tumblepop.length - 5, 'ends on the first audible frame');
  assert.equal(end.keepAudio, true, 'the first audible frame is played');

  // Sound while data is still being decoded keeps the load fast-forwarded.
  const loudLoad = [...run(50, true, true), ...run(3, false, false), ...run(1, false, true)];
  assert.equal(replayPump(loudLoad).end, 53);

  // Silence (including gaps longer than any measured one, below 30) never
  // ends a load early.
  const silentGaps = [...run(10, true, false), ...run(29, false, false), ...run(10, true, false)];
  assert.equal(replayPump(silentGaps).end, -1);

  // A silent game start still ends after the idle upper bound and plays
  // nothing from the skipped frames.
  const silentStart = [...run(40, true, false), ...run(100, false, false)];
  const silent = replayPump(silentStart);
  assert.equal(silent.end, 40 + CD_SKIP_IDLE_FRAMES - 1);
  assert.equal(silent.keepAudio, false);

  // An audible frame on the very first idle frame ends immediately.
  assert.deepEqual(noteCdSkipPumpFrame(0, false, true), {
    idle: 1,
    finish: true,
    keepAudio: true,
  });
  assert.deepEqual(noteCdSkipPumpFrame(17, true, true), {
    idle: 0,
    finish: false,
    keepAudio: false,
  });
});

test('audible check has no threshold and respects the frame window', () => {
  const buf = new Int16Array([5, 0, 0, 0, 0, 1, 0, 0]);
  assert.equal(cdSkipFrameAudible(buf, 1, 4), false);
  assert.equal(cdSkipFrameAudible(buf, 1, 5), true, 'a single LSB counts');
  assert.equal(cdSkipFrameAudible(buf, 0, 1), true);
  assert.equal(cdSkipFrameAudible(buf, 6, 2), false);
  assert.equal(cdSkipFrameAudible(buf, 6, 0), false);
  assert.equal(cdSkipFrameAudible(new Int16Array([-1]), 0, 1), true);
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

test('fast-forward renders every frame, ends on first sound or idle-30 and leaves no core patch', () => {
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
  // ends through the pure pump decision (first audible frame after loading,
  // or 30 consecutive frames without a decoded data sector).
  const pumpBody = sliceBetween('const runCdSkipPump = ', 'const scheduleCdSkipPump = ');
  assert.match(pumpBody, /mod\._geowasm_skip_render\(0\);/);
  assert.doesNotMatch(pumpBody, /_geowasm_skip_render\(1\)/);
  assert.ok(
    pumpBody.indexOf('_geowasm_skip_render(0)') <
      pumpBody.indexOf('_geowasm_exec()'),
  );
  assert.match(pumpBody, /const samps = mod\._geowasm_exec\(\);/);
  assert.match(
    pumpBody,
    /const audible =\s*!decoded && samps > 0 && cdSkipFrameAudible\(mod\.HEAP16, ptr, samps\);/,
  );
  assert.match(
    pumpBody,
    /const step = noteCdSkipPumpFrame\(cdSkip\.idle, decoded, audible\);\s*cdSkip\.idle = step\.idle;/,
  );
  // The audible frame is played and counted as produced, so the pacer's
  // queue depth does not grow by a frame.
  assert.match(
    pumpBody,
    /if \(step\.keepAudio && audioCtx\.state === 'running'\) \{[\s\S]*?sink\.port\.postMessage\(chunk, \[chunk\.buffer\]\);\s*enqueuedFrames \+= samps >> 1;\s*framesProduced\+\+;\s*\}/,
  );
  assert.match(pumpBody, /if \(step\.finish\) \{\s*finishCdSkip\(false\);\s*return;\s*\}/);
  assert.ok(
    pumpBody.indexOf('step.keepAudio') < pumpBody.indexOf('finishCdSkip(false)'),
    'the audible frame is queued before fast-forward ends',
  );
  assert.doesNotMatch(pumpBody, /CD_SKIP_MAX_FRAMES|skippedFrames|budget/i);

  // Reset, finish and error paths restore skip_render(0); the pump error guard
  // clears active/decoded, emits an error and logs without leaving a stuck
  // active fast-forward.
  const resetBody = sliceBetween('const resetCdSkip = ', 'const finishCdSkip = ');
  const finishBody = sliceBetween('const finishCdSkip = ', 'const failCore = ');
  const abortBody = sliceBetween('const failCore = ', 'const assertCoreUsable = ');
  assert.match(resetBody, /mod\._geowasm_skip_render\(0\);/);
  assert.match(resetBody, /const wasActive = cdSkip\.active;/);
  assert.match(resetBody, /cdSkip\.active = false;/);
  assert.match(resetBody, /cdSkip\.aborted = wasActive;/);
  assert.match(finishBody, /mod\._geowasm_skip_render\(0\);/);
  assert.match(finishBody, /cdSkip\.active = false;/);
  assert.match(abortBody, /mod\._geowasm_skip_render\(0\);/);
  assert.match(abortBody, /mod\._geowasm_cd_clear_sector_decoded\(\);/);
  assert.match(abortBody, /cdSkip\.aborted = cdSkip\.active;\s*cdSkip\.active = false;/);
  // A failed core call (pump or frame loop) stops everything once and
  // reports it with one error event.
  assert.match(abortBody, /if \(coreFault\) return;/);
  assert.match(abortBody, /hostCancelRaf\(rafId\);/);
  assert.match(abortBody, /cancelCdSkipPump\(\);/);
  assert.match(abortBody, /clearInterval\(persistTimer\);/);
  assert.match(abortBody, /emit\(\{ type: 'error', error: coreFault \}\);/);
  assert.match(sdk, /failCore\(error, 'CD fast-forward pump'\);/);
  assert.match(sdk, /failCore\(error, 'frame loop'\);/);
  assert.doesNotMatch(abortBody, /cooldown/i);
});

test('SDK keeps idle/slice, lifecycle cleanup, stats and silence pacing', () => {
  // The idle bound lives in the pure pump decision; the SDK keeps the slice.
  assert.match(sdk, /CD_SKIP_SLICE_MS/);
  assert.match(sdk, /noteCdSkipPumpFrame/);
  assert.match(triggerSource, /next >= CD_SKIP_IDLE_FRAMES/);
  assert.equal((sdk.match(/resetCdSkip\(\);/g) ?? []).length, 3);
  const loadBody = sdk.slice(
    sdk.indexOf('async loadState('),
    sdk.indexOf('async purgeStorage('),
  );
  assert.match(loadBody, /resetCdSkip\(\);/);
  const destroyBody = sdk.slice(sdk.indexOf('destroy() {'));
  assert.match(destroyBody, /resetCdSkip\(\);/);
  assert.match(
    sdk,
    /cdSkip: \{\s*active: cdSkip\.active,\s*frames: cdSkip\.frames,\s*lastFrames: cdSkip\.lastFrames,\s*aborted: cdSkip\.aborted,\s*\},/,
  );
  // Review no. 38: every way a run ends keeps its length for the stats
  // before `frames` is zeroed (finish, reset/loadState/destroy, core fault).
  const body = (start, end) => sdk.slice(sdk.indexOf(start), sdk.indexOf(end));
  for (const [name, start, end] of [
    ['finishCdSkip', 'const finishCdSkip = ', 'const failCore = '],
    ['resetCdSkip', 'const resetCdSkip = ', 'const finishCdSkip = '],
    ['failCore', 'const failCore = ', 'const assertCoreUsable = '],
  ]) {
    const text = body(start, end);
    const keep = text.indexOf('cdSkip.lastFrames = cdSkip.frames');
    const zero = text.indexOf('cdSkip.frames = 0');
    assert.ok(keep >= 0, `${name} does not keep the last length`);
    assert.ok(zero > keep, `${name} zeroes frames before keeping the length`);
  }
  // A new run does not wipe the previous run's length.
  assert.doesNotMatch(body('const runCdSkipSlot = ', 'const runFrames = '), /lastFrames/);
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

test('the fast-forward pump yields through a MessageChannel, not a clamped timer', () => {
  const body = (from, to) => sdk.slice(sdk.indexOf(from), sdk.indexOf(to));
  const scheduleBody = body('const scheduleCdSkipPump = ', 'const runCdSkipSlot = ');
  const handlerBody = body('const onCdSkipPumpMessage = ', 'const scheduleCdSkipPump = ');
  const cancelBody = body('const cancelCdSkipPump = ', 'const failCore = ');
  // A nested setTimeout(0) is clamped to ~4 ms and left the pump idle ~40 %.
  assert.doesNotMatch(body('const runCdSkipPump = ', 'const runCdSkipSlot = '), /setTimeout/);
  assert.doesNotMatch(sdk, /skipPumpTimer/);
  assert.match(
    scheduleBody,
    /if \(!cdSkipAvailable \|\| !cdSkip\.active \|\| !running \|\| paused \|\| coreFault\) return;\s*if \(skipPumpScheduled\) return;/,
  );
  assert.match(scheduleBody, /skipPumpChannel = new MessageChannel\(\);\s*skipPumpChannel\.port1\.onmessage = onCdSkipPumpMessage;/);
  assert.match(scheduleBody, /skipPumpScheduled = true;\s*skipPumpChannel\.port2\.postMessage\(skipPumpToken\);/);
  // A message queued before a cancel is stale and must not run the pump.
  assert.match(handlerBody, /if \(event\.data !== skipPumpToken \|\| !skipPumpScheduled\) return;/);
  assert.match(handlerBody, /try \{\s*runCdSkipPump\(\);\s*\} catch \(error\) \{\s*failCore\(error, 'CD fast-forward pump'\);/);
  assert.match(cancelBody, /skipPumpScheduled = false;\s*skipPumpToken\+\+;/);
  // destroy cancels and closes both ports (an open port keeps a Node host alive).
  const destroyBody = sdk.slice(sdk.indexOf('destroy() {'));
  assert.match(
    destroyBody,
    /resetCdSkip\(\);\s*cancelCdSkipPump\(\);\s*if \(skipPumpChannel\) \{[\s\S]*?skipPumpChannel\.port1\.close\(\);\s*skipPumpChannel\.port2\.close\(\);\s*skipPumpChannel = null;/,
  );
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
  // Review no. 38: the shipped SDK keeps the last run's length for the stats.
  assert.match(shippedSdk, /cdSkip\.lastFrames = cdSkip\.frames/);
  assert.match(shippedSdk, /lastFrames: cdSkip\.lastFrames/);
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
  assert.match(shippedTrigger, /export function noteCdSkipPumpFrame\(idle, decoded, audible\)/);
  assert.match(shippedTrigger, /export function cdSkipFrameAudible\(samples, start, count\)/);
  assert.match(shippedSdk, /noteCdSkipPumpFrame\(cdSkip\.idle, decoded, audible\)/);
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
