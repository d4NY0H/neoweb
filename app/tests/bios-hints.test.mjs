/**
 * BIOS hint coverage.
 *
 * `SYSTEM_BIOS_HINTS` is the only BIOS guidance on the landing page, so it must
 * name the archive and every member the pinned core actually loads. The README
 * BIOS table repeats the same names for the download instructions; without a
 * drift test the two would diverge silently.
 *
 * The member lists come from the pinned core: `geo_bios_load()` in `geo.c` for
 * the cartridge systems (US region, the app's fixed region) and
 * `engine/src/geolith.disc.ts` for the CD systems. The Universe BIOS is the
 * exception worth pinning: only 4.0 boots, because the core extracts
 * `uni-bios_4_0.rom` by name.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SYSTEM_BIOS_HINTS } from '../src/engine-types.ts';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');

/** Archive, required members and the README row that documents the system. */
const EXPECTED = {
  uni: {
    archive: 'neogeo.zip',
    members: ['uni-bios_4_0.rom', '000-lo.lo', 'sfix.sfix', 'sm1.sm1'],
    row: 'Universe BIOS',
  },
  mvs: {
    archive: 'neogeo.zip',
    members: ['sp-u2.sp1', '000-lo.lo', 'sfix.sfix', 'sm1.sm1'],
    row: 'MVS (US)',
  },
  aes: {
    archive: 'aes.zip',
    members: ['neo-epo.bin', '000-lo.lo'],
    row: 'AES (US)',
  },
  cdf: {
    archive: 'neocd.zip',
    members: ['front-sp1.bin', '000-lo.lo'],
    secondArchive: 'neocdz.zip',
    secondMembers: ['000-lo.lo'],
    row: 'CD front loader',
  },
  cdt: {
    archive: 'neocd.zip',
    members: ['top-sp1.bin', '000-lo.lo'],
    secondArchive: 'neocdz.zip',
    secondMembers: ['000-lo.lo'],
    row: 'CD top loader',
  },
  cdz: {
    archive: 'neocdz.zip',
    members: ['neocd.bin', '000-lo.lo'],
    row: 'CDZ',
  },
  cdu: {
    archive: 'neocdz.zip',
    members: ['uni-bioscd33.rom', '000-lo.lo'],
    row: 'CD Universe BIOS',
  },
};

/** Every archive and member the system needs, in one list. */
function expectedNames(expected) {
  return [
    expected.archive,
    ...expected.members,
    ...(expected.secondArchive ? [expected.secondArchive] : []),
    ...(expected.secondMembers ?? []),
  ];
}

/** First cell of every data row in the README BIOS table. */
function readmeBiosRows() {
  const heading = '| System | BIOS zip and members | Second BIOS |';
  const start = readme.indexOf(heading);
  assert.notEqual(start, -1, 'README is missing the BIOS table heading');
  const end = readme.indexOf('\n\n', start);
  const table = readme.slice(start, end === -1 ? undefined : end);
  return table
    .split('\n')
    .filter((line) => line.startsWith('|') && line.endsWith('|'))
    .slice(2) // heading and separator
    .map((line) => {
      const cells = line.split('|').map((cell) => cell.trim());
      return { label: cells[1], text: line };
    });
}

const rows = readmeBiosRows();

for (const [system, expected] of Object.entries(EXPECTED)) {
  test(`${system} hint names ${expected.archive} and every required member`, () => {
    const hint = SYSTEM_BIOS_HINTS[system];
    assert.ok(hint, `missing hint for ${system}`);
    for (const name of expectedNames(expected)) {
      assert.ok(hint.includes(name), `${system} hint does not name ${name}: ${hint}`);
    }
  });

  test(`${system} README row names the same archive and members`, () => {
    const row = rows.find((candidate) => candidate.label === expected.row);
    assert.ok(row, `README has no BIOS row for ${expected.row}`);
    for (const name of expectedNames(expected)) {
      assert.ok(
        row.text.includes(name),
        `${expected.row} README row does not name ${name}`,
      );
    }
  });
}

test('the Universe BIOS hint pins 4.0 and rejects other versions', () => {
  const hint = SYSTEM_BIOS_HINTS.uni;
  assert.match(hint, /uni-bios_4_0\.rom/);
  assert.match(hint, /4\.0/);
  assert.match(hint, /not supported|unsupported/i);
});

test('the README states the US region and the 4.0-only Universe BIOS', () => {
  assert.match(readme, /always runs the US region/);
  assert.match(readme, /4\.0/);
  assert.match(readme, /not supported|unsupported/i);
});

test('the Irritating Maze README row names the main and auxiliary members', () => {
  const row = rows.find((candidate) => candidate.label === 'The Irritating Maze');
  assert.ok(row, 'README has no row for The Irritating Maze');
  // The same MVS main set as the MVS row, plus the auxiliary BIOS.
  for (const name of ['neogeo.zip', 'sp-u2.sp1', '000-lo.lo', 'sfix.sfix', 'sm1.sm1']) {
    assert.ok(row.text.includes(name), `Irritating Maze row does not name ${name}`);
  }
  assert.ok(row.text.includes('irrmaze.zip'));
  assert.ok(row.text.includes('236-bios.sp1'));
});

test('cdf/cdt hints and README list current 000-lo.lo sets and older second-BIOS sets', () => {
  for (const [system, expected] of [
    ['cdf', EXPECTED.cdf],
    ['cdt', EXPECTED.cdt],
  ]) {
    const hint = SYSTEM_BIOS_HINTS[system];
    assert.match(hint, /current MAME neocd\.zip/i, `${system}: ${hint}`);
    assert.match(hint, /older/i, `${system}: ${hint}`);
    assert.match(hint, /neocdz\.zip/, `${system}: ${hint}`);

    const row = rows.find((candidate) => candidate.label === expected.row);
    assert.ok(row, `README has no BIOS row for ${expected.row}`);
    assert.match(row.text, /current MAME/i, expected.row);
    assert.match(row.text, /missing/i, expected.row);
    assert.match(row.text, /neocdz\.zip/, expected.row);
  }
});

test('no hint falls back to a vague "containing the BIOS" phrase', () => {
  for (const [system, hint] of Object.entries(SYSTEM_BIOS_HINTS)) {
    assert.doesNotMatch(hint, /containing (the )?BIOS/i, `${system}: ${hint}`);
  }
});
