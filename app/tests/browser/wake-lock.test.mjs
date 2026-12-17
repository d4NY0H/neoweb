/**
 * The screen wake lock is held only while a game is actually running, on the
 * worker and the `?engine=main` path. `navigator.wakeLock` is replaced by a
 * stub that counts the locks it has handed out and not got back.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  baseUrl,
  bootSyntheticCartridge,
  chooseSyntheticCartridge,
  installAudioStub,
  killAudio,
  launchChromium,
  newPage,
  waitForAudioOverlay,
  watchConsole,
} from './helpers.mjs';

let browser;
let context;
let page;

before(async () => {
  browser = await launchChromium();
});

after(async () => {
  await browser?.close();
});

beforeEach(async () => {
  ({ context, page } = await newPage(browser));
});

afterEach(async () => {
  await context?.close();
  context = undefined;
});

/** `mode`: grant | deny | manual (the test settles) | missing. */
function installStub(mode) {
  window.__wake = { requests: 0, held: 0, pending: [] };
  window.__neowebHidden = false;
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (window.__neowebHidden ? 'hidden' : 'visible'),
  });
  const grant = () => {
    const sentinel = new EventTarget();
    let released = false;
    sentinel.release = async () => {
      if (released) return;
      released = true;
      window.__wake.held--;
      sentinel.dispatchEvent(new Event('release'));
    };
    window.__wake.held++;
    window.__wake.sentinel = sentinel;
    return sentinel;
  };
  const request = () => {
    window.__wake.requests++;
    if (mode === 'deny') {
      return Promise.reject(new DOMException('refused', 'NotAllowedError'));
    }
    if (mode === 'manual') {
      return new Promise((resolve) => {
        window.__wake.pending.push(() => resolve(grant()));
      });
    }
    return Promise.resolve(grant());
  };
  Object.defineProperty(navigator, 'wakeLock', {
    configurable: true,
    value: mode === 'missing' ? undefined : { request },
  });
}

async function boot(mode, query) {
  await page.addInitScript(installStub, mode);
  await page.goto(`${baseUrl}/${query}`);
  await chooseSyntheticCartridge(page);
  await bootSyntheticCartridge(page);
}

async function waitForHeld(expected) {
  await page.waitForFunction((n) => window.__wake.held === n, expected, {
    timeout: 5000,
  });
}

const pressMenu = () => page.keyboard.press('KeyM');
const status = () => page.locator('[data-player] [data-status]').textContent();

/**
 * The browser first releases the lock of a hidden page itself, then fires
 * `visibilitychange`.
 */
async function setHidden(hidden) {
  await page.evaluate(async (hidden) => {
    window.__neowebHidden = hidden;
    if (hidden) await window.__wake.sentinel?.release();
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

for (const [engine, query] of [['worker', ''], ['main', '?engine=main']]) {
  test(`held only while the game runs (${engine})`, async () => {
    await boot('grant', query);
    await waitForHeld(1);

    await pressMenu();
    await waitForHeld(0);
    await pressMenu();
    await waitForHeld(1);

    // Hiding pauses into the menu: nothing is requested until Resume.
    await setHidden(true);
    await setHidden(false);
    await waitForHeld(0);
    await page.locator('[data-menu-action="resume"]').click();
    await waitForHeld(1);

    await pressMenu();
    await page.locator('[data-menu-action="close"]').click();
    await page.locator('[data-player]').waitFor({ state: 'detached' });
    await waitForHeld(0);
  });

  test(`released when the player is left (${engine})`, async () => {
    await boot('grant', query);
    await waitForHeld(1);
    await page.goBack();
    await page.locator('[data-player]').waitFor({ state: 'detached' });
    await waitForHeld(0);
  });

  test(`a request that lands after the pause is released (${engine})`, async () => {
    await boot('manual', query);
    await page.waitForFunction(() => window.__wake.pending.length === 1);
    await pressMenu();
    await page.locator('[data-menu]').waitFor({ state: 'visible' });
    await page.evaluate(() => window.__wake.pending.shift()());
    await waitForHeld(0);
    assert.equal(await page.evaluate(() => window.__wake.requests), 1);
  });

  for (const mode of ['deny', 'missing']) {
    test(`a ${mode} wake lock leaves the game alone (${engine})`, async () => {
      const console = watchConsole(page);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await boot(mode, query);
      await pressMenu();
      await pressMenu();
      assert.equal(await status(), 'RUNNING');
      assert.deepEqual(errors, []);
      assert.deepEqual(
        console.problems.filter((text) => /wake/i.test(text)),
        [],
      );
    });
  }
}

test('released on the "Sound stopped" overlay, held again after Resume', async () => {
  await installAudioStub(page);
  await boot('grant', '');
  await waitForHeld(1);

  await killAudio(page);
  await waitForAudioOverlay(page);
  await waitForHeld(0);

  await page.evaluate(() => {
    window.__audioStub.mode = 'live';
  });
  await page.locator('[data-audio-action="resume"]').click();
  await page.locator('[data-overlay]').waitFor({ state: 'hidden' });
  await waitForHeld(1);
  assert.equal(await status(), 'RUNNING');
});

/** Click a Session action in the open menu once it is enabled. */
async function useStateAction(action, toast) {
  await page.locator(`[data-menu-action="${action}"]:enabled`).click();
  await page.locator('[data-toast]', { hasText: toast }).waitFor();
}

for (const [engine, query] of [['worker', ''], ['main', '?engine=main']]) {
  test(`held once after a quick-save load (${engine})`, async () => {
    await boot('grant', query);
    await waitForHeld(1);
    await pressMenu();
    await useStateAction('state-save', 'State saved');
    await waitForHeld(1);

    await pressMenu();
    await waitForHeld(0);
    const requests = await page.evaluate(() => window.__wake.requests);
    await useStateAction('state-load', 'State loaded');
    await waitForHeld(1);
    assert.equal(await status(), 'RUNNING');
    // One new request for the resume, none while the state was being read.
    assert.equal(
      await page.evaluate(() => window.__wake.requests),
      requests + 1,
    );
  });
}

/** Make `geowasm_exec` trap once a flag is set (see engine-failure.test.mjs). */
function installTrapHook() {
  const wrap = (result) => {
    const exports = { ...result.instance.exports };
    const exec = exports.geowasm_exec;
    exports.geowasm_exec = (...args) => {
      if (globalThis.__neowebTrap) {
        throw new WebAssembly.RuntimeError('unreachable');
      }
      return exec(...args);
    };
    return { module: result.module, instance: { exports } };
  };
  const streaming = WebAssembly.instantiateStreaming;
  WebAssembly.instantiateStreaming = async (...args) =>
    wrap(await streaming.apply(WebAssembly, args));
}

test('released when the engine fails', async () => {
  await page.addInitScript(installTrapHook);
  await boot('grant', '?engine=main');
  await waitForHeld(1);
  await page.evaluate(() => {
    globalThis.__neowebTrap = true;
  });
  await page.waitForFunction(
    () => document.querySelector('[data-overlay]')?.dataset.state === 'error',
  );
  await waitForHeld(0);
});
