/**
 * The bounded content sample used in the quick-save fingerprint: cue sheets are
 * hashed whole, CHDs only at both ends. Small in-memory `File`s keep this fast.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { CONTENT_SAMPLE_BYTES, contentDigest } from '../src/player/save-state.ts';
import { gameContentDigest } from '../src/player/game-digest.ts';

const CUE_TEXT = `FILE "game.bin" BINARY
  TRACK 01 MODE1/2352
    INDEX 01 00:00:00
`;

test('a cue sheet is hashed whole', async () => {
  const file = new File([CUE_TEXT], 'game.cue', { type: 'text/plain' });
  assert.equal(
    await gameContentDigest(file, { streamed: true }),
    contentDigest(new TextEncoder().encode(CUE_TEXT)),
  );
});

test('a cartridge digest uses the bytes already read for boot', async () => {
  const loaded = new Uint8Array([1, 2, 3, 4]);
  const file = new File([new Uint8Array([9, 9, 9, 9])], 'game.neo');
  assert.equal(
    await gameContentDigest(file, { streamed: false, loaded }),
    contentDigest(loaded),
  );
});

test('a chd digest samples both ends and ignores the middle', async () => {
  const bytes = new Uint8Array(CONTENT_SAMPLE_BYTES * 3).fill(3);
  const magic = new TextEncoder().encode('MComprHD');
  bytes.set(magic, 0);
  bytes.set(magic, bytes.length - magic.length);
  const base = await gameContentDigest(new File([bytes], 'game.chd'), {
    streamed: true,
  });

  const middle = bytes.slice();
  middle[Math.floor(CONTENT_SAMPLE_BYTES * 1.5)] = 4;
  assert.equal(
    await gameContentDigest(new File([middle], 'game.chd'), { streamed: true }),
    base,
    'a middle byte is outside the sampled ends',
  );

  const head = bytes.slice();
  head[0] = 4;
  assert.notEqual(
    await gameContentDigest(new File([head], 'game.chd'), { streamed: true }),
    base,
  );

  const tail = bytes.slice();
  tail[tail.length - 1] = 4;
  assert.notEqual(
    await gameContentDigest(new File([tail], 'game.chd'), { streamed: true }),
    base,
  );
});

test('a small chd is read whole and no file hashes to zero', async () => {
  const bytes = new Uint8Array(64).fill(5);
  assert.equal(
    await gameContentDigest(new File([bytes], 'small.chd'), { streamed: true }),
    contentDigest(bytes),
  );
  assert.equal(await gameContentDigest(null, { streamed: true }), 0);
});
