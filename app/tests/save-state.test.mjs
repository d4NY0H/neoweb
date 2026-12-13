/**
 * Quick-save rules: fingerprint identity, the core-version/size gate, labels,
 * the storage messages and the eviction plan. Pure module, no DOM.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONTENT_SAMPLE_BYTES,
  MAX_SAVED_GAMES,
  NO_SAVE_HINT,
  checkCompatibility,
  contentDigest,
  coreVersionMismatchMessage,
  evictionVictims,
  fingerprint,
  isSaveStateMeta,
  isSaveStateRecord,
  loadStateHint,
  saveLabel,
  stateStorageMessage,
} from '../src/player/save-state.ts';

const FILES = [
  { role: 'rom', name: 'turfmast.neo', size: 30_000_000, lastModified: 1_700_000_000_000 },
  { role: 'bios', name: 'neogeo.zip', size: 131_072, lastModified: 1_700_000_001_000 },
];

const DIGEST = contentDigest(Buffer.from('synthetic rom bytes'));

const record = (overrides = {}) => ({
  fingerprint: fingerprint('mvs', FILES, DIGEST),
  label: 'Turf Masters',
  system: 'mvs',
  coreVersion: '0.5.1',
  appVersion: '0.1.1',
  savedAt: 1_700_000_002_000,
  bytes: new Uint8Array([1, 2, 3]),
  ...overrides,
});

test('fingerprint is stable across selection order', () => {
  assert.equal(
    fingerprint('mvs', FILES, DIGEST),
    fingerprint('mvs', [...FILES].reverse(), DIGEST),
  );
});

test('fingerprint changes with system, digest, file bytes and file metadata', () => {
  const base = fingerprint('mvs', FILES, DIGEST);
  assert.notEqual(base, fingerprint('aes', FILES, DIGEST));
  assert.notEqual(base, fingerprint('mvs', FILES, DIGEST + 1));
  assert.notEqual(
    base,
    fingerprint('mvs', [FILES[0], { ...FILES[1], size: 1 }], DIGEST),
  );
  assert.notEqual(
    base,
    fingerprint('mvs', [FILES[0], { ...FILES[1], lastModified: 1 }], DIGEST),
  );
  assert.notEqual(base, fingerprint('mvs', [FILES[0]], DIGEST));
});

test('same-metadata buffers with different sampled bytes get a different key', () => {
  const original = Buffer.alloc(1024 * 1024, 0x11);
  const patched = Buffer.from(original);
  patched[0] = 0x99;
  const files = [
    { role: 'rom', name: 'hack.neo', size: original.length, lastModified: 42 },
  ];
  const originalKey = fingerprint('mvs', files, contentDigest(original));
  const patchedKey = fingerprint('mvs', files, contentDigest(patched));
  assert.notEqual(contentDigest(original), contentDigest(patched));
  assert.notEqual(originalKey, patchedKey);
});

test('the content digest samples both ends and ignores the middle', () => {
  const bytes = new Uint8Array(CONTENT_SAMPLE_BYTES * 4).fill(1);
  const base = contentDigest(bytes);

  const middle = bytes.slice();
  middle[CONTENT_SAMPLE_BYTES * 2] = 2;
  assert.equal(contentDigest(middle), base, 'middle is outside the sample');

  const head = bytes.slice();
  head[0] = 2;
  assert.notEqual(contentDigest(head), base);

  const tail = bytes.slice();
  tail[tail.length - 1] = 2;
  assert.notEqual(contentDigest(tail), base);
});

test('the content digest mixes in the total length', () => {
  // Both buffers have identical sampled bytes (all 7 at both ends); only the
  // length term can tell them apart.
  const long = new Uint8Array(CONTENT_SAMPLE_BYTES * 4).fill(7);
  const short = new Uint8Array(CONTENT_SAMPLE_BYTES * 3).fill(7);
  assert.notEqual(contentDigest(long), contentDigest(short));
});

test('fingerprint includes disc roles so a track change is another game', () => {
  const disc = [
    { role: 'rom', name: 'game.cue', size: 120, lastModified: 5 },
    { role: 'disc', name: 'game.bin', size: 1000, lastModified: 5 },
  ];
  const extra = [...disc, { role: 'disc', name: 'track02.bin', size: 200, lastModified: 6 }];
  assert.notEqual(
    fingerprint('cdz', disc, DIGEST),
    fingerprint('cdz', extra, DIGEST),
  );
});

test('saveLabel strips the extension and separators', () => {
  assert.equal(saveLabel('turfmast.neo'), 'turfmast');
  assert.equal(saveLabel('2020bb.neo'), '2020bb');
  assert.equal(saveLabel('last_resort.neo'), 'last resort');
  assert.equal(saveLabel('Game-Cue.CUE'), 'Game Cue');
  assert.equal(saveLabel('disc.chd'), 'disc');
  assert.equal(saveLabel(''), 'Unknown game');
});

test('a matching record is compatible', () => {
  assert.deepEqual(checkCompatibility(record(), { coreVersion: '0.5.1' }), { ok: true });
});

test('a core version mismatch refuses and names both versions', () => {
  const result = checkCompatibility(record(), { coreVersion: '0.5.2' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'core-mismatch');
  assert.equal(
    result.message,
    'This save state is from Geolith 0.5.1, but this build runs Geolith ' +
      '0.5.2. It was kept and cannot be loaded.',
  );
  assert.match(result.message, /0\.5\.1/);
  assert.match(result.message, /0\.5\.2/);
});

test('the version refusal message is stable', () => {
  assert.equal(
    coreVersionMismatchMessage('0.5.1', '0.6.0'),
    'This save state is from Geolith 0.5.1, but this build runs Geolith ' +
      '0.6.0. It was kept and cannot be loaded.',
  );
});

test('the Load hint is null only for a loadable record', () => {
  const expectation = { coreVersion: '0.5.1' };
  assert.equal(loadStateHint(null, expectation), NO_SAVE_HINT);
  assert.equal(loadStateHint(record(), expectation), null);
  assert.equal(
    loadStateHint(record({ coreVersion: '0.5.0' }), expectation),
    coreVersionMismatchMessage('0.5.0', '0.5.1'),
  );
});

test('eviction keeps the newest MAX_SAVED_GAMES - 1 other games', () => {
  const records = Array.from({ length: MAX_SAVED_GAMES }, (_, index) => ({
    fingerprint: `game-${index}`,
    savedAt: index,
  }));
  const victims = evictionVictims(records, 'incoming');
  assert.deepEqual(victims, ['game-0']);
  assert.equal(records.length - victims.length + 1, MAX_SAVED_GAMES);
});

test('eviction treats a resave as in place and never evicts it', () => {
  const records = Array.from({ length: MAX_SAVED_GAMES }, (_, index) => ({
    fingerprint: `game-${index}`,
    savedAt: index,
  }));
  assert.deepEqual(evictionVictims(records, 'game-0'), []);
  // Resaving any existing game at the cap replaces it in place: the count
  // stays at MAX_SAVED_GAMES, so nothing else is evicted.
  assert.deepEqual(evictionVictims(records, 'game-1'), []);
});

test('eviction removes several when the database is already over the cap', () => {
  const records = [
    { fingerprint: 'a', savedAt: 10 },
    { fingerprint: 'b', savedAt: 20 },
    { fingerprint: 'c', savedAt: 30 },
    { fingerprint: 'd', savedAt: 40 },
    { fingerprint: 'e', savedAt: 50 },
    { fingerprint: 'f', savedAt: 60 },
  ];
  assert.deepEqual(evictionVictims(records, 'new', MAX_SAVED_GAMES), ['a', 'b']);
});

test('eviction breaks equal timestamps deterministically', () => {
  const records = [
    { fingerprint: 'b', savedAt: 1 },
    { fingerprint: 'a', savedAt: 1 },
  ];
  assert.deepEqual(evictionVictims(records, 'new', 2), ['a']);
  assert.deepEqual(evictionVictims([...records].reverse(), 'new', 2), ['a']);
});

test('metadata and record guards accept real values and reject broken ones', () => {
  const { bytes: _bytes, ...meta } = record();
  assert.equal(isSaveStateMeta(meta), true);
  assert.equal(isSaveStateRecord(record()), true);
  assert.equal(isSaveStateMeta(record()), true);
  assert.equal(isSaveStateMeta(null), false);
  assert.equal(isSaveStateMeta({}), false);
  assert.equal(isSaveStateMeta({ ...meta, savedAt: 'yesterday' }), false);
  assert.equal(isSaveStateRecord(meta), false);
  assert.equal(isSaveStateRecord({ ...record(), bytes: [1, 2, 3] }), false);
});

test('every storage failure has a user-facing message', () => {
  const messages = ['unavailable', 'quota', 'read', 'write'].map((code) =>
    stateStorageMessage(code),
  );
  for (const message of messages) {
    assert.ok(message.length > 20, `message too short: ${message}`);
  }
  assert.equal(new Set(messages).size, messages.length);
  assert.match(messages[0], /private mode/);
  assert.match(messages[1], /Free up space in your browser/);
  assert.doesNotMatch(messages[1], /remove another game/);
});
