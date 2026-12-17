/**
 * Start-up isolation: every failure must settle (never a blank page) and only a
 * successful activation may reload, once per tab.
 */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { ensureCrossOriginIsolation } from '../src/isolation.ts';

const never = new Promise(() => {});
const originals = ['window', 'navigator'].map((name) => [
  name,
  Object.getOwnPropertyDescriptor(globalThis, name),
]);

afterEach(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
});

function install({ register = async () => {}, ready = Promise.resolve(), stored = [] } = {}) {
  const items = new Map(stored);
  const seen = { reloads: 0, items };
  const window = {
    crossOriginIsolated: false,
    isSecureContext: true,
    location: { reload: () => (seen.reloads += 1) },
    sessionStorage: {
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => items.set(key, value),
      removeItem: (key) => items.delete(key),
    },
  };
  for (const [name, value] of [
    ['window', window],
    ['navigator', { serviceWorker: { register, ready } }],
  ]) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  return seen;
}

test('an active worker reloads once', async () => {
  const seen = install();
  assert.equal(await ensureCrossOriginIsolation(1000), 'reload');
  assert.equal(seen.reloads, 1);
  // Still not isolated after that reload: run without, no loop.
  assert.equal(await ensureCrossOriginIsolation(1000), 'failed');
  assert.equal(seen.reloads, 1);
});

for (const [label, options] of [
  ['ready never resolves', { ready: never }],
  ['register never resolves', { register: () => never }],
  ['register rejects', { register: () => Promise.reject(new Error('blocked')) }],
]) {
  test(`${label}: starts without isolation and without reloading`, async (t) => {
    t.mock.method(console, 'warn', () => {});
    const seen = install(options);
    assert.equal(await ensureCrossOriginIsolation(20), 'failed');
    assert.equal(seen.reloads, 0);
    assert.equal(seen.items.size, 0, 'the next load may try again');
  });
}

test('ready after the timeout reports it once, without reloading', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let activate;
  const seen = install({ ready: new Promise((resolve) => (activate = resolve)) });
  let late = 0;
  assert.equal(await ensureCrossOriginIsolation(20, () => (late += 1)), 'failed');
  assert.equal(late, 0);
  activate();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(late, 1);
  assert.equal(seen.reloads, 0);
});

test('a rejected registration never reports a late ready', async (t) => {
  t.mock.method(console, 'warn', () => {});
  install({ register: () => Promise.reject(new Error('blocked')) });
  let late = 0;
  await ensureCrossOriginIsolation(20, () => (late += 1));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(late, 0);
});

for (const [label, change] of [
  ['an insecure page', () => (window.isSecureContext = false)],
  ['no service workers', () => Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} })],
  [
    'blocked storage',
    () =>
      Object.defineProperty(window, 'sessionStorage', {
        get: () => {
          throw new Error('SecurityError');
        },
      }),
  ],
]) {
  test(`${label}: unavailable, a reload would not help`, async () => {
    const seen = install();
    change();
    assert.equal(await ensureCrossOriginIsolation(20), 'unavailable');
    assert.equal(seen.reloads, 0);
  });
}
