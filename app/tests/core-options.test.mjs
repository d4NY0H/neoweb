import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CORE_OPTIONS_STORAGE_KEY,
  CORE_OPTION_LABELS,
  DEFAULT_CORE_OPTIONS,
  coreSwitchDisabled,
  effectiveCoreOptions,
  isCdOptionAvailable,
  parseCoreOptions,
  readCoreOptions,
  sanitizeCoreOptions,
  serializeCoreOptions,
  writeCoreOptions,
} from '../src/core-options.ts';
import {
  DEFAULT_GEOLITH_OPTIONS,
  GEOLITH_OPTIONS_SCHEMA,
} from '../../engine/src/geolith.options.ts';

const ALL_ON = { cdSkipLoading: true, cdSpeedHack: true, overclock: true };
const ALL_OFF = { cdSkipLoading: false, cdSpeedHack: false, overclock: false };

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
  };
}

test('defaults are all off and frozen from each other by value', () => {
  assert.deepEqual(DEFAULT_CORE_OPTIONS, ALL_OFF);
  assert.deepEqual(parseCoreOptions(null), ALL_OFF);
  assert.deepEqual(parseCoreOptions(''), ALL_OFF);
});

test('serialize writes the versioned schema and parse round-trips it', () => {
  const json = serializeCoreOptions({ ...ALL_ON, overclock: false });
  assert.deepEqual(JSON.parse(json), {
    version: 1,
    cdSkipLoading: true,
    cdSpeedHack: true,
    overclock: false,
  });
  assert.deepEqual(parseCoreOptions(json), {
    cdSkipLoading: true,
    cdSpeedHack: true,
    overclock: false,
  });
  // Only known keys are serialized, and values are coerced to booleans.
  const extra = serializeCoreOptions({
    ...ALL_ON,
    unknown: 'ignored',
    cdSkipLoading: 'yes',
  });
  assert.deepEqual(JSON.parse(extra), {
    version: 1,
    cdSkipLoading: false,
    cdSpeedHack: true,
    overclock: true,
  });
});

test('parseCoreOptions falls back to defaults on malformed or non-object JSON', () => {
  for (const text of [
    'not json',
    '{',
    'null',
    '"true"',
    '42',
    'true',
    '[]',
    '[true, true, true]',
  ]) {
    assert.deepEqual(parseCoreOptions(text), ALL_OFF, `input: ${text}`);
  }
});

test('sanitizeCoreOptions falls back per field for non-booleans and ignores unknown keys', () => {
  assert.deepEqual(
    sanitizeCoreOptions({
      version: 1,
      cdSkipLoading: true,
      cdSpeedHack: 'true',
      overclock: 1,
      extra: true,
    }),
    { cdSkipLoading: true, cdSpeedHack: false, overclock: false },
  );
  assert.deepEqual(
    sanitizeCoreOptions({
      cdSkipLoading: null,
      cdSpeedHack: false,
      overclock: true,
    }),
    { cdSkipLoading: false, cdSpeedHack: false, overclock: true },
  );
  assert.deepEqual(sanitizeCoreOptions(undefined), ALL_OFF);
  assert.deepEqual(sanitizeCoreOptions('object'), ALL_OFF);
});

test('read/write round-trip through a fake storage and use neoweb.coreOptions', () => {
  assert.equal(CORE_OPTIONS_STORAGE_KEY, 'neoweb.coreOptions');
  const storage = memoryStorage();
  writeCoreOptions({ ...ALL_ON, cdSkipLoading: false }, storage);
  assert.equal(
    storage.map.get('neoweb.coreOptions'),
    '{"version":1,"cdSkipLoading":false,"cdSpeedHack":true,"overclock":true}',
  );
  assert.deepEqual(readCoreOptions(storage), {
    cdSkipLoading: false,
    cdSpeedHack: true,
    overclock: true,
  });
  assert.deepEqual(readCoreOptions(memoryStorage()), ALL_OFF);
  assert.deepEqual(readCoreOptions(null), ALL_OFF);
  assert.deepEqual(
    readCoreOptions(memoryStorage({ 'neoweb.coreOptions': '{"version":1,"overclock":true}' })),
    { cdSkipLoading: false, cdSpeedHack: false, overclock: true },
  );
});

test('storage failures never throw', () => {
  const throwingRead = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {},
  };
  assert.deepEqual(readCoreOptions(throwingRead), ALL_OFF);
  const throwingWrite = {
    getItem() {
      return null;
    },
    setItem() {
      throw new Error('quota');
    },
  };
  assert.doesNotThrow(() => writeCoreOptions(ALL_ON, throwingWrite));
  const throwingBoth = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
  };
  assert.deepEqual(readCoreOptions(throwingBoth), ALL_OFF);
  assert.doesNotThrow(() => writeCoreOptions(ALL_ON, throwingBoth));
  assert.doesNotThrow(() => writeCoreOptions(ALL_ON, null));
});

test('isCdOptionAvailable recognises exactly the CD systems', () => {
  for (const system of ['cdf', 'cdt', 'cdz', 'cdu']) {
    assert.equal(isCdOptionAvailable(system), true, system);
  }
  for (const system of ['uni', 'mvs', 'aes', '', 'unknown']) {
    assert.equal(isCdOptionAvailable(system), false, system);
  }
});

test('effectiveCoreOptions maps cartridge, CD and cdu combinations', () => {
  for (const system of ['uni', 'mvs', 'aes']) {
    assert.deepEqual(effectiveCoreOptions(ALL_ON, system), {
      cdSkipLoading: false,
      cdSpeedHack: false,
      overclock: true,
    });
    assert.deepEqual(effectiveCoreOptions(ALL_OFF, system), ALL_OFF);
  }
  for (const system of ['cdz', 'cdf', 'cdt']) {
    assert.deepEqual(effectiveCoreOptions(ALL_ON, system), ALL_ON);
    assert.deepEqual(
      effectiveCoreOptions({ cdSkipLoading: true, cdSpeedHack: false, overclock: false }, system),
      { cdSkipLoading: true, cdSpeedHack: false, overclock: false },
    );
  }
  assert.deepEqual(effectiveCoreOptions(ALL_ON, 'cdu'), {
    cdSkipLoading: true,
    cdSpeedHack: false,
    overclock: true,
  });
  assert.deepEqual(effectiveCoreOptions(ALL_OFF, 'cdu'), ALL_OFF);
});

test('coreSwitchDisabled disables CD switches off CD and speed hack on cdu only', () => {
  for (const system of ['uni', 'mvs', 'aes']) {
    assert.equal(coreSwitchDisabled('cdSkipLoading', system), true);
    assert.equal(coreSwitchDisabled('cdSpeedHack', system), true);
    assert.equal(coreSwitchDisabled('overclock', system), false);
  }
  for (const system of ['cdf', 'cdt', 'cdz']) {
    assert.equal(coreSwitchDisabled('cdSkipLoading', system), false);
    assert.equal(coreSwitchDisabled('cdSpeedHack', system), false);
    assert.equal(coreSwitchDisabled('overclock', system), false);
  }
  assert.equal(coreSwitchDisabled('cdSkipLoading', 'cdu'), false);
  assert.equal(coreSwitchDisabled('cdSpeedHack', 'cdu'), true);
  assert.equal(coreSwitchDisabled('overclock', 'cdu'), false);
});

test('labels pin the user-facing strings and explain experimental, streamed data and hacks', () => {
  assert.equal(CORE_OPTION_LABELS.title, 'Core options');
  assert.equal(CORE_OPTION_LABELS.cdGroup, 'CD');
  assert.equal(CORE_OPTION_LABELS.hacksGroup, 'Hacks');
  assert.equal(CORE_OPTION_LABELS.cdSkipLoading, 'Skip CD loading (experimental)');
  assert.match(CORE_OPTION_LABELS.cdSkipLoadingNote, /streamed data/);
  assert.equal(CORE_OPTION_LABELS.cdSpeedHack, 'CD speed hack');
  assert.match(CORE_OPTION_LABELS.cdSpeedHackNote, /cdu/);
  assert.match(CORE_OPTION_LABELS.cdSpeedHackNote, /CD Universe BIOS/);
  assert.match(CORE_OPTION_LABELS.overclock, /hack/i);
  assert.match(CORE_OPTION_LABELS.overclockNote, /timing/i);
});

test('engine options schema and defaults include the core options', () => {
  const properties = GEOLITH_OPTIONS_SCHEMA.properties;
  for (const key of ['cdSkipLoading', 'cdSpeedHack', 'overclock']) {
    assert.ok(properties[key], `${key} schema entry is missing`);
    assert.equal(properties[key].type, 'boolean', `${key} type`);
    assert.equal(properties[key].default, false, `${key} schema default`);
    assert.equal(DEFAULT_GEOLITH_OPTIONS[key], false, `${key} default`);
  }
  assert.match(properties.overclock.description, /hack/i);
  assert.match(properties.cdSkipLoading.description, /experimental/i);
  assert.match(properties.cdSkipLoading.description, /streamed data/i);
  assert.match(properties.cdSpeedHack.description, /cdu/i);
});
