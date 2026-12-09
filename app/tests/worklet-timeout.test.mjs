import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WORKLET_ADD_MODULE_TIMEOUT_MS,
  WORKLET_TIMEOUT_MESSAGE,
  WorkletModuleTimeoutError,
  raceWorkletModuleLoad,
} from '../src/player/worklet-timeout.ts';

test('the product timeout is 6 s and the message states it', () => {
  assert.equal(WORKLET_ADD_MODULE_TIMEOUT_MS, 6000);
  assert.equal(
    WORKLET_TIMEOUT_MESSAGE,
    'Audio could not start: the browser did not load the audio worklet within 6 s.',
  );
});

test('a load that resolves before the timeout resolves the race', async () => {
  await raceWorkletModuleLoad(
    new Promise((resolve) => setTimeout(resolve, 5)),
    100,
  );
});

test('a load that rejects before the timeout preserves the original error', async () => {
  const original = new Error('addModule rejected');
  await assert.rejects(
    raceWorkletModuleLoad(Promise.reject(original), 1000),
    (error) => {
      assert.equal(error, original);
      return true;
    },
  );
});

test('a never-settling load rejects with the timeout error', async () => {
  const started = Date.now();
  await assert.rejects(
    raceWorkletModuleLoad(new Promise(() => {}), 20),
    (error) => {
      assert.ok(error instanceof WorkletModuleTimeoutError);
      assert.equal(error.name, 'WorkletModuleTimeoutError');
      assert.equal(error.message, WORKLET_TIMEOUT_MESSAGE);
      return true;
    },
  );
  assert.ok(Date.now() - started >= 15, 'the timeout must actually elapse');
});

test('a late settlement after the timeout causes no unhandled rejection', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let resolveLate;
    const lateResolve = new Promise((resolve) => {
      resolveLate = resolve;
    });
    await assert.rejects(
      raceWorkletModuleLoad(lateResolve, 10),
      WorkletModuleTimeoutError,
    );
    resolveLate();

    let rejectLate;
    const lateReject = new Promise((_, reject) => {
      rejectLate = reject;
    });
    await assert.rejects(
      raceWorkletModuleLoad(lateReject, 10),
      WorkletModuleTimeoutError,
    );
    rejectLate(new Error('late addModule failure'));

    // Give the abandoned promises a turn to settle and surface.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});
