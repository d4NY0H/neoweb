/**
 * Universe BIOS version choice and the in-memory member rename.
 *
 * The core's `geo_bios_load()` extracts exactly `uni-bios_4_0.rom`. Any
 * version in the user's archive is valid: the engine (`prepareUniBiosZip`)
 * picks the newest and hands it over under that name in a copy of the zip.
 * The app mirrors the choice (`newestUniBios` in `bios-members.ts`) for
 * detection, the landing check and save-state records; both are checked to
 * agree here.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  cartBiosRegionProblem,
  newestUniBios as appNewestUniBios,
} from '../src/player/bios-members.ts';
import {
  UNI_BIOS_CORE_MEMBER,
  newestUniBios,
  parseUniBiosMember,
  prepareUniBiosZip,
  readZipEntries,
  readZipEntryBytes,
} from '../../engine/src/geolith.disc.ts';

/**
 * Minimal zip writer. `deflate: true` stores a member deflated and adds a
 * data descriptor (flag bit 3), the layout many zip tools write.
 */
function makeZip(members) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data, deflate = false } of members) {
    const nameBytes = Buffer.from(name);
    const content = Buffer.from(data);
    const packed = deflate ? deflateRawSync(content) : content;
    const checksum = crc32(content) >>> 0;
    const flags = deflate ? 0x0008 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    if (!deflate) {
      local.writeUInt32LE(checksum, 14);
      local.writeUInt32LE(packed.length, 18);
      local.writeUInt32LE(content.length, 22);
    }
    local.writeUInt16LE(nameBytes.length, 26);
    const descriptor = Buffer.alloc(deflate ? 16 : 0);
    if (deflate) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(checksum, 4);
      descriptor.writeUInt32LE(packed.length, 8);
      descriptor.writeUInt32LE(content.length, 12);
    }
    localParts.push(local, nameBytes, packed, descriptor);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += 30 + nameBytes.length + packed.length + descriptor.length;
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

const rom = (tag, size = 4096) => {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + tag.charCodeAt(i % tag.length)) & 0xff;
  return bytes;
};

/** The MAME neogeo.zip Universe BIOS members, 1.0 to 4.0, shuffled. */
const MAME_UNI_NAMES = [
  'uni-bios_2_3o.rom',
  'uni-bios_1_0.rom',
  'uni-bios_4_0.rom',
  'uni-bios_1_2o.rom',
  'uni-bios_3_3.rom',
  'uni-bios_1_2.rom',
  'uni-bios_2_3.rom',
  'uni-bios_3_0.rom',
  'uni-bios_1_1.rom',
  'uni-bios_3_1.rom',
  'uni-bios_1_3.rom',
  'uni-bios_3_2.rom',
  'uni-bios_2_0.rom',
  'uni-bios_2_1.rom',
  'uni-bios_2_2.rom',
];

const CASES = [
  { names: MAME_UNI_NAMES, label: '4.0' },
  { names: MAME_UNI_NAMES.filter((n) => n !== 'uni-bios_4_0.rom'), label: '3.3' },
  { names: ['uni-bios_3_0.rom', 'uni-bios_3_2.rom', 'sfix.sfix'], label: '3.2' },
  { names: ['uni-bios_2_3o.rom', 'uni-bios_2_3.rom'], label: '2.3' },
  { names: ['uni-bios_2_3.rom', 'uni-bios_2_3o.rom'], label: '2.3' },
  { names: ['uni-bios_2_3o.rom', 'uni-bios_2_2.rom'], label: '2.3o' },
  { names: ['uni-bios_1_2o.rom'], label: '1.2o' },
  // A future release is picked without a code change.
  { names: ['uni-bios_4_0.rom', 'uni-bios_4_1.rom'], label: '4.1' },
  { names: ['uni-bios_4_10.rom', 'uni-bios_4_9.rom'], label: '4.10' },
  { names: ['UNI-BIOS_3_3.ROM', 'uni-bios_3_1.rom'], label: '3.3' },
  // The core looks at the archive root only; the CD Universe BIOS is not one.
  { names: ['bios/uni-bios_4_0.rom', 'uni-bios_3_3.rom'], label: '3.3' },
  { names: ['bios/uni-bios_4_0.rom'], label: null },
  { names: ['uni-bioscd33.rom', '000-lo.lo'], label: null },
  { names: ['sp-u2.sp1', 'sfix.sfix', 'sm1.sm1'], label: null },
  { names: [], label: null },
];

test('newest Universe BIOS: major, minor, plain beats older build, root only', () => {
  for (const { names, label } of CASES) {
    assert.equal(newestUniBios(names)?.label ?? null, label, names.join(', '));
  }
});

test('the app picks the same Universe BIOS as the engine', () => {
  for (const { names } of CASES) {
    const engine = newestUniBios(names);
    const app = appNewestUniBios(names);
    assert.deepEqual(app, engine, names.join(', '));
  }
  assert.equal(appNewestUniBios(null), null);
});

test('member parser keeps the stored name and flags older builds', () => {
  assert.deepEqual(parseUniBiosMember('uni-bios_2_3o.rom'), {
    member: 'uni-bios_2_3o.rom',
    major: 2,
    minor: 3,
    older: true,
    label: '2.3o',
  });
  assert.equal(parseUniBiosMember('uni-bios_4_0.zip'), null);
  assert.equal(parseUniBiosMember('uni-bios_4.rom'), null);
});

function cartSet(uniNames, { deflate = false } = {}) {
  return makeZip([
    ...uniNames.map((name) => ({ name, data: rom(name), deflate })),
    { name: '000-lo.lo', data: rom('lo', 2048), deflate },
    { name: 'sfix.sfix', data: rom('sfix'), deflate },
    { name: 'sm1.sm1', data: rom('sm1'), deflate },
  ]);
}

async function memberBytes(zip, name) {
  const entry = readZipEntries(zip).find((e) => e.name === name);
  assert.ok(entry, `missing ${name}`);
  return Buffer.from(await readZipEntryBytes(zip, entry));
}

test('4.0 present: the archive is passed through untouched', () => {
  const zip = cartSet(['uni-bios_3_3.rom', 'uni-bios_4_0.rom']);
  const prepared = prepareUniBiosZip(zip);
  assert.equal(prepared.zip, zip);
  assert.equal(prepared.bios.label, '4.0');
});

for (const deflate of [false, true]) {
  test(`3.3 only (${deflate ? 'deflate + data descriptor' : 'stored'}): renamed copy, original unchanged`, async () => {
    const zip = cartSet(['uni-bios_3_1.rom', 'uni-bios_3_3.rom'], { deflate });
    const before = Buffer.from(zip);
    const prepared = prepareUniBiosZip(zip);
    assert.equal(prepared.bios.label, '3.3');
    assert.notEqual(prepared.zip, zip);
    assert.deepEqual(Buffer.from(zip), before, 'the caller buffer must not change');

    const names = readZipEntries(prepared.zip).map((e) => e.name);
    assert.deepEqual(names, [
      'uni-bios_3_1.rom',
      UNI_BIOS_CORE_MEMBER,
      '000-lo.lo',
      'sfix.sfix',
      'sm1.sm1',
    ]);
    // The renamed member carries the 3.3 bytes; the rest are unchanged.
    assert.deepEqual(await memberBytes(prepared.zip, UNI_BIOS_CORE_MEMBER), rom('uni-bios_3_3.rom'));
    assert.deepEqual(await memberBytes(prepared.zip, 'sfix.sfix'), rom('sfix'));
    assert.deepEqual(await memberBytes(prepared.zip, '000-lo.lo'), rom('lo', 2048));
    for (const entry of readZipEntries(prepared.zip)) {
      assert.equal(entry.flags & 0x0008, 0, 'sizes are in the headers, no data descriptor');
    }
  });
}

test('a newer version replaces the 4.0 member, which is left out', async () => {
  const zip = cartSet(['uni-bios_4_0.rom', 'uni-bios_4_1.rom']);
  const prepared = prepareUniBiosZip(zip);
  assert.equal(prepared.bios.label, '4.1');
  const names = readZipEntries(prepared.zip).map((e) => e.name);
  assert.equal(names.filter((n) => n.toLowerCase() === UNI_BIOS_CORE_MEMBER).length, 1);
  assert.deepEqual(await memberBytes(prepared.zip, UNI_BIOS_CORE_MEMBER), rom('uni-bios_4_1.rom'));
});

test('no Universe BIOS: a clear error that lists what was found', () => {
  const zip = makeZip([
    { name: 'sp-u2.sp1', data: rom('sp') },
    { name: 'sfix.sfix', data: rom('sfix') },
  ]);
  assert.throws(() => prepareUniBiosZip(zip), /no Universe BIOS \(uni-bios_\*\.rom\).*found: sp-u2\.sp1, sfix\.sfix/);
});

test('landing check: uni accepts any version and names the missing Universe BIOS', () => {
  assert.equal(cartBiosRegionProblem('neogeo.zip', ['uni-bios_3_3.rom'], 'uni', 'us'), null);
  assert.equal(cartBiosRegionProblem('neogeo.zip', ['uni-bios_2_3o.rom'], 'uni', 'jp'), null);
  assert.match(
    cartBiosRegionProblem('neogeo.zip', ['sp-u2.sp1', 'sfix.sfix', 'sm1.sm1'], 'uni', 'us'),
    /has no Universe BIOS \(uni-bios_\*\.rom\)/,
  );
  // Not at the root: the core would not find it.
  assert.notEqual(
    cartBiosRegionProblem('neogeo.zip', ['bios/uni-bios_4_0.rom'], 'uni', 'us'),
    null,
  );
});
