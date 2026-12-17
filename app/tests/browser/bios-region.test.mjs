/**
 * Universe BIOS versions and the hardware region on the real page.
 *
 * Any Universe BIOS version is valid and the newest one is used; the engine
 * reports the version it handed to the core (`uniBios` in the stats) on both
 * engine paths. Fixtures are generated in memory: zero-filled BIOS members
 * only, no ROM or BIOS data.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  baseUrl,
  cueFiles,
  launchChromium,
  makeCartridgeBiosZip,
  makeNeoCartridge,
  makeZip,
  newPage,
  payload,
  waitForPlayerRunning,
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
});

afterEach(async () => {
  try {
    // Synthetic cartridge boots log this one core line; nothing else may.
    assert.deepEqual(
      consoleLog.problems.filter(
        (entry) => entry !== 'error: [geolith:2] Watchdog reset',
      ),
      [],
      `unexpected console output:\n- ${consoleLog.problems.join('\n- ')}`,
    );
  } finally {
    consoleLog = undefined;
    await context?.close();
    context = undefined;
  }
});

/** A zero-filled Universe BIOS set with the given uni-bios members. */
function makeUniSet(uniMembers) {
  return makeZip([
    ...uniMembers.map((name) => [name, Buffer.alloc(0x20000)]),
    ['000-lo.lo', Buffer.alloc(0x10000)],
    ['sfix.sfix', Buffer.alloc(0x20000)],
    ['sm1.sm1', Buffer.alloc(0x20000)],
  ]);
}

async function chooseFiles(biosZip, biosName = 'neogeo.zip') {
  await page.setInputFiles('[data-input="rom"]', [
    payload('synthetic.neo', makeNeoCartridge()),
  ]);
  await page.setInputFiles('[data-input="bios"]', [payload(biosName, biosZip)]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
}

async function systemValue() {
  return page.locator('#system-select').inputValue();
}

for (const engine of ['worker', 'main']) {
  test(`an old set with only Universe BIOS 3.x boots the newest one (${engine} engine)`, async () => {
    await page.goto(`${baseUrl}/${engine === 'main' ? '?engine=main' : ''}`);
    await chooseFiles(
      makeUniSet(['uni-bios_3_0.rom', 'uni-bios_3_3.rom', 'uni-bios_2_3o.rom']),
    );
    await waitForStatus(page, 'bios', { tone: 'ok' });
    // Auto-detect picks the Universe BIOS for any version.
    assert.equal(await systemValue(), 'uni');

    await page.locator('[data-action="start-windowed"]').click();
    await waitForPlayerRunning(page);
    assert.equal(await page.evaluate(() => window.__neoweb.getMode()), engine);
    const stats = await page.evaluate(() => window.__neoweb.getStats());
    assert.equal(stats.uniBios, '3.3');
    assert.equal(stats.region, 'us');
  });
}

test('a set without any Universe BIOS is red on the Universe BIOS system', async () => {
  await page.goto(`${baseUrl}/`);
  await page.locator('#system-select').selectOption('uni');
  await chooseFiles(makeCartridgeBiosZip());
  await waitForStatus(page, 'bios', {
    tone: 'error',
    text: 'has no Universe BIOS (uni-bios_*.rom)',
  });
  await page.locator('[data-action="start-windowed"]').click();
  assert.equal(
    await page.locator('[data-file-row="bios"]').getAttribute('data-invalid'),
    'true',
  );
  assert.equal(new URL(page.url()).hash, '');

  // MVS does not need it.
  await page.locator('#system-select').selectOption('mvs');
  await waitForStatus(page, 'bios', { tone: 'ok' });
});

/** A zero-filled MVS set with the given region BIOS members. */
function makeMvsSet(regionMembers) {
  return makeZip([
    ...regionMembers.map((name) => [name, Buffer.alloc(0x20000)]),
    ['000-lo.lo', Buffer.alloc(0x10000)],
    ['sfix.sfix', Buffer.alloc(0x20000)],
    ['sm1.sm1', Buffer.alloc(0x20000)],
  ]);
}

async function openCoreOptions() {
  await page.locator('details[data-core-options] summary').click();
  await page.waitForFunction(
    () => document.querySelector('details[data-core-options]')?.open === true,
  );
}

async function regionState() {
  return page.evaluate(() => {
    const select = document.querySelector('[data-core-region]');
    return {
      value: select?.value,
      disabled: !!select?.disabled,
      note: document.querySelector('[data-core-region-note]')?.textContent ?? '',
      hint: document.querySelector('[data-bios-hint]')?.textContent ?? '',
    };
  });
}

test('the region selector: USA default, off on the Universe BIOS, persisted, names the region BIOS', async () => {
  await page.goto(`${baseUrl}/`);
  await openCoreOptions();
  const select = page.locator('[data-core-region]');
  assert.deepEqual(
    await select.locator('option').allTextContents(),
    ['USA', 'Japan', 'Europe', 'Asia'],
  );
  const box = await select.boundingBox();
  assert.ok(box && box.height >= 44, 'region select min 44 px');
  assert.equal(await page.locator('label[for="core-region-select"]').textContent(), 'Hardware region');

  // Default system uni: USA, disabled, with the BIOS-menu note.
  let state = await regionState();
  assert.equal(state.value, 'us');
  assert.equal(state.disabled, true);
  assert.match(state.note, /Universe BIOS: set the region in its own menu/);

  await page.locator('#system-select').selectOption('mvs');
  state = await regionState();
  assert.equal(state.disabled, false);
  assert.match(state.hint, /sp-u2\.sp1.*\(USA region\)/);

  await select.selectOption('jp');
  state = await regionState();
  assert.match(state.hint, /japan-j3\.bin.*\(Japan region\)/);
  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.coreOptions')),
    '{"version":1,"cdSkipLoading":false,"overclock":false,"region":"jp"}',
  );

  // Back on uni the selector shows the USA it runs, the choice is kept.
  await page.locator('#system-select').selectOption('uni');
  state = await regionState();
  assert.equal(state.value, 'us');
  assert.equal(state.disabled, true);
  await page.locator('#system-select').selectOption('aes');
  state = await regionState();
  assert.equal(state.value, 'jp');
  assert.match(state.hint, /neo-po\.bin.*\(Japan region\)/);

  // CD systems: the region is the console's country code.
  await page.locator('#system-select').selectOption('cdz');
  state = await regionState();
  assert.equal(state.disabled, false);
  assert.match(state.note, /country code/);

  await page.reload();
  await openCoreOptions();
  await page.locator('#system-select').selectOption('mvs');
  state = await regionState();
  assert.equal(state.value, 'jp');
});

test('a region change re-checks the BIOS: a set without that region BIOS turns red', async () => {
  await page.goto(`${baseUrl}/`);
  await page.locator('#system-select').selectOption('mvs');
  await chooseFiles(makeCartridgeBiosZip());
  await waitForStatus(page, 'bios', { tone: 'ok' });

  await openCoreOptions();
  await page.locator('[data-core-region]').selectOption('eu');
  await waitForStatus(page, 'bios', {
    tone: 'error',
    text: 'has no sp-s2.sp1, the MVS BIOS for the Europe region',
  });
  await page.locator('[data-action="start-windowed"]').click();
  assert.equal(new URL(page.url()).hash, '');

  await page.locator('[data-core-region]').selectOption('us');
  await waitForStatus(page, 'bios', { tone: 'ok' });
});

for (const engine of ['worker', 'main']) {
  test(`the chosen region reaches the core on MVS; the Universe BIOS runs USA (${engine} engine)`, async () => {
    await page.goto(`${baseUrl}/${engine === 'main' ? '?engine=main' : ''}`);
    await openCoreOptions();
    await page.locator('#system-select').selectOption('mvs');
    await page.locator('[data-core-region]').selectOption('as');
    await chooseFiles(makeMvsSet(['sp-45.sp1']));
    await waitForStatus(page, 'bios', { tone: 'ok' });
    await page.locator('[data-action="start-windowed"]').click();
    await waitForPlayerRunning(page);
    let stats = await page.evaluate(() => window.__neoweb.getStats());
    assert.equal(stats.region, 'as');
    assert.equal(stats.uniBios, null);

    // Same stored choice, Universe BIOS: USA hardware.
    await page.goto(`${baseUrl}/${engine === 'main' ? '?engine=main' : ''}`);
    await page.locator('#system-select').selectOption('uni');
    await chooseFiles(makeUniSet(['uni-bios_4_0.rom']));
    await waitForStatus(page, 'bios', { tone: 'ok' });
    await page.locator('[data-action="start-windowed"]').click();
    await waitForPlayerRunning(page);
    stats = await page.evaluate(() => window.__neoweb.getStats());
    assert.equal(stats.region, 'us');
    assert.equal(stats.uniBios, '4.0');
  });
}

test('a region change during a running pick check reruns the whole check, including the CD BIOS check', async () => {
  await page.goto(`${baseUrl}/`);
  await page.setInputFiles('[data-input="rom"]', cueFiles());
  await page.setInputFiles('[data-input="bios"]', [
    payload(
      'neocdz.zip',
      makeZip([
        ['neocd.bin', Buffer.alloc(0x20000)],
        ['000-lo.lo', Buffer.alloc(0x10000)],
      ]),
    ),
  ]);
  await waitForStatus(page, 'bios', { tone: 'ok', text: 'neocdz.zip' });
  assert.equal(await systemValue(), 'cdz');
  await openCoreOptions();

  // From here a file's first full read (routing, cached member names) runs,
  // every later one is held until released: the CD BIOS check of the next
  // pick hangs mid-validation.
  await page.evaluate(() => {
    const original = Blob.prototype.arrayBuffer;
    const seen = new WeakSet();
    window.__neowebHeldReads = [];
    window.__neowebRestoreReads = () => {
      Blob.prototype.arrayBuffer = original;
      for (const resolve of window.__neowebHeldReads.splice(0)) resolve();
    };
    Blob.prototype.arrayBuffer = function holdLaterReads() {
      if (this.size <= 8 || !seen.has(this)) {
        seen.add(this);
        return original.call(this);
      }
      return new Promise((resolve) => {
        window.__neowebHeldReads.push(() => resolve(original.call(this)));
      });
    };
  });

  // A front-loader set whose BIOS member has the wrong case: routing and
  // auto-detection (case-insensitive) take it as cdf, only the CD BIOS check
  // (the core's exact member name) rejects it.
  await page.setInputFiles('[data-input="bios"]', [
    payload(
      'neocd.zip',
      makeZip([
        ['FRONT-SP1.BIN', Buffer.alloc(0x20000)],
        ['000-lo.lo', Buffer.alloc(0x10000)],
      ]),
    ),
  ]);
  await page.waitForFunction(() => window.__neowebHeldReads.length > 0);
  assert.equal(await systemValue(), 'cdf');

  // The region change supersedes the running check; it must run the same
  // checks again, not only the cartridge BIOS check.
  await page.locator('[data-core-region]').selectOption('jp');
  await page.waitForFunction(() => window.__neowebHeldReads.length > 1);
  await page.evaluate(() => window.__neowebRestoreReads());

  await waitForStatus(page, 'bios', { tone: 'error', text: 'BIOS zip problem' });
  assert.match(
    (await page.locator('[data-bios-details]').textContent()) ?? '',
    /front-sp1\.bin missing for system "cdf"/,
  );
  assert.equal(await systemValue(), 'cdf');
});
