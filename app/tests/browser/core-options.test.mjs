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
  // There is only the CD skip switch and Hacks overclock; no speed-hack switch.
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
  assert.doesNotMatch(
    (await page.locator('[data-core-options]').textContent()) ?? '',
    /speed hack/i,
  );
});

test('skip loading stays available on cdu and is hidden/disabled on cartridges', async () => {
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

  // Worker stats merge the SDK's effective options and skip state.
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

/** Capture the running engine Worker so a test can inject a worker message. */
async function captureEngineWorker() {
  await page.addInitScript(() => {
    window.__engineWorker = null;
    const add = Worker.prototype.addEventListener;
    Worker.prototype.addEventListener = function (type, listener, options) {
      if (type === 'message') window.__engineWorker = this;
      return add.call(this, type, listener, options);
    };
  });
}

/** Deliver an engine event through the real worker→main message path. */
async function emitWorkerEngineEvent(event) {
  await page.evaluate((event) => {
    const worker = window.__engineWorker;
    if (!worker) throw new Error('engine worker was not captured');
    worker.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'engine-event', event },
      }),
    );
  }, event);
}

const skipBadge = () => page.locator('[data-skip-badge]');

test('CD skip badge follows cd-skip events, menus, exit and back', async () => {
  await captureEngineWorker();
  await page.goto(`${baseUrl}/`);
  await page.locator('[data-action="start-windowed"]').waitFor();
  await chooseSyntheticCartridge(page);
  await page.locator('[data-action="start-windowed"]').click();
  await waitForPlayerRunning(page);

  const badge = skipBadge();
  assert.equal(await badge.isHidden(), true);
  assert.equal(await badge.getAttribute('role'), 'status');
  assert.equal(await badge.getAttribute('aria-live'), 'polite');
  assert.equal(await badge.evaluate((el) => el.tagName), 'DIV');
  assert.equal(await badge.evaluate((el) => el.tabIndex), -1);
  assert.equal((await badge.textContent())?.trim(), 'Skipping CD loading…');

  // Active transition shows the non-interactive snackbar without stealing
  // focus or going through showToast.
  await emitWorkerEngineEvent({ type: 'cd-skip', active: true, frames: 0 });
  await badge.waitFor({ state: 'visible' });
  // Let the transient "Esc or M opens the menu." hint expire so the skip
  // snackbar is observed alone in its top slot.
  await page.waitForFunction(
    () => document.querySelector('[data-toast]')?.hidden === true,
    null,
    { timeout: 8000 },
  );
  const style = await badge.evaluate((el) => {
    const computed = getComputedStyle(el);
    const player = document.querySelector('[data-player]').getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    return {
      pointerEvents: computed.pointerEvents,
      position: computed.position,
      top: computed.top,
      left: computed.left,
      transform: computed.transform,
      maxWidth: computed.maxWidth,
      padding: computed.padding,
      border: `${computed.borderTopWidth} ${computed.borderTopStyle} ${computed.borderTopColor}`,
      borderRadius: computed.borderRadius,
      backgroundColor: computed.backgroundColor,
      color: computed.color,
      fontSize: computed.fontSize,
      fontWeight: computed.fontWeight,
      textAlign: computed.textAlign,
      zIndex: computed.zIndex,
      centerDelta: Math.abs(
        (rect.left + rect.right) / 2 - (player.left + player.right) / 2,
      ),
      topDelta: rect.top - player.top,
    };
  });
  assert.equal(style.pointerEvents, 'none');
  assert.equal(style.position, 'absolute');
  // Alone in its slot the snackbar sits at 12 px, centered, and never matches
  // its own `:has(...)` offset rule.
  assert.equal(style.top, '12px');
  assert.notEqual(style.transform, 'none');
  assert.ok(style.centerDelta <= 1, `centered, delta ${style.centerDelta}`);
  assert.ok(Math.abs(style.topDelta - 12) <= 1, `top at 12px, got ${style.topDelta}`);
  assert.equal(style.maxWidth.includes('480px'), true);
  assert.equal(style.padding, '8px 14px');
  assert.equal(style.borderRadius, '8px');
  assert.equal(style.fontSize, '14px');
  assert.equal(style.fontWeight, '400');
  assert.equal(style.textAlign, 'center');
  assert.equal(style.zIndex, '130');
  assert.equal(
    await page.evaluate(() =>
      Boolean(document.activeElement?.closest('[data-skip-badge]')),
    ),
    false,
  );

  // With the persistent sound badge visible the snackbar moves below it
  // instead of overlapping or recursively offsetting itself.
  const soundOffset = await page.evaluate(() => {
    const badgeEl = document.querySelector('[data-skip-badge]');
    const soundEl = document.querySelector('[data-sound-badge]');
    const wasHidden = soundEl.hidden;
    soundEl.hidden = false;
    const badgeRect = badgeEl.getBoundingClientRect();
    const soundRect = soundEl.getBoundingClientRect();
    const result = {
      top: getComputedStyle(badgeEl).top,
      clearOfSound: badgeRect.top >= soundRect.bottom,
    };
    soundEl.hidden = wasHidden;
    return result;
  });
  assert.equal(soundOffset.top, '64px');
  assert.equal(soundOffset.clearOfSound, true);
  assert.doesNotMatch(
    (await page.locator('[data-toast]').textContent()) ?? '',
    /Skipping CD loading/,
  );

  // No overflow or tap-blocking at the mobile and short-landscape viewports.
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 320, height: 568 },
    { width: 568, height: 320 },
  ]) {
    await page.setViewportSize(viewport);
    const box = await badge.boundingBox();
    assert.ok(box, `badge has a box at ${viewport.width}x${viewport.height}`);
    assert.ok(box.x >= 0, `badge left edge at ${viewport.width}`);
    assert.ok(
      box.x + box.width <= viewport.width + 0.5,
      `badge right edge at ${viewport.width}`,
    );
    assert.ok(box.y >= 0, `badge top at ${viewport.height}`);
    assert.ok(
      box.y + box.height <= viewport.height + 0.5,
      `badge bottom at ${viewport.height}`,
    );
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
      true,
      `no horizontal overflow at ${viewport.width}x${viewport.height}`,
    );
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // The menu hides the badge while the skip state is preserved; closing the
  // menu shows it again until the SDK reports the end transition.
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => document.querySelector('[data-skip-badge]')?.hidden === true,
  );
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'hidden' });
  await badge.waitFor({ state: 'visible' });

  await emitWorkerEngineEvent({
    type: 'cd-skip',
    active: false,
    frames: 120,
    aborted: false,
  });
  await page.waitForFunction(
    () => document.querySelector('[data-skip-badge]')?.hidden === true,
  );

  // exit resets the state, and a fresh active transition works again.
  await emitWorkerEngineEvent({ type: 'cd-skip', active: true });
  await badge.waitFor({ state: 'visible' });
  await emitWorkerEngineEvent({ type: 'exit' });
  await page.waitForFunction(
    () => document.querySelector('[data-skip-badge]')?.hidden === true,
  );

  await emitWorkerEngineEvent({ type: 'cd-skip', active: true });
  await badge.waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => document.querySelector('[data-skip-badge]')?.hidden === true,
  );
  await page.locator('[data-menu-action="close"]').click();
  await page.locator('[data-action="start-windowed"]').waitFor();
  assert.equal(await skipBadge().count(), 0);
});

test('CD skip badge stays hidden while load state keeps the game paused', async () => {
  await captureEngineWorker();
  await page.goto(`${baseUrl}/`);
  await page.locator('[data-action="start-windowed"]').waitFor();
  await chooseSyntheticCartridge(page);
  await page.locator('[data-action="start-windowed"]').click();
  await waitForPlayerRunning(page);

  // Save once so Load is enabled; Save closes the menu and resumes.
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-menu-action="state-save"]')?.disabled ===
      false,
  );
  await page.locator('[data-menu-action="state-save"]').click();
  await page.locator('[data-menu]').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => {
    const toast = document.querySelector('[data-toast]');
    return Boolean(
      toast && !toast.hidden && toast.textContent?.includes('State saved'),
    );
  });

  const badge = skipBadge();
  await emitWorkerEngineEvent({ type: 'cd-skip', active: true });
  await badge.waitFor({ state: 'visible' });

  // The skip snackbar reuses the hint/toast styling: all visual properties
  // match the visible "State saved" toast; only top is offset below it.
  const parity = await page.evaluate(() => {
    const player = document.querySelector('[data-player]').getBoundingClientRect();
    const read = (selector) => {
      const el = document.querySelector(selector);
      const computed = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const match = computed.transform.match(/^matrix\(([^)]+)\)$/);
      const tx = match ? Number(match[1].split(',')[4]) : NaN;
      const props = {};
      for (const prop of [
        'position',
        'top',
        'left',
        'maxWidth',
        'paddingTop',
        'paddingRight',
        'paddingBottom',
        'paddingLeft',
        'borderTopWidth',
        'borderTopStyle',
        'borderTopColor',
        'borderRadius',
        'backgroundColor',
        'color',
        'fontSize',
        'fontWeight',
        'lineHeight',
        'textAlign',
        'zIndex',
      ]) {
        props[prop] = computed[prop];
      }
      return {
        props,
        top: rect.top,
        bottom: rect.bottom,
        centeredDelta: Math.abs(
          (rect.left + rect.right) / 2 - (player.left + player.right) / 2,
        ),
        centeredByTransform: Math.abs(tx + rect.width / 2) <= 1,
      };
    };
    const badgeEl = read('[data-skip-badge]');
    const toastEl = read('[data-toast]');
    return {
      badge: badgeEl,
      toast: toastEl,
      clearOfToast: badgeEl.top >= toastEl.bottom,
    };
  });
  for (const prop of [
    'position',
    'left',
    'maxWidth',
    'paddingTop',
    'paddingRight',
    'paddingBottom',
    'paddingLeft',
    'borderTopWidth',
    'borderTopStyle',
    'borderTopColor',
    'borderRadius',
    'backgroundColor',
    'color',
    'fontSize',
    'fontWeight',
    'lineHeight',
    'textAlign',
    'zIndex',
  ]) {
    assert.equal(
      parity.badge.props[prop],
      parity.toast.props[prop],
      `skip badge ${prop} must match the hint toast`,
    );
  }
  assert.equal(parity.toast.props.top, '12px');
  assert.equal(parity.badge.props.top, '84px');
  assert.equal(parity.clearOfToast, true);
  for (const [name, item] of [
    ['skip badge', parity.badge],
    ['hint toast', parity.toast],
  ]) {
    assert.ok(item.centeredDelta <= 1, `${name} is horizontally centered`);
    assert.equal(item.centeredByTransform, true, `${name} uses translateX(-50%)`);
  }

  // Hold the worker's state-load reply so the paused, menu-closed gap stays
  // observable before the engine could reset the skip state.
  await page.evaluate(() => {
    window.__heldStateLoad = [];
    const native = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (
        message &&
        typeof message === 'object' &&
        message.type === 'state-load'
      ) {
        window.__heldStateLoad.push(() =>
          native.call(this, message, transfer),
        );
        return;
      }
      return native.call(this, message, transfer);
    };
  });

  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-menu-action="state-load"]')?.disabled ===
      false,
  );
  await page.locator('[data-menu-action="state-load"]').click();
  await page.locator('[data-menu]').waitFor({ state: 'hidden' });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-player] [data-status]')?.textContent ===
      'PAUSED',
  );
  assert.equal(
    await badge.isHidden(),
    true,
    'paused load-state gap must hide the skip badge',
  );
  await page.waitForFunction(
    () => window.__heldStateLoad?.length === 1,
  );
  assert.equal(await page.evaluate(() => window.__heldStateLoad.length), 1);

  // Deliver the held request: state loads and the finally block resumes; the
  // fake cartridge emitted no cd-skip end, so the badge returns while active.
  await page.evaluate(() => {
    for (const deliver of window.__heldStateLoad.splice(0)) deliver();
  });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-player] [data-status]')?.textContent ===
      'RUNNING',
  );
  await badge.waitFor({ state: 'visible' });
});

test('main-thread path shows the CD skip badge from the SDK onEvent callback', async () => {
  await page.route('**/engine/geolith.sdk.js', async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const patched = body
      .replace(
        'export async function load(config) {',
        'async function __neowebRealLoad(config) {',
      )
      .replace(
        'export default { manifest, load };',
        'export async function load(config) {\n' +
          '  window.__mainOnEvent = config.onEvent;\n' +
          '  return __neowebRealLoad(config);\n' +
          '}\n' +
          'export default { manifest, load };',
      );
    assert.notEqual(patched, body, 'SDK load wrapper was not injected');
    await route.fulfill({
      status: response.status(),
      contentType: 'text/javascript',
      body: patched,
    });
  });
  await page.goto(`${baseUrl}/?engine=main`);
  await page.locator('[data-action="start-windowed"]').waitFor();
  await chooseSyntheticCartridge(page);
  await page.locator('[data-action="start-windowed"]').click();
  await waitForPlayerRunning(page);

  assert.equal(
    await page.evaluate(() => typeof window.__mainOnEvent),
    'function',
  );
  const badge = skipBadge();
  assert.equal(await badge.isHidden(), true);
  await page.evaluate(() =>
    window.__mainOnEvent({ type: 'cd-skip', active: true, frames: 0 }),
  );
  await badge.waitFor({ state: 'visible' });
  await page.evaluate(() =>
    window.__mainOnEvent({
      type: 'cd-skip',
      active: false,
      frames: 12,
      aborted: false,
    }),
  );
  await page.waitForFunction(
    () => document.querySelector('[data-skip-badge]')?.hidden === true,
  );
});
