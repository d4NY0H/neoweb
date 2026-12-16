/**
 * Battery-backed savedata (NVRAM, cartridge SRAM, memory card, CD backup RAM)
 * in OPFS, through the real UI, worker and WASM core.
 *
 * A generated MVS BIOS runs a two-instruction 68K loop that keeps incrementing
 * the first NVRAM word, so the core always has unsaved changes; the plain
 * zero-filled BIOS never touches NVRAM. The tests read OPFS from the page
 * (same origin storage as the worker) and patch the worker's OPFS API through
 * Playwright's worker handle where a test needs a slow or missing
 * `createWritable()`.
 *
 * Covered: a save that cannot be restored is never replaced, unchanged data is
 * not rewritten and other systems' files are not created, closing the game
 * waits for a slow write instead of terminating the worker after 1.5 s, the
 * Safari-before-26 path without `createWritable()` (worker: sync access
 * handle; main thread: a visible error), and `pagehide` writing at once.
 * Worker and `?engine=main` paths are exercised where both apply.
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

const NVRAM_SIZE = 0x10000;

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
 * MVS (US) BIOS whose reset vector runs, at 0xC00400:
 *   addq.w #1,($D00000).l   52 79 00 D0 00 00
 *   bra.s  *-6              60 F8
 * After reset the SRAM lock is open, so the NVRAM word changes every few
 * cycles. Like a MAME BIOS dump the file is word-swapped (the core swaps it
 * back to 68K byte order at load), hence the final swap16().
 */
function makeNvramWriterBiosZip() {
  const bios = Buffer.alloc(0x20000);
  bios.writeUInt32BE(0x0010f300, 0); // initial SSP
  bios.writeUInt32BE(0x00c00400, 4); // initial PC
  Buffer.from([0x52, 0x79, 0x00, 0xd0, 0x00, 0x00, 0x60, 0xf8]).copy(bios, 0x400);
  bios.swap16();
  return makeZip([
    ['sp-u2.sp1', bios],
    ['000-lo.lo', Buffer.alloc(0x10000)],
    ['sfix.sfix', Buffer.alloc(0x20000)],
    ['sm1.sm1', Buffer.alloc(0x20000)],
  ]);
}

/**
 * MVS BIOS that increments the first NVRAM word once per reset and then only
 * kicks the watchdog (a starved watchdog would reset it every 8 frames):
 *   addq.w #1,($D00000).l   52 79 00 D0 00 00
 *   move.b d0,($300001).l   13 C0 00 30 00 01
 *   bra.s  *-6              60 F8
 * So the word counts boots plus Reset game presses.
 */
function makeNvramBootCounterBiosZip() {
  const bios = Buffer.alloc(0x20000);
  bios.writeUInt32BE(0x0010f300, 0);
  bios.writeUInt32BE(0x00c00400, 4);
  Buffer.from([
    0x52, 0x79, 0x00, 0xd0, 0x00, 0x00, 0x13, 0xc0, 0x00, 0x30, 0x00, 0x01, 0x60, 0xf8,
  ]).copy(bios, 0x400);
  bios.swap16();
  return makeZip([
    ['sp-u2.sp1', bios],
    ['000-lo.lo', Buffer.alloc(0x10000)],
    ['sfix.sfix', Buffer.alloc(0x20000)],
    ['sm1.sm1', Buffer.alloc(0x20000)],
  ]);
}

/** The boot counter's value, whatever byte order the core stores it in. */
function counterValue(firstWord) {
  return firstWord > 0xff ? firstWord >> 8 : firstWord;
}

async function openLanding(query = '') {
  await page.goto(`${baseUrl}/${query}`);
}

async function boot({ writer }) {
  const bios =
    writer === 'boot-counter'
      ? makeNvramBootCounterBiosZip()
      : writer
        ? makeNvramWriterBiosZip()
        : makeCartridgeBiosZip();
  await page.setInputFiles('[data-input="rom"]', [
    payload('synthetic.neo', makeNeoCartridge()),
  ]);
  await page.setInputFiles('[data-input="bios"]', [payload('neogeo.zip', bios)]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await waitForStatus(page, 'bios', { tone: 'ok' });
  await page.locator('[data-action="start-windowed"]').click();
  await waitForPlayerRunning(page);
}

async function openMenu() {
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
}

async function closeGame() {
  await openMenu();
  await page.locator('[data-menu-action="close"]').click();
  await page.locator('[data-player]').waitFor({ state: 'detached', timeout: 20000 });
}

/** Write `bytes` (a plain number array) to geolith/default/<name>. */
async function seedFile(name, bytes) {
  await page.evaluate(
    async ({ name, bytes }) => {
      const root = await navigator.storage.getDirectory();
      const engineDir = await root.getDirectoryHandle('geolith', { create: true });
      const dir = await engineDir.getDirectoryHandle('default', { create: true });
      const handle = await dir.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(new Uint8Array(bytes));
      await writable.close();
    },
    { name, bytes },
  );
}

/** Files in geolith/default with size, mtime and a content summary. */
function listFiles() {
  return page.evaluate(async () => {
    const out = {};
    try {
      const root = await navigator.storage.getDirectory();
      const engineDir = await root.getDirectoryHandle('geolith');
      const dir = await engineDir.getDirectoryHandle('default');
      for await (const [name, handle] of dir.entries()) {
        const file = await handle.getFile();
        const bytes = new Uint8Array(await file.arrayBuffer());
        const distinct = [...new Set(bytes.subarray(0, 4096))].slice(0, 4);
        out[name] = {
          size: bytes.length,
          lastModified: file.lastModified,
          firstWord: bytes.length >= 2 ? (bytes[0] << 8) | bytes[1] : -1,
          distinct,
        };
      }
    } catch {
      // no directory yet
    }
    return out;
  });
}

/** Poll until nvram.bin holds a 64 KiB region with a nonzero counter. */
async function waitForWrittenNvram(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const files = await listFiles();
    const nvram = files['nvram.bin'];
    if (nvram && nvram.size === NVRAM_SIZE && nvram.firstWord !== 0) return nvram;
    if (Date.now() > deadline) {
      assert.fail(`nvram.bin was not written: ${JSON.stringify(files)}`);
    }
    await page.waitForTimeout(100);
  }
}

async function waitForToast(text) {
  await page.waitForFunction(
    (text) => {
      const toast = document.querySelector('[data-toast]');
      return Boolean(toast && !toast.hidden && toast.textContent.includes(text));
    },
    text,
    { timeout: 20000 },
  );
}

/**
 * Run `patch` (a function source) inside the engine worker as soon as it
 * exists. Boot takes far longer than this evaluate, and no savedata is
 * written before the first pause or the 15 s timer.
 */
function patchEngineWorker(patch) {
  const done = new Promise((resolve, reject) => {
    page.once('worker', (worker) => {
      worker.evaluate(patch).then(resolve, reject);
    });
  });
  return done;
}

for (const engine of ['worker', 'main']) {
  const query = engine === 'main' ? '?engine=main' : '';

  test(`a save that cannot be restored is left untouched (${engine})`, async () => {
    await openLanding(query);
    // Wrong size: the core refuses it, and the old code then wrote 64 KiB of
    // whatever the core held over it.
    await seedFile('nvram.bin', new Array(100).fill(0x5a));
    const warnings = [];
    page.on('console', (message) => {
      if (message.type() === 'warning') warnings.push(message.text());
    });
    await boot({ writer: true });
    await page.waitForTimeout(300);
    const toastText = await page.evaluate(() => {
      const toast = document.querySelector('[data-toast]');
      return toast && !toast.hidden ? toast.textContent : '';
    });
    await openMenu(); // pause writes savedata
    await page.waitForTimeout(1000);
    await page.locator('[data-menu-action="close"]').click();
    await page.locator('[data-player]').waitFor({ state: 'detached', timeout: 20000 });
    await page.waitForTimeout(2500);
    const files = await listFiles();
    assert.equal(files['nvram.bin']?.size, 100, JSON.stringify(files));
    assert.deepEqual(files['nvram.bin'].distinct, [0x5a]);
    // The player was told: the toast replaced the boot hint.
    assert.match(toastText, /Game save data problem: nvram\.bin has an unexpected size/);
    assert.ok(
      warnings.some((text) =>
        text.includes('[neoweb] save data: nvram.bin has an unexpected size'),
      ),
      warnings.join('\n'),
    );
  });

  test(`unchanged savedata is not rewritten and other systems' files are not created (${engine})`, async () => {
    await openLanding(query);
    const seeded = Array.from({ length: NVRAM_SIZE }, (_, i) => (i * 7) & 0xff);
    await seedFile('nvram.bin', seeded);
    const before = (await listFiles())['nvram.bin'];
    await page.waitForTimeout(50); // a rewrite must show a later mtime
    await boot({ writer: false });
    await openMenu();
    await page.waitForTimeout(1000);
    await page.locator('[data-menu-action="close"]').click();
    await page.locator('[data-player]').waitFor({ state: 'detached', timeout: 20000 });
    await page.waitForTimeout(2500);
    const files = await listFiles();
    assert.deepEqual(Object.keys(files).sort(), ['nvram.bin'], JSON.stringify(files));
    assert.equal(files['nvram.bin'].lastModified, before.lastModified, 'nvram.bin was rewritten');
    assert.equal(files['nvram.bin'].size, NVRAM_SIZE);
  });

  test(`pagehide writes changed savedata at once (${engine})`, async () => {
    await openLanding(query);
    await boot({ writer: true });
    // Well inside the 15 s timer: nothing has been written yet.
    assert.equal((await listFiles())['nvram.bin'], undefined);
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    });
    const nvram = await waitForWrittenNvram(5000);
    assert.notEqual(nvram.firstWord, 0);
    // The game is paused for a possible bfcache restore.
    await page.locator('[data-menu]').waitFor({ state: 'visible' });
  });

  test(`loading a quick save keeps the current battery RAM (${engine})`, async () => {
    await openLanding(query);
    await boot({ writer: 'boot-counter' });
    const menuAction = (action) => page.locator(`[data-menu-action="${action}"]`);
    const waitForCounter = async (value) => {
      const deadline = Date.now() + 5000;
      for (;;) {
        const nvram = (await listFiles())['nvram.bin'];
        if (nvram && counterValue(nvram.firstWord) === value) return;
        if (Date.now() > deadline) {
          assert.fail(`nvram.bin never held ${value}: ${JSON.stringify(nvram)}`);
        }
        await page.waitForTimeout(100);
      }
    };

    // Boot counted 1; the quick save holds NVRAM = 1. The menu's pause
    // writes nvram.bin.
    await openMenu();
    await waitForCounter(1);
    await page.waitForFunction(
      () => document.querySelector('[data-menu-action="state-save"]')?.disabled === false,
    );
    await menuAction('state-save').click();
    await waitForToast('State saved');

    // Reset game counts 2, the newer in-game save.
    await openMenu();
    await menuAction('reset').click();
    await page.locator('[data-menu]').waitFor({ state: 'hidden' });
    await page.waitForTimeout(300);
    await openMenu();
    await waitForCounter(2);

    // Load the older state. The old code restored NVRAM = 1 from it, and the
    // next pause wrote that back over the newer nvram.bin.
    await page.waitForFunction(
      () => document.querySelector('[data-menu-action="state-load"]')?.disabled === false,
    );
    await menuAction('state-load').click();
    await waitForToast('State loaded');
    await page.waitForTimeout(300);
    await openMenu();
    await page.waitForTimeout(1500);
    const nvram = (await listFiles())['nvram.bin'];
    assert.equal(counterValue(nvram.firstWord), 2, JSON.stringify(nvram));
  });
}

test('closing the game waits for a slow savedata write (worker)', async () => {
  await openLanding();
  // Every OPFS write in the worker takes 3 s, longer than the old fixed
  // 1.5 s before terminate().
  const patched = patchEngineWorker(() => {
    const proto = FileSystemFileHandle.prototype;
    const original = proto.createWritable;
    proto.createWritable = async function (...args) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return original.apply(this, args);
    };
  });
  await boot({ writer: true });
  await patched;
  await page.waitForTimeout(300);
  await closeGame();
  const nvram = await waitForWrittenNvram(15000);
  assert.notEqual(nvram.firstWord, 0);
});

test('without createWritable the worker writes through a sync access handle (worker)', async () => {
  await openLanding();
  const patched = patchEngineWorker(() => {
    // Safari before 26: OPFS reads and createSyncAccessHandle, no createWritable.
    delete FileSystemFileHandle.prototype.createWritable;
    if ('createWritable' in FileSystemFileHandle.prototype) {
      throw new Error('could not remove createWritable');
    }
  });
  await boot({ writer: true });
  await patched;
  await page.waitForTimeout(300);
  await openMenu();
  await waitForWrittenNvram(5000);
  // A second write over the existing file keeps the exact region size.
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'hidden' });
  const first = (await listFiles())['nvram.bin'].firstWord;
  await page.waitForTimeout(300);
  await openMenu();
  const deadline = Date.now() + 5000;
  let files = await listFiles();
  while (files['nvram.bin'].firstWord === first && Date.now() < deadline) {
    await page.waitForTimeout(100);
    files = await listFiles();
  }
  assert.notEqual(files['nvram.bin'].firstWord, first, 'second write missing');
  assert.equal(files['nvram.bin'].size, NVRAM_SIZE);
});

test('without createWritable the main thread reports that saves cannot be written (main)', async () => {
  // Main thread has no sync access handle, so there is no fallback; the old
  // code swallowed the TypeError and the player never learned of it.
  await page.addInitScript(() => {
    delete FileSystemFileHandle.prototype.createWritable;
  });
  await openLanding('?engine=main');
  await boot({ writer: true });
  await page.waitForTimeout(300);
  await openMenu();
  await waitForToast('Game save data problem');
  await waitForToast('createWritable');
});

test('the next game waits for the last savedata write of the previous one (main)', async () => {
  // Main-thread OPFS writes take 3 s once the seed is in place. Log when each
  // write lands and when a boot reads nvram.bin, so the order is visible.
  await page.addInitScript(() => {
    window.__savedataLog = [];
    const fileProto = FileSystemFileHandle.prototype;
    const originalCreateWritable = fileProto.createWritable;
    fileProto.createWritable = async function (...args) {
      if (window.__slowSavedata) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
      const writable = await originalCreateWritable.apply(this, args);
      const originalClose = writable.close.bind(writable);
      const name = this.name;
      writable.close = async () => {
        await originalClose();
        window.__savedataLog.push({ kind: 'written', name, at: performance.now() });
      };
      return writable;
    };
    const originalGetFile = fileProto.getFile;
    fileProto.getFile = function (...args) {
      window.__savedataLog.push({ kind: 'read', name: this.name, at: performance.now() });
      return originalGetFile.apply(this, args);
    };
  });
  await openLanding('?engine=main');
  // A valid save, so the directory and file exist and every boot reads it.
  await seedFile('nvram.bin', new Array(NVRAM_SIZE).fill(0));
  await page.evaluate(() => {
    window.__slowSavedata = true;
    window.__savedataLog = [];
  });
  await boot({ writer: true });
  await page.waitForTimeout(300);
  // Close pauses (queues the slow write) and destroys at once; boot the next
  // game right away, well inside the 3 s.
  await closeGame();
  await page.waitForFunction(() => document.getElementById('app')?.dataset.view === 'landing');
  await boot({ writer: true });
  await page.waitForFunction(
    () => window.__savedataLog.some((e) => e.kind === 'written' && e.name === 'nvram.bin'),
    null,
    { timeout: 15000 },
  );
  const log = await page.evaluate(() =>
    window.__savedataLog.filter((entry) => entry.name === 'nvram.bin'),
  );
  const reads = log.filter((entry) => entry.kind === 'read');
  const firstWrite = log.find((entry) => entry.kind === 'written');
  assert.equal(reads.length, 2, JSON.stringify(log));
  assert.ok(firstWrite, `the first game's save was not written: ${JSON.stringify(log)}`);
  assert.ok(
    reads[1].at > firstWrite.at,
    `the second game read nvram.bin before the first game's write landed: ${JSON.stringify(log)}`,
  );
});
