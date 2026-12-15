/**
 * CD skip trigger/event contract pins.
 *
 * The SDK skip machine is a closure inside load() and needs real CD assets to
 * exercise end to end, so the trigger decision is tested through the pure
 * helper the SDK imports (`engine/src/geolith.cdskip.ts`) and the emitted
 * transition rules are pinned against the source. The browser tests cover the
 * player side with injected events.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CD_SKIP_CALM_FRAMES,
  CD_SKIP_COOLDOWN_FRAMES,
  CD_SKIP_IDLE_FRAMES,
  CD_SKIP_MAX_FRAMES,
  CD_SKIP_WARMUP_FRAMES,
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
const shim = fs.readFileSync(
  path.join(repoRoot, 'engine/scripts/shim/geo_shim.c'),
  'utf8',
);
const player = fs.readFileSync(
  path.join(repoRoot, 'app/src/views/player.ts'),
  'utf8',
);

const baseState = (overrides = {}) => ({
  cooldown: 0,
  skippedFrames: 0,
  streak: 0,
  aborted: false,
  ...overrides,
});

test('CD skip warm-up waits for sustained decoded frames', () => {
  assert.equal(CD_SKIP_WARMUP_FRAMES, 30);
  assert.ok(CD_SKIP_WARMUP_FRAMES > 20, 'above the measured ~20-frame burst');
  assert.equal(CD_SKIP_IDLE_FRAMES, 30);
  assert.equal(CD_SKIP_MAX_FRAMES, 3600);
  assert.equal(CD_SKIP_COOLDOWN_FRAMES, 300);
  assert.equal(CD_SKIP_CALM_FRAMES, 600);

  // A 20-frame incidental burst, a gap, then a 6-frame burst never starts.
  let state = baseState();
  let starts = 0;
  const feed = (decoded) => {
    const result = noteCdSkipNormalFrame(state, decoded);
    state = result.next;
    if (result.start) starts++;
    return result;
  };
  for (let i = 0; i < 20; i++) {
    assert.equal(feed(true).start, false);
  }
  assert.equal(state.streak, 20);
  assert.equal(feed(false).start, false);
  assert.equal(state.streak, 0);
  for (let i = 0; i < 6; i++) {
    assert.equal(feed(true).start, false);
  }
  assert.equal(feed(false).start, false);
  assert.equal(starts, 0);

  // 29 consecutive decoded frames do not start; the 30th does and resets.
  state = baseState();
  for (let i = 0; i < CD_SKIP_WARMUP_FRAMES - 1; i++) {
    const result = noteCdSkipNormalFrame(state, true);
    assert.equal(result.start, false);
    state = result.next;
  }
  assert.equal(state.streak, CD_SKIP_WARMUP_FRAMES - 1);
  const started = noteCdSkipNormalFrame(state, true);
  assert.equal(started.start, true);
  assert.equal(started.next.streak, 0);
});

test('CD skip cooldown and rolling budget block the trigger', () => {
  // Cooldown takes precedence over both the budget and the warm-up streak.
  let state = baseState({
    cooldown: 2,
    skippedFrames: CD_SKIP_MAX_FRAMES,
    streak: CD_SKIP_WARMUP_FRAMES,
    aborted: true,
  });
  let result = noteCdSkipNormalFrame(state, true);
  assert.deepEqual(
    { start: result.start, exhausted: result.exhausted, cooldown: result.next.cooldown },
    { start: false, exhausted: false, cooldown: 1 },
  );
  assert.equal(result.next.aborted, true);
  state = result.next;
  result = noteCdSkipNormalFrame(state, true);
  assert.equal(result.start, false);
  assert.equal(result.next.cooldown, 0);

  // Budget exhaustion enters cooldown with aborted set, never starts.
  const capped = noteCdSkipNormalFrame(
    baseState({ skippedFrames: CD_SKIP_MAX_FRAMES, streak: 29 }),
    true,
  );
  assert.equal(capped.start, false);
  assert.equal(capped.exhausted, true);
  assert.equal(capped.next.cooldown, CD_SKIP_COOLDOWN_FRAMES);
  assert.equal(capped.next.aborted, true);

  // Sustained decoded frames resume only once the cooldown reaches zero.
  state = baseState({
    cooldown: 2,
    streak: CD_SKIP_WARMUP_FRAMES - 1,
  });
  result = noteCdSkipNormalFrame(state, true);
  assert.equal(result.start, false);
  state = result.next;
  result = noteCdSkipNormalFrame(state, true);
  assert.equal(result.start, false);
  state = result.next;
  result = noteCdSkipNormalFrame(state, true);
  assert.equal(result.start, true);
});

test('SDK emits start/end cd-skip transitions and none on pause/resume', () => {
  assert.match(
    sdk,
    /emit\(\{\s*type: 'cd-skip',\s*active: true,?\s*\} as unknown as EngineEvent\)/,
  );
  const endEmits =
    sdk.match(
      /emit\(\{\s*type: 'cd-skip',\s*active: false,\s*frames,\s*aborted/g,
    ) ?? [];
  assert.equal(
    endEmits.length,
    3,
    'reset, idle/abort finish and pump error paths each emit one end event',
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

test('SDK uses the warm-up gate and skip no longer clears the frame to black', () => {
  assert.match(
    sdk,
    /const decision = noteCdSkipNormalFrame\(\s*cdSkip,\s*mod\._geowasm_cd_sector_decoded\(\) !== 0,?\s*\);/,
  );
  assert.doesNotMatch(sdk, /clear_frame/);
  assert.doesNotMatch(shim, /geowasm_clear_frame/);
  const builtLoader = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.js'),
    'utf8',
  );
  assert.doesNotMatch(builtLoader, /geowasm_clear_frame/);
  const shippedSdk = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.sdk.js'),
    'utf8',
  );
  assert.match(shippedSdk, /from '\.\/geolith\.cdskip\.js'/);
  assert.match(
    shippedSdk,
    /noteCdSkipNormalFrame\(cdSkip, mod\._geowasm_cd_sector_decoded\(\) !== 0\)/,
  );
  assert.doesNotMatch(shippedSdk, /clear_frame/);
  const shippedTrigger = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.cdskip.js'),
    'utf8',
  );
  assert.match(
    shippedTrigger,
    /export const CD_SKIP_WARMUP_FRAMES = 30;/,
  );
  assert.match(shippedTrigger, /export function noteCdSkipNormalFrame\(/);
  assert.match(shippedTrigger, /streak >= CD_SKIP_WARMUP_FRAMES/);
  const wasm = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.wasm'),
  );
  assert.equal(
    wasm.includes(Buffer.from('geowasm_clear_frame')),
    false,
    'wasm export removed',
  );

  // The skip start sets skip_render(1) and leaves vbuf frozen; it must not
  // call any clear helper.
  const slotStart = sdk.indexOf('const runCdSkipSlot = ');
  const slotEnd = sdk.indexOf('const runFrames = ', slotStart);
  assert.ok(slotStart > 0 && slotEnd > slotStart);
  const slotBody = sdk.slice(slotStart, slotEnd);
  assert.match(slotBody, /mod\._geowasm_skip_render\(1\);/);
  assert.doesNotMatch(slotBody, /clear/i);

  // Streak resets on initial state, skip start, finish/reset and error.
  assert.match(sdk, /streak: 0,/);
  assert.equal((sdk.match(/cdSkip\.streak = 0;/g) ?? []).length, 3);
  assert.match(sdk, /cdSkip\.streak = decision\.next\.streak;/);
});

test('player handles cd-skip and resets the badge on ready/exit', () => {
  assert.match(
    player,
    /case 'cd-skip':\s*skipActive = event\.active === true;\s*renderSkipBadge\(\);/,
  );
  assert.match(
    player,
    /case 'ready':\s*skipActive = false;\s*renderSkipBadge\(\);/,
  );
  assert.match(
    player,
    /case 'exit':\s*skipActive = false;\s*renderSkipBadge\(\);/,
  );
});
