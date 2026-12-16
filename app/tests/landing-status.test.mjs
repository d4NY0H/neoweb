import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BIOS_DETAILS_POINTER,
  BIOS_DETAILS_MAX,
  DISC_SYSTEM_NOTE,
  MAIN_BIOS_MISSING_TEXT,
  REQUIRED_BIOS_TEXT,
  REQUIRED_ROM_TEXT,
  SECOND_BIOS_MISSING_TEXT,
  biosStatus,
  discNote,
  CARTRIDGE_SYSTEM_NOTE,
  firstBlocker,
  needsBiosDetails,
  romStatus,
} from '../src/views/landing-status.ts';

const EMPTY_ROM = {
  fileName: null,
  sizeText: null,
  trackCount: null,
  discKind: false,
  error: null,
  startAttempt: false,
};

const EMPTY_BIOS = {
  main: null,
  second: null,
  mainError: null,
  secondError: null,
  mainErrorAlwaysInline: false,
  secondErrorAlwaysInline: false,
  note: null,
  startAttempt: false,
  needsSecondBios: false,
};

const NO_BLOCKER = {
  romPresent: true,
  romError: null,
  biosPresent: true,
  biosError: null,
  bios2Error: null,
  needsSecondBios: false,
  bios2Present: true,
  discOnNonCd: false,
  cartridgeOnCd: false,
};

function occurrences(text, needle) {
  return text.split(needle).length - 1;
}

test('no ROM + Start: exact required text, rom blocker, one Required per row', () => {
  const rom = romStatus({ ...EMPTY_ROM, startAttempt: true });
  assert.equal(rom.tone, 'error');
  assert.equal(rom.text, REQUIRED_ROM_TEXT);
  // The row text itself carries the word once, not twice.
  assert.equal(occurrences(rom.text, 'Required'), 1);

  const bios = biosStatus({ ...EMPTY_BIOS, startAttempt: true });
  assert.equal(bios.tone, 'error');
  assert.equal(bios.text, REQUIRED_BIOS_TEXT);
  assert.equal(occurrences(bios.text, 'Required'), 1);

  assert.equal(firstBlocker({ ...NO_BLOCKER, romPresent: false }), 'rom');
});

test('no BIOS + Start: required BIOS text and bios blocker', () => {
  const bios = biosStatus({ ...EMPTY_BIOS, startAttempt: true });
  assert.equal(bios.tone, 'error');
  assert.equal(bios.text, REQUIRED_BIOS_TEXT);
  assert.equal(bios.details.length, 0);

  assert.equal(
    firstBlocker({ ...NO_BLOCKER, biosPresent: false, bios2Present: false }),
    'bios',
  );
});

test('disc image on a manual cartridge system: system blocker, no ROM error', () => {
  const rom = romStatus({
    ...EMPTY_ROM,
    fileName: 'game.cue',
    sizeText: '700 MiB',
    trackCount: 2,
    discKind: true,
    startAttempt: true,
  });
  assert.equal(rom.tone, 'ok');
  assert.notEqual(rom.tone, 'error');
  assert.match(rom.text, /\(CD disc image\)$/);

  assert.equal(discNote(true, false, false), DISC_SYSTEM_NOTE);
  assert.equal(discNote(true, true, false), '');
  assert.equal(firstBlocker({ ...NO_BLOCKER, discOnNonCd: true }), 'system');
  assert.equal(firstBlocker({ ...NO_BLOCKER, discOnNonCd: false }), null);
  assert.equal(discNote(false, true, true), CARTRIDGE_SYSTEM_NOTE);
  assert.equal(discNote(false, false, true), '');
  assert.equal(firstBlocker({ ...NO_BLOCKER, cartridgeOnCd: true }), 'system');
});

test('blocker priority: ROM errors beat BIOS, second-BIOS errors hit the BIOS row', () => {
  assert.equal(
    firstBlocker({
      ...NO_BLOCKER,
      romError: 'bad ROM',
      biosPresent: false,
      bios2Error: 'bad second BIOS',
    }),
    'rom',
  );
  assert.equal(
    firstBlocker({ ...NO_BLOCKER, bios2Error: 'bad second BIOS' }),
    'bios',
  );
  assert.equal(
    firstBlocker({ ...NO_BLOCKER, biosError: 'bad BIOS' }),
    'bios',
  );
});

test('defensive fallback: cdf main without 000-lo.lo needs second BIOS once, bios blocker', () => {
  const bios = biosStatus({
    ...EMPTY_BIOS,
    main: { name: 'neocd.zip', sizeText: '128 KiB' },
    startAttempt: true,
    needsSecondBios: true,
  });
  assert.equal(bios.tone, 'error');
  assert.equal(occurrences(bios.text, SECOND_BIOS_MISSING_TEXT), 1);
  assert.equal(bios.details.length, 0);

  assert.equal(
    firstBlocker({
      ...NO_BLOCKER,
      needsSecondBios: true,
      bios2Present: false,
    }),
    'bios',
  );
});

test('cdf/cdt main with 000-lo.lo: no second-BIOS error or blocker', () => {
  const bios = biosStatus({
    ...EMPTY_BIOS,
    main: { name: 'neocd.zip', sizeText: '256 KiB' },
    startAttempt: true,
    needsSecondBios: false,
  });
  assert.equal(bios.tone, 'ok');
  assert.equal(bios.text.includes(SECOND_BIOS_MISSING_TEXT), false);
  assert.equal(bios.details.length, 0);

  assert.equal(
    firstBlocker({
      ...NO_BLOCKER,
      needsSecondBios: false,
      bios2Present: false,
    }),
    null,
  );
});

test('engine message with "found:" goes to details, pointer inline once', () => {
  const message = 'BIOS "neocd.zip" is incomplete: found: 000-lo.lo, uni-bios.rom';
  const bios = biosStatus({
    ...EMPTY_BIOS,
    main: { name: 'neocd.zip', sizeText: '128 KiB' },
    mainError: message,
  });

  assert.equal(bios.tone, 'error');
  assert.ok(bios.text.endsWith(BIOS_DETAILS_POINTER));
  assert.equal(occurrences(bios.text, BIOS_DETAILS_POINTER), 1);
  assert.equal(bios.text.includes('found:'), false);
  assert.equal(bios.details.length, 1);
  assert.equal(bios.details[0].message, message);
  assert.equal(occurrences(bios.details[0].message, message), 1);
});

test('a short engine message stays inline with no details block', () => {
  const message = 'BIOS zip is missing 000-lo.lo.';
  assert.equal(needsBiosDetails(message), false);
  const bios = biosStatus({
    ...EMPTY_BIOS,
    main: { name: 'neocd.zip', sizeText: '128 KiB' },
    mainError: message,
  });
  assert.equal(bios.tone, 'error');
  assert.equal(bios.details.length, 0);
  assert.equal(bios.text.includes(message), true);
  assert.equal(bios.text.includes(BIOS_DETAILS_POINTER), false);
});

test('a long read failure stays inline instead of going to details', () => {
  const message = `Could not read "neocd.zip". ${'x'.repeat(BIOS_DETAILS_MAX)}`;
  assert.equal(needsBiosDetails(message), true);
  const bios = biosStatus({
    ...EMPTY_BIOS,
    main: { name: 'neocd.zip', sizeText: '128 KiB' },
    mainError: message,
    mainErrorAlwaysInline: true,
  });
  assert.equal(bios.details.length, 0);
  assert.equal(bios.text.includes(message), true);
  assert.equal(bios.text.includes(BIOS_DETAILS_POINTER), false);
});

test('main and second BIOS details share one details block', () => {
  const main = 'main BIOS problem: found: 000-lo.lo';
  const second = 'second BIOS problem: found: sm1.sm1';
  const bios = biosStatus({
    ...EMPTY_BIOS,
    main: { name: 'neocd.zip', sizeText: '128 KiB' },
    second: { name: 'neocdz.zip', sizeText: '64 KiB' },
    mainError: main,
    secondError: second,
  });
  assert.equal(bios.details.length, 2);
  assert.deepEqual(
    bios.details.map((detail) => detail.slot),
    ['bios', 'bios2'],
  );
  assert.equal(occurrences(bios.text, BIOS_DETAILS_POINTER), 1);
});

test('second BIOS without main and a stray note: each part appears once', () => {
  const note = '“kof98.neo” looks like a game, not a BIOS. Use the ROM row for it.';
  const bios = biosStatus({
    ...EMPTY_BIOS,
    second: { name: 'neocdz.zip', sizeText: '64 KiB' },
    note,
  });
  assert.equal(bios.tone, 'error');
  assert.equal(occurrences(bios.text, 'neocdz.zip'), 1);
  assert.equal(occurrences(bios.text, '(second BIOS)'), 1);
  assert.equal(occurrences(bios.text, MAIN_BIOS_MISSING_TEXT), 1);
  assert.equal(occurrences(bios.text, note), 1);
  assert.equal(bios.details.length, 0);
});
