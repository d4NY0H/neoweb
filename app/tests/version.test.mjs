/**
 * Version drift guard.
 *
 * The displayed versions have exactly two sources:
 * - the app version is the root `package.json` `version`;
 * - the core version is `GEOLITH_VERSION` in
 *   `engine/scripts/build-geolith.sh`, next to the pinned `GEOLITH_REF`.
 *
 * `app/src/version.ts` mirrors both for the UI, and the README repeats them
 * for readers. Every copy must agree, or this test fails with the file to
 * update. That is the point: no release may ship a stale version string.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { APP_VERSION, GEOLITH_VERSION } from '../src/version.ts';

const rootPackage = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);
const buildScript = readFileSync(
  new URL('../../engine/scripts/build-geolith.sh', import.meta.url),
  'utf8',
);
const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');

function field(source, pattern, description) {
  const match = source.match(pattern);
  assert.ok(
    match,
    `could not parse ${description} in engine/scripts/build-geolith.sh`,
  );
  return match[1] ?? match[0];
}

const pinnedCoreVersion = field(
  buildScript,
  /^GEOLITH_VERSION="([0-9]+\.[0-9]+\.[0-9]+)"$/m,
  'GEOLITH_VERSION',
);
const pinnedCoreRef = field(
  buildScript,
  /^GEOLITH_REF="\$\{GEOLITH_REF:-([0-9a-f]{40}|v?[0-9]+\.[0-9]+\.[0-9]+)\}"$/m,
  'GEOLITH_REF',
);
const pinnedCommentVersion = field(
  buildScript,
  /^# Geolith ([0-9]+\.[0-9]+\.[0-9]+) \(\d{4}-\d{2}-\d{2}\)/m,
  'the "# Geolith <version> (<date>)" comment',
);

test('APP_VERSION matches the root package.json version', () => {
  assert.equal(
    APP_VERSION,
    rootPackage.version,
    `app/src/version.ts APP_VERSION is ${APP_VERSION} but package.json is ` +
      `${rootPackage.version}; update package.json (the app version source) ` +
      'or app/src/version.ts',
  );
  assert.match(APP_VERSION, /^[0-9]+\.[0-9]+\.[0-9]+$/);
});

test('GEOLITH_VERSION matches the pinned core version in the build script', () => {
  assert.equal(
    GEOLITH_VERSION,
    pinnedCoreVersion,
    `app/src/version.ts GEOLITH_VERSION is ${GEOLITH_VERSION} but ` +
      `engine/scripts/build-geolith.sh pins ${pinnedCoreVersion}; update ` +
      'app/src/version.ts and README.md',
  );
});

test('the core ref comment names the same version as GEOLITH_VERSION', () => {
  assert.match(pinnedCoreRef, /^(?:[0-9a-f]{40}|v?[0-9]+\.[0-9]+\.[0-9]+)$/);
  assert.equal(
    pinnedCommentVersion,
    pinnedCoreVersion,
    `engine/scripts/build-geolith.sh has GEOLITH_VERSION="${pinnedCoreVersion}" ` +
      `but its "# Geolith ${pinnedCommentVersion} (...)" comment disagrees; ` +
      'update the comment when the pin moves',
  );
});

test('the README displays the same app and core versions', () => {
  assert.ok(
    readme.includes(`neoweb v${APP_VERSION}`),
    `README.md must say "neoweb v${APP_VERSION}"; update its release line`,
  );
  assert.ok(
    readme.includes(`[Geolith](https://gitlab.com/jgemu/geolith) ${GEOLITH_VERSION}`),
    `README.md must credit the Geolith ${GEOLITH_VERSION} core; update its ` +
      'intro line',
  );
});
