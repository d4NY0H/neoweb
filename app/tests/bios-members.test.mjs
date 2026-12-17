import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import {
  biosHasLoTables,
  biosSystemProblem,
  cartBiosRegionProblem,
  cartMainBiosMember,
  classifyBiosMembers,
  normalizeBiosMemberNames,
} from '../src/player/bios-members.ts';
import {
  biosZipHasMember,
  decideCdAuxBios,
  normalizeBiosZip,
  readZipEntries,
} from '../../engine/src/geolith.disc.ts';

/** Minimal stored (uncompressed) zip for the cross-check fixtures. */
function storeZip(members) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, data = Buffer.alloc(0)] of members) {
    const nameBytes = Buffer.from(name);
    const content = Buffer.from(data);
    const checksum = crc32(content) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, content);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + content.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(members.length, 8);
  eocd.writeUInt16LE(members.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, eocd]));
}

test('normalize: basename, lower-case, null becomes empty', () => {
  assert.deepEqual(normalizeBiosMemberNames(null), []);
  assert.deepEqual(
    normalizeBiosMemberNames(['ROMS/SP-S2.SP1', '000-lo.lo']),
    ['sp-s2.sp1', '000-lo.lo'],
  );
});

test('classifier: no markers, empty zip and 000-lo.lo alone are unknown', () => {
  assert.equal(classifyBiosMembers(null), 'unknown');
  assert.equal(classifyBiosMembers([]), 'unknown');
  assert.equal(classifyBiosMembers(['000-lo.lo']), 'unknown');
  assert.equal(classifyBiosMembers(['readme.txt', '000-lo.lo']), 'unknown');
});

test('classifier: partial sfix/sm1 and nested-only members are unknown', () => {
  assert.equal(classifyBiosMembers(['sfix.sfix']), 'unknown');
  assert.equal(classifyBiosMembers(['sm1.sm1']), 'unknown');
  assert.equal(classifyBiosMembers(['neogeo.zip']), 'unknown');
});

test('classifier: cartridge markers, including trimmed sets', () => {
  assert.equal(classifyBiosMembers(['sfix.sfix', 'sm1.sm1']), 'cart');
  assert.equal(classifyBiosMembers(['sp-s2.sp1']), 'cart');
  assert.equal(classifyBiosMembers(['sp1-jp.bin']), 'cart');
  assert.equal(classifyBiosMembers(['vs-bios.rom']), 'cart');
  assert.equal(classifyBiosMembers(['japan-j.bin']), 'cart');
  assert.equal(classifyBiosMembers(['neo-epo.bin']), 'cart');
  assert.equal(classifyBiosMembers(['neo-po.bin']), 'cart');
  assert.equal(classifyBiosMembers(['neodebug.rom']), 'cart');
  assert.equal(classifyBiosMembers(['uni-bios_4_0.rom']), 'cart');
  assert.equal(classifyBiosMembers(['sp1.jipan.1024']), 'cart');
});

test('classifier: CD roles and disc images', () => {
  assert.equal(classifyBiosMembers(['front-sp1.bin']), 'front');
  assert.equal(classifyBiosMembers(['top-sp1.bin']), 'front');
  assert.equal(classifyBiosMembers(['neocd.bin']), 'neocdz');
  assert.equal(classifyBiosMembers(['236-bios.sp1']), 'irrmaze');
  assert.equal(classifyBiosMembers(['game.cue']), 'disc');
  assert.equal(classifyBiosMembers(['game.iso']), 'disc');
  assert.equal(classifyBiosMembers(['game.chd']), 'disc');
});

test('classifier: upper-case and paths, precedence disc > front > cdz > irrmaze > cart', () => {
  assert.equal(classifyBiosMembers(['BIOS/TOP-SP1.BIN']), 'front');
  assert.equal(classifyBiosMembers(['bios/NEOCD.BIN']), 'neocdz');
  assert.equal(
    classifyBiosMembers(['game.cue', 'front-sp1.bin', 'sfix.sfix']),
    'disc',
  );
  assert.equal(
    classifyBiosMembers(['front-sp1.bin', 'sfix.sfix', 'neocd.bin']),
    'front',
  );
  assert.equal(classifyBiosMembers(['neocd.bin', 'sfix.sfix']), 'neocdz');
  assert.equal(
    classifyBiosMembers(['236-bios.sp1', 'sfix.sfix', 'sm1.sm1']),
    'irrmaze',
  );
});

test('000-lo.lo detection: exact-case basename, missing and null', () => {
  assert.equal(biosHasLoTables(['front-sp1.bin', '000-lo.lo']), true);
  assert.equal(biosHasLoTables(['BIOS/000-lo.lo']), true);
  assert.equal(biosHasLoTables(['BIOS/000-LO.LO']), false);
  assert.equal(biosHasLoTables(['000-LO.LO']), false);
  assert.equal(biosHasLoTables(['front-sp1.bin']), false);
  assert.equal(biosHasLoTables(['000-lo.lo.bak']), false);
  assert.equal(biosHasLoTables(null), false);
  assert.equal(biosHasLoTables([]), false);
});

test('000-lo.lo cross-check: landing predicate agrees with engine exact-case helper', async () => {
  const cases = [
    {
      members: [
        ['front-sp1.bin', Buffer.alloc(0x10000)],
        ['000-lo.lo', Buffer.alloc(0x10000)],
      ],
      expected: true,
    },
    {
      members: [
        ['front-sp1.bin', Buffer.alloc(0x10000)],
        ['000-LO.LO', Buffer.alloc(0x10000)],
      ],
      expected: false,
    },
    {
      members: [['front-sp1.bin', Buffer.alloc(0x10000)]],
      expected: false,
    },
    {
      members: [
        ['front-sp1.bin', Buffer.alloc(0x10000)],
        ['BIOS/000-lo.lo', Buffer.alloc(0x10000)],
      ],
      expected: true,
    },
  ];
  for (const fixture of cases) {
    const zip = storeZip(fixture.members);
    const names = readZipEntries(zip).map((entry) => entry.name);
    assert.equal(biosHasLoTables(names), fixture.expected);
    assert.equal(biosZipHasMember(zip, '000-lo.lo'), fixture.expected);
    // The main archive itself is valid for cdf either way; the decision is
    // whether the defensive auxiliary neocdz.zip fallback is needed.
    await normalizeBiosZip(zip, 'cdf', 'main');
    const decision = decideCdAuxBios('cdf', zip, false);
    assert.equal(decision.ok, fixture.expected);
    if (!fixture.expected) {
      assert.match(decision.message, /000-lo\.lo/);
      assert.match(decision.message, /neocdz\.zip/);
    }
  }
  assert.equal(
    (await decideCdAuxBios(
      'cdf',
      storeZip([['front-sp1.bin', Buffer.alloc(0x10000)]]),
      true,
    )).ok,
    true,
  );
});

test('problem: exact CD-BIOS message', () => {
  const message = '“neocd.zip” is a CD BIOS — switch Hardware to a CD system.';
  assert.equal(biosSystemProblem('neocd.zip', 'front', false), message);
  assert.equal(biosSystemProblem('neocd.zip', 'neocdz', false), message);
  assert.equal(biosSystemProblem('neocd.zip', 'front', true), null);
});

test('problem: exact no-cartridge-marker message', () => {
  assert.equal(
    biosSystemProblem('empty.zip', 'unknown', false),
    '“empty.zip” contains no cartridge BIOS ROMs — choose a MAME neogeo.zip or aes.zip.',
  );
  assert.equal(biosSystemProblem('empty.zip', 'unknown', true), null);
});

test('problem: exact disc-image message', () => {
  assert.equal(
    biosSystemProblem('game.zip', 'disc', false),
    '“game.zip” contains a disc image, not a BIOS.',
  );
  assert.equal(biosSystemProblem('game.zip', 'disc', true), null);
});

test('problem: cartridge and irrmaze BIOSes are accepted on both system kinds', () => {
  for (const isCd of [false, true]) {
    assert.equal(biosSystemProblem('neogeo.zip', 'cart', isCd), null);
    assert.equal(biosSystemProblem('irrmaze.zip', 'irrmaze', isCd), null);
  }
});

test('region BIOS: the member the core extracts per cartridge system and region', () => {
  assert.equal(cartMainBiosMember('mvs', 'us'), 'sp-u2.sp1');
  assert.equal(cartMainBiosMember('mvs', 'jp'), 'japan-j3.bin');
  assert.equal(cartMainBiosMember('mvs', 'eu'), 'sp-s2.sp1');
  assert.equal(cartMainBiosMember('mvs', 'as'), 'sp-45.sp1');
  assert.equal(cartMainBiosMember('aes', 'jp'), 'neo-po.bin');
  for (const region of ['us', 'eu', 'as']) {
    assert.equal(cartMainBiosMember('aes', region), 'neo-epo.bin');
  }
  assert.equal(cartMainBiosMember('uni', 'jp'), null);
  assert.equal(cartMainBiosMember('cdz', 'jp'), null);
});

test('region BIOS: a missing member is named with the system and region', () => {
  const mvsUs = ['sp-u2.sp1', '000-lo.lo', 'sfix.sfix', 'sm1.sm1'];
  assert.equal(cartBiosRegionProblem('neogeo.zip', mvsUs, 'mvs', 'us'), null);
  assert.equal(
    cartBiosRegionProblem('neogeo.zip', mvsUs, 'mvs', 'jp'),
    '“neogeo.zip” has no japan-j3.bin, the MVS BIOS for the Japan region — choose a MAME neogeo.zip that contains it, or change the region.',
  );
  // The core finds members at the root, case ignored.
  assert.equal(cartBiosRegionProblem('neogeo.zip', ['JAPAN-J3.BIN'], 'mvs', 'jp'), null);
  assert.notEqual(cartBiosRegionProblem('neogeo.zip', ['bios/japan-j3.bin'], 'mvs', 'jp'), null);
  assert.equal(cartBiosRegionProblem('aes.zip', ['neo-epo.bin'], 'aes', 'eu'), null);
  assert.match(
    cartBiosRegionProblem('aes.zip', ['neo-epo.bin'], 'aes', 'jp'),
    /has no neo-po\.bin, the AES BIOS for the Japan region — choose a MAME aes\.zip/,
  );
  // CD systems are checked by the engine member check instead.
  assert.equal(cartBiosRegionProblem('neocdz.zip', [], 'cdz', 'jp'), null);
});
