/**
 * Release-script changelog rules.
 *
 * The release used to insert `## [version] - date` above the first `## [`
 * heading, which is `## Unreleased`: the section landed in the wrong place and
 * the entries stayed behind, so every release needed a manual move. These tests
 * pin the current contract: entries move into the new section, Unreleased goes
 * back to `Nothing yet.`, older sections are byte-identical, and a failure
 * leaves the file alone.
 *
 * The public export ships `app/` but not `tools/` (see
 * `tools/export-public.sh`), so the whole suite skips with a reason there
 * instead of failing on a missing import. The private checkout runs it all.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const changelogPath = path.join(repoRoot, 'CHANGELOG.md');
const helperPath = path.join(repoRoot, 'tools/lib/changelog.mjs');
const releasePath = path.join(repoRoot, 'tools/release.sh');

const toolsPresent = fs.existsSync(helperPath) && fs.existsSync(releasePath);
const skip = toolsPresent
  ? false
  : 'private tooling is not part of this checkout (tools/ is not exported)';

// Imported dynamically so the public copy of app/tests can load this file.
const { EMPTY_UNRELEASED, moveUnreleased, releaseSkeleton, tryMoveUnreleased } =
  toolsPresent ? await import(pathToFileURL(helperPath).href) : {};

/** `test` that reports a clear skip when the private tooling is absent. */
const releaseTest = (name, fn) => test(name, { skip }, fn);

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'neoweb-changelog-test-'));
after(() => fs.rmSync(temporary, { recursive: true, force: true }));

const OLD_02 = '## [0.2.0] - 2026-12-13\n\n### Added\n\n- Quick save states.\n';
const OLD_01 = '## [0.1.1] - 2026-12-13\n\n### Fixed\n\n- A fix.\n';

const INTRO = '# Changelog\n\nAll notable changes to neoweb are documented here.\n';

function fixture(unreleasedBody) {
  return `${INTRO}\n## Unreleased\n\n${unreleasedBody}\n\n${OLD_02}\n${OLD_01}`;
}

/** Text of a `## heading` section, heading line and body, up to the next `## `. */
function section(text, heading) {
  const start = text.indexOf(heading);
  assert.notEqual(start, -1, `missing heading ${heading}`);
  const next = text.indexOf('\n## ', start + heading.length);
  return next === -1 ? text.slice(start) : text.slice(start, next);
}

/** Everything from `heading` on: the exact bytes that must never change. */
function fromHeading(text, heading) {
  const start = text.indexOf(heading);
  assert.notEqual(start, -1, `missing heading ${heading}`);
  return text.slice(start);
}

function scratch(name) {
  const dir = path.join(temporary, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

releaseTest('moves Unreleased entries into the new section without duplicating them', () => {
  const before = fixture('### Changed\n\n- Ship the thing.');
  const after = moveUnreleased(before, '0.2.1', '2026-12-14');

  assert.equal(after.split('- Ship the thing.').length - 1, 1);
  assert.match(after, /## \[0\.2\.1\] - 2026-12-14\n\n### Changed\n\n- Ship the thing\./);
});

releaseTest('leaves Unreleased as Nothing yet. and the intro intact', () => {
  const before = fixture('### Added\n\n- An entry.');
  const after = moveUnreleased(before, '0.2.1', '2026-12-14');

  const unreleased = section(after, '## Unreleased');
  assert.equal(unreleased.trimEnd(), `## Unreleased\n\n${EMPTY_UNRELEASED}`);
  assert.ok(after.startsWith(INTRO));
  // The old inline step left the entry below `## Unreleased`; this is the
  // assertion that fails on that behaviour.
  assert.ok(!unreleased.includes('An entry.'));
});

releaseTest('puts the new section below Unreleased and above the older ones', () => {
  const after = moveUnreleased(
    fixture('### Added\n\n- An entry.'),
    '0.2.1',
    '2026-12-14',
  );

  const unreleasedAt = after.indexOf('## Unreleased');
  const newAt = after.indexOf('## [0.2.1] - 2026-12-14');
  const olderAt = after.indexOf('## [0.2.0] - 2026-12-13');
  assert.ok(unreleasedAt < newAt);
  assert.ok(newAt < olderAt);
});

releaseTest('keeps older sections byte-identical', () => {
  const before = fixture('### Added\n\n- An entry.');
  const after = moveUnreleased(before, '0.2.1', '2026-12-14');

  assert.equal(fromHeading(after, '## [0.2.0] - 2026-12-13'), fromHeading(before, '## [0.2.0] - 2026-12-13'));
  assert.equal(fromHeading(after, '## [0.1.1] - 2026-12-13'), fromHeading(before, '## [0.1.1] - 2026-12-13'));
  assert.equal(section(after, '## [0.2.0]'), section(before, '## [0.2.0]'));
});

releaseTest('moves entries from the real CHANGELOG without touching released ones', () => {
  const before = fs.readFileSync(changelogPath, 'utf8');
  // A version no real release will ever use, so the test cannot collide.
  const after = moveUnreleased(before, '99.0.0', '2026-12-14');

  assert.ok(after.indexOf('## Unreleased') < after.indexOf('## [99.0.0] - 2026-12-14'));
  for (const heading of ['## [0.2.0] - 2026-12-13', '## [0.1.1] - 2026-12-13', '## [0.1.0] - 2026-12-10']) {
    assert.equal(fromHeading(after, heading), fromHeading(before, heading), heading);
  }
});

releaseTest('uses the release skeleton when Unreleased is empty or a placeholder', () => {
  for (const body of [
    'Nothing yet.',
    '',
    '- Nothing yet.',
    'TBD',
    '<!-- add entries here -->',
    '<!--\nadd entries here\n-->',
  ]) {
    const after = moveUnreleased(fixture(body), '0.2.1', '2026-12-14');
    const newSection = section(after, '## [0.2.1] - 2026-12-14');
    assert.equal(
      newSection,
      `## [0.2.1] - 2026-12-14\n\n${releaseSkeleton('0.2.1')}\n`,
      `skeleton expected for Unreleased body ${JSON.stringify(body)}`,
    );
    assert.equal(releaseSkeleton('0.2.1'), '### Changed\n\n- Release 0.2.1.');
    assert.ok(section(after, '## Unreleased').includes(EMPTY_UNRELEASED));
  }
});

releaseTest('treats a fenced heading inside Unreleased as content, not a boundary', () => {
  const body = '### Added\n\n- snippet:\n\n```md\n## [0.2.1] - 2020-01-01\n```';
  const before = fixture(body);
  const after = moveUnreleased(before, '0.2.1', '2026-12-14');

  // No false refusal on the fenced version, and only the generated heading.
  assert.equal(after.split('## [0.2.1] - 2026-12-14').length - 1, 1);
  // The fence arrived intact in the new section instead of corrupting it.
  const moved = after.slice(
    after.indexOf('## [0.2.1] - 2026-12-14'),
    after.indexOf('## [0.2.0] - 2026-12-13'),
  );
  assert.ok(moved.includes('```md\n## [0.2.1] - 2020-01-01\n```'));
  // The real boundary, after the fence, is still the 0.2.0 section.
  assert.equal(fromHeading(after, '## [0.2.0] - 2026-12-13'), fromHeading(before, '## [0.2.0] - 2026-12-13'));
});

releaseTest('finds the real section boundary after a closed fence', () => {
  const before = fixture('### Added\n\n```sh\n## not a heading\n```\n\n- after the fence');
  const after = moveUnreleased(before, '0.2.1', '2026-12-14');

  const moved = after.slice(
    after.indexOf('## [0.2.1] - 2026-12-14'),
    after.indexOf('## [0.2.0] - 2026-12-13'),
  );
  assert.ok(moved.includes('```sh\n## not a heading\n```\n\n- after the fence'));
  assert.equal(fromHeading(after, '## [0.2.0] - 2026-12-13'), fromHeading(before, '## [0.2.0] - 2026-12-13'));
});

releaseTest('keeps a CRLF changelog all-CRLF', () => {
  const lf = fixture('### Added\n\n- An entry.');
  const before = lf.replace(/\n/g, '\r\n');
  const after = moveUnreleased(before, '0.2.1', '2026-12-14');

  assert.equal(after, moveUnreleased(lf, '0.2.1', '2026-12-14').replace(/\n/g, '\r\n'));
  assert.equal(after.match(/(?<!\r)\n/g), null, 'no bare LF line ending');
  assert.equal(after.match(/\r(?!\n)/g), null, 'no bare CR');
  assert.equal(fromHeading(after, '## [0.2.0] - 2026-12-13'), fromHeading(before, '## [0.2.0] - 2026-12-13'));
});

releaseTest('refuses a version section that already exists instead of duplicating it', () => {
  const before = fixture('### Added\n\n- An entry.');
  const once = moveUnreleased(before, '0.2.1', '2026-12-14');
  const twice = tryMoveUnreleased(once, '0.2.1', '2026-12-14');

  assert.equal(twice.ok, false);
  assert.match(twice.error.message, /already has a section for 0\.2\.1/);
});

releaseTest('refuses malformed input', () => {
  assert.throws(() => moveUnreleased('# Changelog\n\nintro\n', '0.2.1', '2026-12-14'), /no `## Unreleased` heading/);
  assert.throws(() => moveUnreleased(fixture('Nothing yet.'), 'v0.2.1', '2026-12-14'), /MAJOR\.MINOR\.PATCH/);
  assert.throws(() => moveUnreleased(fixture('Nothing yet.'), '0.2.1', '14.12.2026'), /YYYY-MM-DD/);
  assert.throws(
    () => moveUnreleased(fixture('### Added\n\n```md\n- unterminated'), '0.2.1', '2026-12-14'),
    /unterminated code fence/,
  );
});

releaseTest('CLI writes the file and leaves no temporary file behind', () => {
  const dir = scratch('cli-write');
  const file = path.join(dir, 'CHANGELOG.md');
  fs.writeFileSync(file, fixture('### Added\n\n- An entry.'));

  const result = spawnSync(
    process.execPath,
    [helperPath, '--version', '0.2.1', '--date', '2026-12-14', '--file', file],
    { encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /moved Unreleased into ## \[0\.2\.1\] - 2026-12-14/);
  const written = fs.readFileSync(file, 'utf8');
  assert.equal(written, moveUnreleased(fixture('### Added\n\n- An entry.'), '0.2.1', '2026-12-14'));
  assert.deepEqual(fs.readdirSync(dir), ['CHANGELOG.md']);
});

releaseTest('CLI fails cleanly on a malformed changelog and does not write', () => {
  const dir = scratch('cli-failure');
  const file = path.join(dir, 'bad.md');
  const original = '# Changelog\n\nthere is no unreleased section here\n';
  fs.writeFileSync(file, original);

  const result = spawnSync(
    process.execPath,
    [helperPath, '--version', '0.2.1', '--date', '2026-12-14', '--file', file],
    { encoding: 'utf8' },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no `## Unreleased` heading/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(dir), ['bad.md']);

  const missing = spawnSync(
    process.execPath,
    [helperPath, '--version', '0.2.1', '--date', '2026-12-14', '--file', path.join(dir, 'nope.md')],
    { encoding: 'utf8' },
  );
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /cannot read/);
});

// Wiring assertion only: it pins the command line release.sh calls and would
// fail on the old inline builder. It does not run the script; the helper and
// CLI above are the execution coverage, and the whole release path (both
// rollback branches) was exercised manually in a throwaway repo.
releaseTest('release.sh pins the helper invocation (wiring, not execution)', () => {
  const script = fs.readFileSync(releasePath, 'utf8');

  assert.match(script, /node tools\/lib\/changelog\.mjs --version "\$VERSION" --date "\$TODAY"/);
  // The inline section builder is what produced the misplaced, duplicated
  // section; it must not come back.
  assert.ok(!/const section = `## \[/.test(script));
  assert.ok(!/firstHeading/.test(script));
});
