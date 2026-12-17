/**
 * Core options on the landing page: collapsed details block, always-visible
 * and always-adjustable switches on every system, card spacing and heading
 * typography, persistence across reload, and plumbing into both engine paths
 * (worker init options and ?engine=main stats).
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

  // Default system is uni (cartridge): both groups and switches stay visible
  // and enabled, showing the stored raw preference.
  assert.equal(await page.locator('[data-core-group="cd"]').isVisible(), true);
  assert.equal(await page.locator('[data-core-group="hacks"]').isVisible(), true);
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'false',
    disabled: false,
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
  // a 44 px minimum touch target.
  for (const key of ['cdSkipLoading', 'overclock']) {
    assert.equal(await switchLocator(key).getAttribute('role'), 'switch');
    const box = await switchLocator(key).boundingBox();
    assert.ok(box && box.height >= 44, `${key} switch min 44 px`);
  }
  assert.match(
    (await switchLocator('overclock').textContent()) ?? '',
    /overclock/i,
  );
  assert.equal(
    await switchLocator('overclock').getAttribute('aria-describedby'),
    'core-options-overclock-note',
  );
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

  await selectSystem('cdz');
  await page.waitForFunction(
    () => document.querySelector('#system-select')?.value === 'cdz',
  );
  assert.equal(await page.locator('[data-core-group="cd"]').isVisible(), true);
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'false',
    disabled: false,
  });
});

test('fast CD loading is always visible and adjustable across cartridge and CD systems', async () => {
  await page.goto(`${baseUrl}/`);
  await page.locator('details[data-core-options] summary').click();

  // Default uni is a cartridge system: the CD switch still toggles and saves.
  assert.equal(await page.locator('[data-core-group="cd"]').isVisible(), true);
  await switchLocator('cdSkipLoading').click();
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'true',
    disabled: false,
  });
  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.coreOptions')),
    '{"version":1,"cdSkipLoading":true,"overclock":false,"region":"us"}',
  );

  // Switching to a CD system keeps the stored preference and adjustment.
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

  // Switching back to a cartridge system keeps it visible, enabled, and true.
  await selectSystem('uni');
  await page.waitForFunction(
    () => document.querySelector('#system-select')?.value === 'uni',
  );
  assert.equal(await page.locator('[data-core-group="cd"]').isVisible(), true);
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'true',
    disabled: false,
  });
  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.coreOptions')),
    '{"version":1,"cdSkipLoading":true,"overclock":false,"region":"us"}',
  );

  // A click on the cartridge system still toggles and persists.
  await switchLocator('cdSkipLoading').click();
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'false',
    disabled: false,
  });
  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.coreOptions')),
    '{"version":1,"cdSkipLoading":false,"overclock":false,"region":"us"}',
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
    '{"version":1,"cdSkipLoading":true,"overclock":true,"region":"us"}',
  );

  await page.reload();
  await page.locator('details[data-core-options]').waitFor();
  await page.locator('details[data-core-options] summary').click();
  await page.waitForFunction(
    () => document.querySelector('details[data-core-options]')?.open === true,
  );
  // Selection resets to default uni; both raw preferences are restored
  // immediately and both switches are adjustable.
  assert.equal(await page.locator('[data-core-group="cd"]').isVisible(), true);
  assert.deepEqual(await switchState('overclock'), {
    checked: 'true',
    disabled: false,
  });
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'true',
    disabled: false,
  });
  await selectSystem('cdz');
  await page.waitForFunction(
    () => document.querySelector('#system-select')?.value === 'cdz',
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

test('Core options card spacing matches the System/Library gap at desktop and mobile', async () => {
  await page.goto(`${baseUrl}/`);
  await page.locator('[data-core-options]').waitFor();

  const measure = () =>
    page.evaluate(() => {
      const panel = (headingId) => {
        const heading = document.getElementById(headingId);
        const rect = heading?.closest('.panel')?.getBoundingClientRect();
        if (!rect) throw new Error(`missing panel ${headingId}`);
        return rect;
      };
      const library = panel('library-heading');
      const system = panel('system-heading');
      const core = document
        .querySelector('[data-core-options]')
        ?.getBoundingClientRect();
      if (!core) throw new Error('missing core options card');
      const grid = document.querySelector('.landing-grid');
      if (!grid) throw new Error('missing landing grid');
      const style = getComputedStyle(grid);
      const stacked = system.top >= library.bottom - 1;
      const systemLibraryGap = stacked
        ? system.top - library.bottom
        : system.left - library.right;
      const systemCoreGap = core.top - system.bottom;
      const rowGap = parseFloat(style.rowGap);
      const columnGap = parseFloat(style.columnGap);
      return { stacked, systemLibraryGap, systemCoreGap, rowGap, columnGap };
    });

  const desktop = await measure();
  assert.equal(desktop.stacked, false, 'desktop layout is two columns');
  assert.ok(desktop.systemLibraryGap > 0, 'desktop System/Library gap');
  assert.ok(
    Math.abs(desktop.systemCoreGap - desktop.systemLibraryGap) <= 0.5,
    `desktop gap mismatch: card ${desktop.systemCoreGap}, System/Library ${desktop.systemLibraryGap}`,
  );
  assert.ok(
    Math.abs(desktop.systemCoreGap - desktop.rowGap) <= 0.5,
    `desktop gap ${desktop.systemCoreGap} vs row gap ${desktop.rowGap}`,
  );
  assert.ok(
    Math.abs(desktop.systemLibraryGap - desktop.columnGap) <= 0.5,
    `desktop gap ${desktop.systemLibraryGap} vs column gap ${desktop.columnGap}`,
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => window.innerWidth === 390);
  const mobile = await measure();
  assert.equal(mobile.stacked, true, 'mobile layout is stacked');
  assert.ok(mobile.systemLibraryGap > 0, 'mobile System/Library gap');
  assert.ok(
    Math.abs(mobile.systemCoreGap - mobile.systemLibraryGap) <= 0.5,
    `mobile gap mismatch: card ${mobile.systemCoreGap}, System/Library ${mobile.systemLibraryGap}`,
  );
  assert.ok(
    Math.abs(mobile.systemCoreGap - mobile.rowGap) <= 0.5,
    `mobile gap ${mobile.systemCoreGap} vs row gap ${mobile.rowGap}`,
  );
});

test('Core options group headings match the Hardware label typography', async () => {
  await page.goto(`${baseUrl}/`);
  await page.locator('details[data-core-options] summary').click();
  await page.waitForFunction(
    () => document.querySelector('details[data-core-options]')?.open === true,
  );

  const typography = await page.evaluate(() => {
    const read = (element) => {
      const style = getComputedStyle(element);
      return {
        fontFamily: style.fontFamily,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        letterSpacing: style.letterSpacing,
        lineHeight: style.lineHeight,
        textTransform: style.textTransform,
        color: style.color,
      };
    };
    const hardware = document.querySelector(
      'label.field-label[for="system-select"]',
    );
    if (!hardware) throw new Error('missing Hardware label');
    const headings = [...document.querySelectorAll('.core-options-heading')];
    return {
      hardware: read(hardware),
      headings: headings.map((heading) => ({
        text: heading.textContent?.trim(),
        style: read(heading),
      })),
    };
  });

  assert.deepEqual(
    typography.headings.map((heading) => heading.text),
    ['CD', 'Hacks', 'Region'],
  );
  for (const heading of typography.headings) {
    assert.deepEqual(
      heading.style,
      typography.hardware,
      `${heading.text} heading must match the Hardware label`,
    );
  }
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
  // Toggle the CD preference on the default cartridge system: the raw
  // preference is stored and displayed, but the engine mapping ignores it.
  await switchLocator('cdSkipLoading').click();
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'true',
    disabled: false,
  });
  assert.equal(
    await page.evaluate(() => localStorage.getItem('neoweb.coreOptions')),
    '{"version":1,"cdSkipLoading":true,"overclock":true,"region":"us"}',
  );
  await chooseSyntheticCartridge({ uni: true });
  // Auto-detect may choose uni from the BIOS members; pin it explicitly so the
  // test always boots the design's uni case.
  await selectSystem('uni');
  await waitForStatus(page, 'bios', { tone: 'ok' });
  assert.deepEqual(await switchState('cdSkipLoading'), {
    checked: 'true',
    disabled: false,
  });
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
    lastFrames: 0,
    aborted: false,
  });
});

test('main-thread path receives overclock and reports it in stats', async () => {
  await page.goto(`${baseUrl}/?engine=main`);
  await page.locator('details[data-core-options] summary').click();
  await switchLocator('overclock').click();
  await switchLocator('cdSkipLoading').click();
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
    lastFrames: 0,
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
