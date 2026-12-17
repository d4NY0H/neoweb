/**
 * Versioned engine URLs (review no. 23): every engine file carries the
 * release, so the 10-minute cache cannot pair files from two releases after
 * a deploy, and the worker keeps its per-boot cache buster only in dev.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  engineAssetUrl,
  engineAssetVersion,
  versionEngineImports,
} from '../src/engine-urls.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');

test('production uses the release, dev the per-page value', () => {
  assert.equal(engineAssetVersion(false, '0.4.12', 'abc'), '0.4.12');
  assert.equal(engineAssetVersion(true, '0.4.12', 'abc'), 'abc');
});

test('engine URLs resolve under the site base and carry ?v=', () => {
  assert.equal(
    engineAssetUrl('./engine/geolith.wasm', 'https://example.test/neoweb/', '0.4.12'),
    'https://example.test/neoweb/engine/geolith.wasm?v=0.4.12',
  );
  assert.equal(
    engineAssetUrl('/engine/geolith.esm.js', 'http://127.0.0.1:5173/', 'x1'),
    'http://127.0.0.1:5173/engine/geolith.esm.js?v=x1',
  );
});

test('every relative import of the shipped engine modules gets the version', () => {
  for (const name of ['geolith.sdk.js', 'geolith.manifest.js']) {
    const source = read(`app/public/engine/${name}`);
    const versioned = versionEngineImports(source, '0.4.12');
    const imports = [...versioned.matchAll(/\bfrom\s*'(\.\/[^']+)'/g)].map((m) => m[1]);
    assert.ok(imports.length > 0, `${name} has relative imports`);
    for (const specifier of imports) {
      assert.match(specifier, /^\.\/geolith\.[a-z]+\.js\?v=0\.4\.12$/, `${name}: ${specifier}`);
    }
    // Idempotent: a second pass changes nothing.
    assert.equal(versionEngineImports(versioned, '0.4.12'), versioned);
  }
  // Nothing else in the module is touched.
  assert.equal(
    versionEngineImports("const x = './geolith.wasm'; import('./other.js');", '1'),
    "const x = './geolith.wasm'; import('./other.js');",
  );
});

test('no shipped engine module points at a source map (none is published)', () => {
  const dir = path.join(repoRoot, 'app/public/engine');
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.js'))) {
    assert.doesNotMatch(read(`app/public/engine/${name}`), /sourceMappingURL=/, name);
  }
});

test('the player and the build use versioned engine URLs', () => {
  const player = read('app/src/views/player.ts');
  for (const file of ['geolith.sdk.js', 'geolith.esm.js', 'geolith.js', 'geolith.wasm']) {
    assert.match(player, new RegExp(`engineUrl\\('${file.replaceAll('.', '\\.')}'\\)`));
  }
  // The main-thread SDK would otherwise fall back to unversioned defaults.
  assert.match(player, /sdk\.load\(\{\s*canvasEl: canvas,\s*jsUrl: mainJsUrl,\s*wasmUrl,/);
  assert.doesNotMatch(player, /searchParams\.set\('v'/);

  const workerEngine = read('app/src/player/worker-engine.ts');
  assert.match(
    workerEngine,
    /if \(import\.meta\.env\.DEV\) \{\s*url\.searchParams\.set\(\s*'v',/,
    'the worker cache buster is dev-only',
  );

  const viteConfig = read('app/vite.config.ts');
  assert.match(viteConfig, /versionEngineImports\(source, APP_VERSION\)/);
});
