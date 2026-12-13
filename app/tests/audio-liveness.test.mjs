import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUDIO_LIVENESS_SAMPLES,
  AUDIO_LIVENESS_SAMPLE_MS,
  AudioLivenessLatch,
} from '../src/player/audio-liveness.ts';

const HEALTHY = { running: true, paused: false, hidden: false };

/** Feed `count` samples at the product cadence, starting at `nowMs`. */
function feed(latch, { consumed, count, nowMs, step = AUDIO_LIVENESS_SAMPLE_MS, ...overrides }) {
  let at = nowMs;
  let value = consumed;
  let result;
  for (let i = 0; i < count; i++) {
    at += step;
    result = latch.sample({ consumed: value, nowMs: at, ...HEALTHY, ...overrides });
  }
  return { result, nowMs: at };
}

/** A latch that has already seen one real advance (armed). */
function armedLatch() {
  const latch = new AudioLivenessLatch();
  latch.sample({ consumed: 1000, nowMs: 0, ...HEALTHY });
  latch.sample({ consumed: 1128, nowMs: AUDIO_LIVENESS_SAMPLE_MS, ...HEALTHY });
  assert.equal(latch.isArmed, true, 'fixture: the latch must be armed');
  assert.equal(latch.isTripped, false);
  return latch;
}

test('the product cadence is 250 ms and the latch trips after 12 samples', () => {
  assert.equal(AUDIO_LIVENESS_SAMPLE_MS, 250);
  assert.equal(AUDIO_LIVENESS_SAMPLES, 12);
  // 12 x 250 ms = 3 s of frozen audio.
  assert.equal(AUDIO_LIVENESS_SAMPLE_MS * AUDIO_LIVENESS_SAMPLES, 3000);
});

test('a consumer that has never advanced never trips', () => {
  const latch = new AudioLivenessLatch();
  const { result } = feed(latch, { consumed: 0, count: 40, nowMs: 0 });
  assert.equal(latch.isArmed, false);
  assert.equal(latch.isTripped, false);
  assert.equal(result.tripped, false, 'a dead-from-boot worklet must not pause the game');
});

test('the first advance arms the latch without counting a stall', () => {
  const latch = new AudioLivenessLatch();
  latch.sample({ consumed: 0, nowMs: 0, ...HEALTHY });
  assert.equal(latch.isArmed, false, 'one observation is only a baseline');
  const result = latch.sample({
    consumed: 128,
    nowMs: AUDIO_LIVENESS_SAMPLE_MS,
    ...HEALTHY,
  });
  assert.equal(result.armed, true);
  assert.equal(result.stillSamples, 0);
  assert.equal(result.tripped, false);
});

test('11 still samples do not trip; the 12th does', () => {
  const latch = armedLatch();
  const at = AUDIO_LIVENESS_SAMPLE_MS * 2;
  const eleven = feed(latch, { consumed: 1128, count: 11, nowMs: at });
  assert.equal(eleven.result.stillSamples, 11);
  assert.equal(eleven.result.tripped, false, '2.75 s of silence is still transient');

  const twelfth = feed(latch, {
    consumed: 1128,
    count: 1,
    nowMs: eleven.nowMs,
  });
  assert.equal(twelfth.result.stillSamples, 12);
  assert.equal(twelfth.result.tripped, true);
  assert.equal(latch.isTripped, true);
});

test('an advance while paused or not running still arms the latch', () => {
  // The worklet consumes silence from the moment it is created, so the proving
  // advance can land while the game is still starting (paused input true).
  const latch = new AudioLivenessLatch();
  latch.sample({ consumed: 0, nowMs: 0, ...HEALTHY, paused: true });
  latch.sample({ consumed: 128, nowMs: AUDIO_LIVENESS_SAMPLE_MS, ...HEALTHY, paused: true });
  assert.equal(latch.isArmed, true, 'a real advance proves the consumer works');
  assert.equal(latch.isTripped, false);
});

test('a paused, hidden or non-running context resets the count', () => {
  for (const blocker of [{ paused: true }, { hidden: true }, { running: false }]) {
    const latch = armedLatch();
    const at = AUDIO_LIVENESS_SAMPLE_MS * 2;
    const eleven = feed(latch, { consumed: 1128, count: 11, nowMs: at });
    assert.equal(eleven.result.tripped, false);
    latch.sample({ consumed: 1128, nowMs: eleven.nowMs + AUDIO_LIVENESS_SAMPLE_MS, ...HEALTHY, ...blocker });
    assert.equal(latch.isTripped, false);
    // A full latch after the interruption still needs 12 fresh samples.
    const after = feed(latch, { consumed: 1128, count: 11, nowMs: eleven.nowMs + AUDIO_LIVENESS_SAMPLE_MS, ...blocker });
    assert.equal(after.result.stillSamples, 0, `${JSON.stringify(blocker)} must stay inert`);
    assert.equal(after.result.tripped, false);
  }
});

test('an advance clears a tripped latch and restarts the count', () => {
  const latch = armedLatch();
  const stalled = feed(latch, { consumed: 1128, count: 12, nowMs: AUDIO_LIVENESS_SAMPLE_MS * 2 });
  assert.equal(stalled.result.tripped, true);

  const recovered = latch.sample({
    consumed: 1256,
    nowMs: stalled.nowMs + AUDIO_LIVENESS_SAMPLE_MS,
    ...HEALTHY,
  });
  assert.equal(recovered.tripped, false);
  assert.equal(recovered.stillSamples, 0);
  assert.equal(latch.isTripped, false);
});

test('flapping audio (partial stalls with advances) never trips', () => {
  const latch = armedLatch();
  let nowMs = AUDIO_LIVENESS_SAMPLE_MS * 2;
  let consumed = 1128;
  for (let cycle = 0; cycle < 5; cycle++) {
    const stall = feed(latch, { consumed, count: 11, nowMs });
    assert.equal(stall.result.tripped, false);
    nowMs = stall.nowMs;
    consumed += 128;
    const advance = latch.sample({ consumed, nowMs: nowMs + AUDIO_LIVENESS_SAMPLE_MS, ...HEALTHY });
    nowMs += AUDIO_LIVENESS_SAMPLE_MS;
    assert.equal(advance.stillSamples, 0);
    assert.equal(advance.tripped, false);
  }
});

test('duplicate samples inside half the interval are ignored', () => {
  const latch = armedLatch();
  let nowMs = AUDIO_LIVENESS_SAMPLE_MS * 2;
  // Six 250 ms boxes with an extra sample in each: if the burst counted, the
  // latch would see 12 still samples and trip after 1.5 s instead of 3 s.
  for (let box = 0; box < 6; box++) {
    nowMs += 60;
    latch.sample({ consumed: 1128, nowMs, ...HEALTHY });
    nowMs += 60;
    latch.sample({ consumed: 1128, nowMs, ...HEALTHY });
    nowMs += 130;
  }
  assert.equal(latch.isTripped, false, 'a burst must not fake 12 samples');
});

test('a timer that fires slightly early still counts every sample', () => {
  const latch = armedLatch();
  let nowMs = AUDIO_LIVENESS_SAMPLE_MS * 2;
  for (let i = 0; i < 12; i++) {
    nowMs += AUDIO_LIVENESS_SAMPLE_MS - 5; // 245 ms, a typical early timer
    latch.sample({ consumed: 1128, nowMs, ...HEALTHY });
  }
  assert.equal(latch.isTripped, true, 'early timers must not stretch 3 s to 6 s');
});

test('the 2^31 sign boundary counts as progress', () => {
  const latch = new AudioLivenessLatch();
  latch.sample({ consumed: 0x7fffff00, nowMs: 0, ...HEALTHY });
  const crossed = latch.sample({
    consumed: 0x80000000,
    nowMs: AUDIO_LIVENESS_SAMPLE_MS,
    ...HEALTHY,
  });
  assert.equal(crossed.armed, true);
  assert.equal(crossed.stillSamples, 0);
});

test('a true 2^32 consumed counter wrap counts as progress', () => {
  const latch = new AudioLivenessLatch();
  latch.sample({ consumed: 0xfffffe80, nowMs: 0, ...HEALTHY });
  // `>>> 0` turns the wrapped counter into 0; the comparison must see progress.
  const wrapped = latch.sample({
    consumed: 0x00000000,
    nowMs: AUDIO_LIVENESS_SAMPLE_MS,
    ...HEALTHY,
  });
  assert.equal(wrapped.armed, true);
  assert.equal(wrapped.stillSamples, 0);
});

test('reset() forgets the arm, the trip and the baseline', () => {
  const latch = armedLatch();
  feed(latch, { consumed: 1128, count: 12, nowMs: AUDIO_LIVENESS_SAMPLE_MS * 2 });
  assert.equal(latch.isTripped, true);

  latch.reset();
  assert.equal(latch.isArmed, false);
  assert.equal(latch.isTripped, false);

  const { result } = feed(latch, { consumed: 1128, count: 20, nowMs: AUDIO_LIVENESS_SAMPLE_MS * 20 });
  assert.equal(result.tripped, false, 'a reset latch needs a fresh advance before it can trip');
});
