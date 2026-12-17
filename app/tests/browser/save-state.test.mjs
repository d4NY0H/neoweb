/**
 * Quick-save slot through the real UI, worker and WASM core.
 *
 * Boots the generated synthetic cartridge + BIOS (no game fixture in the repo),
 * then drives the Session menu like a user: Save writes one IndexedDB record and
 * toasts, Load replays it, a record written by another core version is refused
 * and kept, and a blocked IndexedDB degrades to a clear toast without crashing.
 * Both state actions close the menu on the tap, like Reset. Save resumes the
 * game at once and finishes in the background; Load stays paused until the
 * record has been applied, so no frame runs the live state first.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { APP_VERSION, GEOLITH_VERSION } from '../../src/version.ts';
import {
  baseUrl,
  launchChromium,
  makeCartridgeBiosZip,
  makeNeoCartridge,
  newPage,
  payload,
  waitForPlayerRunning,
  waitForStatus,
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

async function chooseSyntheticCartridge() {
  await page.setInputFiles('[data-input="rom"]', [
    payload('synthetic.neo', makeNeoCartridge()),
  ]);
  await page.setInputFiles('[data-input="bios"]', [
    payload('neogeo.zip', makeCartridgeBiosZip()),
  ]);
  await waitForStatus(page, 'rom', { tone: 'ok' });
  await waitForStatus(page, 'bios', { tone: 'ok' });
}

async function bootToPlayer() {
  await page.locator('[data-action="start-windowed"]').click();
  await waitForPlayerRunning(page);
}

async function openMenu() {
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
  // Availability is queried when the menu opens; wait until Save is usable.
  await page.waitForFunction(
    () =>
      document.querySelector('[data-menu-action="state-save"]')?.disabled ===
      false,
  );
}

async function closeMenu() {
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'hidden' });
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

/** Wait for the toast to clear, so the next action's toast is unambiguous. */
async function waitForToastHidden() {
  await page.waitForFunction(
    () => document.querySelector('[data-toast]')?.hidden === true,
    undefined,
    { timeout: 20000 },
  );
}

/** Player status text (LOADING, RUNNING, PAUSED, …). */
function status() {
  return page.locator('[data-player] [data-status]').textContent();
}

/** Where focus landed after a close: inside the player, never on <body>. */
function readFocus() {
  return page.evaluate(() => ({
    onBody: document.activeElement === document.body,
    inMenu: Boolean(document.activeElement?.closest('[data-menu]')),
    inPlayer: Boolean(document.activeElement?.closest('[data-player]')),
  }));
}

/** Activate a Session action; the menu must close in the same task. */
async function activateAndClose(action) {
  await page.locator(`[data-menu-action="${action}"]`).click();
  await page.locator('[data-menu]').waitFor({ state: 'hidden' });
}

/** The reopened menu has refreshed availability and enables Load. */
async function waitForLoadEnabled() {
  await page.waitForFunction(
    () =>
      document.querySelector('[data-menu-action="state-load"]')?.disabled ===
      false,
  );
}

/** All metadata records (no state bytes are read here). */
function readMetas() {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('neoweb-states');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const metas = await new Promise((resolve, reject) => {
        const request = db
          .transaction('meta', 'readonly')
          .objectStore('meta')
          .getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return metas.map((meta) => ({
        fingerprint: meta.fingerprint,
        label: meta.label,
        system: meta.system,
        coreVersion: meta.coreVersion,
        appVersion: meta.appVersion,
        savedAt: meta.savedAt,
      }));
    } finally {
      db.close();
    }
  });
}

/** All quick-save records, without the state bytes. */
function readRecords() {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('neoweb-states');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const records = await new Promise((resolve, reject) => {
        const request = db
          .transaction('states', 'readonly')
          .objectStore('states')
          .getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return records.map((record) => ({
        fingerprint: record.fingerprint,
        label: record.label,
        system: record.system,
        coreVersion: record.coreVersion,
        appVersion: record.appVersion,
        savedAt: record.savedAt,
        bytes: record.bytes.byteLength,
      }));
    } finally {
      db.close();
    }
  });
}

/** Rewrite the stored core version, as a save from an older core would have. */
async function rewriteCoreVersion(fingerprint, coreVersion) {
  await page.evaluate(
    async ({ fingerprint, coreVersion }) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('neoweb-states');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        await new Promise((resolve, reject) => {
          const transaction = db.transaction(
            ['states', 'meta'],
            'readwrite',
          );
          for (const name of ['states', 'meta']) {
            const store = transaction.objectStore(name);
            const get = store.get(fingerprint);
            get.onsuccess = () => {
              const record = get.result;
              record.coreVersion = coreVersion;
              store.put(record);
            };
            get.onerror = () => reject(get.error);
          }
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error);
        });
      } finally {
        db.close();
      }
    },
    { fingerprint, coreVersion },
  );
}

const loadButton = () => page.locator('[data-menu-action="state-load"]');
const hint = () => page.locator('[data-state-hint]');

/** Write records for other games directly, as previous sessions would have. */
async function seedRecords(records) {
  await page.evaluate(async (records) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('neoweb-states');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const transaction = db.transaction(['states', 'meta'], 'readwrite');
        const states = transaction.objectStore('states');
        const metas = transaction.objectStore('meta');
        for (const record of records) {
          const { bytes, ...meta } = record;
          metas.put(meta);
          states.put({ ...record, bytes: new Uint8Array(bytes) });
        }
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      });
    } finally {
      db.close();
    }
  }, records);
}

test('Save writes one record and Load replays it without an error', async () => {
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();

  // No save yet: Load is disabled and the menu explains why.
  assert.equal(await loadButton().isDisabled(), true);
  assert.equal(await hint().isVisible(), true);
  assert.match(await hint().textContent(), /No save state for this game yet/);

  const before = Date.now();
  await activateAndClose('state-save');

  // Save closes the menu and resumes the game at once, like Reset. Focus must
  // come back to the player, not drop to <body>.
  assert.equal(await status(), 'RUNNING');
  assert.deepEqual(await readFocus(), {
    onBody: false,
    inMenu: false,
    inPlayer: true,
  });

  await waitForToast('State saved');

  const records = await readRecords();
  assert.equal(records.length, 1, 'exactly one record per game');
  const [record] = records;
  assert.equal(record.label, 'synthetic');
  // The landing fixture boots the MVS BIOS set, so the save records mvs.
  assert.equal(record.system, 'mvs');
  assert.equal(record.coreVersion, GEOLITH_VERSION);
  assert.equal(record.appVersion, APP_VERSION);
  assert.ok(record.savedAt >= before, 'savedAt is the save time');
  // A cartridge state is hundreds of KB (the synthetic zero-size cart writes
  // ~223 KB); anything tiny means the bytes were lost in the RPC.
  assert.ok(record.bytes > 100_000, `state is ${record.bytes} bytes`);
  assert.ok(record.fingerprint.length > 0);
  const [meta] = await readMetas();
  assert.deepEqual(meta, {
    fingerprint: record.fingerprint,
    label: 'synthetic',
    system: 'mvs',
    coreVersion: GEOLITH_VERSION,
    appVersion: APP_VERSION,
    savedAt: record.savedAt,
  });

  // The reopened menu sees the new record: Load is enabled and the hint gone.
  await openMenu();
  await waitForLoadEnabled();
  assert.equal(await hint().isVisible(), false);

  // Saving again replaces the same record instead of adding one. Wait for the
  // first toast to clear first, so the second one proves the new request ran.
  await waitForToastHidden();
  await activateAndClose('state-save');
  await waitForToast('State saved');
  assert.equal((await readRecords()).length, 1);
  assert.equal((await readMetas()).length, 1);

  // Load closes the menu too, keeps focus in the player, and resumes the game
  // once the state has been applied.
  await openMenu();
  await waitForLoadEnabled();
  await activateAndClose('state-load');
  assert.deepEqual(await readFocus(), {
    onBody: false,
    inMenu: false,
    inPlayer: true,
  });
  await waitForToast('State loaded');
  assert.equal(await status(), 'RUNNING');
  // The menu is still closed after the request settled.
  assert.equal(await page.locator('[data-menu]').isVisible(), false);

  // The worker path transfers the bytes read from IndexedDB instead of
  // copying them (a CD state is ~7.8 MB): no large slice() on the main thread,
  // the posted buffer is the transferred one, and it is detached afterwards.
  // The stored record stays intact, so a second Load works as well.
  const savedBytes = (await readRecords())[0].bytes;
  await page.evaluate(() => {
    const probe = { bigSlices: 0, posts: [] };
    globalThis.__neowebLoadProbe = probe;
    const slice = Uint8Array.prototype.slice;
    Uint8Array.prototype.slice = function (...args) {
      if (this.byteLength > 100_000) probe.bigSlices++;
      return slice.apply(this, args);
    };
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (message?.type === 'state-load') {
        const sent = message.data;
        const entry = {
          bytes: sent.byteLength,
          transferred: Array.isArray(transfer) && transfer[0] === sent.buffer,
        };
        post.call(this, message, transfer);
        entry.detachedAfter = sent.byteLength === 0;
        probe.posts.push(entry);
        return;
      }
      return post.call(this, message, transfer);
    };
  });
  await waitForToastHidden();
  await openMenu();
  await waitForLoadEnabled();
  await activateAndClose('state-load');
  await waitForToast('State loaded');
  assert.equal(await status(), 'RUNNING');
  assert.deepEqual(await page.evaluate(() => globalThis.__neowebLoadProbe), {
    bigSlices: 0,
    posts: [{ bytes: savedBytes, transferred: true, detachedAfter: true }],
  });
  assert.equal((await readRecords())[0].bytes, savedBytes);
});

test('Load is disabled when this game has no save', async () => {
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();

  assert.equal(await loadButton().isDisabled(), true);
  assert.match(await hint().textContent(), /No save state for this game yet/);
  // Save itself is available; only Load waits for a record.
  assert.equal(
    await page.locator('[data-menu-action="state-save"]').isDisabled(),
    false,
  );

  // A disabled action must not look or hover like an enabled one.
  const styles = await page.evaluate(() => {
    const read = (selector) => {
      const style = getComputedStyle(document.querySelector(selector));
      return { opacity: style.opacity, cursor: style.cursor };
    };
    return {
      save: read('[data-menu-action="state-save"]'),
      load: read('[data-menu-action="state-load"]'),
    };
  });
  assert.deepEqual(styles.load, { opacity: '0.55', cursor: 'default' });
  assert.deepEqual(styles.save, { opacity: '1', cursor: 'pointer' });
  await loadButton().hover({ force: true });
  assert.equal(
    await loadButton().evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    ),
    'rgba(255, 255, 255, 0.06)',
    'a disabled action must not highlight on hover',
  );
});

test('Save closes the menu at once and the game resumes during the request', async () => {
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();

  // One task: the click starts the request and closes the menu before the
  // browser can paint, exactly like Reset. Nothing waits for the request.
  const immediate = await page.evaluate(() => {
    document.querySelector('[data-menu-action="state-save"]').click();
    return {
      menuHidden: document.querySelector('[data-menu]').hidden,
      status: document.querySelector('[data-player] [data-status]').textContent,
      onBody: document.activeElement === document.body,
      inPlayer: Boolean(document.activeElement?.closest('[data-player]')),
    };
  });
  assert.equal(
    immediate.menuHidden,
    true,
    'the menu must close in the same task as the click',
  );
  assert.equal(immediate.status, 'RUNNING', 'the game must resume at once');
  assert.equal(immediate.onBody, false, 'focus must not drop to <body>');
  assert.equal(immediate.inPlayer, true, 'focus stays in the player');

  // The request still completes while the game runs; the menu stays closed.
  await waitForToast('State saved');
  assert.equal((await readRecords()).length, 1);
  assert.equal(await page.locator('[data-menu]').isVisible(), false);
  assert.equal(await status(), 'RUNNING');

  // A later manual close is ordinary: Escape pauses and opens the menu, Resume
  // closes it and resumes, and the saved record is still offered afterwards.
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'visible' });
  assert.equal(await status(), 'PAUSED');
  await activateAndClose('resume');
  assert.equal(await status(), 'RUNNING');

  await openMenu();
  await waitForLoadEnabled();
  await closeMenu();
  assert.equal(await status(), 'RUNNING');
});

test('Load closes the menu at once but stays paused until the state is applied', async () => {
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();

  // The record this load will apply.
  await openMenu();
  await activateAndClose('state-save');
  await waitForToast('State saved');
  await openMenu();
  await waitForLoadEnabled();

  // One task: the click closes the menu, but the game must not resume while the
  // record is still being read from IndexedDB — resumed frames would run the
  // live state first and then jump to the loaded one.
  const immediate = await page.evaluate(() => {
    document.querySelector('[data-menu-action="state-load"]').click();
    return {
      menuHidden: document.querySelector('[data-menu]').hidden,
      status: document.querySelector('[data-player] [data-status]').textContent,
      onBody: document.activeElement === document.body,
      inPlayer: Boolean(document.activeElement?.closest('[data-player]')),
    };
  });
  assert.equal(
    immediate.menuHidden,
    true,
    'the menu must close in the same task as the click',
  );
  assert.equal(
    immediate.status,
    'PAUSED',
    'the game must not resume before the state is applied',
  );
  assert.equal(immediate.onBody, false, 'focus must not drop to <body>');
  assert.equal(immediate.inPlayer, true, 'focus stays in the player');

  await waitForToast('State loaded');
  assert.equal(await status(), 'RUNNING', 'the game resumes after the load');
  assert.equal((await readRecords()).length, 1, 'Load does not write a record');
});

test('a user close waits while a state request is in flight', async () => {
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();

  // The request is asynchronous, so a single task can close the menu on Save,
  // reopen it from the OSD menu control and try to close it again while
  // `stateBusy` is still true. A trusted Escape needs a separate task, which
  // would race the settle; the OSD control goes through the same toggleMenu
  // path the keyboard uses.
  const attempt = await page.evaluate(() => {
    const menu = document.querySelector('[data-menu]');
    document.querySelector('[data-menu-action="state-save"]').click();
    const closedOnSave = menu.hidden;
    document.querySelector('[data-osd] [data-osd-action="menu"]').click();
    const reopened = !menu.hidden;
    document.querySelector('[data-menu-action="resume"]').click();
    return {
      closedOnSave,
      reopened,
      stillOpen: !menu.hidden,
      status: document.querySelector('[data-player] [data-status]').textContent,
    };
  });
  assert.equal(attempt.closedOnSave, true, 'Save closes the menu');
  assert.equal(attempt.reopened, true, 'the OSD menu control opens the menu');
  assert.equal(
    attempt.stillOpen,
    true,
    'a user close must not resume under the in-flight request',
  );
  assert.equal(attempt.status, 'PAUSED', 'the game must stay paused');

  // The save still completes, and once it has settled Escape closes the menu
  // and resumes the game.
  await waitForToast('State saved');
  await page.keyboard.press('Escape');
  await page.locator('[data-menu]').waitFor({ state: 'hidden' });
  assert.equal(await status(), 'RUNNING');
  assert.equal((await readRecords()).length, 1);
});

test('opening the menu reads metadata, not state bytes', async () => {
  await page.addInitScript(() => {
    window.__idbGets = [];
    // Cover every read path, not only get(): a future getAll() must fail too.
    for (const method of ['get', 'getAll', 'getAllKeys']) {
      const original = IDBObjectStore.prototype[method];
      IDBObjectStore.prototype[method] = function (...args) {
        window.__idbGets.push(this.name);
        return original.apply(this, args);
      };
    }
  });

  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();
  await activateAndClose('state-save');
  await waitForToast('State saved');
  // The settle refresh reads metadata too; wait for it so the buffer below only
  // records what opening the menu reads.
  await page.waitForFunction(
    () =>
      document.querySelector('[data-menu-action="state-load"]')?.disabled ===
      false,
  );
  await page.evaluate(() => {
    window.__idbGets = [];
  });

  await openMenu();
  await page.waitForFunction(() => window.__idbGets.includes('meta'));
  const reads = await page.evaluate(() => window.__idbGets);
  assert.ok(reads.includes('meta'), `menu read no metadata: ${reads.join(',')}`);
  assert.equal(
    reads.includes('states'),
    false,
    `menu open read state bytes: ${reads.join(',')}`,
  );
});

test('a save from another core version is refused and kept', async () => {
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();
  await activateAndClose('state-save');
  await waitForToast('State saved');
  await page.waitForFunction(
    () =>
      document.querySelector('[data-menu-action="state-load"]')?.disabled ===
      false,
  );

  const [record] = await readMetas();
  const older = '0.5.0';

  // Open the menu first: its refresh reads the current core version and enables
  // Load. Rewriting the record under the open menu is what the click must
  // re-check, instead of sending incompatible bytes to the worker.
  await openMenu();
  await waitForLoadEnabled();
  await rewriteCoreVersion(record.fingerprint, older);

  await activateAndClose('state-load');
  await waitForToast('kept and cannot be loaded');
  assert.equal((await readMetas())[0].coreVersion, older);
  assert.equal((await readRecords())[0].coreVersion, older);

  await openMenu();
  // The menu refreshes availability asynchronously; wait for the refusal to
  // land instead of reading the previous game's state.
  await page.waitForFunction(() => {
    const element = document.querySelector('[data-state-hint]');
    return Boolean(element && !element.hidden && element.textContent.includes('kept'));
  });

  assert.equal(await loadButton().isDisabled(), true);
  const text = (await hint().textContent()) ?? '';
  assert.match(text, new RegExp(`Geolith ${older.replaceAll('.', '\\.')}`));
  assert.match(
    text,
    new RegExp(`Geolith ${GEOLITH_VERSION.replaceAll('.', '\\.')}`),
  );
  assert.match(text, /kept and cannot be loaded/);

  // The refusal must not delete the save: the core version it came from is
  // usually the only way back after a downgrade.
  const kept = await readMetas();
  assert.equal(kept.length, 1);
  assert.equal(kept[0].coreVersion, older);
});

test('a sixth game evicts the oldest save', async () => {
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();

  await seedRecords(
    Array.from({ length: 5 }, (_, index) => ({
      fingerprint: `seed-${index}`,
      label: `Seed ${index}`,
      system: 'mvs',
      coreVersion: GEOLITH_VERSION,
      appVersion: APP_VERSION,
      savedAt: 1000 + index,
      bytes: [1],
    })),
  );
  assert.equal((await readMetas()).length, 5);

  // The save closes the menu like Reset; reopening it offers the new record.
  await activateAndClose('state-save');
  await waitForToast('State saved');
  await openMenu();
  await waitForLoadEnabled();
  await closeMenu();

  const metas = await readMetas();
  const records = await readRecords();
  // Metadata and bytes commit together and evict together.
  assert.equal(metas.length, 5, 'cap is five games');
  assert.equal(records.length, 5);
  const fingerprints = metas.map((record) => record.fingerprint);
  assert.equal(fingerprints.includes('seed-0'), false, 'oldest save evicted');
  for (const kept of ['seed-1', 'seed-2', 'seed-3', 'seed-4']) {
    assert.equal(fingerprints.includes(kept), true, `${kept} kept`);
  }
  assert.equal(fingerprints.includes('seed-5'), false);
  assert.ok(fingerprints.some((fingerprint) => !fingerprint.startsWith('seed-')));
});

test('a legacy v1 database upgrades in place', async () => {
  await page.goto(`${baseUrl}/`);
  // The landing page does not touch IndexedDB, so seed a pre-meta v1 database
  // here: a single `states` store, as the previous schema created it.
  const version = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('neoweb-states', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('states', { keyPath: 'fingerprint' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const transaction = db.transaction('states', 'readwrite');
        transaction.objectStore('states').put({
          fingerprint: 'legacy-game',
          label: 'Legacy',
          system: 'mvs',
          coreVersion: '0.5.0',
          appVersion: '0.1.0',
          savedAt: 1,
          bytes: new Uint8Array([1, 2, 3]),
        });
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      });
      return db.version;
    } finally {
      db.close();
    }
  });
  assert.equal(version, 1);

  // Opening the app's v2 database must create the missing meta store, not fail.
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();
  await activateAndClose('state-save');
  await waitForToast('State saved');
  await openMenu();
  await waitForLoadEnabled();
  await activateAndClose('state-load');
  await waitForToast('State loaded');

  const metas = await readMetas();
  assert.equal(metas.length, 1, 'only the new game has metadata');
  assert.notEqual(metas[0].fingerprint, 'legacy-game');
  // The upgrade keeps the legacy bytes; without metadata they are never
  // offered to Load, but nothing is destroyed.
  const records = await readRecords();
  assert.equal(
    records.some((record) => record.fingerprint === 'legacy-game'),
    true,
  );
});

test('a blocked IndexedDB is reported without crashing the player', async () => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      get() {
        throw new DOMException('IndexedDB is blocked', 'SecurityError');
      },
    });
  });

  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();

  assert.equal(await loadButton().isDisabled(), true);
  assert.match(await hint().textContent(), /Save states are unavailable/);

  await activateAndClose('state-save');
  await waitForToast('Save states are unavailable');

  // The save closed the menu and resumed the game, and the storage failure did
  // not take the player down: the menu still opens and still reports it.
  assert.equal(await page.locator('[data-menu]').isVisible(), false);
  assert.equal(await status(), 'RUNNING');
  await openMenu();
  assert.equal(await loadButton().isDisabled(), true);
  assert.match(await hint().textContent(), /Save states are unavailable/);
  await closeMenu();
  assert.equal(await status(), 'RUNNING');
});

test('a dead IndexedDB connection is reopened instead of staying cached', async () => {
  // Record every connection the app opens, so the test can kill exactly the
  // cached one later.
  await page.addInitScript(() => {
    window.__stateDbs = [];
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args) {
      const request = open.apply(this, args);
      request.addEventListener('success', () => window.__stateDbs.push(request.result));
      return request;
    };
  });

  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();
  await activateAndClose('state-save');
  await waitForToast('State saved');
  await waitForToastHidden();

  // iOS can drop the connection in the background without a close event;
  // every later transaction() on it throws InvalidStateError. The old player
  // kept that store cached and failed every save from then on.
  await page.evaluate(() => {
    const dead = new Set(window.__stateDbs);
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      if (dead.has(this)) {
        throw new DOMException('The database connection is closing.', 'InvalidStateError');
      }
      return transaction.apply(this, args);
    };
  });
  const before = (await readMetas())[0].savedAt;

  await openMenu();
  await activateAndClose('state-save');
  await waitForToast('State saved');
  const after = (await readMetas())[0].savedAt;
  assert.ok(after > before, 'the second save reached the database');

  // The fresh connection stays in use: the menu reads metadata and loads.
  await openMenu();
  await waitForLoadEnabled();
  await activateAndClose('state-load');
  await waitForToast('State loaded');
  assert.equal(await status(), 'RUNNING');
  await waitForToastHidden();

  // A late `close` event from the replaced connection must not drop the new one.
  const opened = await page.evaluate(() => {
    window.__stateDbs[0].dispatchEvent(new Event('close'));
    return window.__stateDbs.length;
  });
  await openMenu();
  await waitForLoadEnabled();
  await activateAndClose('state-load');
  await waitForToast('State loaded');
  assert.equal(await page.evaluate(() => window.__stateDbs.length), opened);
});

for (const [label, search] of [['worker engine', ''], ['?engine=main', '?engine=main']]) {
  test(`a persist() prompt that never answers does not hang Save or Load (${label})`, async () => {
    // Firefox answers navigator.storage.persist() with a permission prompt that
    // can stay open forever; the store must not wait on it.
    await page.addInitScript(() => {
      window.__persistCalls = 0;
      Object.defineProperty(navigator.storage, 'persist', {
        configurable: true,
        value: () => {
          window.__persistCalls += 1;
          return new Promise(() => {});
        },
      });
    });

    await page.goto(`${baseUrl}/${search}`);
    await chooseSyntheticCartridge();
    await bootToPlayer();
    await openMenu();
    assert.match(await hint().textContent(), /No save state for this game yet/);

    await activateAndClose('state-save');
    await waitForToast('State saved');
    assert.equal((await readRecords()).length, 1);

    await openMenu();
    await waitForLoadEnabled();
    await activateAndClose('state-load');
    await waitForToast('State loaded');
    assert.equal(await status(), 'RUNNING');
    // Persistence was still requested (once), just not awaited.
    assert.equal(await page.evaluate(() => window.__persistCalls), 1);
  });
}

test('the Session reset action is labelled Reset game and still closes the menu', async () => {
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();

  const labels = await page.evaluate(() => ({
    reset: document.querySelector('[data-menu-action="reset"]')?.textContent?.trim(),
    // The MVS is arcade hardware, not a console: no label may say otherwise.
    mentionsConsole: document
      .querySelector('[data-menu]')
      ?.textContent?.includes('Reset console'),
  }));
  assert.equal(labels.reset, 'Reset game');
  assert.equal(labels.mentionsConsole, false);

  // Reset is unchanged: it closes the menu and resumes the game.
  await activateAndClose('reset');
  assert.equal(await status(), 'RUNNING');
});
