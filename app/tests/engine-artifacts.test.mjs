/**
 * The main-thread engine modules committed under `app/public/engine/` are
 * build outputs of `engine/src`. Compile the sources into a temporary
 * directory and compare, so an edit without `make build-sdk` +
 * `npm run engine:sync-artifacts` (or a hand-edited artifact) cannot go
 * unnoticed. `geolith.js` and `geolith.wasm` come from Emscripten and are not
 * rebuilt here; only the ESM wrapper derived from the loader is checked.
 *
 * The compile needs the engine's own dependencies (`cd engine && npm ci`);
 * without them, as in the public copy before an install, it is skipped. The
 * release gate sets NEOWEB_REQUIRE_ENGINE_ARTIFACTS=1, which turns the missing
 * dependencies into a failure.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const engineDir = path.join(repoRoot, 'engine');
const shippedDir = path.join(repoRoot, 'app/public/engine');
const tsc = path.join(engineDir, 'node_modules/typescript/bin/tsc');
const specs = path.join(engineDir, 'node_modules/@wasm-gaming/engine-specs');

const missing = 'engine dependencies are not installed (cd engine && npm ci)';
const installed = fs.existsSync(tsc) && fs.existsSync(specs);
const required = process.env.NEOWEB_REQUIRE_ENGINE_ARTIFACTS === '1';
const skip = installed || required ? false : missing;

const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

test('the shipped engine modules match a build of engine/src', { skip }, (t) => {
  assert.ok(installed, missing);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'neoweb-engine-build-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const build = spawnSync(
    process.execPath,
    [tsc, '-p', path.join(engineDir, 'tsconfig.json'), '--outDir', out],
    { encoding: 'utf8' },
  );
  assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);

  const sources = fs
    .readdirSync(path.join(engineDir, 'src'))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => name.replace(/\.ts$/, '.js'))
    .sort();
  // Every module of engine/src is shipped, and nothing else claims to be one.
  const shipped = fs
    .readdirSync(shippedDir)
    .filter((name) => /^geolith\.[a-z]+\.js$/.test(name) && name !== 'geolith.esm.js')
    .sort();
  assert.deepEqual(shipped, sources);

  for (const name of sources) {
    assert.ok(
      read(shippedDir, name) === read(out, name),
      `app/public/engine/${name} differs from engine/src: run ` +
        '`cd engine && make build-sdk && cd .. && npm run engine:sync-artifacts`',
    );
  }
});

test('the ESM loader is the shipped Emscripten loader plus its export', () => {
  assert.ok(
    read(shippedDir, 'geolith.esm.js') ===
      `${read(shippedDir, 'geolith.js')}\nexport { createGeolithModule };\n`,
    'app/public/engine/geolith.esm.js differs from geolith.js: run ' +
      '`npm run engine:sync-artifacts`',
  );
});
