/**
 * CD BIOS archive validation (`normalizeBiosZip` in `engine/src/geolith.disc.ts`).
 *
 * Every BIOS archive must be a flat MAME set. The engine used to unwrap a zip
 * that only contained another zip; it no longer does, so a wrapper now fails
 * the same member check with the same message.
 *
 * The zip writer is local on purpose: `tests/browser/helpers.mjs` imports
 * Playwright and cannot be loaded by a plain `node --test` run.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import {
  normalizeBiosZip,
  readZipEntries,
} from '../../engine/src/geolith.disc.ts';

/** Minimal stored (uncompressed) zip; enough for the engine's zip reader. */
function storeZip(members) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, data = Buffer.alloc(0)] of members) {
    const nameBytes = Buffer.from(name);
    const content = Buffer.from(data);
    const checksum = crc32(content) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, content);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory header
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10); // store
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42); // local header offset
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + content.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory
  eocd.writeUInt16LE(members.length, 8);
  eocd.writeUInt16LE(members.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, eocd]));
}

const flatCdzZip = () =>
  storeZip([
    ['neocd.bin', Buffer.alloc(0x20000)],
    ['000-lo.lo', Buffer.alloc(0x10000)],
  ]);

const nestedBiosZip = () => storeZip([['neocdz.zip', flatCdzZip()]]);

/** Matcher that records the rejection message for the assertions below. */
function memberError(missing, found, archive) {
  return (error) => {
    assert.match(error.message, /^geolith: BIOS member\(s\) /);
    assert.ok(
      error.message.includes(`missing for system "cdz"`),
      `system missing from: ${error.message}`,
    );
    assert.ok(
      error.message.includes(`BIOS member(s) ${missing.join(', ')}`),
      `missing list "${missing.join(', ')}" not in: ${error.message}`,
    );
    assert.ok(
      error.message.includes(`expected a MAME ${archive}`),
      `expected archive missing from: ${error.message}`,
    );
    assert.ok(
      error.message.includes(`found: ${found}`),
      `found list missing from: ${error.message}`,
    );
    // The old error promised automatic unwrapping; that promise is gone.
    assert.doesNotMatch(error.message, /unwrapp/i);
    return true;
  };
}

test('cdz: a flat BIOS set passes and is returned unchanged', async () => {
  const zip = flatCdzZip();
  const result = await normalizeBiosZip(zip, 'cdz');
  assert.equal(result, zip);
  // The returned bytes still parse and carry the members the core wants.
  assert.deepEqual(
    readZipEntries(result)
      .map((entry) => entry.name)
      .sort(),
    ['000-lo.lo', 'neocd.bin'],
  );
});

test('cdz: an unreadable archive is rejected instead of accepted', async () => {
  // No end-of-central-directory record: the landing row must fail here, not
  // go green and leave the user with a generic "BIOS load failed" after Start.
  await assert.rejects(
    () => normalizeBiosZip(new Uint8Array(100), 'cdz'),
    /zip: no end-of-central-directory record/,
  );
});

test('cdz: a wrapper around one BIOS zip is rejected by the member check', async () => {
  await assert.rejects(
    () => normalizeBiosZip(nestedBiosZip(), 'cdz'),
    memberError(['neocd.bin', '000-lo.lo'], 'neocdz.zip', 'neocdz.zip'),
  );
});

test('cdz: a flat zip missing one member is rejected', async () => {
  const zip = storeZip([['neocd.bin', Buffer.alloc(0x20000)]]);
  await assert.rejects(
    () => normalizeBiosZip(zip, 'cdz'),
    memberError(['000-lo.lo'], 'neocd.bin', 'neocdz.zip'),
  );
});

test('cdz: a wrapper around two zips is rejected', async () => {
  const zip = storeZip([
    ['neocd.zip', flatCdzZip()],
    ['neocdz.zip', flatCdzZip()],
  ]);
  await assert.rejects(
    () => normalizeBiosZip(zip, 'cdz'),
    memberError(['neocd.bin', '000-lo.lo'], 'neocd.zip, neocdz.zip', 'neocdz.zip'),
  );
});

test('aux: 000-lo.lo alone passes and its absence fails', async () => {
  const aux = storeZip([['000-lo.lo', Buffer.alloc(0x10000)]]);
  assert.equal(await normalizeBiosZip(aux, 'cdz', 'aux'), aux);

  const zip = storeZip([['neocd.bin', Buffer.alloc(0x20000)]]);
  await assert.rejects(
    () => normalizeBiosZip(zip, 'cdz', 'aux'),
    memberError(['000-lo.lo'], 'neocd.bin', 'neocdz.zip'),
  );
});
