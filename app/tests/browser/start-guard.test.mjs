/**
 * Start-guard watchdog against the real DOM.
 *
 * A file read that never settles must not leave Start permanently on "Still
 * checking…". The deadline invalidates the attempt, shows a blocking row error
 * and Start reports that row instead of booting. Restoring the read and picking
 * the file again recovers without a reload.
 *
 * The header test uses the real 6 s header budget. The tail test shortens only
 * the exact 30 s validation-tail timer through a page-level clock clamp (no
 * product seam); every other budget stays real.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  START_GUARD_TIMEOUT_TEXT,
  START_GUARD_VALIDATE_MS,
} from '../../src/views/start-guard.ts';
import {
  baseUrl,
  launchChromium,
  makeNeoCartridge,
  makeZip,
  newPage,
  payload,
  statusText,
  waitForStatus,
  watchConsole,
} from './helpers.mjs';

let browser;
let context;
let page;
let consoleLog;

before(async () => {
  browser = await launchChromium();
});

after(async () => {
  await browser?.close();
});

beforeEach(async () => {
  ({ context, page } = await newPage(browser));
  consoleLog = watchConsole(page);
  await page.addInitScript(() => {
    window.__neowebOriginalArrayBuffer = Blob.prototype.arrayBuffer;
  });
  await page.goto(`${baseUrl}/`);
  await page.locator('[data-action="start-windowed"]').waitFor();
});

afterEach(async () => {
  try {
    consoleLog?.assertClean('unexpected console output in a watchdog test');
  } finally {
    consoleLog = undefined;
    await context?.close();
    context = undefined;
  }
});

async function chooseRom() {
  await page.setInputFiles('[data-input="rom"]', [
    payload('synthetic.neo', makeNeoCartridge()),
  ]);
}

async function startWindowed() {
  await page.locator('[data-action="start-windowed"]').click();
}

/** A BIOS zip the CD check accepts on cdz (neocd.bin + 000-lo.lo). */
function makeCdBioZip() {
  return makeZip([
    ['neocd.bin', Buffer.alloc(0x20000)],
    ['000-lo.lo', Buffer.alloc(0x10000)],
  ]);
}

test('a hung header read times out, keeps Start blocked, and recovers on a new pick', async () => {
  const startedAt = Date.now();
  await page.evaluate(() => {
    Blob.prototype.arrayBuffer = function hungArrayBuffer() {
      return new Promise(() => {});
    };
  });
  await chooseRom();

  // The injected read never settles; only the watchdog can end this state.
  await waitForStatus(page, 'rom', {
    tone: 'error',
    text: START_GUARD_TIMEOUT_TEXT,
  });
  assert.doesNotMatch(await statusText(page, 'rom'), /Checking synthetic\.neo/);

  // The busy guard is released: Start reports the ROM blocker, it does not
  // answer "Still checking…" and does not boot.
  await startWindowed();
  assert.doesNotMatch(
    (await page.locator('[data-drop-summary]').textContent()) ?? '',
    /Still checking/,
  );
  await page.waitForFunction(
    () =>
      document.querySelector('[data-file-row="rom"]')?.dataset.invalid ===
      'true',
  );
  assert.equal(new URL(page.url()).hash, '');

  // Recover without a reload: restore the real read, pick the same file again.
  await page.evaluate(() => {
    Blob.prototype.arrayBuffer = window.__neowebOriginalArrayBuffer;
  });
  await chooseRom();
  await waitForStatus(page, 'rom', { tone: 'ok', text: 'synthetic.neo' });
  assert.doesNotMatch(await statusText(page, 'rom'), /took too long/);

  // Start is now blocked by the missing BIOS, not by the watchdog.
  await startWindowed();
  await page.waitForFunction(
    () =>
      document.querySelector('[data-file-row="bios"]')?.dataset.invalid ===
      'true',
  );
  assert.equal(new URL(page.url()).hash, '');

  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 12000, `watchdog test took ${elapsed} ms`);
});

test('a hung CD BIOS re-check times out on the BIOS row and recovers', async () => {
  const startedAt = Date.now();
  // A ROM makes the BIOS row the first Start blocker; manual cdz makes the CD
  // BIOS check run. The first pick reads the zip normally and caches its name.
  await page.selectOption('#system-select', 'cdz');
  await chooseRom();
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await page.setInputFiles('[data-input="bios"]', [
    payload('neocdz.zip', makeCdBioZip()),
  ]);
  await waitForStatus(page, 'bios', { tone: 'ok', text: 'neocdz.zip' });

  // From here, full-file reads hang but the 8-byte header probe and the cached
  // member list still work, so the re-check reaches checkCdBios in the tail.
  // Only the exact product tail timer is shortened to 3 s for this test.
  await page.evaluate((tailBudget) => {
    const nativeSetTimeout = window.setTimeout;
    window.setTimeout = function clamped(fn, delay, ...args) {
      return nativeSetTimeout(fn, delay === tailBudget ? 3000 : delay, ...args);
    };
    window.__neowebRestoreSetTimeout = () => {
      window.setTimeout = nativeSetTimeout;
    };
    window.__neowebHungReads = [];
    const original = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function selectiveHang() {
      if (this.size <= 8) return original.call(this);
      return new Promise((resolve) => {
        window.__neowebHungReads.push(() => resolve(original.call(this)));
      });
    };
  }, START_GUARD_VALIDATE_MS);

  // Changing the system re-checks the same File object (cached routing/names)
  // and hangs in the CD BIOS tail read.
  await page.selectOption('#system-select', 'cdf');
  await waitForStatus(page, 'bios', {
    tone: 'error',
    text: START_GUARD_TIMEOUT_TEXT,
  });
  // File-neutral: the expired attempt may not have applied its selection, so
  // the row must not name the previous zip or the slot.
  assert.equal(await statusText(page, 'bios'), START_GUARD_TIMEOUT_TEXT);

  // Start is blocked by the BIOS error, not by "Still checking…".
  await startWindowed();
  assert.doesNotMatch(
    (await page.locator('[data-drop-summary]').textContent()) ?? '',
    /Still checking/,
  );
  await page.waitForFunction(
    () =>
      document.querySelector('[data-file-row="bios"]')?.dataset.invalid ===
      'true',
  );
  assert.equal(new URL(page.url()).hash, '');

  // Resolve the abandoned read: its late result must not overwrite the
  // timeout (the expired attempt's tokens are bumped). One animation frame is
  // a stable event-loop yield: frame callbacks run only after every pending
  // microtask, so the abandoned check's continuation (and any late write) has
  // completed by the assertion below.
  await page.evaluate(async () => {
    for (const resolve of window.__neowebHungReads.splice(0)) resolve();
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  });
  assert.equal(await statusText(page, 'bios'), START_GUARD_TIMEOUT_TEXT);

  // Recover without a reload: real reads again, back to a system the zip fits.
  await page.evaluate(() => {
    window.__neowebRestoreSetTimeout();
    Blob.prototype.arrayBuffer = window.__neowebOriginalArrayBuffer;
  });
  await page.selectOption('#system-select', 'cdz');
  await waitForStatus(page, 'bios', { tone: 'ok', text: 'neocdz.zip' });
  assert.doesNotMatch(await statusText(page, 'bios'), /took too long/);

  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 12000, `tail watchdog test took ${elapsed} ms`);
});
