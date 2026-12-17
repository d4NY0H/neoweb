import assert from 'node:assert/strict';
import test from 'node:test';
import { ScreenWakeLock } from '../src/player/wake-lock.ts';

/** A browser wake lock whose requests are settled by the test. */
function fakeHost() {
  const host = {
    hidden: false,
    requests: [],
    visible: () => !host.hidden,
    request() {
      return new Promise((resolve, reject) => {
        const listeners = [];
        const sentinel = {
          released: 0,
          async release() {
            sentinel.released++;
          },
          addEventListener(_type, listener) {
            listeners.push(listener);
          },
          /** The browser takes the lock away. */
          revoke() {
            for (const listener of listeners) listener();
          },
        };
        host.requests.push({
          sentinel,
          grant: () => resolve(sentinel),
          refuse: () => reject(new Error('NotAllowedError')),
        });
      });
    },
  };
  return host;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('holds one lock while running and releases it on pause', async () => {
  const host = fakeHost();
  const lock = new ScreenWakeLock(host);
  lock.update(true);
  lock.update(true);
  assert.equal(host.requests.length, 1);
  host.requests[0].grant();
  await settle();
  lock.update(true);
  assert.equal(host.requests.length, 1);
  lock.update(false);
  assert.equal(host.requests[0].sentinel.released, 1);
  lock.update(true);
  assert.equal(host.requests.length, 2);
});

for (const [name, stop] of [
  ['pause', (lock) => lock.update(false)],
  ['dispose', (lock) => lock.dispose()],
  ['hide', (lock, host) => ((host.hidden = true), lock.update(true))],
]) {
  test(`a request that lands after ${name} is released at once`, async () => {
    const host = fakeHost();
    const lock = new ScreenWakeLock(host);
    lock.update(true);
    stop(lock, host);
    host.requests[0].grant();
    await settle();
    assert.equal(host.requests[0].sentinel.released, 1);
  });
}

test('a pause and resume during the request keeps that one lock', async () => {
  const host = fakeHost();
  const lock = new ScreenWakeLock(host);
  lock.update(true);
  lock.update(false);
  lock.update(true);
  host.requests[0].grant();
  await settle();
  assert.equal(host.requests.length, 1);
  assert.equal(host.requests[0].sentinel.released, 0);
});

test('asks again after the browser dropped the lock', async () => {
  const host = fakeHost();
  const lock = new ScreenWakeLock(host);
  lock.update(true);
  host.requests[0].grant();
  await settle();
  host.requests[0].sentinel.revoke();
  assert.equal(host.requests.length, 1, 'no retry on its own');
  lock.update(true);
  assert.equal(host.requests.length, 2);
});

test('a refused or missing API is silent and can be tried again', async () => {
  const host = fakeHost();
  const lock = new ScreenWakeLock(host);
  lock.update(true);
  host.requests[0].refuse();
  await settle();
  lock.update(true);
  assert.equal(host.requests.length, 2);

  const missing = new ScreenWakeLock({
    visible: () => true,
    request: () => {
      throw new TypeError('navigator.wakeLock is undefined');
    },
  });
  missing.update(true);
  await settle();
  missing.update(false);
});

test('nothing is requested while hidden or after dispose', () => {
  const host = fakeHost();
  const lock = new ScreenWakeLock(host);
  host.hidden = true;
  lock.update(true);
  host.hidden = false;
  lock.dispose();
  lock.update(true);
  assert.equal(host.requests.length, 0);
});
