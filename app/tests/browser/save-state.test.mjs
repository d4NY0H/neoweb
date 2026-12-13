/**
 * Quick-save slot through the real UI, worker and WASM core.
 *
 * Boots the generated synthetic cartridge + BIOS (no game fixture in the repo),
 * then drives the Session menu like a user: Save writes one IndexedDB record and
 * toasts, Load replays it, a record written by another core version is refused
 * and kept, and a blocked IndexedDB degrades to a clear toast without crashing.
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
  await page.locator('[data-menu-action="state-save"]').click();
  await waitForToast('State saved');

  // Disabling the clicked button must not drop focus to <body>.
  const focusAfterSave = await page.evaluate(() => ({
    action: document.activeElement?.getAttribute('data-menu-action'),
    insideMenu: Boolean(document.activeElement?.closest('[data-menu]')),
  }));
  assert.deepEqual(focusAfterSave, { action: 'resume', insideMenu: true });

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

  // Save enables Load immediately and clears the hint.
  await page.waitForFunction(
    () =>
      document.querySelector('[data-menu-action="state-load"]')?.disabled ===
      false,
  );
  assert.equal(await hint().isVisible(), false);

  // Saving again replaces the same record instead of adding one.
  await page.locator('[data-menu-action="state-save"]').click();
  await waitForToast('State saved');
  assert.equal((await readRecords()).length, 1);
  assert.equal((await readMetas()).length, 1);

  await loadButton().click();
  await waitForToast('State loaded');
  const focusAfterLoad = await page.evaluate(() => ({
    action: document.activeElement?.getAttribute('data-menu-action'),
    insideMenu: Boolean(document.activeElement?.closest('[data-menu]')),
  }));
  assert.deepEqual(focusAfterLoad, { action: 'resume', insideMenu: true });
  // The menu (and the paused game) stay put across both actions.
  assert.equal(await page.locator('[data-menu]').isVisible(), true);
  assert.equal(await page.locator('[data-player] [data-status]').textContent(), 'PAUSED');

  // Closing the menu resumes the game normally after a load.
  await closeMenu();
  assert.equal(await page.locator('[data-player] [data-status]').textContent(), 'RUNNING');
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

test('a second Enter does not resume the game while a state request is busy', async () => {
  await page.goto(`${baseUrl}/`);
  await chooseSyntheticCartridge();
  await bootToPlayer();
  await openMenu();

  // One task: Save sets the busy guard synchronously, then Resume is activated
  // before the state request can settle.
  const menuHidden = await page.evaluate(() => {
    document.querySelector('[data-menu-action="state-save"]').click();
    document.querySelector('[data-menu-action="resume"]').click();
    return document.querySelector('[data-menu]').hidden;
  });
  assert.equal(menuHidden, false, 'the menu must stay open while saving');

  await waitForToast('State saved');
  assert.equal(await page.locator('[data-menu]').isVisible(), true);
  assert.equal(
    await page.locator('[data-player] [data-status]').textContent(),
    'PAUSED',
  );

  // Once settled, Resume works again.
  await page.locator('[data-menu-action="resume"]').click();
  await page.locator('[data-menu]').waitFor({ state: 'hidden' });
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
  await page.locator('[data-menu-action="state-save"]').click();
  await waitForToast('State saved');
  await page.waitForFunction(
    () =>
      document.querySelector('[data-menu-action="state-load"]')?.disabled ===
      false,
  );
  await page.evaluate(() => {
    window.__idbGets = [];
  });

  await closeMenu();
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
  await page.locator('[data-menu-action="state-save"]').click();
  await waitForToast('State saved');

  const [record] = await readMetas();
  const older = '0.5.0';
  await rewriteCoreVersion(record.fingerprint, older);

  // Load is still enabled from the refresh that ran before the rewrite, so a
  // click now must hit the re-check and toast the refusal instead of sending
  // incompatible bytes to the worker.
  await loadButton().click();
  await waitForToast('kept and cannot be loaded');
  assert.equal((await readMetas())[0].coreVersion, older);
  assert.equal((await readRecords())[0].coreVersion, older);

  await closeMenu();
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

  await page.locator('[data-menu-action="state-save"]').click();
  await waitForToast('State saved');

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
  await page.locator('[data-menu-action="state-save"]').click();
  await waitForToast('State saved');
  await loadButton().click();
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

  await page.locator('[data-menu-action="state-save"]').click();
  await waitForToast('Save states are unavailable');

  // The engine survived the storage failure and the menu still works.
  assert.equal(await page.locator('[data-menu]').isVisible(), true);
  await closeMenu();
  assert.equal(await page.locator('[data-player] [data-status]').textContent(), 'RUNNING');
});
