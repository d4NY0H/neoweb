import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BIOS_CHECK_UNAVAILABLE_TEXT,
  BIOS_DETAILS_POINTER,
  BIOS_INSPECT_UNAVAILABLE_TEXT,
  IGNORED_BIOS_NOTE_TEXT,
  biosRowNote,
  biosStatus,
  ignoredBiosNote,
  needsBiosDetails,
} from '../src/views/landing-status.ts';

const STRAY_NOTE =
  '“kof98.neo” looks like a game, not a BIOS. Use the ROM row for it.';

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

function occurrences(text, needle) {
  return text.split(needle).length - 1;
}

test('unavailable BIOS check message is exact and stays inline', () => {
  assert.equal(
    BIOS_CHECK_UNAVAILABLE_TEXT,
    'BIOS check unavailable — the engine BIOS helper did not load. Reload the page.',
  );
  assert.equal(needsBiosDetails(BIOS_CHECK_UNAVAILABLE_TEXT), false);

  const bios = biosStatus({
    ...EMPTY_BIOS,
    main: { name: 'neocd.zip', sizeText: '1.0 MB' },
    mainError: BIOS_CHECK_UNAVAILABLE_TEXT,
    mainErrorAlwaysInline: true,
  });
  assert.equal(bios.tone, 'error');
  assert.equal(occurrences(bios.text, BIOS_CHECK_UNAVAILABLE_TEXT), 1);
  assert.equal(bios.text.includes(BIOS_DETAILS_POINTER), false);
  assert.equal(bios.details.length, 0);
});

test('inspect-unavailable BIOS message is exact and stays inline', () => {
  assert.equal(
    BIOS_INSPECT_UNAVAILABLE_TEXT,
    'BIOS check unavailable — the BIOS zip could not be inspected. Choose another zip or reload the page.',
  );
  assert.equal(needsBiosDetails(BIOS_INSPECT_UNAVAILABLE_TEXT), false);
});

test('ignored-duplicate note: empty pick has no note', () => {
  assert.equal(ignoredBiosNote([]), null);
});

test('ignored-duplicate note: one name', () => {
  assert.equal(
    ignoredBiosNote(['a.zip']),
    '“a.zip” ignored — a zip for the same BIOS role is already selected.',
  );
  assert.equal(
    ignoredBiosNote(['a.zip']),
    `“a.zip” ${IGNORED_BIOS_NOTE_TEXT}`,
  );
});

test('ignored-duplicate note: two names are quoted and joined once', () => {
  assert.equal(
    ignoredBiosNote(['a.zip', 'b.zip']),
    '“a.zip”, “b.zip” ignored — a zip for the same BIOS role is already selected.',
  );
  assert.equal(occurrences(ignoredBiosNote(['a.zip', 'b.zip']), 'ignored'), 1);
});

test('row note combines a stray note and ignored duplicates without repetition', () => {
  const note = biosRowNote(STRAY_NOTE, ['a.zip']);
  assert.ok(note);
  assert.equal(occurrences(note, STRAY_NOTE), 1);
  assert.equal(occurrences(note, '“a.zip” ignored'), 1);
  assert.equal(
    note,
    `${STRAY_NOTE} “a.zip” ${IGNORED_BIOS_NOTE_TEXT}`,
  );

  // The no-usable-pick branch has the stray note only.
  assert.equal(biosRowNote(STRAY_NOTE, []), STRAY_NOTE);
  assert.equal(biosRowNote(null, []), null);
});
