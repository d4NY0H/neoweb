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

  // Default system is uni (cartridge): CD group hidden and its switches disabled.
  assert.equal(
    await page.locator('[data-core-group="cd"]').isHidden(),
    true,
  );
  assert.equal(await page.locator('[data-core-group="hacks"]').isVisible(), true);
  for (const key of ['cdSkipLoading', 'cdSpeedHack']) {
    assert.deepEqual(await switchState(key), { checked: 'false', disabled: true });
  }
  assert.deepEqual(await switchState('overclock'), {
    checked: 'false',
    disabled: false,
  });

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
  for (const key of ['cdSkipLoading', 'cdSpeedHack']) {
    assert.deepEqual(await switchState(key), {
      checked: 'false',
      disabled: false,
    });
    const box = await switchLocator(key).boundingBox();
    assert.ok(box && box.height >= 44, `${key} switch min 44 px`);
  }
  assert.match(
    (await switchLocator('cdSkipLoading').textContent()) ?? '',
    /experimental/i,
  );
  assert.match(
    (await page.locator('#core-options-cd-skip-note').textContent()) ?? '',
    /streamed data/i,
  );
  assert.equal(
    await switchLocator('cdSkipLoading').getAttribute('aria-describedby'),
    'core-options-cd-skip-note',
  );
});

test('cdu disables only the speed hack, shows its note and keeps the stored preference', async () => {
  await page.goto(`${baseUrl}/`);
  await page.locator('details[data-core-options] summary').click();
  await selectSystem('cdz');

  await switchLocator('cdSkipLoading').click();
  await switchLocator('cdSpeedHack').click();
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'true',
    disabled: false,
  });
  assert.deepEqual(await switchState('cdSpeedHack'), {
    checked: 'true',
    disabled: false,
  });

  await selectSystem('cdu');
  await page.waitForFunction(
    () => document.querySelector('[data-core-switch="cdSpeedHack"]')?.disabled === true,
  );
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'true',
    disabled: false,
  });
  // Effective off shown while disabled.
  assert.deepEqual(await switchState('cdSpeedHack'), {
    checked: 'false',
    disabled: true,
  });
  assert.equal(
    await page.locator('[data-core-group="cd"]').isVisible(),
    true,
  );
  assert.equal(
    await page.locator('[data-core-cdu-note]').isVisible(),
    true,
  );
  assert.match(
    (await page.locator('[data-core-cdu-note]').textContent()) ?? '',
    /cdu/,
  );
  assert.equal(
    await switchLocator('cdSpeedHack').getAttribute('aria-describedby'),
    'core-options-cd-speed-note',
  );
  // Clicking the disabled switch must not change the stored preference/UI.
  await switchLocator('cdSpeedHack').evaluate((el) => el.click());
  assert.deepEqual(await switchState('cdSpeedHack'), {
    checked: 'false',
    disabled: true,
  });

  // Returning to a CD system restores the stored speed-hack preference.
  await selectSystem('cdz');
  await page.waitForFunction(
    () => document.querySelector('[data-core-switch="cdSpeedHack"]')?.disabled === false,
  );
  assert.deepEqual(await switchState('cdSpeedHack'), {
    checked: 'true',
    disabled: false,
  });

  // Cartridge systems hide the CD group and disable both CD switches.
  await selectSystem('uni');
  await page.waitForFunction(
    () => document.querySelector('[data-core-group="cd"]')?.hidden === true,
  );
  assert.equal(await page.locator('[data-core-group="cd"]').isVisible(), false);
  for (const key of ['cdSkipLoading', 'cdSpeedHack']) {
    assert.deepEqual(await switchState(key), {
      checked: 'false',
      disabled: true,
    });
  }
  assert.equal(
    (await page.evaluate(() => localStorage.getItem('neoweb.coreOptions'))) ??
      '',
    '{"version":1,"cdSkipLoading":true,"cdSpeedHack":true,"overclock":false}',
  );
});

test('core options persist in localStorage and restore after reload', async () => {
  await page.goto(`${baseUrl}/`);
  await page.locator('details[data-core-options] summary').click();
  await selectSystem('cdz');
  await switchLocator('cdSkipLoading').click();
  await switchLocator('cdSpeedHack').click();
  await switchLocator('overclock').click();

  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.coreOptions')),
    '{"version":1,"cdSkipLoading":true,"cdSpeedHack":true,"overclock":true}',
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
  assert.deepEqual(await switchState('cdSpeedHack'), {
    checked: 'true',
    disabled: false,
  });

  // cdu keeps the restored preference but renders the effective off/disabled.
  await selectSystem('cdu');
  await page.waitForFunction(
    () => document.querySelector('[data-core-switch="cdSpeedHack"]')?.disabled === true,
  );
  assert.deepEqual(await switchState('cdSpeedHack'), {
    checked: 'false',
    disabled: true,
  });
  await selectSystem('cdz');
  await page.waitForFunction(
    () => document.querySelector('[data-core-switch="cdSpeedHack"]')?.disabled === false,
  );
  assert.deepEqual(await switchState('cdSpeedHack'), {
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
  assert.equal(options.cdSpeedHack, false);

  // Worker stats merge the SDK's effective options and skip state.
  const stats = await page.evaluate(() => window.__neoweb.getStats());
  assert.ok(stats, 'worker stats must be reachable');
  assert.deepEqual(stats.coreOptions, {
    cdSkipLoading: false,
    cdSpeedHack: false,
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
    cdSpeedHack: false,
    overclock: true,
  });
  assert.deepEqual(stats.cdSkip, {
    active: false,
    frames: 0,
    aborted: false,
  });
});
