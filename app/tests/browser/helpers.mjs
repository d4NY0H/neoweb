/**
 * Shared helpers for the Playwright browser suite.
 *
 * Fixtures are generated in memory: the repository never stores ROMs, BIOS
 * archives or disc images (see .gitignore), and the tests must not depend on
 * the developer's local `app/public/fixtures` link.
 */

import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { chromium } from 'playwright';

export const baseUrl = process.env.NEOWEB_BASE_URL;
if (!baseUrl) {
  throw new Error(
    'NEOWEB_BASE_URL is missing — run the suite with `npm run test:browser` from app/',
  );
}

export async function launchChromium() {
  try {
    return await chromium.launch({
      headless: true,
      args: ['--autoplay-policy=no-user-gesture-required'],
    });
  } catch (error) {
    throw new Error(
      `Could not launch headless Chromium. Run \`npx playwright install chromium\` in app/ first.\n${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export async function newPage(browser) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  return { context, page };
}

/**
 * Real mobile emulation: touch input, a 390×844 CSS viewport and DPR 3.
 *
 * `isMobile`/`hasTouch` do more than resize the page: current Playwright
 * Chromium reports the primary pointer as `coarse` with no hover. The app's
 * default OSD visibility is built on `(pointer: fine) and (hover: hover)`, so
 * a desktop context with a narrow viewport would silently test the wrong
 * branch. Do not fake the media query with an init script: that would hide a
 * Chromium regression instead of surfacing it.
 *
 * `assertMobileMediaEmulation` is called here so every mobile test fails with
 * an explanation if a future Chromium stops emulating the pointer. It has been
 * verified to work with Chromium 159 as shipped by Playwright 1.65.
 */
export async function newMobilePage(browser, options = {}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 3,
    ...options,
  });
  const page = await context.newPage();
  try {
    await assertMobileMediaEmulation(page);
  } catch (error) {
    await context.close();
    throw error;
  }
  return { context, page };
}

/**
 * Guard the assumption behind the mobile tests: Chromium's mobile emulation
 * must flip the `pointer`/`hover` media queries the app keys off. If it does
 * not, the tests would exercise the desktop OSD path while pretending to be a
 * phone — fail loudly and report the limitation instead.
 */
export async function assertMobileMediaEmulation(page) {
  const media = await page.evaluate(() => ({
    fine: matchMedia('(pointer: fine) and (hover: hover)').matches,
    coarse: matchMedia('(pointer: coarse)').matches,
    hover: matchMedia('(hover: hover)').matches,
    maxTouchPoints: navigator.maxTouchPoints,
  }));
  assert.equal(
    media.fine,
    false,
    `Chromium mobile emulation does not report a coarse pointer: ` +
      `(pointer: fine) and (hover: hover) still matches (maxTouchPoints ` +
      `${media.maxTouchPoints}, coarse ${media.coarse}, hover ${media.hover}). ` +
      `The mobile suite cannot test the touch OSD defaults like this; do not ` +
      `fake the media query in an init script.`,
  );
  assert.equal(
    media.coarse,
    true,
    `Chromium mobile emulation reports neither fine nor coarse pointer ` +
      `(maxTouchPoints ${media.maxTouchPoints}, hover ${media.hover}).`,
  );
  return media;
}

/**
 * Record browser console warnings and errors for one page.
 *
 * The returned `assertClean()` fails when anything was recorded. Logs
 * (console.log/info/debug) are ignored: the app uses them for dev-only
 * diagnostics and they are not a failure signal. A test that deliberately
 * provokes a failure should avoid the console-noise path where possible; if it
 * cannot, it must filter explicitly instead of dropping the guard.
 */
export function watchConsole(page) {
  const problems = [];
  page.on('console', (message) => {
    const type = message.type();
    if (type !== 'warning' && type !== 'error') return;
    problems.push(`${type}: ${message.text()}`);
  });
  return {
    problems,
    assertClean(context = 'unexpected browser console output') {
      assert.deepEqual(
        problems,
        [],
        `${context}:\n- ${problems.join('\n- ')}`,
      );
    },
  };
}

/** Minimal stored (uncompressed) zip with zero-filled members. */
export function makeZip(members) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, data = Buffer.alloc(0)] of members) {
    const nameBytes = Buffer.from(name);
    const content = Buffer.from(data);
    const checksum = crc32(content) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    localParts.push(local, nameBytes, content);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory header
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10); // store
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // local header offset
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + content.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory
  eocd.writeUInt16LE(members.length, 8);
  eocd.writeUInt16LE(members.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * Minimal `.neo` cartridge: only the NEO\x01 magic is required by the app. All
 * member sizes stay zero, which currently makes the core load and run it.
 *
 * The buffer is 1 MiB. With NGH 0 the core skips its per-title probes; those
 * cases read up to `0x501088` (`geo_neo.c`, NGH 0x266) and a smaller buffer
 * would be out of bounds. Do not shrink this buffer, and pad it to at least
 * that offset if the fixture ever sets a nonzero NGH.
 */
export function makeNeoCartridge() {
  const bytes = Buffer.alloc(0x100000);
  bytes.write('NEO\x01', 0, 'binary');
  return bytes;
}

/** Cartridge BIOS set that passes the landing check and boots the MVS core. */
export function makeCartridgeBiosZip() {
  return makeZip([
    ['sp-u2.sp1', Buffer.alloc(0x20000)],
    ['000-lo.lo', Buffer.alloc(0x10000)],
    ['sfix.sfix', Buffer.alloc(0x20000)],
    ['sm1.sm1', Buffer.alloc(0x20000)],
  ]);
}

/** A BIOS zip that has no cartridge marker, rejected by the landing check. */
export function makeUnknownBiosZip() {
  return makeZip([['readme.txt', Buffer.from('not a BIOS')]]);
}

export function payload(name, buffer, mimeType = 'application/octet-stream') {
  return { name, mimeType, buffer };
}

/** A .cue the VFS accepts; the track itself is only referenced by name. */
export const CUE_TEXT = `FILE "game.bin" BINARY
  TRACK 01 MODE1/2352
    INDEX 01 00:00:00
`;

export function cueFiles() {
  return [
    payload('game.cue', Buffer.from(CUE_TEXT), 'text/plain'),
    payload('game.bin', Buffer.alloc(2352)),
  ];
}

/** Wait until a status row has the given tone and (optionally) text. */
export async function waitForStatus(page, slot, { tone, text } = {}) {
  await page.waitForFunction(
    ({ slot, tone, text }) => {
      const element = document.querySelector(`[data-status="${slot}"]`);
      if (!element) return false;
      if (tone && element.dataset.tone !== tone) return false;
      if (text && !element.textContent.includes(text)) return false;
      return true;
    },
    { slot, tone, text },
    { timeout: 20000 },
  );
}

export async function statusText(page, slot) {
  return (await page.locator(`[data-status="${slot}"]`).textContent()) ?? '';
}

export async function statusTone(page, slot) {
  return page.locator(`[data-status="${slot}"]`).getAttribute('data-tone');
}

/**
 * Wait for the player to report RUNNING and fail with the overlay detail when
 * the boot errors.
 *
 * The isolation check catches a COOP/COEP regression: without cross-origin
 * isolation the app silently falls back to the main-thread engine, which would
 * still reach RUNNING and hide the broken headers.
 */
export async function waitForPlayerRunning(page) {
  await page.locator('[data-player]').waitFor();
  assert.equal(
    await page.evaluate(() => window.crossOriginIsolated),
    true,
    'expected cross-origin isolation — check the Vite COOP/COEP headers',
  );
  await page.waitForFunction(
    () => {
      const status = document.querySelector('[data-player] [data-status]');
      const overlay = document.querySelector('[data-overlay]');
      return (
        status?.textContent === 'RUNNING' ||
        overlay?.dataset.state === 'error'
      );
    },
    undefined,
    { timeout: 60000 },
  );

  const status = await page
    .locator('[data-player] [data-status]')
    .textContent();
  if (status !== 'RUNNING') {
    const detail = await page
      .locator('[data-overlay-detail]')
      .textContent();
    assert.fail(`emulator boot failed: ${detail}`);
  }
}

/**
 * Pick the in-memory cartridge and BIOS and wait until the landing page
 * accepts both. Shared by the player tests that need a real boot.
 */
export async function chooseSyntheticCartridge(page) {
  await page.setInputFiles('[data-input="rom"]', [
    payload('synthetic.neo', makeNeoCartridge()),
  ]);
  await page.setInputFiles('[data-input="bios"]', [
    payload('neogeo.zip', makeCartridgeBiosZip()),
  ]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await waitForStatus(page, 'bios', { tone: 'ok' });
}

/** Start the windowed player and wait for RUNNING (asserts isolation). */
export async function bootSyntheticCartridge(page) {
  await page.locator('[data-action="start-windowed"]').click();
  await waitForPlayerRunning(page);
}

/** Dispatch a real drop event with generated File objects on a landing row. */
export async function dropFiles(page, selector, files) {
  await page.evaluate(
    ({ selector, files }) => {
      const transfer = new DataTransfer();
      for (const file of files) {
        const bytes = Uint8Array.from(atob(file.base64), (char) =>
          char.charCodeAt(0),
        );
        transfer.items.add(
          new File([bytes], file.name, { type: 'application/octet-stream' }),
        );
      }
      const target = document.querySelector(selector);
      target.dispatchEvent(
        new DragEvent('drop', {
          dataTransfer: transfer,
          bubbles: true,
          cancelable: true,
        }),
      );
    },
    {
      selector,
      files: files.map((file) => ({
        name: file.name,
        base64: file.buffer.toString('base64'),
      })),
    },
  );
}

/**
 * A mutable 17-button standard pad at `navigator.getGamepads()[0]`. A test may
 * replace `window.__padList` to move it or to add controllers.
 */
export async function installSyntheticPad(target) {
  await target.addInitScript(() => {
    const buttons = Array.from({ length: 17 }, () => ({
      pressed: false,
      value: 0,
    }));
    const axes = [0, 0, 0, 0];
    const pad = {
      id: 'Synthetic pad (STANDARD GAMEPAD)',
      index: 0,
      connected: true,
      mapping: 'standard',
      timestamp: 0,
      buttons,
      axes,
    };
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: () => window.__padList.slice(),
    });
    window.__padList = [pad];
    window.__pad = {
      press(index) {
        buttons[index].pressed = true;
        buttons[index].value = 1;
        pad.timestamp = performance.now();
      },
      release(index) {
        buttons[index].pressed = false;
        buttons[index].value = 0;
        pad.timestamp = performance.now();
      },
      setAxis(index, value) {
        axes[index] = value;
        pad.timestamp = performance.now();
      },
      releaseAll() {
        for (const button of buttons) {
          button.pressed = false;
          button.value = 0;
        }
        axes.fill(0);
      },
    };
  });
}

/**
 * Record the small, input-bearing messages the main thread posts to the
 * engine worker. Big payloads (assets, state bytes) are reduced to their type,
 * so the log stays serialisable and cheap.
 */
export async function recordEngineMessages(target) {
  await target.addInitScript(() => {
    window.__workerMessages = [];
    const native = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (message && typeof message === 'object' && typeof message.type === 'string') {
        const entry = { type: message.type };
        if (Array.isArray(message.masks)) entry.masks = message.masks.slice();
        if (typeof message.mask === 'number') entry.mask = message.mask;
        if (typeof message.sys === 'number') entry.sys = message.sys;
        if (typeof message.port === 'number') entry.port = message.port;
        if (typeof message.code === 'string') entry.code = message.code;
        if (typeof message.down === 'boolean') entry.down = message.down;
        window.__workerMessages.push(entry);
      }
      return native.call(this, message, transfer);
    };
  });
}

/**
 * Install the stub before any app module runs.
 *
 * The stub starts `live`, consuming one second of frames per second (960 frames
 * every 20 ms), which is what a healthy worklet does: the counter advances
 * regardless of how much data is queued. A test switches it to `dead` to freeze
 * the consumer. It cannot start dead: the latch arms on a real advance, so a
 * worklet that never worked is deliberately not detected.
 *
 * `liveFromNode` makes only nodes created at or after that index consume, which
 * proves the recovery ladder's "new node on the same context" rung: rung 1
 * (resume) cannot succeed, the new node can.
 */
export async function installAudioStub(page) {
  await page.addInitScript(() => {
    const state = {
      mode: 'live',
      liveFromNode: 0,
      nodes: 0,
      /** Forced rate for contexts created from now on (sample-rate test). */
      replacementSampleRate: 0,
      /** Stands in for document.visibilityState (hidden-inert test). */
      visibility: 'visible',
      /** Makes AudioContext.resume() never settle (bounded-ladder test). */
      hangResume: false,
    };
    window.__audioStub = state;

    const NativeAudioContext = window.AudioContext;
    function PatchedAudioContext(options) {
      const context = new NativeAudioContext(options);
      if (state.replacementSampleRate > 0) {
        Object.defineProperty(context, 'sampleRate', {
          get: () => state.replacementSampleRate,
        });
      }
      return context;
    }
    PatchedAudioContext.prototype = NativeAudioContext.prototype;
    const nativeResume = NativeAudioContext.prototype.resume;
    NativeAudioContext.prototype.resume = function (...args) {
      if (state.hangResume) return new Promise(() => {});
      return nativeResume.apply(this, args);
    };
    Object.defineProperty(window, 'AudioContext', {
      value: PatchedAudioContext,
      configurable: true,
      writable: true,
    });
    // Shadow the prototype getter: the engine reads it at every watchdog sample.
    Object.defineProperty(document, 'visibilityState', {
      get: () => state.visibility,
      configurable: true,
    });

    class StubAudioWorkletNode {
      constructor(context, name, options) {
        this.context = context;
        this.name = name;
        this.port = {
          onmessage: null,
          postMessage() {},
          start() {},
          close() {},
        };
        const sab = options?.processorOptions?.sab;
        state.nodes += 1;
        this.index = state.nodes;
        this.timer = setInterval(() => {
          if (!sab) return;
          const live =
            state.mode === 'live' ||
            (state.liveFromNode > 0 && this.index >= state.liveFromNode);
          if (!live) return;
          // AUDIO_RING layout (ring-layout.ts, pinned by ring-layout.test.mjs):
          // write 0, read 1, consumed 3.
          const control = new Int32Array(sab, 0, 4);
          // One second of audio per second, the way process() advances it.
          Atomics.store(control, 1, Atomics.load(control, 0));
          Atomics.add(control, 3, 960);
        }, 20);
      }

      connect() {
        return this;
      }

      disconnect() {
        clearInterval(this.timer);
      }
    }

    Object.defineProperty(window, 'AudioWorkletNode', {
      value: StubAudioWorkletNode,
      configurable: true,
      writable: true,
    });
  });
}

/** Freeze every ring consumer, the way a dead worklet processor behaves. */
export async function killAudio(page) {
  await page.evaluate(() => {
    const stub = window.__audioStub;
    stub.mode = 'dead';
    // A node made live by a previous retry must freeze too.
    stub.liveFromNode = 0;
  });
}

export async function waitForAudioOverlay(page, timeout = 9000) {
  await page.waitForFunction(
    () => {
      const overlay = document.querySelector('[data-overlay]');
      return overlay?.dataset.state === 'audio' && !overlay.hidden;
    },
    undefined,
    { timeout },
  );
}

/**
 * `assertClean` without the core's "Watchdog reset" line: the synthetic
 * cartridge never pets the watchdog, so a slow run logs it at error level.
 */
export function assertCleanApartFromWatchdog(
  watcher,
  context = 'unexpected browser console output',
) {
  const problems = watcher.problems.filter(
    (entry) => entry !== 'error: [geolith:2] Watchdog reset',
  );
  assert.deepEqual(problems, [], `${context}:\n- ${problems.join('\n- ')}`);
}
