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

const ALL_ON = { cdSkipLoading: true, overclock: true };
const ALL_OFF = { cdSkipLoading: false, overclock: false };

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

test('serialize writes the versioned schema without retired keys and parse round-trips it', () => {
  const json = serializeCoreOptions({ ...ALL_ON, overclock: false });
  assert.deepEqual(JSON.parse(json), {
    version: 1,
    cdSkipLoading: true,
    overclock: false,
  });
  assert.equal(json.includes('cdSpeedHack'), false);
  assert.deepEqual(parseCoreOptions(json), {
    cdSkipLoading: true,
    overclock: false,
  });
  // Only known keys are serialized, and values are coerced to booleans.
  const extra = serializeCoreOptions({
    ...ALL_ON,
    unknown: 'ignored',
    cdSpeedHack: true,
    cdSkipLoading: 'yes',
  });
  assert.deepEqual(JSON.parse(extra), {
    version: 1,
    cdSkipLoading: false,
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
    '[true, true]',
  ]) {
    assert.deepEqual(parseCoreOptions(text), ALL_OFF, `input: ${text}`);
  }
});

test('old stored cdSpeedHack values are ignored safely', () => {
  const legacy = parseCoreOptions(
    '{"version":1,"cdSkipLoading":true,"cdSpeedHack":true,"overclock":false}',
  );
  assert.deepEqual(legacy, { cdSkipLoading: true, overclock: false });
  assert.equal('cdSpeedHack' in legacy, false);
  assert.deepEqual(
    readCoreOptions(
      memoryStorage({
        'neoweb.coreOptions':
          '{"version":1,"cdSpeedHack":true,"overclock":true}',
      }),
    ),
    { cdSkipLoading: false, overclock: true },
  );
});

test('sanitizeCoreOptions falls back per field for non-booleans and ignores unknown keys', () => {
  assert.deepEqual(
    sanitizeCoreOptions({
      version: 1,
      cdSkipLoading: true,
      cdSpeedHack: true,
      overclock: 1,
      extra: true,
    }),
    { cdSkipLoading: true, overclock: false },
  );
  assert.deepEqual(
    sanitizeCoreOptions({
      cdSkipLoading: null,
      cdSpeedHack: false,
      overclock: true,
    }),
    { cdSkipLoading: false, overclock: true },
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
    '{"version":1,"cdSkipLoading":false,"overclock":true}',
  );
  assert.deepEqual(readCoreOptions(storage), {
    cdSkipLoading: false,
    overclock: true,
  });
  assert.deepEqual(readCoreOptions(memoryStorage()), ALL_OFF);
  assert.deepEqual(readCoreOptions(null), ALL_OFF);
  assert.deepEqual(
    readCoreOptions(memoryStorage({ 'neoweb.coreOptions': '{"version":1,"overclock":true}' })),
    { cdSkipLoading: false, overclock: true },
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

test('effectiveCoreOptions maps cartridge and CD systems including cdu', () => {
  for (const system of ['uni', 'mvs', 'aes']) {
    assert.deepEqual(effectiveCoreOptions(ALL_ON, system), {
      cdSkipLoading: false,
      overclock: true,
    });
    assert.deepEqual(effectiveCoreOptions(ALL_OFF, system), ALL_OFF);
  }
  for (const system of ['cdz', 'cdf', 'cdt', 'cdu']) {
    assert.deepEqual(effectiveCoreOptions(ALL_ON, system), ALL_ON);
    assert.deepEqual(
      effectiveCoreOptions({ cdSkipLoading: true, overclock: false }, system),
      { cdSkipLoading: true, overclock: false },
    );
    assert.deepEqual(
      effectiveCoreOptions({ cdSkipLoading: false, overclock: true }, system),
      { cdSkipLoading: false, overclock: true },
    );
  }
});

test('coreSwitchDisabled disables only fast CD loading off CD and keeps overclock enabled', () => {
  for (const system of ['uni', 'mvs', 'aes']) {
    assert.equal(coreSwitchDisabled('cdSkipLoading', system), true);
    assert.equal(coreSwitchDisabled('overclock', system), false);
  }
  for (const system of ['cdf', 'cdt', 'cdz', 'cdu']) {
    assert.equal(coreSwitchDisabled('cdSkipLoading', system), false);
    assert.equal(coreSwitchDisabled('overclock', system), false);
  }
});

test('labels pin the user-facing strings and explain experimental, data reads and hacks', () => {
  assert.equal(CORE_OPTION_LABELS.title, 'Core options');
  assert.equal(CORE_OPTION_LABELS.cdGroup, 'CD');
  assert.equal(CORE_OPTION_LABELS.hacksGroup, 'Hacks');
  assert.equal(CORE_OPTION_LABELS.cdSkipLoading, 'Fast CD loading (experimental)');
  assert.match(CORE_OPTION_LABELS.cdSkipLoadingNote, /fast-forward/i);
  assert.match(CORE_OPTION_LABELS.cdSkipLoadingNote, /CD loading screens/i);
  assert.match(CORE_OPTION_LABELS.cdSkipLoadingNote, /progress still visible/i);
  assert.match(CORE_OPTION_LABELS.cdSkipLoadingNote, /experimental/i);
  assert.match(CORE_OPTION_LABELS.cdSkipLoadingNote, /CD data reads during play/i);
  assert.doesNotMatch(CORE_OPTION_LABELS.cdSkipLoadingNote, /\bskip\b/i);
  assert.doesNotMatch(
    CORE_OPTION_LABELS.cdSkipLoadingNote,
    /once the game has started|streamed data|FMV/i,
  );
  assert.match(CORE_OPTION_LABELS.overclock, /hack/i);
  assert.match(CORE_OPTION_LABELS.overclockNote, /timing/i);
  assert.equal('cdSpeedHack' in CORE_OPTION_LABELS, false);
  assert.doesNotMatch(JSON.stringify(CORE_OPTION_LABELS), /speed.?hack/i);
});

test('engine options schema and defaults include the remaining core options and no speed hack', () => {
  const properties = GEOLITH_OPTIONS_SCHEMA.properties;
  for (const key of ['cdSkipLoading', 'overclock']) {
    assert.ok(properties[key], `${key} schema entry is missing`);
    assert.equal(properties[key].type, 'boolean', `${key} type`);
    assert.equal(properties[key].default, false, `${key} schema default`);
    assert.equal(DEFAULT_GEOLITH_OPTIONS[key], false, `${key} default`);
  }
  assert.equal(properties.cdSpeedHack, undefined);
  assert.equal('cdSpeedHack' in DEFAULT_GEOLITH_OPTIONS, false);
  assert.match(properties.overclock.description, /hack/i);
  assert.match(properties.cdSkipLoading.description, /experimental/i);
  assert.match(properties.cdSkipLoading.description, /CD data reads during play/i);
  assert.doesNotMatch(
    properties.cdSkipLoading.description,
    /once the game has started|streamed data|FMV/i,
  );
});
