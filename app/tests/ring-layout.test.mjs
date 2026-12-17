import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AUDIO_RING, FRAME_RING } from '../src/player/ring-layout.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(appRoot, file), 'utf8');

const RING_USERS = [
  'src/player/audio-ring.ts',
  'src/player/frame-ring.ts',
  'src/player/worker-engine.ts',
  'src/player/engine-worker.ts',
];

test('the audio ring layout is pinned', () => {
  // The browser test stub in tests/browser/audio-liveness.test.mjs writes
  // these indices as literals (it runs in the page and cannot import).
  assert.deepEqual(
    { ...AUDIO_RING },
    { write: 0, read: 1, underruns: 2, consumed: 3, controlWords: 4, controlBytes: 16 },
  );
  assert.equal(AUDIO_RING.controlBytes, AUDIO_RING.controlWords * 4);
});

test('the frame ring layout is pinned', () => {
  assert.deepEqual({ ...FRAME_RING }, { seq: 0, width: 1, height: 2, controlWords: 8 });
});

test('ring users index the control block by name, not by number', () => {
  const literal =
    /Atomics\.(?:load|store|add|sub|exchange|compareExchange)\(\s*[\w.]*control\s*,\s*\d/;
  // Control view length and sample-data offset (offset 0 is the layout's start).
  const literalView = /new Int32Array\([^,)]+,\s*0\s*,\s*\d|new Int16Array\([^,)]+,\s*\d/;
  for (const file of RING_USERS) {
    const source = read(file);
    assert.doesNotMatch(source, literal, `${file} uses a numeric control index`);
    assert.doesNotMatch(source, literalView, `${file} uses a numeric ring offset`);
  }
});

/**
 * The worklet runs from a Blob and gets the layout interpolated into its
 * source. Rebuild that source the same way and drive one quantum against a
 * ring laid out by AUDIO_RING.
 */
function loadRingWorklet() {
  const source = read('src/player/audio-ring.ts');
  const match = source.match(/const RING_WORKLET_SOURCE = `([\s\S]*?)`;/);
  assert.ok(match, 'RING_WORKLET_SOURCE not found');
  const body = match[1].replace(/\$\{AUDIO_RING\.(\w+)\}/g, (_, key) => {
    assert.ok(key in AUDIO_RING, `unknown AUDIO_RING.${key}`);
    return String(AUDIO_RING[key]);
  });
  assert.doesNotMatch(body, /\$\{/, 'the worklet interpolates something besides AUDIO_RING');
  let registered = null;
  class AudioWorkletProcessor {}
  const registerProcessor = (_name, ctor) => {
    registered = ctor;
  };
  new Function('AudioWorkletProcessor', 'registerProcessor', body)(
    AudioWorkletProcessor,
    registerProcessor,
  );
  return registered;
}

test('the worklet consumes through the shared layout', () => {
  const Sink = loadRingWorklet();
  const capacity = 8;
  const sab = new SharedArrayBuffer(AUDIO_RING.controlBytes + capacity * 2 * 2);
  const control = new Int32Array(sab, 0, AUDIO_RING.controlWords);
  const data = new Int16Array(sab, AUDIO_RING.controlBytes);
  // Three queued frames, the producer's way.
  for (let i = 0; i < 6; i++) data[i] = (i + 1) * 1024;
  Atomics.store(control, AUDIO_RING.write, 3);

  const sink = new Sink({ processorOptions: { sab } });
  const L = new Float32Array(4);
  const R = new Float32Array(4);
  assert.equal(sink.process([], [[L, R]]), true);

  assert.equal(Atomics.load(control, AUDIO_RING.read), 3);
  assert.equal(Atomics.load(control, AUDIO_RING.consumed), 4);
  // Ran dry after data in the same quantum: one underrun.
  assert.equal(Atomics.load(control, AUDIO_RING.underruns), 1);
  assert.equal(Atomics.load(control, AUDIO_RING.write), 3);
  assert.equal(L[0], 1024 / 32768);
  assert.equal(R[2], 6144 / 32768);
  assert.equal(L[3], 0);
});
