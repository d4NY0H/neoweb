import test from 'node:test';
import assert from 'node:assert/strict';
import {
  biosSystemProblem,
  classifyBiosMembers,
  normalizeBiosMemberNames,
} from '../src/player/bios-members.ts';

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
