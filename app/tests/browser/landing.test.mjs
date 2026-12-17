/**
 * Landing validation matrix against the real DOM.
 *
 * Synthetic files are enough: the landing view validates headers and zip
 * member names before the player, so no real ROM or BIOS is needed here. The
 * expected strings come from the pure landing-status model, the same source
 * the unit tests use.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import {
  BIOS_DETAILS_POINTER,
  BIOS_INSPECT_UNAVAILABLE_TEXT,
  CARTRIDGE_SYSTEM_NOTE,
  DISC_SYSTEM_NOTE,
  NO_FILE_SELECTED_TEXT,
  REQUIRED_BIOS_TEXT,
  REQUIRED_ROM_TEXT,
  SECOND_BIOS_MISSING_TEXT,
} from '../../src/views/landing-status.ts';
import {
  baseUrl,
  cueFiles,
  dropFiles,
  launchChromium,
  makeCartridgeBiosZip,
  makeNeoCartridge,
  makeUnknownBiosZip,
  makeZip,
  newPage,
  payload,
  statusText,
  statusTone,
  waitForPlayerRunning,
  waitForStatus,
  watchConsole,
} from './helpers.mjs';
import { APP_VERSION, GEOLITH_VERSION } from '../../src/version.ts';
import { biosHint } from '../../src/player/bios-members.ts';

/** The US-region hint per system, the landing default. */
const hintFor = (system) => biosHint(system, 'us');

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
  await page.goto(`${baseUrl}/`);
  await page.locator('[data-action="start-windowed"]').waitFor();
});

afterEach(async () => {
  try {
    // Landing tests must stay free of warnings and errors. Only the deliberate
    // inspector-stub test below degrades the app, and it does so without
    // tripping the app's module-load warning path.
    consoleLog?.assertClean('unexpected console output in a landing test');
  } finally {
    consoleLog = undefined;
    await context?.close();
    context = undefined;
  }
});

async function chooseRom(files) {
  await page.setInputFiles('[data-input="rom"]', files);
}

async function chooseBios(files) {
  await page.setInputFiles('[data-input="bios"]', files);
}

async function startWindowed() {
  await page.locator('[data-action="start-windowed"]').click();
}

/** Front/top-loader main zip; MAME sets include 000-lo.lo. */
function makeNeocdZip(
  member = 'front-sp1.bin',
  { withLoTables = true } = {},
) {
  const members = [[member, Buffer.alloc(0x20000)]];
  if (withLoTables) members.push(['000-lo.lo', Buffer.alloc(0x10000)]);
  return makeZip(members);
}

/** neocdz.zip: classified by neocd.bin, auxiliary 000-lo.lo optional. */
function makeNeocdzZip({ withLoTables = true } = {}) {
  const members = [['neocd.bin', Buffer.alloc(0x20000)]];
  if (withLoTables) members.push(['000-lo.lo', Buffer.alloc(0x10000)]);
  return makeZip(members);
}

/**
 * Start hands off to #/play. CD playback needs a real disc/BIOS, so blocking
 * the hashchange router lets a test prove Start passed landing validation
 * without booting the player.
 */
async function reloadWithoutPlayerRouting() {
  await page.addInitScript(() => {
    const add = window.addEventListener.bind(window);
    window.addEventListener = (type, listener, options) => {
      if (type === 'hashchange') return;
      add(type, listener, options);
    };
  });
  await page.goto(`${baseUrl}/`);
  await page.locator('[data-action="start-windowed"]').waitFor();
}

async function chooseDiscAndWaitForCdSystem() {
  await chooseRom(cueFiles());
  await waitForStatus(page, 'rom', { tone: 'ok', text: '(CD disc image)' });
  await page.waitForFunction(() => {
    const value = document.querySelector('#system-select')?.value ?? '';
    return ['cdf', 'cdt', 'cdz', 'cdu'].includes(value);
  });
}

async function activeElementMatches(selector) {
  return page.evaluate((selector) => {
    const active = document.activeElement;
    return !!active && active.matches(selector);
  }, selector);
}

test('the legal line shows the core and app versions', async () => {
  const legal = page.locator('.hero .legal').first();
  const text = ((await legal.textContent()) ?? '').replace(/\s+/g, ' ').trim();

  assert.equal(
    text,
    `Powered by the Geolith ${GEOLITH_VERSION} core · neoweb v${APP_VERSION} · Licenses`,
  );
  assert.equal(
    await legal
      .locator('a[href="https://gitlab.com/jgemu/geolith"]')
      .count(),
    1,
  );
  assert.equal(await legal.locator('a[href="./licenses.txt"]').count(), 1);
});

test('Start with no files marks the ROM row and asks for both files', async () => {
  await startWindowed();

  await waitForStatus(page, 'rom', { tone: 'error', text: REQUIRED_ROM_TEXT });
  await waitForStatus(page, 'bios', { tone: 'error', text: REQUIRED_BIOS_TEXT });

  assert.equal(
    await page.locator('[data-file-row="rom"]').getAttribute('data-invalid'),
    'true',
  );
  assert.equal(
    await page.locator('[data-file-row="bios"]').getAttribute('data-invalid'),
    null,
  );
  assert.equal(await activeElementMatches('[data-pick="rom"]'), true);
  assert.equal(new URL(page.url()).hash, '');
});

test('a cartridge without a BIOS still needs the BIOS, and only that row', async () => {
  await chooseRom([payload('synthetic.neo', makeNeoCartridge())]);
  await waitForStatus(page, 'rom', { tone: 'ok' });

  assert.equal(await statusText(page, 'bios'), NO_FILE_SELECTED_TEXT);
  await startWindowed();

  await waitForStatus(page, 'bios', { tone: 'error', text: REQUIRED_BIOS_TEXT });
  assert.equal(await statusTone(page, 'rom'), 'ok');
  assert.equal(
    await page.locator('[data-file-row="bios"]').getAttribute('data-invalid'),
    'true',
  );
  assert.equal(
    await page.locator('[data-file-row="rom"]').getAttribute('data-invalid'),
    null,
  );
  assert.equal(await activeElementMatches('[data-pick="bios"]'), true);
  assert.equal(new URL(page.url()).hash, '');
});

test('an unsupported ROM archive is reported on the ROM row', async () => {
  await chooseRom([
    payload('game.zip', makeZip([['game.neo', Buffer.alloc(16)]])),
  ]);
  await waitForStatus(page, 'rom', { tone: 'error', text: 'zip archive' });

  assert.match(await statusText(page, 'rom'), /not supported for games/);
  await startWindowed();
  assert.equal(
    await page.locator('[data-file-row="rom"]').getAttribute('data-invalid'),
    'true',
  );
});

test('a BIOS file that is not a zip is rejected on the BIOS row', async () => {
  await chooseRom([payload('synthetic.neo', makeNeoCartridge())]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await chooseBios([payload('bad.zip', Buffer.from('not a zip archive'))]);
  await waitForStatus(page, 'bios', { tone: 'error', text: 'is not a .zip' });

  await startWindowed();
  assert.equal(
    await page.locator('[data-file-row="bios"]').getAttribute('data-invalid'),
    'true',
  );
  assert.equal(new URL(page.url()).hash, '');
});

test('a CD disc image switches to a CD system and blocks on the missing BIOS', async () => {
  await chooseRom(cueFiles());
  await waitForStatus(page, 'rom', { tone: 'ok', text: '(CD disc image)' });

  await page.waitForFunction(() => {
    const value = document.querySelector('#system-select')?.value ?? '';
    return ['cdf', 'cdt', 'cdz', 'cdu'].includes(value);
  });
  assert.equal(await page.locator('#disc-note').textContent(), '');

  await startWindowed();
  await waitForStatus(page, 'bios', { tone: 'error', text: REQUIRED_BIOS_TEXT });
  assert.equal(
    await page.locator('[data-file-row="bios"]').getAttribute('data-invalid'),
    'true',
  );
  assert.equal(new URL(page.url()).hash, '');
});

test('a MAME neocd.zip with 000-lo.lo is enough for cdf and Start proceeds', async () => {
  await reloadWithoutPlayerRouting();
  await chooseDiscAndWaitForCdSystem();
  await dropFiles(page, '[data-file-row="bios"]', [
    { name: 'neocd.zip', buffer: makeNeocdZip('front-sp1.bin') },
  ]);
  await waitForStatus(page, 'bios', { tone: 'ok', text: 'neocd.zip' });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-drop-summary]')?.textContent ===
      'Added: neocd.zip',
  );
  const text = await statusText(page, 'bios');
  assert.equal(text.includes(SECOND_BIOS_MISSING_TEXT), false);
  assert.doesNotMatch(text, /second BIOS/);

  await startWindowed();
  assert.equal(new URL(page.url()).hash, '#/play');
  assert.equal(await page.locator('[data-invalid]').count(), 0);
});

test('a MAME neocd.zip with 000-lo.lo is enough for cdt and Start proceeds', async () => {
  await reloadWithoutPlayerRouting();
  await chooseDiscAndWaitForCdSystem();
  await page.selectOption('#system-select', 'cdt');
  await dropFiles(page, '[data-file-row="bios"]', [
    { name: 'neocd.zip', buffer: makeNeocdZip('top-sp1.bin') },
  ]);
  await waitForStatus(page, 'bios', { tone: 'ok', text: 'neocd.zip' });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-drop-summary]')?.textContent ===
      'Added: neocd.zip',
  );
  assert.equal(
    (await statusText(page, 'bios')).includes(SECOND_BIOS_MISSING_TEXT),
    false,
  );

  await startWindowed();
  assert.equal(new URL(page.url()).hash, '#/play');
  assert.equal(await page.locator('[data-invalid]').count(), 0);
});

test('defensive fallback: a neocd.zip without 000-lo.lo still needs a second BIOS and blocks Start', async () => {
  await chooseDiscAndWaitForCdSystem();
  await dropFiles(page, '[data-file-row="bios"]', [
    {
      name: 'neocd.zip',
      buffer: makeNeocdZip('front-sp1.bin', { withLoTables: false }),
    },
  ]);
  await waitForStatus(page, 'bios', {
    tone: 'error',
    text: SECOND_BIOS_MISSING_TEXT,
  });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-drop-summary]')?.textContent ===
      'Added: neocd.zip',
  );

  await startWindowed();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(
    await page.locator('[data-file-row="bios"]').getAttribute('data-invalid'),
    'true',
  );
});

test('a repacked neocd.zip with wrong-case 000-lo.lo fails the 000-lo.lo check', async () => {
  await chooseDiscAndWaitForCdSystem();
  await dropFiles(page, '[data-file-row="bios"]', [
    {
      name: 'neocd.zip',
      buffer: makeZip([
        ['front-sp1.bin', Buffer.alloc(0x20000)],
        ['000-LO.LO', Buffer.alloc(0x10000)],
      ]),
    },
  ]);
  await waitForStatus(page, 'bios', {
    tone: 'error',
    text: SECOND_BIOS_MISSING_TEXT,
  });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-drop-summary]')?.textContent ===
      'Added: neocd.zip',
  );

  await startWindowed();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(
    await page.locator('[data-file-row="bios"]').getAttribute('data-invalid'),
    'true',
  );
});

test('defensive fallback: neocd.zip without 000-lo.lo plus neocdz.zip supplying it still passes and Start proceeds', async () => {
  await reloadWithoutPlayerRouting();
  await chooseDiscAndWaitForCdSystem();
  await dropFiles(page, '[data-file-row="bios"]', [
    {
      name: 'neocd.zip',
      buffer: makeNeocdZip('front-sp1.bin', { withLoTables: false }),
    },
    { name: 'neocdz.zip', buffer: makeNeocdzZip() },
  ]);
  await waitForStatus(page, 'bios', { tone: 'ok', text: '(second BIOS)' });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-drop-summary]')?.textContent ===
      'Added: 2 files',
  );
  assert.equal(
    (await statusText(page, 'bios')).includes(SECOND_BIOS_MISSING_TEXT),
    false,
  );

  await startWindowed();
  assert.equal(new URL(page.url()).hash, '#/play');
  assert.equal(await page.locator('[data-invalid]').count(), 0);
});

test('a present second BIOS is still shown and validated next to a MAME neocd.zip', async () => {
  await chooseDiscAndWaitForCdSystem();
  await dropFiles(page, '[data-file-row="bios"]', [
    { name: 'neocd.zip', buffer: makeNeocdZip('front-sp1.bin') },
    { name: 'neocdz.zip', buffer: makeNeocdzZip() },
  ]);
  await waitForStatus(page, 'bios', { tone: 'ok', text: '(second BIOS)' });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-drop-summary]')?.textContent ===
      'Added: 2 files',
  );

  // A second zip that is present is still checked like before: one without
  // 000-lo.lo fails even though the main zip already supplies it.
  await dropFiles(page, '[data-file-row="bios"]', [
    { name: 'neocdz.zip', buffer: makeNeocdzZip({ withLoTables: false }) },
  ]);
  await waitForStatus(page, 'bios', { tone: 'error', text: BIOS_DETAILS_POINTER });
  await startWindowed();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(
    await page.locator('[data-file-row="bios"]').getAttribute('data-invalid'),
    'true',
  );
});

test('cdz and cdu still require 000-lo.lo in their main neocdz.zip', async () => {
  await chooseDiscAndWaitForCdSystem();
  await page.selectOption('#system-select', 'cdz');
  await dropFiles(page, '[data-file-row="bios"]', [
    { name: 'neocdz.zip', buffer: makeNeocdzZip({ withLoTables: false }) },
  ]);
  await waitForStatus(page, 'bios', { tone: 'error', text: BIOS_DETAILS_POINTER });
  assert.match(
    (await page.locator('[data-bios-details-body]').textContent()) ?? '',
    /000-lo\.lo/,
  );
  await startWindowed();
  assert.equal(new URL(page.url()).hash, '');

  await page.selectOption('#system-select', 'cdu');
  await dropFiles(page, '[data-file-row="bios"]', [
    {
      name: 'neocdz.zip',
      buffer: makeZip([
        ['uni-bioscd33.rom', Buffer.alloc(0x20000)],
        ['neocd.bin', Buffer.alloc(0x20000)],
      ]),
    },
  ]);
  await page.waitForFunction(() =>
    (document.querySelector('[data-bios-details-body]')?.textContent ?? '').includes(
      'found: uni-bioscd33.rom, neocd.bin',
    ),
  );
  await waitForStatus(page, 'bios', { tone: 'error', text: BIOS_DETAILS_POINTER });
  assert.match(
    (await page.locator('[data-bios-details-body]').textContent()) ?? '',
    /000-lo\.lo/,
  );
  await startWindowed();
  assert.equal(new URL(page.url()).hash, '');
});

test('a disc image on a manually chosen cartridge system marks the system field', async () => {
  await chooseRom(cueFiles());
  await waitForStatus(page, 'rom', { tone: 'ok', text: '(CD disc image)' });
  await page.waitForFunction(() => {
    const value = document.querySelector('#system-select')?.value ?? '';
    return ['cdf', 'cdt', 'cdz', 'cdu'].includes(value);
  });

  // MVS: the synthetic set carries the US MVS BIOS member (sp-u2.sp1).
  await page.selectOption('#system-select', 'mvs');
  await page.waitForFunction(
    (note) => document.querySelector('#disc-note')?.textContent === note,
    DISC_SYSTEM_NOTE,
  );
  await chooseBios([payload('neogeo.zip', makeCartridgeBiosZip())]);
  await waitForStatus(page, 'bios', { tone: 'ok' });

  await startWindowed();
  assert.equal(
    await page.locator('#system-select').getAttribute('aria-invalid'),
    'true',
  );
  assert.equal(await statusTone(page, 'rom'), 'ok');
  assert.equal(await activeElementMatches('#system-select'), true);
  assert.equal(new URL(page.url()).hash, '');
});

test('a cartridge on a manually chosen CD system marks the system field', async () => {
  await page.selectOption('#system-select', 'cdz');
  await chooseRom([payload('synthetic.neo', makeNeoCartridge())]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await chooseBios([payload('neocdz.zip', makeNeocdzZip())]);
  await waitForStatus(page, 'bios', { tone: 'ok' });
  assert.equal(
    await page.locator('#disc-note').textContent(),
    CARTRIDGE_SYSTEM_NOTE,
  );

  await startWindowed();
  assert.equal(
    await page.locator('#system-select').getAttribute('aria-invalid'),
    'true',
  );
  assert.equal(new URL(page.url()).hash, '');
});

test('a manual system choice survives closing a game', async () => {
  await page.selectOption('#system-select', 'mvs');
  await chooseRom([payload('synthetic.neo', makeNeoCartridge())]);
  await chooseBios([payload('neogeo.zip', makeCartridgeBiosZip())]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await waitForStatus(page, 'bios', { tone: 'ok' });
  await startWindowed();
  await waitForPlayerRunning(page);
  await page.goBack();
  await page.locator('[data-action="start-windowed"]').waitFor();

  // A disc image would switch an automatic selection to a CD system.
  await chooseRom(cueFiles());
  await waitForStatus(page, 'rom', { tone: 'ok', text: '(CD disc image)' });
  await page.waitForFunction(
    (note) => document.querySelector('#disc-note')?.textContent === note,
    DISC_SYSTEM_NOTE,
  );
  await startWindowed();
  assert.equal(await page.locator('#system-select').inputValue(), 'mvs');
  assert.equal(new URL(page.url()).hash, '');
});

test('a file dragged beside the rows is not opened by the browser', async () => {
  const prevented = await page.evaluate(() =>
    ['dragover', 'drop'].map((type) => {
      const data = new DataTransfer();
      data.items.add(new File(['x'], 'game.neo'));
      const event = new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: data,
      });
      document.querySelector('.hero').dispatchEvent(event);
      return event.defaultPrevented;
    }),
  );
  assert.deepEqual(prevented, [true, true]);
});

test('a complete synthetic cartridge set passes the landing validation', async () => {
  await chooseRom([payload('synthetic.neo', makeNeoCartridge())]);
  await chooseBios([payload('neogeo.zip', makeCartridgeBiosZip())]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await waitForStatus(page, 'bios', { tone: 'ok' });

  await startWindowed();
  await waitForPlayerRunning(page);
  assert.equal(new URL(page.url()).hash, '#/play');
  assert.equal(await page.locator('[data-invalid]').count(), 0);
});

test('a duplicate same-role BIOS zip is noted and the drop summary counts files', async () => {
  await dropFiles(page, '[data-file-row="bios"]', [
    { name: 'neogeo.zip', buffer: makeCartridgeBiosZip() },
    { name: 'aes-copy.zip', buffer: makeCartridgeBiosZip() },
  ]);

  await page.waitForFunction(
    (needle) =>
      document.querySelector('[data-status="bios"]')?.textContent.includes(needle),
    'already selected',
  );
  await page.waitForFunction(
    () =>
      document.querySelector('[data-drop-summary]')?.textContent ===
      'Added: 1 of 2 files',
  );

  assert.match(await statusText(page, 'bios'), /aes-copy\.zip/);
  assert.match(await statusText(page, 'bios'), /same BIOS role/);
  assert.equal(await statusTone(page, 'bios'), 'pending');
  assert.equal(
    await page.locator('[data-bios-details]').getAttribute('hidden'),
    '',
  );
});

test('a game dropped with a valid BIOS is noted and not counted as added', async () => {
  await dropFiles(page, '[data-file-row="bios"]', [
    { name: 'neogeo.zip', buffer: makeCartridgeBiosZip() },
    { name: 'game.neo', buffer: makeNeoCartridge() },
  ]);

  // The row still explains the stray file, and the valid zip is applied.
  await page.waitForFunction(
    (needle) =>
      document.querySelector('[data-status="bios"]')?.textContent.includes(needle),
    'looks like a game, not a BIOS',
  );
  await page.waitForFunction(
    () =>
      document.querySelector('[data-drop-summary]')?.textContent ===
      'Added: 1 of 2 files',
  );

  assert.match(await statusText(page, 'bios'), /game\.neo/);
  assert.equal(await statusTone(page, 'bios'), 'pending');
});

test('a BIOS with two game files reports one added of three', async () => {
  await dropFiles(page, '[data-file-row="bios"]', [
    { name: 'neogeo.zip', buffer: makeCartridgeBiosZip() },
    { name: 'game1.neo', buffer: makeNeoCartridge() },
    { name: 'game2.neo', buffer: makeNeoCartridge() },
  ]);

  // The router keeps only the first stray for the row note, but the summary
  // must count every skipped file, not just the one it names.
  await page.waitForFunction(
    () =>
      document.querySelector('[data-drop-summary]')?.textContent ===
      'Added: 1 of 3 files',
  );

  assert.match(await statusText(page, 'bios'), /game1\.neo/);
  assert.equal(await statusTone(page, 'bios'), 'pending');
});

test('a cartridge and a CD BIOS from one pick count only the kept one', async () => {
  // Both are usable BIOS families, but one pick can only keep one main family:
  // the router keeps the CD front/top set and discards the cartridge zip.
  await dropFiles(page, '[data-file-row="bios"]', [
    { name: 'neogeo.zip', buffer: makeCartridgeBiosZip() },
    {
      name: 'neocd.zip',
      buffer: makeZip([['front-sp1.bin', Buffer.alloc(0x20000)]]),
    },
  ]);

  await page.waitForFunction(
    () =>
      document.querySelector('[data-drop-summary]')?.textContent ===
      'Added: 1 of 2 files',
  );

  const text = await statusText(page, 'bios');
  assert.match(text, /neocd\.zip/);
  assert.doesNotMatch(text, /neogeo\.zip/);
});

test('a lone game dropped on the BIOS row stays ignored, not added', async () => {
  await dropFiles(page, '[data-file-row="bios"]', [
    { name: 'game.neo', buffer: makeNeoCartridge() },
  ]);

  await page.waitForFunction(
    () =>
      document.querySelector('[data-drop-summary]')?.textContent ===
      'Ignored: game.neo',
  );

  assert.match(await statusText(page, 'bios'), /looks like a game, not a BIOS/);
  assert.equal(await statusTone(page, 'bios'), 'pending');
});

test('a CD BIOS error clears when the system switches back to a cartridge', async () => {
  // A CD disc image selects a CD system; the cartridge BIOS zip is then
  // checked with the CD rules and fails the neocd.bin requirement.
  await chooseRom(cueFiles());
  await waitForStatus(page, 'rom', { tone: 'ok', text: '(CD disc image)' });
  await page.waitForFunction(() => {
    const value = document.querySelector('#system-select')?.value ?? '';
    return ['cdf', 'cdt', 'cdz', 'cdu'].includes(value);
  });

  await chooseBios([payload('neogeo.zip', makeCartridgeBiosZip())]);
  await waitForStatus(page, 'bios', { tone: 'error', text: BIOS_DETAILS_POINTER });
  assert.match(
    (await page.locator('[data-bios-details-body]').textContent()) ?? '',
    /BIOS member\(s\)/,
  );
  assert.equal(
    await page.locator('[data-bios-details]').getAttribute('hidden'),
    null,
  );

  await page.selectOption('#system-select', 'mvs');
  await waitForStatus(page, 'bios', { tone: 'ok' });
  assert.doesNotMatch(await statusText(page, 'bios'), /BIOS member\(s\)/);
  assert.equal(
    await page.locator('[data-bios-details]').getAttribute('hidden'),
    '',
  );
});

test('an unavailable BIOS inspector turns the BIOS row red instead of green', async () => {
  // Replace the inspection helper with a stub whose zip reader always fails.
  // This reproduces "the BIOS zip could not be inspected" without aborting the
  // module request: an aborted fetch is the app's own warning path and would
  // (correctly) spray `disc helper module unavailable` into every test run.
  const stub = [
    'export function readZipEntries() {',
    '  throw new Error("stub: unreadable zip");',
    '}',
    'export function normalizeCueSheet() {',
    '  throw new Error("stub: unavailable");',
    '}',
    'export function normalizeBiosZip() {',
    '  throw new Error("stub: unavailable");',
    '}',
    '',
  ].join('\n');
  await page.route((url) => url.pathname.endsWith('/engine/geolith.disc.js'), (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/javascript',
      body: stub,
    }),
  );
  await chooseRom([payload('synthetic.neo', makeNeoCartridge())]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await chooseBios([payload('neogeo.zip', makeCartridgeBiosZip())]);
  await waitForStatus(page, 'bios', {
    tone: 'error',
    text: BIOS_INSPECT_UNAVAILABLE_TEXT,
  });

  await startWindowed();
  assert.equal(
    await page.locator('[data-file-row="bios"]').getAttribute('data-invalid'),
    'true',
  );
  assert.equal(new URL(page.url()).hash, '');
});

test('an unknown BIOS zip is red on a cartridge system', async () => {
  await chooseRom([payload('synthetic.neo', makeNeoCartridge())]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await chooseBios([payload('unknown.zip', makeUnknownBiosZip())]);
  await waitForStatus(page, 'bios', {
    tone: 'error',
    text: 'contains no cartridge BIOS ROMs',
  });

  await startWindowed();
  assert.equal(
    await page.locator('[data-file-row="bios"]').getAttribute('data-invalid'),
    'true',
  );
  assert.equal(new URL(page.url()).hash, '');
});

test('switching Hardware shows the matching BIOS archive and members', async () => {
  const hint = page.locator('[data-bios-hint]');

  for (const system of [
    'uni',
    'mvs',
    'aes',
    'cdf',
    'cdt',
    'cdz',
    'cdu',
  ]) {
    await page.selectOption('#system-select', system);
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-bios-hint]')?.textContent === expected,
      `BIOS expected: ${hintFor(system)}.`,
    );
    assert.equal(
      await hint.textContent(),
      `BIOS expected: ${hintFor(system)}.`,
    );
  }

  // The Universe BIOS takes any version; the page says so, not only the unit
  // test.
  await page.selectOption('#system-select', 'uni');
  assert.match(await hint.textContent(), /uni-bios_\*\.rom, any version; the newest is used/);
  assert.doesNotMatch(await hint.textContent(), /not supported|4\.0/);
});
