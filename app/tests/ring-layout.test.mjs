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
    {
      write: 0,
      read: 1,
      underruns: 2,
      consumed: 3,
      consumer: 4,
      controlWords: 5,
      controlBytes: 20,
    },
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
  Atomics.store(control, AUDIO_RING.consumer, 1);

  const sink = new Sink({ processorOptions: { sab, consumerId: 1 } });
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

test('a replaced worklet retires before it touches the ring', () => {
  // Recovery rung 2: the old node is disconnected, but a disconnected
  // processor can keep running. Once a newer consumer id is published, the old
  // one must stop for good without moving any cursor, so two consumers never
  // advance the audio clock together.
  const Sink = loadRingWorklet();
  const capacity = 8;
  const sab = new SharedArrayBuffer(AUDIO_RING.controlBytes + capacity * 2 * 2);
  const control = new Int32Array(sab, 0, AUDIO_RING.controlWords);
  Atomics.store(control, AUDIO_RING.write, 6);
  Atomics.store(control, AUDIO_RING.consumer, 1);
  const oldSink = new Sink({ processorOptions: { sab, consumerId: 1 } });
  const out = () => [[new Float32Array(2), new Float32Array(2)]];
  assert.equal(oldSink.process([], out()), true);
  assert.equal(Atomics.load(control, AUDIO_RING.consumed), 2);

  // The replacement publishes its id after construction.
  const newSink = new Sink({ processorOptions: { sab, consumerId: 2 } });
  Atomics.store(control, AUDIO_RING.consumer, 2);

  assert.equal(oldSink.process([], out()), false, 'the old processor ends');
  assert.equal(Atomics.load(control, AUDIO_RING.read), 2);
  assert.equal(Atomics.load(control, AUDIO_RING.consumed), 2);

  assert.equal(newSink.process([], out()), true);
  assert.equal(Atomics.load(control, AUDIO_RING.read), 4);
  assert.equal(Atomics.load(control, AUDIO_RING.consumed), 4);

  // Retirement is final, even if the id were ever to come back around.
  Atomics.store(control, AUDIO_RING.consumer, 1);
  assert.equal(oldSink.process([], out()), false);
  assert.equal(Atomics.load(control, AUDIO_RING.consumed), 4);
});

test('a worklet running before its id is published waits instead of retiring', () => {
  const Sink = loadRingWorklet();
  const sab = new SharedArrayBuffer(AUDIO_RING.controlBytes + 8 * 2 * 2);
  const control = new Int32Array(sab, 0, AUDIO_RING.controlWords);
  Atomics.store(control, AUDIO_RING.write, 4);
  Atomics.store(control, AUDIO_RING.consumer, 1);
  const out = () => [[new Float32Array(2), new Float32Array(2)]];
  const oldSink = new Sink({ processorOptions: { sab, consumerId: 1 } });
  const newSink = new Sink({ processorOptions: { sab, consumerId: 2 } });

  assert.equal(newSink.process([], out()), true, 'not retired');
  assert.equal(Atomics.load(control, AUDIO_RING.read), 0);
  assert.equal(Atomics.load(control, AUDIO_RING.consumed), 0);
  // A replacement that fails to publish leaves the old consumer running.
  assert.equal(oldSink.process([], out()), true);

  Atomics.store(control, AUDIO_RING.consumer, 2);
  assert.equal(newSink.process([], out()), true);
  assert.equal(Atomics.load(control, AUDIO_RING.consumed), 4);
});

test('the sink publishes its consumer id only after construction', () => {
  const source = read('src/player/audio-ring.ts');
  const body = source.match(/function createRingSink[\s\S]*?\n}\n/);
  assert.ok(body, 'createRingSink not found');
  const create = body[0].indexOf('new AudioWorkletNode');
  const publish = body[0].indexOf('Atomics.store(ring.control, AUDIO_RING.consumer');
  assert.ok(create >= 0 && publish > create, 'consumer id published before the node exists');
});
