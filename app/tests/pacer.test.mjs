import test from 'node:test';
import assert from 'node:assert/strict';
import { paceAudioClock } from '../../engine/src/geolith.pacer.ts';

const FRAMERATE = 60;
const PREFILL = 2;
const MAX_CATCHUP = 2;
const STALL_MS = 100;

/**
 * Thread the pacer state across ticks the same way the SDK does. Defaults:
 * audio clock 5 s, two prefill frames rendered at calibration.
 */
function makePacer() {
  let state = {
    lastAudioSeconds: 5,
    lastProgressMs: 0,
    stalled: false,
    wallStartMs: 0,
    wallFrames: 0,
    framesProduced: PREFILL,
    audioClockZero: 5,
  };
  return (overrides = {}) => {
    const result = paceAudioClock({
      audioSeconds: 5,
      wallMs: 0,
      framerate: FRAMERATE,
      prefillFrames: PREFILL,
      running: true,
      paused: false,
      stallMs: STALL_MS,
      maxCatchup: MAX_CATCHUP,
      ...state,
      ...overrides,
    });
    state = {
      lastAudioSeconds: result.lastAudioSeconds,
      lastProgressMs: result.lastProgressMs,
      stalled: result.stalled,
      wallStartMs: result.wallStartMs,
      wallFrames: result.wallFrames,
      framesProduced: result.framesProduced,
      audioClockZero: result.audioClockZero,
    };
    return result;
  };
}

test('frozen audio clock renders nothing before 100 ms, then prefills on the wall clock', () => {
  const tick = makePacer();
  for (const wallMs of [16, 50, 99]) {
    const result = tick({ wallMs });
    assert.equal(result.source, 'audio', `tick at ${wallMs} ms is still on the audio clock`);
    assert.equal(result.frames, 0, `tick at ${wallMs} ms must not render`);
    assert.equal(result.reanchor, false);
  }

  const stalled = tick({ wallMs: 100 });
  assert.equal(stalled.source, 'wall');
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.frames, PREFILL, 'the fallback catches up to the prefill, capped');
  assert.equal(stalled.reanchor, false);

  const next = tick({ wallMs: 116 });
  assert.ok(next.frames <= MAX_CATCHUP, 'the next fallback tick stays under the catch-up cap');
  assert.equal(next.source, 'wall');
});

test('audio resuming after a stall re-anchors and does not double count', () => {
  const tick = makePacer();
  const stalled = tick({ wallMs: 100 });
  assert.equal(stalled.frames, PREFILL);

  // 130 ms later the clock jumped by 100 ms of audio: audio is back.
  const back = tick({ wallMs: 130, audioSeconds: 5.1 });
  assert.equal(back.source, 'audio');
  assert.equal(back.reanchor, true, 'the SDK must flush and prefill again');
  assert.equal(back.frames, 0, 'the re-anchor tick renders no deadline frames');
  assert.equal(back.framesProduced, PREFILL);
  assert.equal(back.audioClockZero, 5.1);
  assert.equal(back.stalled, false);

  const next = tick({ wallMs: 146.67, audioSeconds: 5.11667 });
  assert.equal(next.source, 'audio');
  assert.equal(next.frames, 1, 'one elapsed frame, not a burst of the stalled backlog');
  assert.ok(next.frames <= MAX_CATCHUP);

  const after = tick({ wallMs: 163.34, audioSeconds: 5.13334 });
  assert.equal(after.frames, 1);
  assert.ok(after.frames <= MAX_CATCHUP);
  assert.equal(after.framesProduced, PREFILL + 2, 'no frame is counted twice after re-anchoring');
});

test('a 10 s audio-clock jump is capped at maxCatchup', () => {
  const tick = makePacer();
  const result = tick({ wallMs: 16, audioSeconds: 15 });
  assert.equal(result.source, 'audio');
  assert.equal(result.frames, MAX_CATCHUP);
  assert.equal(result.framesProduced, PREFILL + MAX_CATCHUP);
});

test('a second stall after a successful re-anchor falls back again', () => {
  const tick = makePacer();
  tick({ wallMs: 100 }); // first stall
  const back = tick({ wallMs: 130, audioSeconds: 5.1 });
  assert.equal(back.reanchor, true);
  tick({ wallMs: 146.67, audioSeconds: 5.11667 }); // healthy tick refreshes lastProgressMs

  const second = tick({ wallMs: 247, audioSeconds: 5.11667 });
  assert.equal(second.source, 'wall');
  assert.equal(second.stalled, true);
  assert.equal(second.frames, PREFILL);
  assert.equal(second.wallStartMs, 146.67);

  const resumed = tick({ wallMs: 270, audioSeconds: 5.2 });
  assert.equal(resumed.reanchor, true);
  assert.equal(resumed.stalled, false);
});

test('defensive branch: paused ticks do not advance or re-anchor', () => {
  // Production tick() returns before calling the pacer while paused; this
  // guards the pure module for direct users and future call sites.
  const tick = makePacer();
  const result = tick({ wallMs: 16, audioSeconds: 20, paused: true });
  assert.equal(result.source, 'idle');
  assert.equal(result.frames, 0);
  assert.equal(result.reanchor, false);
  assert.equal(result.framesProduced, PREFILL);
  assert.equal(result.lastAudioSeconds, 5);
  assert.equal(result.stalled, false);
});

test('a non-running audio context uses the existing wall-clock fallback', () => {
  const tick = makePacer();
  const first = tick({ running: false, wallMs: 1000, audioSeconds: 0 });
  assert.equal(first.source, 'wall');
  assert.equal(first.frames, 0);
  assert.equal(first.wallStartMs, 1000);

  const second = tick({ running: false, wallMs: 1016.67, audioSeconds: 0 });
  assert.equal(second.source, 'wall');
  assert.equal(second.frames, 1);
});

test('healthy high-refresh ticks never look stalled', () => {
  const tick = makePacer();
  for (let i = 1; i <= 120; i++) {
    const wallMs = i * 4.1667;
    const result = tick({ wallMs, audioSeconds: 5 + wallMs / 1000 });
    assert.equal(result.source, 'audio', `tick ${i} stayed on the audio clock`);
    assert.ok(result.frames >= 0 && result.frames <= MAX_CATCHUP);
  }
});

// The 32-bit ring word wrap (0xFFFFFF00 -> 0x00000100) happens in
// WorkerAudioContext.currentTime, before this module sees seconds, so its test
// belongs to the ring/worker test foundation, not here (tracked in BACKLOG).
