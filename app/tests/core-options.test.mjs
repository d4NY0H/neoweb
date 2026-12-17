import assert from 'node:assert/strict';
import test from 'node:test';
import * as coreOptionsModule from '../src/core-options.ts';
import {
  CORE_OPTIONS_STORAGE_KEY,
  CORE_OPTION_LABELS,
  CORE_REGION_LABELS,
  CORE_REGIONS,
  regionSelectable,
  DEFAULT_CORE_OPTIONS,
  effectiveCoreOptions,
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

const ALL_ON = { cdSkipLoading: true, overclock: true, region: 'us' };
const ALL_OFF = { cdSkipLoading: false, overclock: false, region: 'us' };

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
    region: 'us',
  });
  assert.equal(json.includes('cdSpeedHack'), false);
  assert.deepEqual(parseCoreOptions(json), {
    cdSkipLoading: true,
    overclock: false,
    region: 'us',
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
    region: 'us',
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
  assert.deepEqual(legacy, { cdSkipLoading: true, overclock: false, region: 'us' });
  assert.equal('cdSpeedHack' in legacy, false);
  assert.deepEqual(
    readCoreOptions(
      memoryStorage({
        'neoweb.coreOptions':
          '{"version":1,"cdSpeedHack":true,"overclock":true}',
      }),
    ),
    { cdSkipLoading: false, overclock: true, region: 'us' },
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
    { cdSkipLoading: true, overclock: false, region: 'us' },
  );
  assert.deepEqual(
    sanitizeCoreOptions({
      cdSkipLoading: null,
      cdSpeedHack: false,
      overclock: true,
    }),
    { cdSkipLoading: false, overclock: true, region: 'us' },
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
    '{"version":1,"cdSkipLoading":false,"overclock":true,"region":"us"}',
  );
  assert.deepEqual(readCoreOptions(storage), {
    cdSkipLoading: false,
    overclock: true,
    region: 'us',
  });
  assert.deepEqual(readCoreOptions(memoryStorage()), ALL_OFF);
  assert.deepEqual(readCoreOptions(null), ALL_OFF);
  assert.deepEqual(
    readCoreOptions(memoryStorage({ 'neoweb.coreOptions': '{"version":1,"overclock":true}' })),
    { cdSkipLoading: false, overclock: true, region: 'us' },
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

test('core options module has no per-system UI disabling helpers', () => {
  assert.equal('coreSwitchDisabled' in coreOptionsModule, false);
  assert.equal('isCdOptionAvailable' in coreOptionsModule, false);
});

test('effectiveCoreOptions ignores fast CD loading on cartridges and maps CD systems including cdu', () => {
  for (const system of ['uni', 'mvs', 'aes']) {
    assert.deepEqual(effectiveCoreOptions(ALL_ON, system), {
      cdSkipLoading: false,
      overclock: true,
      region: 'us',
    });
    assert.deepEqual(effectiveCoreOptions(ALL_OFF, system), ALL_OFF);
  }
  for (const system of ['cdz', 'cdf', 'cdt', 'cdu']) {
    assert.deepEqual(effectiveCoreOptions(ALL_ON, system), ALL_ON);
    assert.deepEqual(
      effectiveCoreOptions({ cdSkipLoading: true, overclock: false, region: 'us' }, system),
      { cdSkipLoading: true, overclock: false, region: 'us' },
    );
    assert.deepEqual(
      effectiveCoreOptions({ cdSkipLoading: false, overclock: true, region: 'us' }, system),
      { cdSkipLoading: false, overclock: true, region: 'us' },
    );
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

test('region: validated per field, USA by default and for records without one', () => {
  for (const region of ['us', 'jp', 'eu', 'as']) {
    assert.equal(sanitizeCoreOptions({ region }).region, region);
    assert.equal(parseCoreOptions(serializeCoreOptions({ ...ALL_OFF, region })).region, region);
  }
  for (const region of ['US', 'japan', '', null, 1, ['jp'], undefined]) {
    assert.equal(sanitizeCoreOptions({ region }).region, 'us', `input: ${String(region)}`);
  }
  // A record from before the region existed keeps its switches and gets USA.
  assert.deepEqual(parseCoreOptions('{"version":1,"cdSkipLoading":true,"overclock":true}'), {
    ...ALL_ON,
  });
  assert.equal(
    serializeCoreOptions({ ...ALL_OFF, region: 'jp' }),
    '{"version":1,"cdSkipLoading":false,"overclock":false,"region":"jp"}',
  );
});

test('region: the Universe BIOS always runs USA; every other system keeps the choice', () => {
  for (const region of ['us', 'jp', 'eu', 'as']) {
    assert.equal(effectiveCoreOptions({ ...ALL_OFF, region }, 'uni').region, 'us');
    for (const system of ['mvs', 'aes', 'cdf', 'cdt', 'cdz', 'cdu']) {
      assert.equal(effectiveCoreOptions({ ...ALL_OFF, region }, system).region, region);
    }
  }
  assert.equal(regionSelectable('uni'), false);
  assert.equal(regionSelectable('mvs'), true);
  assert.equal(regionSelectable('cdu'), true);
  assert.deepEqual(CORE_REGIONS, ['us', 'jp', 'eu', 'as']);
  assert.deepEqual(Object.values(CORE_REGION_LABELS), ['USA', 'Japan', 'Europe', 'Asia']);
});

test('region labels explain the Universe BIOS menu and the shared CD code', () => {
  assert.equal(CORE_OPTION_LABELS.regionGroup, 'Region');
  assert.match(CORE_OPTION_LABELS.regionUniNote, /Universe BIOS: set the region in its own menu/);
  assert.match(CORE_OPTION_LABELS.regionUniNote, /USA/);
  assert.match(CORE_OPTION_LABELS.regionCdNote, /Europe and Asia use the same code/);
  assert.match(CORE_OPTION_LABELS.regionNote, /BIOS ROM of this region/);
});
