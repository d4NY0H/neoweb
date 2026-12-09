import assert from 'node:assert/strict';
import test from 'node:test';
import {
  START_GUARD_EXPIRED,
  START_GUARD_TIMEOUT_TEXT,
  awaitDeadline,
  startDeadline,
} from '../src/views/start-guard.ts';

/** Deterministic timer pair: nothing fires until `fire()` is called. */
function fakeTimers() {
  let nextId = 1;
  const entries = new Map();
  return {
    timers: {
      set(callback) {
        const id = nextId++;
        entries.set(id, callback);
        return id;
      },
      clear(id) {
        entries.delete(id);
      },
    },
    /** Fire every armed timer once, leaving later duplicate calls safe. */
    fire() {
      const callbacks = [...entries.values()];
      entries.clear();
      for (const callback of callbacks) callback();
    },
    /** Fire the same callback twice, as a broken timer might. */
    fireTwice() {
      const callbacks = [...entries.values()];
      entries.clear();
      for (const callback of callbacks) {
        callback();
        callback();
      }
    },
    pending() {
      return entries.size;
    },
  };
}

test('the timeout message says the check did not finish', () => {
  assert.equal(
    START_GUARD_TIMEOUT_TEXT,
    'Checking took too long. Choose the file again.',
  );
});

test('an expiry fires once and marks the deadline expired', async () => {
  const clock = fakeTimers();
  let fired = 0;
  const deadline = startDeadline(10, () => fired++, clock.timers);

  assert.equal(deadline.expired, false);
  clock.fireTwice();
  assert.equal(fired, 1);
  assert.equal(deadline.expired, true);
  assert.equal(deadline.cancelled, false);
  await deadline.whenExpired;
  assert.equal(clock.pending(), 0);
});

test('settle before expiry cancels the timer and is idempotent', () => {
  const clock = fakeTimers();
  let fired = 0;
  const deadline = startDeadline(10, () => fired++, clock.timers);

  assert.equal(deadline.settle(), true);
  assert.equal(deadline.settle(), false);
  clock.fire();
  assert.equal(fired, 0);
  assert.equal(deadline.expired, false);
  assert.equal(deadline.cancelled, false);
});

test('settle after expiry is a no-op and never re-fires', () => {
  const clock = fakeTimers();
  let fired = 0;
  const deadline = startDeadline(10, () => fired++, clock.timers);

  clock.fire();
  assert.equal(deadline.expired, true);
  assert.equal(deadline.settle(), false);
  clock.fire();
  assert.equal(fired, 1);
});

test('cancel (dispose or a superseding pick) stops the timer and resolves whenExpired', async () => {
  const clock = fakeTimers();
  let fired = 0;
  const deadline = startDeadline(10, () => fired++, clock.timers);

  deadline.cancel();
  deadline.cancel();
  clock.fire();
  assert.equal(fired, 0);
  assert.equal(deadline.expired, false);
  assert.equal(deadline.cancelled, true);
  assert.equal(clock.pending(), 0);
  // `awaitDeadline` must observe a cancellation immediately, without onExpire.
  await deadline.whenExpired;
  assert.equal(fired, 0);
});

test('a cancelled attempt abandons a hung step as expired', async () => {
  const clock = fakeTimers();
  const deadline = startDeadline(10, () => {}, clock.timers);
  const outcome = awaitDeadline(deadline, new Promise(() => {}));

  deadline.cancel();
  assert.equal(await outcome, START_GUARD_EXPIRED);
  assert.equal(deadline.cancelled, true);
  assert.equal(deadline.expired, false);
  assert.equal(clock.pending(), 0);
});

test('awaitDeadline passes through a value or a real error before expiry', async () => {
  const clock = fakeTimers();
  const deadline = startDeadline(1000, () => {}, clock.timers);
  assert.equal(await awaitDeadline(deadline, Promise.resolve('file')), 'file');

  const original = new Error('read failed');
  await assert.rejects(
    awaitDeadline(deadline, Promise.reject(original)),
    (error) => error === original,
  );
  assert.equal(deadline.settle(), true);
});

test('a late rejection of an abandoned read causes no unhandled rejection', async () => {
  const clock = fakeTimers();
  const deadline = startDeadline(10, () => {}, clock.timers);
  let rejectLate;
  const work = new Promise((_resolve, reject) => {
    rejectLate = reject;
  });

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const outcome = awaitDeadline(deadline, work);
    clock.fire();
    assert.equal(await outcome, START_GUARD_EXPIRED);

    rejectLate(new Error('late read failure'));
    // Give the abandoned promise a turn to settle and surface.
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});

test('a value that arrives in the expiry turn is still treated as expired', async () => {
  const clock = fakeTimers();
  const deadline = startDeadline(10, () => {}, clock.timers);
  const outcome = awaitDeadline(deadline, Promise.resolve('late value'));

  // The value is already queued, but the deadline fires before the caller sees
  // it: a half-settled attempt must not write back.
  clock.fire();
  assert.equal(await outcome, START_GUARD_EXPIRED);
});
