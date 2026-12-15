/**
 * CD skip event contract pin.
 *
 * The SDK skip machine is a closure inside load() and needs real CD assets to
 * exercise end to end, so this test pins the emitted shapes and transition
 * rules against the source instead of refactoring the SDK for testability.
 * The browser tests cover the player side with injected events.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const sdk = fs.readFileSync(
  path.join(repoRoot, 'engine/src/geolith.sdk.ts'),
  'utf8',
);
const player = fs.readFileSync(
  path.join(repoRoot, 'app/src/views/player.ts'),
  'utf8',
);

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
