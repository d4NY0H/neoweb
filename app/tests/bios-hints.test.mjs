/**
 * BIOS hint coverage.
 *
 * `biosHint()` is the only BIOS guidance on the landing page, so it must name
 * the archive and every member the pinned core actually loads. The README
 * BIOS table repeats the same names for the download instructions; without a
 * drift test the two would diverge silently.
 *
 * The member lists come from the pinned core: `geo_bios_load()` in `geo.c` for
 * the cartridge systems (the default US region here) and
 * `engine/src/geolith.disc.ts` for the CD systems. The Universe BIOS takes any
 * version: the engine hands the newest `uni-bios_*.rom` to the core under the
 * one name it loads.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GEOLITH_SYSTEMS } from '../src/engine-types.ts';
import { biosHint } from '../src/player/bios-members.ts';

/** The US-region hint per system, the landing page default. */
const SYSTEM_BIOS_HINTS = Object.fromEntries(
  GEOLITH_SYSTEMS.map((system) => [system, biosHint(system, 'us')]),
);

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');

/** Archive, required members and the README row that documents the system. */
const EXPECTED = {
  uni: {
    archive: 'neogeo.zip',
    members: ['uni-bios_*.rom', '000-lo.lo', 'sfix.sfix', 'sm1.sm1'],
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
    row: 'CD front loader',
  },
  cdt: {
    archive: 'neocd.zip',
    members: ['top-sp1.bin', '000-lo.lo'],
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
  return [expected.archive, ...expected.members];
}

/** Every data row in the README BIOS table. */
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
      return { label: cells[1], text: line, second: cells[3] ?? '' };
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

test('the Universe BIOS hint and README accept any version and drop the 4.0-only claim', () => {
  const hint = SYSTEM_BIOS_HINTS.uni;
  assert.match(hint, /any version/);
  assert.match(hint, /newest/);
  assert.doesNotMatch(hint, /uni-bios_4_0\.rom|4\.0|not supported|unsupported/i);
  const row = rows.find((candidate) => candidate.label === 'Universe BIOS');
  assert.doesNotMatch(row.text, /uni-bios_4_0\.rom/);
  assert.match(readme, /Any Universe BIOS version works/);
  assert.doesNotMatch(readme, /version 4\.0|4\.0 only|not supported/i);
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

test('cdf/cdt hints and README list only neocd.zip with 000-lo.lo, with no older-set or second-BIOS claim', () => {
  for (const [system, expected] of [
    ['cdf', EXPECTED.cdf],
    ['cdt', EXPECTED.cdt],
  ]) {
    const hint = SYSTEM_BIOS_HINTS[system];
    assert.match(hint, /neocd\.zip/, `${system}: ${hint}`);
    assert.match(hint, /000-lo\.lo/, `${system}: ${hint}`);
    assert.doesNotMatch(hint, /older/i, `${system}: ${hint}`);
    assert.doesNotMatch(hint, /neocdz\.zip/i, `${system}: ${hint}`);
    assert.doesNotMatch(hint, /second BIOS/i, `${system}: ${hint}`);

    const row = rows.find((candidate) => candidate.label === expected.row);
    assert.ok(row, `README has no BIOS row for ${expected.row}`);
    assert.match(row.text, /neocd\.zip/, expected.row);
    assert.match(row.text, /000-lo\.lo/, expected.row);
    assert.doesNotMatch(row.text, /older/i, expected.row);
    assert.doesNotMatch(row.text, /neocdz\.zip/i, expected.row);
    assert.doesNotMatch(row.text, /only if/i, expected.row);
    assert.equal(
      row.second,
      '',
      `${expected.row} README row must have an empty Second BIOS cell`,
    );
  }
});

test('README BIOS table lists a second BIOS only for The Irritating Maze', () => {
  for (const row of rows) {
    if (row.label === 'The Irritating Maze') {
      assert.match(row.second, /irrmaze\.zip/);
      assert.match(row.second, /236-bios\.sp1/);
    } else {
      assert.equal(
        row.second,
        '',
        `${row.label} README row must not list a second BIOS`,
      );
    }
  }
});

test('README and hints no longer claim older neocd.zip sets or the false paragraph', () => {
  assert.doesNotMatch(readme, /older .*neocd\.zip/i);
  assert.doesNotMatch(readme, /older sets also need/i);
  assert.doesNotMatch(readme, /only if `?000-lo\.lo`? is missing/i);
  assert.doesNotMatch(readme, /Current MAME `neocd\.zip` sets/);
  assert.doesNotMatch(readme, /All BIOS and game archives must be flat/i);
  for (const [system, hint] of Object.entries(SYSTEM_BIOS_HINTS)) {
    assert.doesNotMatch(hint, /older sets/i, `${system}: ${hint}`);
  }
});

test('no hint falls back to a vague "containing the BIOS" phrase', () => {
  for (const [system, hint] of Object.entries(SYSTEM_BIOS_HINTS)) {
    assert.doesNotMatch(hint, /containing (the )?BIOS/i, `${system}: ${hint}`);
  }
});

/** geo_bios_load(): the main BIOS ROM per cartridge system and region. */
const REGION_MEMBERS = {
  mvs: { us: 'sp-u2.sp1', jp: 'japan-j3.bin', eu: 'sp-s2.sp1', as: 'sp-45.sp1' },
  aes: { us: 'neo-epo.bin', jp: 'neo-po.bin', eu: 'neo-epo.bin', as: 'neo-epo.bin' },
};
const REGION_NAMES = { us: 'USA', jp: 'Japan', eu: 'Europe', as: 'Asia' };

test('MVS and AES hints name the BIOS ROM the core loads for each region', () => {
  for (const [system, members] of Object.entries(REGION_MEMBERS)) {
    for (const [region, member] of Object.entries(members)) {
      const hint = biosHint(system, region);
      assert.ok(hint.includes(member), `${system}/${region}: ${hint}`);
      assert.ok(hint.includes(`${REGION_NAMES[region]} region`), `${system}/${region}: ${hint}`);
      for (const other of Object.values(members)) {
        if (other !== member) assert.ok(!hint.includes(other), `${system}/${region} names ${other}`);
      }
    }
  }
});

test('the Universe BIOS and CD hints do not depend on the region', () => {
  for (const system of ['uni', 'cdf', 'cdt', 'cdz', 'cdu']) {
    for (const region of ['jp', 'eu', 'as']) {
      assert.equal(biosHint(system, region), biosHint(system, 'us'), `${system}/${region}`);
    }
  }
});

test('the README names every regional MVS/AES BIOS ROM', () => {
  for (const members of Object.values(REGION_MEMBERS)) {
    for (const member of Object.values(members)) {
      assert.ok(readme.includes(`\`${member}\``), `README does not name ${member}`);
    }
  }
  assert.match(readme, /Core\s+options → Region/);
  assert.doesNotMatch(readme, /always runs the US region/);
});
