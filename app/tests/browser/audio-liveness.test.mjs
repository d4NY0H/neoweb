/**
 * Dead AudioWorklet: the watchdog pauses the game, the "Sound stopped" overlay
 * offers recovery, and continuing without sound keeps a retry badge.
 *
 * The AudioWorkletNode is replaced with a switchable stub before the app loads.
 * The stub advances the ring's consumed counter while `live` and stops when
 * switched to `dead`, which is exactly the failure mode the watchdog keys on:
 * a `running` AudioContext whose ring consumer is frozen. The real
 * AudioContext and `audioWorklet.addModule` stay in place, so the boot path,
 * resume and the recovery ladder are the product's.
 *
 * Not reproducible here: an OS interruption (call, Siri) or device sleep, and
 * a worklet that is dead from boot (never advances the counter, so the latch is
 * never armed by design — see docs/BACKLOG.md).
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  baseUrl,
  bootSyntheticCartridge,
  chooseSyntheticCartridge,
  launchChromium,
  newMobilePage,
  newPage,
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
async function installAudioStub(page) {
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

async function bootWithAudioStub(page) {
  await installAudioStub(page);
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge(page);
  await bootSyntheticCartridge(page);
}

/** Freeze every ring consumer, the way a dead worklet processor behaves. */
async function killAudio(page) {
  await page.evaluate(() => {
    const stub = window.__audioStub;
    stub.mode = 'dead';
    // A node made live by a previous retry must freeze too.
    stub.liveFromNode = 0;
  });
}

async function overlayState(page) {
  return page.evaluate(() => {
    const overlay = document.querySelector('[data-overlay]');
    return overlay ? (overlay.hidden ? 'hidden' : overlay.dataset.state) : null;
  });
}

async function waitForAudioOverlay(page, timeout = 9000) {
  await page.waitForFunction(
    () => {
      const overlay = document.querySelector('[data-overlay]');
      return overlay?.dataset.state === 'audio' && !overlay.hidden;
    },
    undefined,
    { timeout },
  );
}

async function playerStatus(page) {
  return page.locator('[data-player] [data-status]').textContent();
}

async function audioState(page) {
  const stats = await page.evaluate(() => window.__neoweb.getStats());
  return stats.audioState;
}

async function waitForAudioState(page, expected, timeout = 4000) {
  const deadline = Date.now() + timeout;
  let state;
  while (Date.now() < deadline) {
    state = await audioState(page);
    if (state === expected) return state;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(state, expected, `expected AudioContext state ${expected}`);
  return state;
}

async function isAudioStalled(page) {
  return page.evaluate(() => window.__neoweb.isAudioStalled());
}

async function isBadgeVisible(page) {
  return page.locator('[data-sound-badge]').isVisible();
}

/**
 * The pre-existing core emits "[geolith:2] Watchdog reset" at error level on
 * every synthetic-cartridge boot (22x in 3 s without any audio stub), so it is
 * expected player noise, not something this feature or its tests introduce.
 * Only that exact line is filtered; anything else still fails.
 */
function assertCleanApartFromCoreLogs(console_) {
  assert.deepEqual(
    console_.problems.filter(
      (entry) => entry !== 'error: [geolith:2] Watchdog reset',
    ),
    [],
  );
}

test('a frozen consumer trips the latch and pauses the game', async () => {
  const console_ = watchConsole(page);
  await bootWithAudioStub(page);
  assert.equal(await isAudioStalled(page), false);
  assert.equal(await audioState(page), 'running');

  await killAudio(page);
  // Transient stalls stay on the pacer's 100 ms wall-clock fallback: after one
  // second the game must still be running and the overlay must not exist.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(await playerStatus(page), 'RUNNING');
  assert.equal(await overlayState(page), 'hidden');

  // 12 x 250 ms after the counter froze: the trip. The bound allows a slow
  // boot-side first sample but still fails on a 6 s or never trip.
  await waitForAudioOverlay(page, 6000);
  assert.equal(await playerStatus(page), 'AUDIO STOPPED');
  assert.equal(await isAudioStalled(page), true);
  assert.equal(await waitForAudioState(page, 'suspended'), 'suspended');

  const overlay = page.locator('[data-overlay]');
  assert.equal(await overlay.getAttribute('role'), 'alert');
  assert.equal(await overlay.getAttribute('aria-live'), 'assertive');
  assert.equal(
    await page.locator('[data-overlay-title]').textContent(),
    'Sound stopped',
  );
  assert.equal(
    await page.locator('[data-audio-action="resume"]').isVisible(),
    true,
  );
  assert.equal(
    await page.locator('[data-audio-action="continue"]').isVisible(),
    true,
  );
  assert.equal(await page.locator('[data-overlay-back]').isVisible(), true);
  // The primary action owns focus, so Enter/KB users are one key from recovery.
  assert.equal(
    await page.evaluate(() => document.activeElement?.dataset?.audioAction),
    'resume',
  );

  // The overlay is modal: the menu must not open over it. M and Esc are the
  // documented shortcuts and both used to open the menu.
  await page.keyboard.press('m');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), false);
  assert.equal(await playerStatus(page), 'AUDIO STOPPED');
  assert.equal(await overlayState(page), 'audio');

  assertCleanApartFromCoreLogs(console_);
});

test('Resume audio with a still-dead consumer keeps the overlay and reports why', async () => {
  await bootWithAudioStub(page);
  await killAudio(page);
  await waitForAudioOverlay(page);

  await page.locator('[data-audio-action="resume"]').click();
  // The frame loop must stay frozen for the whole attempt: a failed retry may
  // not advance the game behind an overlay that says it is paused.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const midAttempt = await page.evaluate(() => window.__neoweb.getStats());
  assert.equal(midAttempt.paused, true, 'frames advanced during a failed retry');
  assert.equal(await playerStatus(page), 'AUDIO STOPPED');
  // Disabling the actions must not drop focus out of the dialog: the Tab trap
  // and the Enter/Space guard run on overlay-targeted events.
  assert.equal(
    await page.evaluate(() =>
      document
        .querySelector('[data-overlay]')
        .contains(document.activeElement),
    ),
    true,
    'focus left the overlay during recovery',
  );
  // The card is its own focus target now: Shift+Tab from it must land on the
  // last action, not escape to the page behind the dialog.
  await page.keyboard.press('Shift+Tab');
  assert.notEqual(
    await page.evaluate(() => document.activeElement?.dataset?.overlayBack),
    undefined,
    'Shift+Tab on the card escaped the audio overlay',
  );
  // The ladder tries resume, a new node and a new context before giving up
  // (~2.5 s); the overlay must come back with the reason, not a silent pause.
  await page.waitForFunction(
    () => {
      const detail = document.querySelector('[data-overlay-detail]');
      return detail?.textContent?.includes('Still no sound');
    },
    undefined,
    { timeout: 15000 },
  );
  assert.equal(await overlayState(page), 'audio');
  assert.equal(await playerStatus(page), 'AUDIO STOPPED');
  assert.equal(await isAudioStalled(page), true);
  assert.equal(await audioState(page), 'suspended');
  assert.match(
    await page.locator('[data-overlay-detail]').textContent(),
    /Try again, continue without sound, or go back to the library\./,
  );
  // Every rung was tried: rung 2 built node 2, rung 3 built node 3 on a new
  // context. Rung 1 creates nothing.
  assert.equal(await page.evaluate(() => window.__audioStub.nodes), 3);
});

test('the ladder refuses a device that changed sample rate', async () => {
  await bootWithAudioStub(page);
  await killAudio(page);
  await waitForAudioOverlay(page);

  // Rung 3 creates a new context; force it to a different rate than the ring's
  // 48 kHz, which is baked into the emulator setup.
  await page.evaluate(() => {
    window.__audioStub.replacementSampleRate = 44100;
  });
  await page.locator('[data-audio-action="resume"]').click();
  await page.waitForFunction(
    () => {
      const detail = document.querySelector('[data-overlay-detail]');
      return detail?.textContent?.includes('changed sample rate');
    },
    undefined,
    { timeout: 15000 },
  );
  assert.equal(await overlayState(page), 'audio');
  assert.match(
    await page.locator('[data-overlay-detail]').textContent(),
    /changed sample rate \(48000 Hz → 44100 Hz\)/,
  );
  // Rung 3 stops before building a node: only rung 2 created one.
  assert.equal(await page.evaluate(() => window.__audioStub.nodes), 2);
});

test('a wedged AudioContext.resume() fails the ladder instead of hanging', async () => {
  await bootWithAudioStub(page);
  await killAudio(page);
  await waitForAudioOverlay(page);

  // Every rung must be time-bounded: a resume() that never settles cannot be
  // allowed to leave the overlay on "Restarting the audio path…" for good.
  await page.evaluate(() => {
    window.__audioStub.hangResume = true;
  });
  const started = Date.now();
  await page.locator('[data-audio-action="resume"]').click();
  // Without the per-rung resume timeout the first await would never settle and
  // this never appears; the exact reason can come from a later rung.
  await page.waitForFunction(
    () => {
      const detail = document.querySelector('[data-overlay-detail]');
      return detail?.textContent?.includes('Still no sound');
    },
    undefined,
    { timeout: 15000 },
  );
  assert.ok(
    Date.now() - started < 15000,
    'the bounded ladder must fail within a few seconds',
  );
  assert.equal(await overlayState(page), 'audio');
  assert.equal(await playerStatus(page), 'AUDIO STOPPED');
});

test('a hidden tab aborts a badge retry and leaves the game paused', async () => {
  await bootWithAudioStub(page);
  await killAudio(page);
  await waitForAudioOverlay(page);
  await page.locator('[data-audio-action="continue"]').click();
  assert.equal(await isBadgeVisible(page), true);

  // This retry would succeed at rung 2 with a fresh live node, so only the
  // hidden tab can stop it.
  await page.evaluate(() => {
    const stub = window.__audioStub;
    stub.mode = 'dead';
    stub.liveFromNode = stub.nodes + 1;
  });
  await page.locator('[data-sound-badge]').click();
  await page.evaluate(() => {
    window.__audioStub.visibility = 'hidden';
  });

  // The attempt stops at its next checkpoint and the game is paused, never
  // left running in a hidden tab; the standard hidden-tab menu explains it.
  await page.waitForFunction(() => window.__neoweb.isMenuOpen(), undefined, {
    timeout: 12000,
  });
  const stats = await page.evaluate(() => window.__neoweb.getStats());
  assert.equal(stats.paused, true);
  assert.equal(await waitForAudioState(page, 'suspended'), 'suspended');
  assert.equal(await playerStatus(page), 'PAUSED');
  assert.equal(await overlayState(page), 'hidden');
  assert.equal(await isBadgeVisible(page), true);
  assert.doesNotMatch(
    (await page.locator('[data-toast]').textContent()) ?? '',
    /Sound is back/,
  );
});

test('a hidden tab aborts an overlay retry and keeps the game paused', async () => {
  await bootWithAudioStub(page);
  await killAudio(page);
  await waitForAudioOverlay(page);

  await page.locator('[data-audio-action="resume"]').click();
  await page.evaluate(() => {
    window.__audioStub.visibility = 'hidden';
  });

  // The attempt stops without claiming success: the overlay comes back with
  // its actionable copy, the actions re-enable and the game stays frozen.
  await page.waitForFunction(
    () => {
      const overlay = document.querySelector('[data-overlay]');
      const detail = document.querySelector('[data-overlay-detail]');
      return (
        overlay?.dataset.state === 'audio' &&
        !overlay.hidden &&
        !detail.textContent.includes('Restarting the audio path')
      );
    },
    undefined,
    { timeout: 12000 },
  );
  const stats = await page.evaluate(() => window.__neoweb.getStats());
  assert.equal(stats.paused, true);
  assert.equal(await waitForAudioState(page, 'suspended'), 'suspended');
  assert.equal(await playerStatus(page), 'AUDIO STOPPED');
  assert.equal(await isAudioStalled(page), true);
  assert.equal(
    await page.locator('[data-audio-action="resume"]').isEnabled(),
    true,
  );
});

test('the watchdog is inert while the menu is open', async () => {
  await bootWithAudioStub(page);
  await page.keyboard.press('m');
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), true);
  await killAudio(page);
  // 12 samples would trip in 3 s; the menu pause must not count them.
  await new Promise((resolve) => setTimeout(resolve, 4200));
  assert.equal(await overlayState(page), 'hidden');
  assert.equal(await playerStatus(page), 'PAUSED');
  assert.equal(await isAudioStalled(page), false);

  // Closing the menu resumes the game and the latch starts counting again.
  await page.locator('[data-menu-action="resume"]').click();
  await waitForAudioOverlay(page, 6000);
  assert.equal(await playerStatus(page), 'AUDIO STOPPED');
});

test('the watchdog is inert while the tab is hidden', async () => {
  await bootWithAudioStub(page);
  await killAudio(page);
  // Shadow document.visibilityState without dispatching the event, so the app
  // does not open the menu: this isolates the engine's own hidden guard.
  await page.evaluate(() => {
    window.__audioStub.visibility = 'hidden';
  });
  await new Promise((resolve) => setTimeout(resolve, 4200));
  assert.equal(await overlayState(page), 'hidden');
  assert.equal(await playerStatus(page), 'RUNNING');
  assert.equal(await isAudioStalled(page), false);

  await page.evaluate(() => {
    window.__audioStub.visibility = 'visible';
  });
  await waitForAudioOverlay(page, 6000);
  assert.equal(await playerStatus(page), 'AUDIO STOPPED');
});

test('Continue without sound resumes, shows the badge, and a fresh node clears it', async () => {
  const console_ = watchConsole(page);
  await bootWithAudioStub(page);
  await killAudio(page);
  await waitForAudioOverlay(page);

  await page.locator('[data-audio-action="continue"]').click();
  assert.equal(await overlayState(page), 'hidden');
  assert.equal(await playerStatus(page), 'RUNNING');
  assert.equal(await isAudioStalled(page), false);
  assert.equal(await waitForAudioState(page, 'running'), 'running');
  assert.equal(await isBadgeVisible(page), true);
  assert.match(
    (await page.locator('[data-sound-badge]').textContent()) ?? '',
    /Sound off · retry/,
  );

  // The watchdog must stay quiet after the player accepted silence; otherwise
  // the game would pause again three seconds later, forever.
  await new Promise((resolve) => setTimeout(resolve, 4500));
  assert.equal(await overlayState(page), 'hidden');
  assert.equal(await playerStatus(page), 'RUNNING');

  // Retry with a node that only starts consuming from the next one on: rung 1
  // (resume) cannot succeed, rung 2 (new node on the same context) must.
  await page.evaluate(() => {
    const stub = window.__audioStub;
    stub.mode = 'dead';
    stub.liveFromNode = stub.nodes + 1;
  });
  await page.locator('[data-sound-badge]').click();
  // A retry owns the audio graph for ~1.5 s; the menu must not pause the game
  // under it (the engine would have to suspend the context it just rebuilt).
  await page.keyboard.press('m');
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), false);
  await page.waitForFunction(
    () => document.querySelector('[data-sound-badge]')?.hidden === true,
    undefined,
    { timeout: 12000 },
  );
  assert.equal(await isBadgeVisible(page), false);
  assert.equal(await isAudioStalled(page), false);
  assert.equal(await playerStatus(page), 'RUNNING');
  // Rung 1 failed (resume cannot revive a dead node) and rung 2 succeeded with
  // the one new node: exactly two nodes, and only the second consumes.
  const stub = await page.evaluate(() => window.__audioStub);
  assert.equal(stub.nodes, 2);
  assert.equal(stub.liveFromNode, 2);
  assert.match(
    (await page.locator('[data-toast]').textContent()) ?? '',
    /Sound is back\./,
  );

  // The watchdog restarted with the recovery: a second freeze trips again.
  // Give the latch one live sample first — a consumer that dies before the
  // re-armed latch has seen an advance is the documented dead-from-boot gap.
  await new Promise((resolve) => setTimeout(resolve, 600));
  await killAudio(page);
  await waitForAudioOverlay(page, 6000);
  assert.equal(await playerStatus(page), 'AUDIO STOPPED');
  assert.equal(await isAudioStalled(page), true);

  assertCleanApartFromCoreLogs(console_);
});

test('a failed badge retry keeps the game running and the menu resume works', async () => {
  await bootWithAudioStub(page);
  await killAudio(page);
  await waitForAudioOverlay(page);
  await page.locator('[data-audio-action="continue"]').click();
  assert.equal(await isBadgeVisible(page), true);

  await page.locator('[data-sound-badge]').click();
  await page.waitForFunction(
    () => document.querySelector('[data-toast]')?.textContent?.includes('Still no sound'),
    undefined,
    { timeout: 12000 },
  );
  assert.equal(await isBadgeVisible(page), true);
  assert.equal(await playerStatus(page), 'RUNNING');
  const failed = await page.evaluate(() => window.__neoweb.getStats());
  assert.equal(failed.audioStalled, false);
  assert.equal(failed.paused, false);

  // The engine must not refuse the normal menu resume after a badge retry: the
  // overlay guard only applies while the overlay owns a paused game.
  await page.keyboard.press('m');
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), true);
  await page.locator('[data-menu-action="resume"]').click();
  assert.equal(await page.evaluate(() => window.__neoweb.isMenuOpen()), false);
  assert.equal(await overlayState(page), 'hidden');
  assert.equal(await playerStatus(page), 'RUNNING');
  const resumed = await page.evaluate(() => window.__neoweb.getStats());
  assert.equal(resumed.paused, false);
  assert.equal(resumed.audioState, 'running');
});

test('Back to library leaves the game and returns to the landing page', async () => {
  await bootWithAudioStub(page);
  await killAudio(page);
  await waitForAudioOverlay(page);

  await page.locator('[data-overlay-back]').click();
  await page.locator('[data-action="start-windowed"]').waitFor();
  // Close steps back onto the entry Start pushed from: the hash-less first
  // page load here, so the library URL has no `#/play` and no `#/`.
  assert.equal(await page.evaluate(() => location.hash), '');
});

test('the audio overlay is usable in a mobile context', async () => {
  await context?.close();
  ({ context, page } = await newMobilePage(browser));
  await bootWithAudioStub(page);
  await killAudio(page);
  await waitForAudioOverlay(page);

  // Touch targets: the intended minimum is 44 CSS px for every action and for
  // the retry badge, and none may be clipped by the viewport.
  const viewport = page.viewportSize();
  const assertTouchTarget = async (selector) => {
    const box = await page.locator(selector).boundingBox();
    assert.ok(box, `${selector} has no box`);
    assert.ok(box.height >= 44, `${selector} is ${box.height}px tall`);
    assert.ok(
      box.x >= 0 && box.x + box.width <= viewport.width,
      `${selector} is clipped horizontally`,
    );
    assert.ok(
      box.y >= 0 && box.y + box.height <= viewport.height,
      `${selector} is clipped vertically`,
    );
  };
  for (const selector of [
    '[data-audio-action="resume"]',
    '[data-audio-action="continue"]',
    '[data-overlay-back]',
  ]) {
    await assertTouchTarget(selector);
  }

  await page.locator('[data-audio-action="continue"]').click();
  assert.equal(await overlayState(page), 'hidden');
  assert.equal(await playerStatus(page), 'RUNNING');
  assert.equal(await isBadgeVisible(page), true);
  await assertTouchTarget('[data-sound-badge]');
});
