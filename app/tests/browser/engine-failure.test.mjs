/**
 * Engine failures that must stop the game with a clear message, worker and
 * `?engine=main` alike.
 *
 * - A WebAssembly trap in the frame loop. The test wraps the instantiated
 *   module's exports (in the page for `?engine=main`, in the engine worker
 *   through Playwright's worker handle) so `geowasm_exec` throws a
 *   `RuntimeError` once a flag is set. The old loop scheduled its next frame
 *   before running the core and threw again on every tick, with no event and
 *   no overlay.
 * - The Irritating Maze aux BIOS failing to load. The core then also unloads
 *   the main BIOS; the old SDK ignored the result and booted anyway.
 * - A truncated `.neo` file: the shim refuses it before the core parses it.
 * - A worker script that is gone (404), as for a tab opened before a deploy:
 *   the player asks for a reload instead of reporting a crash. A worker that
 *   exists but fails keeps the plain failure.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  baseUrl,
  launchChromium,
  makeCartridgeBiosZip,
  makeNeoCartridge,
  makeZip,
  newPage,
  payload,
  waitForPlayerRunning,
  waitForStatus,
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

/**
 * Runs in the page or the worker before the engine instantiates its module:
 * the exports object is copied and `geowasm_exec` wrapped. Emscripten only
 * reads `result.instance.exports`, so a plain object stands in for the
 * instance.
 */
function installTrapHook() {
  const wrap = (result) => {
    const exports = {};
    for (const [name, value] of Object.entries(result.instance.exports)) {
      exports[name] = value;
    }
    const exec = exports.geowasm_exec;
    exports.geowasm_exec = (...args) => {
      if (globalThis.__neowebTrap) {
        globalThis.__neowebTrapHits = (globalThis.__neowebTrapHits ?? 0) + 1;
        throw new WebAssembly.RuntimeError('unreachable');
      }
      return exec(...args);
    };
    globalThis.__neowebTrapHooked = true;
    return { module: result.module, instance: { exports } };
  };
  const streaming = WebAssembly.instantiateStreaming;
  WebAssembly.instantiateStreaming = async (...args) =>
    wrap(await streaming.apply(WebAssembly, args));
  const plain = WebAssembly.instantiate;
  WebAssembly.instantiate = async (...args) => {
    const result = await plain.apply(WebAssembly, args);
    return result && result.instance ? wrap(result) : result;
  };
}

/** Resolve with the engine worker once `patch` ran inside it. */
function patchEngineWorker(patch) {
  return new Promise((resolve, reject) => {
    page.once('worker', (worker) => {
      worker.evaluate(patch).then(() => resolve(worker), reject);
    });
  });
}

async function bootCartridge(rom, bioses) {
  await page.setInputFiles('[data-input="rom"]', [payload('synthetic.neo', rom)]);
  await page.setInputFiles('[data-input="bios"]', bioses);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await waitForStatus(page, 'bios', { tone: 'ok' });
  await page.locator('[data-action="start-windowed"]').click();
  await page.locator('[data-player]').waitFor();
}

function readOverlay() {
  return page.evaluate(() => ({
    state: document.querySelector('[data-overlay]')?.dataset.state,
    hidden: document.querySelector('[data-overlay]')?.hidden,
    title: document.querySelector('[data-overlay-title]')?.textContent,
    detail: document.querySelector('[data-overlay-detail]')?.textContent,
    status: document.querySelector('[data-player] [data-status]')?.textContent,
  }));
}

async function waitForErrorOverlay() {
  await page.waitForFunction(
    () => document.querySelector('[data-overlay]')?.dataset.state === 'error',
    undefined,
    { timeout: 20000 },
  );
  return readOverlay();
}

for (const engine of ['worker', 'main']) {
  const query = engine === 'main' ? '?engine=main' : '';

  test(`a core trap stops the frame loop once and shows an error (${engine})`, async () => {
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    let worker = null;
    let patched = null;
    if (engine === 'main') {
      await page.addInitScript(installTrapHook);
    } else {
      patched = patchEngineWorker(installTrapHook);
    }
    await page.goto(`${baseUrl}/${query}`);
    await bootCartridge(makeNeoCartridge(), [
      payload('neogeo.zip', makeCartridgeBiosZip()),
    ]);
    await waitForPlayerRunning(page);
    const scope = async (fn) => (worker ? worker.evaluate(fn) : page.evaluate(fn));
    if (patched) worker = await patched;
    assert.equal(await scope(() => globalThis.__neowebTrapHooked === true), true);

    await scope(() => {
      globalThis.__neowebTrap = true;
    });
    const overlay = await waitForErrorOverlay();
    assert.equal(overlay.hidden, false);
    assert.equal(overlay.title, 'The emulator stopped');
    assert.match(overlay.detail, /emulator core stopped \(unreachable\)/);
    assert.equal(overlay.status, 'ERROR');

    // The loop must not call into the broken core again.
    await page.waitForTimeout(600);
    assert.equal(await scope(() => globalThis.__neowebTrapHits), 1);
    assert.deepEqual(pageErrors, [], 'no uncaught error per tick');

    // The menu (and its Resume) stays closed over the stopped game.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    assert.equal(await page.locator('[data-menu]').isVisible(), false);
    assert.equal((await readOverlay()).state, 'error');

    // Back to library still works.
    await page.locator('[data-overlay-back]').click();
    await page.locator('[data-player]').waitFor({ state: 'detached', timeout: 20000 });
  });

  test(`a broken Irritating Maze BIOS fails the boot (${engine})`, async () => {
    // NGH 0x236 at offset 40 marks the cartridge as The Irritating Maze.
    const rom = makeNeoCartridge();
    rom.writeUInt32LE(0x236, 40);
    // The landing check reads member names only; the stored data no longer
    // matches its CRC, so the core's aux BIOS extraction fails.
    const name = '236-bios.sp1';
    const irrmaze = makeZip([[name, Buffer.alloc(0x20000)]]);
    irrmaze[30 + name.length] ^= 0xff;

    await page.goto(`${baseUrl}/${query}`);
    await bootCartridge(rom, [
      payload('neogeo.zip', makeCartridgeBiosZip()),
      payload('irrmaze.zip', irrmaze),
    ]);
    const overlay = await waitForErrorOverlay();
    assert.equal(overlay.title, 'Could not start the emulator');
    assert.match(overlay.detail, /Irritating Maze BIOS \(irrmaze\.zip\) could not be loaded/);
    assert.equal(overlay.status, 'ERROR');
  });

  test(`a truncated .neo file fails the boot with a clear message (${engine})`, async () => {
    // The header lists a 2 MiB P ROM, but the whole file is 1 MiB. The core
    // used to alias every region into the buffer and read past its end.
    const rom = makeNeoCartridge();
    rom.writeUInt32LE(0x200000, 4);

    await page.goto(`${baseUrl}/${query}`);
    await bootCartridge(rom, [payload('neogeo.zip', makeCartridgeBiosZip())]);
    const overlay = await waitForErrorOverlay();
    assert.equal(overlay.title, 'Could not start the emulator');
    assert.match(overlay.detail, /\.neo file is truncated/);
    assert.equal(overlay.status, 'ERROR');
  });
}

test('a worker file removed by a deploy asks for a reload (worker)', async () => {
  // An open tab still names the previous release's hashed worker file; after
  // a deploy the host answers 404. The old player reported a crash.
  await page.route(
    (url) => url.pathname.includes('engine-worker') && url.searchParams.has('worker_file'),
    (route) => route.fulfill({ status: 404, body: 'Not Found' }),
  );
  await page.goto(`${baseUrl}/`);
  await bootCartridge(makeNeoCartridge(), [
    payload('neogeo.zip', makeCartridgeBiosZip()),
  ]);
  const overlay = await waitForErrorOverlay();
  assert.equal(overlay.title, 'Could not start the emulator');
  assert.equal(
    overlay.detail,
    'neoweb was updated since this page was opened. Reload the page to start the game.',
  );
});

test('a worker that fails for another reason still reports the failure (worker)', async () => {
  // The file exists but does not run: no reload hint.
  await page.route(
    (url) => url.pathname.includes('engine-worker') && url.searchParams.has('worker_file'),
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/javascript',
        headers: {
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Cross-Origin-Resource-Policy': 'same-origin',
        },
        body: 'this is not javascript (',
      }),
  );
  await page.goto(`${baseUrl}/`);
  await bootCartridge(makeNeoCartridge(), [
    payload('neogeo.zip', makeCartridgeBiosZip()),
  ]);
  const overlay = await waitForErrorOverlay();
  assert.equal(overlay.title, 'Could not start the emulator');
  assert.doesNotMatch(overlay.detail, /Reload the page/);
});
