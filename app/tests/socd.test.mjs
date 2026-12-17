import assert from 'node:assert/strict';
import test from 'node:test';
import { hasDirections, neutralizeOpposites } from '../../engine/src/geolith.socd.ts';

const UP = 0x1;
const DOWN = 0x2;
const LEFT = 0x4;
const RIGHT = 0x8;
const BUTTONS = 0x3f0;

test('opposite directions cancel each other', () => {
  assert.equal(neutralizeOpposites(LEFT | RIGHT), 0);
  assert.equal(neutralizeOpposites(UP | DOWN), 0);
  assert.equal(neutralizeOpposites(UP | DOWN | LEFT | RIGHT), 0);
});

test('the other axis and the buttons stay', () => {
  assert.equal(neutralizeOpposites(LEFT | RIGHT | UP | 0x10), UP | 0x10);
  assert.equal(neutralizeOpposites(UP | DOWN | LEFT | BUTTONS), LEFT | BUTTONS);
});

test('no joystick mask can carry both directions of a pair', () => {
  for (let mask = 0; mask <= 0x3ff; mask++) {
    const out = neutralizeOpposites(mask);
    assert.notEqual(out & (UP | DOWN), UP | DOWN);
    assert.notEqual(out & (LEFT | RIGHT), LEFT | RIGHT);
    assert.equal(out & ~0xf, mask & ~0xf);
    const vertical = mask & (UP | DOWN);
    if (vertical !== (UP | DOWN)) assert.equal(out & (UP | DOWN), vertical);
  }
});

test('only the joystick and V-Liner panels are filtered', () => {
  assert.equal(hasDirections('js'), true);
  assert.equal(hasDirections('vliner'), true);
  // Bits 0-3 are not directions there.
  assert.equal(hasDirections('mahjong'), false);
  assert.equal(hasDirections('irrmaze'), false);
});
