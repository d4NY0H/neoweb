/**
 * Displayed product versions.
 *
 * `APP_VERSION` is the neoweb release and must equal the root package.json
 * `version`: that file is the source of truth, and `tools/release.sh` bumps
 * both together.
 *
 * `GEOLITH_VERSION` names the emulator core, not the wasm wrapper package.
 * It must equal `GEOLITH_VERSION` in `engine/scripts/build-geolith.sh`, next
 * to the pinned `GEOLITH_REF` commit.
 *
 * `app/tests/version.test.mjs` fails when either constant drifts from its
 * source. Keep this module import-free: Node runs it directly in tests.
 */

export const APP_VERSION = '0.4.19';
export const GEOLITH_VERSION = '0.5.1';
