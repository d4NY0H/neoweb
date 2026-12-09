import test from 'node:test';
import assert from 'node:assert/strict';
import { scanlineLayout } from '../src/player/scanline-layout.ts';

const STAGE_AT_ORIGIN = { left: 0, top: 0 };

function layout(canvas, overrides = {}) {
  return scanlineLayout({
    stage: STAGE_AT_ORIGIN,
    canvas,
    intrinsicWidth: 304,
    intrinsicHeight: 224,
    devicePixelRatio: 2,
    enabled: true,
    ...overrides,
  });
}

test('304x224 at 2x: one period per source row, tile 2, 224 rows', () => {
  const result = layout({ left: 0, top: 0, width: 608, height: 448 });
  assert.equal(result.width, 608);
  assert.equal(result.height, 448);
  assert.equal(result.tile, 2);
  assert.equal(result.height / result.tile, 224);
  assert.equal(result.hidden, false);
});

test('304x224 at 4x: tile 4, still 224 rows', () => {
  const result = layout({ left: 0, top: 0, width: 1216, height: 896 });
  assert.equal(result.width, 1216);
  assert.equal(result.height, 896);
  assert.equal(result.tile, 4);
  assert.equal(result.height / result.tile, 224);
});

test('DPR boundary: tile 1 at DPR 1 is hidden, tile 2 at DPR 2 is visible', () => {
  const small = layout(
    { left: 0, top: 0, width: 304, height: 224 },
    { devicePixelRatio: 1 },
  );
  assert.equal(small.tile, 1);
  assert.equal(small.hidden, true);

  const boundary = layout(
    { left: 0, top: 0, width: 608, height: 448 },
    { devicePixelRatio: 2 },
  );
  assert.equal(boundary.tile, 2);
  assert.equal(boundary.hidden, false);

  const off = layout(
    { left: 0, top: 0, width: 608, height: 448 },
    { devicePixelRatio: 4, enabled: false },
  );
  assert.equal(off.hidden, true);
});

test('wider box letterboxes horizontally and stays centered', () => {
  const result = scanlineLayout({
    stage: { left: 10, top: 20 },
    canvas: { left: 30, top: 40, width: 800, height: 300 },
    intrinsicWidth: 320,
    intrinsicHeight: 240,
    devicePixelRatio: 1,
    enabled: true,
  });
  assert.equal(result.width, 400);
  assert.equal(result.height, 300);
  assert.equal(result.left, 220);
  assert.equal(result.top, 20);
  assert.equal(result.tile, 1.25);
});

test('taller box letterboxes vertically and stays centered', () => {
  const result = scanlineLayout({
    stage: { left: 0, top: 0 },
    canvas: { left: 0, top: 0, width: 400, height: 600 },
    intrinsicWidth: 320,
    intrinsicHeight: 240,
    devicePixelRatio: 1,
    enabled: true,
  });
  assert.equal(result.width, 400);
  assert.equal(result.height, 300);
  assert.equal(result.left, 0);
  assert.equal(result.top, 150);
});

test('304x224 in a taller 608x600 box: 76 px bars top and bottom', () => {
  const result = layout({ left: 0, top: 0, width: 608, height: 600 });
  assert.equal(result.width, 608);
  assert.equal(result.height, 448);
  assert.equal(result.top, 76);
  assert.equal(result.left, 0);
});
