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
  biosZipHasMember,
  decideCdAuxBios,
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
function memberError(missing, found, archive, system = 'cdz') {
  return (error) => {
    assert.match(error.message, /^geolith: BIOS member\(s\) /);
    assert.ok(
      error.message.includes(`missing for system "${system}"`),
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

test('biosZipHasMember: exact-case basename match, missing and unreadable false', () => {
  const withLo = storeZip([
    ['front-sp1.bin', Buffer.alloc(0x10000)],
    ['000-lo.lo', Buffer.alloc(0x10000)],
  ]);
  assert.equal(biosZipHasMember(withLo, '000-lo.lo'), true);
  assert.equal(
    biosZipHasMember(storeZip([['dir/000-lo.lo', Buffer.alloc(0x10000)]]), '000-lo.lo'),
    true,
  );
  const wrongCase = storeZip([
    ['front-sp1.bin', Buffer.alloc(0x10000)],
    ['000-LO.LO', Buffer.alloc(0x10000)],
  ]);
  assert.equal(biosZipHasMember(wrongCase, '000-lo.lo'), false);
  assert.equal(
    biosZipHasMember(storeZip([['front-sp1.bin', Buffer.alloc(0x10000)]]), '000-lo.lo'),
    false,
  );
  assert.equal(biosZipHasMember(new Uint8Array(100), '000-lo.lo'), false);
  assert.equal(biosZipHasMember(new Uint8Array(0), '000-lo.lo'), false);
});

test('cdf/cdt: exact 000-lo.lo in main is accepted alone; wrong case is not', async () => {
  const currentMain = storeZip([
    ['front-sp1.bin', Buffer.alloc(0x10000)],
    ['000-lo.lo', Buffer.alloc(0x10000)],
  ]);
  await normalizeBiosZip(currentMain, 'cdf', 'main');
  assert.deepEqual(decideCdAuxBios('cdf', currentMain, false), {
    ok: true,
    loadAux: false,
  });

  const topMain = storeZip([
    ['top-sp1.bin', Buffer.alloc(0x10000)],
    ['000-lo.lo', Buffer.alloc(0x10000)],
  ]);
  await normalizeBiosZip(topMain, 'cdt', 'main');
  assert.deepEqual(decideCdAuxBios('cdt', topMain, false), {
    ok: true,
    loadAux: false,
  });

  // Engine path is exact-case: 000-LO.LO does not satisfy l0, and a cdz set
  // with only 000-LO.LO is rejected by normalizeBiosZip's member check.
  const wrongCaseMain = storeZip([
    ['front-sp1.bin', Buffer.alloc(0x10000)],
    ['000-LO.LO', Buffer.alloc(0x10000)],
  ]);
  await normalizeBiosZip(wrongCaseMain, 'cdf', 'main');
  assert.equal(biosZipHasMember(wrongCaseMain, '000-lo.lo'), false);
  const missing = decideCdAuxBios('cdf', wrongCaseMain, false);
  assert.equal(missing.ok, false);
  assert.match(missing.message, /000-lo\.lo/);
  assert.match(missing.message, /neocdz\.zip/);
  assert.match(missing.message, /assets\.bios2/);

  const wrongCaseCdz = storeZip([
    ['neocd.bin', Buffer.alloc(0x20000)],
    ['000-LO.LO', Buffer.alloc(0x10000)],
  ]);
  await assert.rejects(
    () => normalizeBiosZip(wrongCaseCdz, 'cdz'),
    memberError(['000-lo.lo'], 'neocd.bin, 000-LO.LO', 'neocdz.zip'),
  );
});

test('cdf/cdt decision: old main needs aux, aux supplies and is validated', async () => {
  const oldMain = storeZip([['front-sp1.bin', Buffer.alloc(0x10000)]]);
  const aux = storeZip([['000-lo.lo', Buffer.alloc(0x10000)]]);
  await normalizeBiosZip(oldMain, 'cdf', 'main');
  assert.deepEqual(decideCdAuxBios('cdf', oldMain, false), {
    ok: false,
    message:
      'geolith: the CD front/top loaders need 000-lo.lo — the main neocd.zip does not contain it; pass assets.bios2 = neocdz.zip (or use a current MAME neocd.zip that includes 000-lo.lo)',
  });
  assert.deepEqual(decideCdAuxBios('cdf', oldMain, true), {
    ok: true,
    loadAux: true,
  });
  assert.equal(await normalizeBiosZip(aux, 'cdf', 'aux'), aux);

  // Aux still must contain exact-case 000-lo.lo, even when main already has it.
  const currentMain = storeZip([
    ['front-sp1.bin', Buffer.alloc(0x10000)],
    ['000-lo.lo', Buffer.alloc(0x10000)],
  ]);
  assert.deepEqual(decideCdAuxBios('cdf', currentMain, true), {
    ok: true,
    loadAux: true,
  });
  const badAux = storeZip([['front-sp1.bin', Buffer.alloc(0x10000)]]);
  await assert.rejects(
    () => normalizeBiosZip(badAux, 'cdf', 'aux'),
    memberError(['000-lo.lo'], 'front-sp1.bin', 'neocdz.zip', 'cdf'),
  );
});

test('cdf/cdt decision leaves other systems unaffected', () => {
  const main = storeZip([['front-sp1.bin', Buffer.alloc(0x10000)]]);
  for (const system of ['cdz', 'cdu', 'mvs', 'aes', 'uni']) {
    assert.deepEqual(decideCdAuxBios(system, main, false), {
      ok: true,
      loadAux: false,
    });
    assert.deepEqual(decideCdAuxBios(system, main, true), {
      ok: true,
      loadAux: false,
    });
  }
});
