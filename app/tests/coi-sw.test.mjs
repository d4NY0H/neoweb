/** `public/coi-sw.js` run against a fake service-worker scope. */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../public/coi-sw.js', import.meta.url), 'utf8');

function respond(request, fetch) {
  const listeners = {};
  vm.runInNewContext(source, {
    self: {
      location: { origin: 'https://example.test' },
      addEventListener: (type, listener) => (listeners[type] = listener),
    },
    fetch,
    URL,
    Headers,
    Response,
  });
  let response = null;
  listeners.fetch({
    request: { url: 'https://example.test/x', cache: 'default', ...request },
    respondWith: (value) => (response = value),
  });
  return response;
}

const offline = () => Promise.reject(new TypeError('offline'));

test('adds the isolation headers', async () => {
  const response = await respond({ mode: 'navigate' }, async () => new Response('ok'));
  assert.equal(response.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
  assert.equal(response.headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');
});

test('a failed page load shows a notice instead of rejecting', async () => {
  const response = await respond({ mode: 'navigate' }, offline);
  assert.equal(response.status, 503);
  assert.match(await response.text(), /could not be loaded/);
});

test('a failed file load stays a network error', async () => {
  const response = await respond({ mode: 'cors' }, offline);
  assert.equal(response.type, 'error');
});

test('leaves only-if-cached requests of other modes to the browser', () => {
  assert.equal(respond({ cache: 'only-if-cached', mode: 'no-cors' }, offline), null);
});
