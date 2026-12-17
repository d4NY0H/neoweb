/**
 * The SDK's `load()` up to the BIOS step, run on the shipped module with a
 * stand-in core and audio: which AudioContext a failed load closes, and which
 * system it infers from the BIOS zip.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from '../public/engine/geolith.sdk.js';
import { GEOLITH_SYSTEM_IDS } from '../public/engine/geolith.options.js';

const JS_URL =
  'data:text/javascript,export const createGeolithModule = async () => globalThis.__fakeCore();';

let core = { system: null, fail: false };
globalThis.__fakeCore = () => {
  if (core.fail) throw new Error('core failed to start');
  const heap = new Uint8Array(1 << 16);
  return new Proxy(
    {
      HEAPU8: heap,
      _malloc: () => 8,
      _geowasm_setup: (system) => {
        core.system = system;
      },
      // Every boot ends here: the system is chosen by now.
      _geowasm_load_bios: () => 0,
    },
    {
      // `then` must stay undefined, or awaiting the module would hang.
      get: (target, key) =>
        key in target ? target[key] : key === 'then' ? undefined : () => 0,
    },
  );
};

const contexts = [];
class FakeAudioContext {
  sampleRate = 48000;
  state = 'running';
  destination = {};
  addModuleError = null;
  audioWorklet = {
    addModule: async () => {
      if (this.addModuleError) throw this.addModuleError;
    },
  };
  constructor() {
    contexts.push(this);
  }
  createGain() {
    return { gain: {}, connect: (next) => next };
  }
  async close() {
    this.state = 'closed';
  }
}
globalThis.AudioContext = FakeAudioContext;
globalThis.AudioWorkletNode = class {
  port = {};
  connect(next) {
    return next;
  }
};

const canvasEl = {
  getContext: () => ({
    createImageData: () => ({}),
    getContextAttributes: () => null,
  }),
};

/** Central-directory zip of empty stored members, optionally as zip64. */
function zip(names, { zip64 = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const name of names) {
    const bytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(bytes.length, 26);
    locals.push(local, bytes);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(bytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, bytes);
    offset += 30 + bytes.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(zip64 ? 0xffff : names.length, 8);
  eocd.writeUInt16LE(zip64 ? 0xffff : names.length, 10);
  eocd.writeUInt32LE(zip64 ? 0xffffffff : directory.length, 12);
  eocd.writeUInt32LE(zip64 ? 0xffffffff : offset, 16);
  const tail = [eocd];
  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeBigUInt64LE(BigInt(names.length), 24);
    record.writeBigUInt64LE(BigInt(names.length), 32);
    record.writeBigUInt64LE(BigInt(directory.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + directory.length), 8);
    locator.writeUInt32LE(1, 16);
    tail.unshift(record, locator);
  }
  return new Uint8Array(Buffer.concat([...locals, directory, ...tail]));
}

function boot(bios, extra = {}) {
  return load({
    canvasEl,
    jsUrl: JS_URL,
    wasmUrl: 'unused.wasm',
    assets: { rom: new Uint8Array(1), bios },
    persist: null,
    ...extra,
  });
}

const CART_BIOS = ['sfix.sfix', 'sm1.sm1'];

test('a failed load closes the AudioContext the SDK created', async () => {
  core = { system: null, fail: false };
  contexts.length = 0;
  await assert.rejects(boot(zip(CART_BIOS)), /BIOS load failed/);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].state, 'closed');

  core.fail = true;
  await assert.rejects(boot(zip(CART_BIOS)), /core failed to start/);
  assert.equal(contexts[1].state, 'closed');
});

test('a failed load leaves the host AudioContext open', async () => {
  core = { system: null, fail: false };
  const host = new FakeAudioContext();
  await assert.rejects(boot(zip(CART_BIOS), { audioContext: host }), /BIOS load failed/);
  assert.equal(host.state, 'running');

  // The worklet step used to close any context.
  const blocked = new FakeAudioContext();
  blocked.addModuleError = new Error('addModule rejected');
  await assert.rejects(boot(zip(CART_BIOS), { audioContext: blocked }), /addModule rejected/);
  assert.equal(blocked.state, 'running');
});

for (const zip64 of [false, true]) {
  test(`the system is inferred whatever the member case (${zip64 ? 'zip64' : 'classic zip'})`, async () => {
    for (const [names, system] of [
      [['SFIX.SFIX', 'Sm1.Sm1'], 'mvs'],
      [['NEO-EPO.BIN'], 'aes'],
      [['sfix.sfix', 'sm1.sm1', 'Uni-BIOS_4_0.rom'], 'uni'],
    ]) {
      core = { system: null, fail: false };
      await assert.rejects(boot(zip(names, { zip64 })), /BIOS load failed/);
      assert.equal(core.system, GEOLITH_SYSTEM_IDS[system], names.join(', '));
    }
  });
}
