/**
 * .neo size check in the shim (geowasm_load_rom).
 *
 * Upstream geo_neo_load ignores the buffer size and aliases every ROM region
 * into it, so a truncated file made the core read past its end. The shim now
 * checks the 4096-byte header and the summed region sizes first. These tests
 * run the shipped wasm (app/public/engine) in Node; the refused images never
 * reach the core, and the accepted ones have all-zero or tiny regions.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const engineDir = path.join(repoRoot, 'app/public/engine');

const NOT_NEO = 1;
const TRUNCATED = 2;

async function loadModule() {
  // The app package is "type": "module"; require() the classic Emscripten
  // loader through a .cjs copy and resolve the wasm from the engine folder.
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'neoweb-neo-load-'));
  const loader = path.join(temporary, 'geolith.cjs');
  fs.copyFileSync(path.join(engineDir, 'geolith.js'), loader);
  try {
    const createGeolithModule = createRequire(import.meta.url)(loader);
    const mod = await createGeolithModule({
      locateFile: (file) => path.join(engineDir, file),
      print: () => {},
      printErr: () => {},
    });
    mod._geowasm_setup(1, 0, 48000, 1);
    return mod;
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

const mod = await loadModule();

function neo(size, regions = []) {
  const bytes = Buffer.alloc(size);
  bytes.write('NEO\x01', 0, 'binary');
  regions.forEach((value, index) => bytes.writeUInt32LE(value, 4 + index * 4));
  return bytes;
}

function load(bytes) {
  const ptr = mod._malloc(bytes.length);
  mod.HEAPU8.set(bytes, ptr);
  // Accepted images stay aliased by the core, so the buffer is not freed.
  const ok = mod._geowasm_load_rom(ptr, bytes.length);
  return { ok, reason: mod._geowasm_load_rom_error() };
}

test('an image that holds every region it lists loads', () => {
  assert.deepEqual(load(neo(0x1000)), { ok: 1, reason: 0 });
  assert.deepEqual(load(neo(0x1000 + 0x60, [0x10, 0x10, 0x10, 0x10, 0x10, 0x10])), {
    ok: 1,
    reason: 0,
  });
  // Trailing bytes after the last region are allowed.
  assert.deepEqual(load(neo(0x2000, [0x800])), { ok: 1, reason: 0 });
});

test('a truncated image is refused before the core parses it', () => {
  assert.deepEqual(load(neo(0x2000, [0x1001])), { ok: 0, reason: TRUNCATED });
  // Each region counts, including the C ROM at the end.
  for (let index = 0; index < 6; index++) {
    const regions = [0, 0, 0, 0, 0, 0];
    regions[index] = 0x1001;
    assert.deepEqual(load(neo(0x2000, regions)), { ok: 0, reason: TRUNCATED }, `region ${index}`);
  }
});

test('region sizes that wrap a 32-bit sum are refused', () => {
  // 0xffffffff + 1 + 0x1000 header wraps to 0x1000 in 32-bit size_t.
  assert.deepEqual(load(neo(0x2000, [0xffffffff, 1])), { ok: 0, reason: TRUNCATED });
  assert.deepEqual(load(neo(0x2000, Array(6).fill(0xffffffff))), {
    ok: 0,
    reason: TRUNCATED,
  });
});

test('a short header or a wrong magic is not a .neo file', () => {
  assert.deepEqual(load(neo(0xfff)), { ok: 0, reason: NOT_NEO });
  const wrongMagic = neo(0x1000);
  wrongMagic[3] = 2;
  assert.deepEqual(load(wrongMagic), { ok: 0, reason: NOT_NEO });
  // A later valid load clears the reason again.
  assert.deepEqual(load(neo(0x1000)), { ok: 1, reason: 0 });
});

test('the SDK names the refusal reason', () => {
  const sdk = fs.readFileSync(path.join(repoRoot, 'engine/src/geolith.sdk.ts'), 'utf8');
  assert.match(sdk, /const reason = mod\._geowasm_load_rom_error\(\);/);
  assert.match(sdk, /reason === 2[\s\S]{0,80}\.neo file is truncated/);
  assert.match(sdk, /reason === 1[\s\S]{0,80}not a \.neo file/);
});
