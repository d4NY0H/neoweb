/**
 * Core options on the landing page: collapsed details block, CD group
 * visibility and per-system disabled rules, persistence across reload, and
 * plumbing into both engine paths (worker init options and ?engine=main stats).
 *
 * The synthetic cartridge/BIOS fixtures are generated in memory, like the
 * other browser tests.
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
  watchConsole,
} from './helpers.mjs';

let browser;
let context;
let page;
let consoleLog;

/**
 * The pre-existing core logs "[geolith:2] Watchdog reset" at error level on
 * synthetic-cartridge boots. Only that exact line is ignored when a test boots
 * the player; any other warning or error still fails the test.
 */
function assertCleanConsole() {
  assert.deepEqual(
    consoleLog.problems.filter(
      (entry) => entry !== 'error: [geolith:2] Watchdog reset',
    ),
    [],
    `unexpected console output in a core-options test:\n- ${consoleLog.problems.join('\n- ')}`,
  );
}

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
    if (consoleLog) assertCleanConsole();
  } finally {
    consoleLog = undefined;
    await context?.close();
    context = undefined;
  }
});

/** Zero-filled Universe BIOS zip for the `uni` system boot case. */
function makeUniBiosZip() {
  return makeZip([
    ['uni-bios_4_0.rom', Buffer.alloc(0x20000)],
    ['000-lo.lo', Buffer.alloc(0x10000)],
    ['sfix.sfix', Buffer.alloc(0x20000)],
    ['sm1.sm1', Buffer.alloc(0x20000)],
  ]);
}

async function chooseSyntheticCartridge({ uni = false } = {}) {
  await page.setInputFiles('[data-input="rom"]', [
    payload('synthetic.neo', makeNeoCartridge()),
  ]);
  await page.setInputFiles('[data-input="bios"]', [
    payload(
      'neogeo.zip',
      uni ? makeUniBiosZip() : makeCartridgeBiosZip(),
    ),
  ]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await waitForStatus(page, 'bios', { tone: 'ok' });
}

async function selectSystem(system) {
  await page.locator('#system-select').selectOption(system);
  await page.waitForFunction(
    (expected) => document.querySelector('#system-select')?.value === expected,
    system,
  );
}

const switchLocator = (key) => page.locator(`[data-core-switch="${key}"]`);

async function switchState(key) {
  return page.evaluate((key) => {
    const el = document.querySelector(`[data-core-switch="${key}"]`);
    return {
      checked: el?.getAttribute('aria-checked'),
      disabled: !!el?.disabled,
    };
  }, key);
}

test('core options block starts collapsed with accessible switches and 44 px targets', async () => {
  await page.goto(`${baseUrl}/`);
  await page.locator('[data-core-options]').waitFor();

  const details = page.locator('details[data-core-options]');
  assert.equal(await details.getAttribute('open'), null);
  assert.equal(await details.evaluate((el) => el.open), false);
  assert.equal(
    (await details.locator('summary').textContent())?.trim(),
    'Core options',
  );

  await details.locator('summary').click();
  await page.waitForFunction(() => document.querySelector('details[data-core-options]')?.open === true);

  // Default system is uni (cartridge): CD group hidden and its switch disabled.
  assert.equal(
    await page.locator('[data-core-group="cd"]').isHidden(),
    true,
  );
  assert.equal(await page.locator('[data-core-group="hacks"]').isVisible(), true);
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'false',
    disabled: true,
  });
  assert.deepEqual(await switchState('overclock'), {
    checked: 'false',
    disabled: false,
  });
  // There is only the fast CD loading switch and Hacks overclock; no speed-hack switch.
  assert.equal(await switchLocator('cdSpeedHack').count(), 0);
  assert.equal(
    await page.locator('[data-core-options] [role="switch"]').count(),
    2,
  );

  // Every switch is a real role=switch with an accessible label/description and
  // a 44 px minimum touch target (even when the CD group is hidden, its own
  // layout is irrelevant; check the visible switches and later the CD ones).
  assert.equal(await switchLocator('overclock').getAttribute('role'), 'switch');
  assert.match(
    (await switchLocator('overclock').textContent()) ?? '',
    /overclock/i,
  );
  assert.equal(
    await switchLocator('overclock').getAttribute('aria-describedby'),
    'core-options-overclock-note',
  );
  const overclockBox = await switchLocator('overclock').boundingBox();
  assert.ok(overclockBox && overclockBox.height >= 44, 'overclock switch min 44 px');
  const summaryBox = await details.locator('summary').boundingBox();
  assert.ok(summaryBox && summaryBox.height >= 44, 'summary min 44 px');
  // The landing page has no .nw-player tokens: the switch track must still
  // resolve its border through the fallback rather than dropping it.
  const trackBorder = await switchLocator('overclock')
    .locator('.nw-switch__track')
    .evaluate((el) => {
      const style = getComputedStyle(el);
      return { width: style.borderTopWidth, style: style.borderTopStyle };
    });
  assert.deepEqual(trackBorder, { width: '1px', style: 'solid' });

  await selectSystem('cdz');
  await page.waitForFunction(
    () => !document.querySelector('[data-core-group="cd"]')?.hidden,
  );
  assert.equal(await page.locator('[data-core-group="cd"]').isVisible(), true);
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'false',
    disabled: false,
  });
  const cdBox = await switchLocator('cdSkipLoading').boundingBox();
  assert.ok(cdBox && cdBox.height >= 44, 'cdSkipLoading switch min 44 px');
  assert.equal(
    (await switchLocator('cdSkipLoading').textContent())?.trim(),
    'Fast CD loading (experimental)',
  );
  const cdNote = (await page.locator('#core-options-cd-fast-note').textContent()) ?? '';
  assert.match(cdNote, /fast-forward/i);
  assert.match(cdNote, /CD loading screens/i);
  assert.match(cdNote, /progress/i);
  assert.match(cdNote, /experimental/i);
  assert.match(cdNote, /CD data reads during play/i);
  assert.doesNotMatch(cdNote, /once the game has started|streamed data|FMV/i);
  assert.equal(
    await switchLocator('cdSkipLoading').getAttribute('aria-describedby'),
    'core-options-cd-fast-note',
  );
  assert.doesNotMatch(
    (await page.locator('[data-core-options]').textContent()) ?? '',
    /speed hack/i,
  );
});

test('fast CD loading stays available on cdu and is hidden/disabled on cartridges', async () => {
  await page.goto(`${baseUrl}/`);
  await page.locator('details[data-core-options] summary').click();
  await selectSystem('cdz');

  await switchLocator('cdSkipLoading').click();
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'true',
    disabled: false,
  });

  await selectSystem('cdu');
  await page.waitForFunction(
    () => document.querySelector('#system-select')?.value === 'cdu',
  );
  assert.equal(
    await page.locator('[data-core-group="cd"]').isVisible(),
    true,
  );
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'true',
    disabled: false,
  });
  assert.equal(await switchLocator('cdSpeedHack').count(), 0);

  // Cartridge systems hide the CD group and disable its switch.
  await selectSystem('uni');
  await page.waitForFunction(
    () => document.querySelector('[data-core-group="cd"]')?.hidden === true,
  );
  assert.equal(await page.locator('[data-core-group="cd"]').isVisible(), false);
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'false',
    disabled: true,
  });
  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.coreOptions')),
    '{"version":1,"cdSkipLoading":true,"overclock":false}',
  );
});

test('core options persist in localStorage and restore after reload', async () => {
  await page.goto(`${baseUrl}/`);
  await page.locator('details[data-core-options] summary').click();
  await selectSystem('cdz');
  await switchLocator('cdSkipLoading').click();
  await switchLocator('overclock').click();

  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.coreOptions')),
    '{"version":1,"cdSkipLoading":true,"overclock":true}',
  );

  await page.reload();
  await page.locator('details[data-core-options]').waitFor();
  // Selection resets to default uni; overclock is restored immediately.
  assert.deepEqual(await switchState('overclock'), {
    checked: 'true',
    disabled: false,
  });
  await selectSystem('cdz');
  await page.waitForFunction(
    () => document.querySelector('[data-core-group="cd"]')?.hidden === false,
  );
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'true',
    disabled: false,
  });

  // cdu restores the same preference without any special disabling.
  await selectSystem('cdu');
  await page.waitForFunction(
    () => document.querySelector('#system-select')?.value === 'cdu',
  );
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'true',
    disabled: false,
  });
});

test('worker init receives effective core options and stats agree', async () => {
  await page.addInitScript(() => {
    window.__initOptions = null;
    const native = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (
        message &&
        typeof message === 'object' &&
        message.type === 'init' &&
        !window.__initOptions
      ) {
        window.__initOptions = message.options;
      }
      return native.call(this, message, transfer);
    };
  });
  await page.goto(`${baseUrl}/`);
  await page.locator('details[data-core-options] summary').click();
  await switchLocator('overclock').click();
  await chooseSyntheticCartridge({ uni: true });
  // Auto-detect may choose uni from the BIOS members; pin it explicitly so the
  // test always boots the design's uni case.
  await selectSystem('uni');
  await waitForStatus(page, 'bios', { tone: 'ok' });
  await page.locator('[data-action="start-windowed"]').click();
  await waitForPlayerRunning(page);

  const options = await page.evaluate(() => window.__initOptions);
  assert.equal(options.system, 'uni');
  assert.equal(options.region, 'us');
  assert.equal(options.overclock, true);
  assert.equal(options.cdSkipLoading, false);
  assert.equal('cdSpeedHack' in options, false);

  // Worker stats merge the SDK's effective options and CD fast-forward state.
  const stats = await page.evaluate(() => window.__neoweb.getStats());
  assert.ok(stats, 'worker stats must be reachable');
  assert.deepEqual(stats.coreOptions, {
    cdSkipLoading: false,
    overclock: true,
  });
  assert.deepEqual(stats.cdSkip, {
    active: false,
    frames: 0,
    aborted: false,
  });
});

test('main-thread path receives overclock and reports it in stats', async () => {
  await page.goto(`${baseUrl}/?engine=main`);
  await page.locator('details[data-core-options] summary').click();
  await switchLocator('overclock').click();
  await chooseSyntheticCartridge();
  await page.locator('[data-action="start-windowed"]').click();
  await waitForPlayerRunning(page);

  const mode = await page.evaluate(() => window.__neoweb.getMode());
  assert.equal(mode, 'main');
  const stats = await page.evaluate(() => window.__neoweb.getStats());
  assert.ok(stats, 'main-thread stats must be reachable');
  assert.deepEqual(stats.coreOptions, {
    cdSkipLoading: false,
    overclock: true,
  });
  assert.deepEqual(stats.cdSkip, {
    active: false,
    frames: 0,
    aborted: false,
  });
});

test('player has no CD skip badge and keeps the hint toast', async () => {
  await page.goto(`${baseUrl}/`);
  await page.locator('[data-action="start-windowed"]').waitFor();
  await chooseSyntheticCartridge(page);
  await page.locator('[data-action="start-windowed"]').click();
  await waitForPlayerRunning(page);

  assert.equal(await page.locator('[data-skip-badge]').count(), 0);
  assert.equal(await page.locator('.nw-skip-badge').count(), 0);

  const toast = page.locator('[data-toast]');
  await toast.waitFor({ state: 'visible' });
  assert.match((await toast.textContent()) ?? '', /Esc or M opens the menu/);
  const style = await toast.evaluate((el) => {
    const computed = getComputedStyle(el);
    return {
      position: computed.position,
      top: computed.top,
      fontSize: computed.fontSize,
      zIndex: computed.zIndex,
    };
  });
  assert.deepEqual(style, {
    position: 'absolute',
    top: '12px',
    fontSize: '14px',
    zIndex: '130',
  });
});
