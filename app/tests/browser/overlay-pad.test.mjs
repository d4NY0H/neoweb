/**
 * The error and "Sound stopped" overlays by gamepad and keyboard: buttons are
 * focused and navigable, a button already held when the overlay appears does
 * nothing, and no input reaches the game.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  baseUrl,
  bootSyntheticCartridge,
  chooseSyntheticCartridge,
  installSyntheticPad,
  launchChromium,
  makeCartridgeBiosZip,
  makeNeoCartridge,
  newPage,
  payload,
  recordEngineMessages,
  waitForStatus,
} from './helpers.mjs';

const A = 0;
const B = 1;
const DOWN = 13;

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
  await installSyntheticPad(page);
  await recordEngineMessages(page);
});

afterEach(async () => {
  await context?.close();
  context = undefined;
});

const padDown = (button) => page.evaluate((i) => window.__pad.press(i), button);
const padUp = (button) => page.evaluate((i) => window.__pad.release(i), button);

/** Let the poller see the pad state. */
function frames(count = 6) {
  return page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  }, count);
}

async function tap(button) {
  await padDown(button);
  await frames();
  await padUp(button);
  await frames();
}

const focused = () =>
  page.evaluate(() => {
    const element = document.activeElement;
    return element?.dataset.audioAction ?? element?.dataset.action ?? null;
  });

const overlayShown = () =>
  page.evaluate(() => !document.querySelector('[data-overlay]').hidden);

const pressedMessages = () =>
  page.evaluate(() =>
    window.__workerMessages.filter(
      (m) =>
        (m.type === 'gamepad' && (m.masks.some((mask) => mask !== 0) || m.sys !== 0)) ||
        (m.type === 'key' && m.down) ||
        ((m.type === 'pad' || m.type === 'sys') && m.mask !== 0),
    ),
  );

/** A worklet stand-in that consumes audio until `__audioDead` is set. */
async function installAudioStub() {
  await page.addInitScript(() => {
    window.AudioWorkletNode = class {
      constructor(context, name, options) {
        this.port = { onmessage: null, postMessage() {}, start() {}, close() {} };
        const sab = options?.processorOptions?.sab;
        this.timer = setInterval(() => {
          if (!sab || window.__audioDead) return;
          const control = new Int32Array(sab, 0, 4);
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
    };
  });
}

async function stallAudio() {
  await installAudioStub();
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge(page);
  await bootSyntheticCartridge(page);
}

async function waitForStall() {
  await page.evaluate(() => {
    window.__audioDead = true;
  });
  await page.locator('[data-audio-action="resume"]').waitFor({ timeout: 10000 });
}

test('a pad works the "Sound stopped" overlay without feeding the game', async () => {
  await stallAudio();
  // A is held in the game when the overlay appears.
  await padDown(A);
  await frames();
  await waitForStall();
  await page.evaluate(() => {
    window.__workerMessages.length = 0;
  });
  await frames(20);
  assert.equal(await overlayShown(), true, 'a held A must not press Resume');
  assert.equal(await focused(), 'resume');
  assert.equal(
    await page.locator('[data-audio-action="resume"]').evaluate((e) =>
      e.classList.contains('is-pad-focus'),
    ),
    true,
  );
  await padUp(A);
  await frames();

  await tap(B);
  assert.equal(await overlayShown(), true, 'B does not dismiss the overlay');
  await tap(DOWN);
  assert.equal(await focused(), 'continue');
  await padDown(A);
  await page.locator('[data-overlay]').waitFor({ state: 'hidden' });
  await frames(20);
  assert.deepEqual(await pressedMessages(), [], 'the held A stays out of the game');

  // After the release the pad plays again.
  await padUp(A);
  await frames();
  await padDown(B);
  await frames();
  assert.ok((await pressedMessages()).length > 0);
});

test('the keyboard works the "Sound stopped" overlay; a held Enter does nothing', async () => {
  await stallAudio();
  await page.keyboard.down('Enter');
  await waitForStall();
  await page.evaluate(() => {
    window.__workerMessages.length = 0;
  });
  await page.keyboard.down('Enter'); // auto-repeat
  await frames();
  assert.equal(await overlayShown(), true);
  await page.keyboard.up('Enter');

  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), 'continue');
  await page.keyboard.down('Enter');
  await page.locator('[data-overlay]').waitFor({ state: 'hidden' });
  await page.keyboard.down('Enter'); // still held, focus is on the badge
  await frames();
  await page.keyboard.up('Enter');
  assert.equal(await page.locator('[data-sound-badge]').isVisible(), true);
  assert.equal(
    await page.locator('[data-sound-badge-label]').textContent(),
    'Sound off · retry',
  );
  assert.deepEqual(await pressedMessages(), []);
});

for (const query of ['', '?engine=main']) {
  test(`a failed boot can be left with the pad (${query || 'worker'})`, async () => {
    const rom = makeNeoCartridge();
    rom.writeUInt32LE(0x200000, 4); // truncated: the shim refuses it
    await page.goto(`${baseUrl}/${query}`);
    await page.setInputFiles('[data-input="rom"]', [payload('synthetic.neo', rom)]);
    await page.setInputFiles('[data-input="bios"]', [
      payload('neogeo.zip', makeCartridgeBiosZip()),
    ]);
    await waitForStatus(page, 'rom', { tone: 'ok' });
    await waitForStatus(page, 'bios', { tone: 'ok' });
    // A is already held when the error appears.
    await padDown(A);
    await page.locator('[data-action="start-windowed"]').click();
    await page.locator('[data-overlay][data-state="error"]').waitFor({ timeout: 30000 });
    await frames(20);
    assert.equal(await focused(), 'close');
    assert.equal(await page.locator('[data-player]').count(), 1);

    await padUp(A);
    await frames();
    await padDown(A);
    await page.locator('[data-player]').waitFor({ state: 'detached', timeout: 20000 });
  });
}
