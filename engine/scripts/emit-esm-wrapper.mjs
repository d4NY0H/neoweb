/**
 * The Emscripten loader is a classic script that assigns
 * `globalThis.createGeolithModule`. A module worker cannot use importScripts,
 * so emit an ES-module wrapper that exports the same factory. The loader's
 * environment detection already handles workers via `WorkerGlobalScope`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', 'dist', 'geolith', 'geolith.js');
const out = join(here, '..', 'dist', 'geolith', 'geolith.esm.js');

const code = readFileSync(src, 'utf8');
if (!code.includes('createGeolithModule')) {
  throw new Error(`emit-esm-wrapper: ${src} does not define createGeolithModule`);
}
writeFileSync(out, `${code}\nexport { createGeolithModule };\n`);
console.log(`wrote ${out}`);
