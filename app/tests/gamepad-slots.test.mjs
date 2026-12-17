/**
 * Controller to player slot assignment (review no. 7): the lowest free slot
 * when first seen, kept until the controller disconnects.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { GamepadSlots } from '../src/player/gamepad-slots.ts';

const pad = (id, connected = true) => ({ id, connected });
const ids = (slots) => slots.map((entry) => entry?.id ?? null);

test('a lone controller on any browser index is player 1', () => {
  for (let index = 0; index < 4; index++) {
    const pads = [null, null, null, null];
    pads[index] = pad('a');
    assert.deepEqual(ids(new GamepadSlots().assign(pads)), ['a', null, null, null]);
  }
});

test('controllers take the lowest free slot in the order they are first seen', () => {
  const slots = new GamepadSlots();
  const a = pad('a');
  const b = pad('b');
  assert.deepEqual(ids(slots.assign([null, null, a, null])), ['a', null, null, null]);
  // b has the lower browser index but came second.
  assert.deepEqual(ids(slots.assign([b, null, a, null])), ['a', 'b', null, null]);
});

test('player 2 does not move up when player 1 disconnects', () => {
  const slots = new GamepadSlots();
  const a = pad('a');
  const b = pad('b');
  slots.assign([a, b]);
  assert.deepEqual(ids(slots.assign([null, b])), [null, 'b', null, null]);
  assert.deepEqual(ids(slots.assign([pad('a', false), b])), [null, 'b', null, null]);
  // The next controller fills the free slot.
  assert.deepEqual(ids(slots.assign([null, b, pad('c')])), ['c', 'b', null, null]);
});

test('a different controller on a reused index is a new controller', () => {
  const slots = new GamepadSlots();
  slots.assign([pad('a'), pad('b')]);
  // a was swapped for c between two polls: c takes the freed slot.
  assert.deepEqual(ids(slots.assign([pad('c'), pad('b')])), ['c', 'b', null, null]);
});

test('the current pad object is returned, not the first one seen', () => {
  const slots = new GamepadSlots();
  slots.assign([pad('a')]);
  const snapshot = pad('a');
  assert.equal(slots.assign([snapshot])[0], snapshot);
});

test('a fifth controller waits until a slot is free', () => {
  const slots = new GamepadSlots();
  const all = ['a', 'b', 'c', 'd', 'e'].map((id) => pad(id));
  assert.deepEqual(ids(slots.assign(all)), ['a', 'b', 'c', 'd']);
  all[1] = null;
  assert.deepEqual(ids(slots.assign(all)), ['a', 'e', 'c', 'd']);
});
