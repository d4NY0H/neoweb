/**
 * Geolith status/update tool tests.
 *
 * Every test builds throwaway git repositories in a temp directory:
 * - `upstream` is a synthetic Geolith clone whose tags are a neutral ladder
 *   (1.0.0 -> 1.1.0) and must never be read as the real release history;
 * - `repo` is a copy of the pin copies plus the two tools, so --apply can
 *   rewrite it without touching the checkout this test runs from.
 *
 * GEOLITH_REPO and GEOLITH_STATUS_CACHE point at the fixtures, so nothing here
 * touches the network, and no test runs a real engine build.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CORE_PATCH_PATH,
  runGitApply,
  writeSyntheticPinTree,
} from './geolith-patch-fixture.mjs';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

// The public export ships app/ and engine/ but not tools/ or docs/, so this
// suite skips with a reason there instead of failing on the missing scripts.
const fixturesPresent =
  fs.existsSync(path.join(repoRoot, 'tools/geolith-status.sh')) &&
  fs.existsSync(path.join(repoRoot, 'docs/DEVELOPMENT.md'));
const skip = fixturesPresent
  ? false
  : 'private tooling is not part of this checkout (tools/ and docs/ are not exported)';

/** `test` that reports a clear skip when the private tooling is absent. */
const toolsTest = (name, fn) => test(name, { skip }, fn);

const PINS = [
  'engine/scripts/build-geolith.sh',
  'app/src/version.ts',
  'README.md',
  'docs/DEVELOPMENT.md',
];

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'neoweb-geolith-test-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));

let sequence = 0;

function git(cwd, ...args) {
  // Identity is passed on every call so committing works on a clean machine.
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test Fixture',
      '-c',
      'user.email=fixture@example.com',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  ).trim();
}

function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function versionHeader(version) {
  return `#define JG_VERSION "${version}"\n`;
}

/**
 * Synthetic upstream: tags in order, then optionally unreleased commits.
 * Tags are annotated, like Geolith's own releases, so the tag object id and
 * the commit id differ and the idempotency path is exercised.
 */
function createUpstream(tags, { unreleased = 0 } = {}) {
  const dir = path.join(base, `upstream-${sequence++}`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');

  const dates = {};
  const tagObjects = {};
  const commits = {};

  tags.forEach((tag, index) => {
    write(path.join(dir, 'version.h'), versionHeader(tag));
    write(path.join(dir, 'README'), `fixture ${tag}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', `Geolith ${tag}`);
    dates[tag] = git(dir, 'log', '-1', '--format=%cs');
    git(dir, 'tag', '-a', tag, '-m', `fixture ${tag}`);
    commits[tag] = git(dir, 'rev-parse', 'HEAD');
    tagObjects[tag] = git(dir, 'rev-parse', `refs/tags/${tag}`);
  });

  for (let i = 1; i <= unreleased; i += 1) {
    write(path.join(dir, `unreleased-${i}.txt`), `unreleased ${i}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', `fixture: unreleased change ${i}`);
  }

  return { dir, dates, tagObjects, commits, head: git(dir, 'rev-parse', 'HEAD') };
}

/** Copy only the files the two tools touch into a fresh fixture checkout. */
function createWorkingRepo(upstream, pin) {
  const dir = path.join(base, `repo-${sequence++}`);
  for (const file of ['tools/geolith-status.sh', 'tools/update-geolith.sh']) {
    write(path.join(dir, file), fs.readFileSync(path.join(repoRoot, file)));
  }
  write(
    path.join(dir, 'tools/lib/geolith-pin.sh'),
    fs.readFileSync(path.join(repoRoot, 'tools/lib/geolith-pin.sh')),
  );

  const buildPath = path.join(dir, PINS[0]);
  const versionPath = path.join(dir, PINS[1]);
  const readmePath = path.join(dir, PINS[2]);
  const developmentPath = path.join(dir, PINS[3]);
  const build = fs
    .readFileSync(path.join(repoRoot, PINS[0]), 'utf8')
    .replace(
      /^# Geolith .*$/m,
      `# Geolith ${pin.version} (${pin.date})`,
    )
    .replace(
      /^GEOLITH_VERSION="[^"]*"$/m,
      `GEOLITH_VERSION="${pin.version}"`,
    )
    .replace(
      /^GEOLITH_REF="\$\{GEOLITH_REF:-[^}]*\}"$/m,
      `GEOLITH_REF="\${GEOLITH_REF:-${pin.ref}}"`,
    );
  write(buildPath, build);
  // The build script is executable in git; track 0755 so mode preservation is
  // testable.
  fs.chmodSync(buildPath, 0o755);
  write(
    versionPath,
    fs
      .readFileSync(path.join(repoRoot, PINS[1]), 'utf8')
      .replace(
        /^export const GEOLITH_VERSION = '[^']*';$/m,
        `export const GEOLITH_VERSION = '${pin.version}';`,
      ),
  );
  write(
    readmePath,
    fs
      .readFileSync(path.join(repoRoot, PINS[2]), 'utf8')
      .replace(
        /\[Geolith\]\(https:\/\/gitlab\.com\/jgemu\/geolith\) [0-9]+\.[0-9]+\.[0-9]+/,
        `[Geolith](https://gitlab.com/jgemu/geolith) ${pin.version}`,
      ),
  );
  write(
    developmentPath,
    fs
      .readFileSync(path.join(repoRoot, PINS[3]), 'utf8')
      .replace(
        /^\| Core \| `gitlab\.com\/jgemu\/geolith` \| `[0-9a-f]{40}` \([0-9]+\.[0-9]+\.[0-9]+\) \|/m,
        `| Core | \`gitlab.com/jgemu/geolith\` | \`${pin.ref}\` (${pin.version}) |`,
      ),
  );

  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'fixture pin');

  return dir;
}

function createCache() {
  return path.join(base, `cache-${sequence++}`, 'geolith.git');
}

function runScript(repo, script, args, upstream, cache, extraEnv = {}) {
  const result = spawnSync('bash', [path.join(repo, script), ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      GEOLITH_REPO: upstream,
      GEOLITH_STATUS_CACHE: cache,
      GIT_TERMINAL_PROMPT: '0',
      ...extraEnv,
    },
  });
  return {
    code: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function hashPins(repo) {
  return PINS.map((file) =>
    createHash('sha256').update(fs.readFileSync(path.join(repo, file))).digest('hex'),
  ).join(':');
}

function pin(upstream, version) {
  return {
    version,
    ref: upstream.tagObjects[version],
    date: upstream.dates[version],
  };
}

// A stub npm that records its arguments, so --build can be tested without a
// real engine build (STUB_NPM_FAIL=1 simulates a failed rebuild).
function stubNpm() {
  const bin = path.join(base, `bin-${sequence++}`);
  const log = path.join(bin, 'calls.log');
  write(
    path.join(bin, 'npm'),
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'if [ "${STUB_NPM_FAIL:-0}" = "1" ]; then',
      '  echo "stub npm: forced failure" >&2',
      '  exit 1',
      'fi',
      'printf "%s\\n" "$*" >> "$STUB_NPM_LOG"',
      '',
    ].join('\n'),
  );
  fs.chmodSync(path.join(bin, 'npm'), 0o755);
  return {
    log,
    env: { PATH: `${bin}:${process.env.PATH}`, STUB_NPM_LOG: log },
  };
}

// --- status -----------------------------------------------------------------

toolsTest('status exits 0 when the pin is the latest release and nothing is unreleased', () => {
  const upstream = createUpstream(['1.0.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));

  const result = runScript(repo, 'tools/geolith-status.sh', [], upstream.dir, createCache());

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^pinned version: 1\.0\.0$/m);
  assert.match(result.stdout, /^pinned release tag: yes \(1\.0\.0\)$/m);
  assert.match(result.stdout, /^latest release: 1\.0\.0 \(\d{4}-\d{2}-\d{2}\)$/m);
  assert.match(result.stdout, /^commits pin\.\.latest: 0$/m);
  assert.match(result.stdout, /^unreleased commits after 1\.0\.0: 0$/m);
  assert.match(result.stdout, /exit code 0/);
});

toolsTest('status exits 3 when a newer release exists and counts pin..latest', () => {
  const upstream = createUpstream(['1.0.0', '1.1.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));

  const result = runScript(repo, 'tools/geolith-status.sh', [], upstream.dir, createCache());

  assert.equal(result.code, 3, result.stderr);
  assert.match(result.stdout, /^latest release: 1\.1\.0 \(\d{4}-\d{2}-\d{2}\)$/m);
  // One commit (the 1.1.0 version bump) sits between the two tags.
  assert.match(result.stdout, /^commits pin\.\.latest: 1$/m);
  assert.match(result.stdout, /a newer release exists \(1\.1\.0\)/);
});

toolsTest('status exits 4 for unreleased commits after the latest release', () => {
  const upstream = createUpstream(['1.0.0'], { unreleased: 2 });
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));

  const result = runScript(repo, 'tools/geolith-status.sh', [], upstream.dir, createCache());

  assert.equal(result.code, 4, result.stderr);
  assert.match(result.stdout, /^unreleased commits after 1\.0\.0: 2$/m);
  assert.match(result.stdout, /unreleased change 2/);
  assert.match(result.stdout, /informational, stay pinned/);
});

toolsTest('status warns when the pin is not an exact release tag', () => {
  const upstream = createUpstream(['1.0.0'], { unreleased: 1 });
  const repo = createWorkingRepo(upstream, {
    version: '1.0.0',
    ref: upstream.head,
    date: git(upstream.dir, 'log', '-1', '--format=%cs'),
  });

  const result = runScript(repo, 'tools/geolith-status.sh', [], upstream.dir, createCache());

  assert.equal(result.code, 4, result.stderr);
  assert.match(result.stdout, /^pinned release tag: no /m);
  assert.match(result.stderr, /not an exact release tag/);
});

toolsTest('status exits 2 for an unresolvable repo and for usage errors', () => {
  const upstream = createUpstream(['1.0.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));

  const noRepo = runScript(
    repo,
    'tools/geolith-status.sh',
    [],
    path.join(base, 'does-not-exist.git'),
    createCache(),
  );
  assert.equal(noRepo.code, 2);
  assert.match(noRepo.stderr, /cannot clone|cannot prepare/);

  const badUsage = runScript(repo, 'tools/geolith-status.sh', ['--bogus'], upstream.dir, createCache());
  assert.equal(badUsage.code, 2);
  assert.match(badUsage.stderr, /unknown option/);
});

toolsTest('status exits 2 when the cached default branch ref is missing', () => {
  const upstream = createUpstream(['1.0.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));
  const cache = createCache();
  assert.equal(
    runScript(repo, 'tools/geolith-status.sh', [], upstream.dir, cache).code,
    0,
  );

  git(cache, 'symbolic-ref', 'HEAD', 'refs/heads/missing');
  const result = runScript(repo, 'tools/geolith-status.sh', [], upstream.dir, cache);

  assert.equal(result.code, 2);
  assert.match(result.stderr, /default branch/);
});

toolsTest('status exits 2 with a stale marker when the fetch fails', () => {
  const upstream = createUpstream(['1.0.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));
  const cache = createCache();
  assert.equal(
    runScript(repo, 'tools/geolith-status.sh', [], upstream.dir, cache).code,
    0,
  );

  // The cache still has the facts; the upstream is gone, so the fetch fails.
  fs.rmSync(upstream.dir, { recursive: true, force: true });
  const stale = runScript(repo, 'tools/geolith-status.sh', [], upstream.dir, cache);

  assert.equal(stale.code, 2);
  assert.match(stale.stdout, /latest release: 1\.0\.0/);
  assert.match(stale.stdout, /status: stale/);
  assert.match(stale.stderr, /stale cached data/);

  // --offline deliberately accepts cached facts, so the normal codes return.
  const offline = runScript(repo, 'tools/geolith-status.sh', ['--offline'], upstream.dir, cache);
  assert.equal(offline.code, 0, offline.stderr);
  assert.match(offline.stdout, /status: offline/);
});

toolsTest('status warns when GEOLITH_REPO differs from the cache origin', () => {
  const first = createUpstream(['1.0.0']);
  const second = createUpstream(['1.0.0']);
  const repo = createWorkingRepo(first, pin(first, '1.0.0'));
  const cache = createCache();
  assert.equal(
    runScript(repo, 'tools/geolith-status.sh', [], first.dir, cache).code,
    0,
  );

  const result = runScript(repo, 'tools/geolith-status.sh', [], second.dir, cache);

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /cloned from/);
});

// --- update ----------------------------------------------------------------

toolsTest('update dry run changes no bytes', () => {
  const upstream = createUpstream(['1.0.0', '1.1.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));
  const before = hashPins(repo);

  const result = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--tag', '1.1.0'],
    upstream.dir,
    createCache(),
  );

  assert.equal(result.code, 0, result.stderr);
  assert.equal(hashPins(repo), before);
  assert.match(result.stdout, /1\.0\.0 -> 1\.1\.0 \(1\.1\.0\)/);
  assert.match(result.stdout, /engine\/scripts\/build-geolith\.sh:\d+/);
  assert.match(result.stdout, /app\/src\/version\.ts:\d+/);
  assert.match(result.stdout, /README\.md:\d+/);
  assert.match(result.stdout, /docs\/DEVELOPMENT\.md:\d+/);
  assert.match(result.stdout, /nothing was changed/);
  assert.doesNotMatch(result.stdout, /REHEARSAL ONLY/);
});

toolsTest('update refuses a dirty tracked tree before promising a rebuild', () => {
  const upstream = createUpstream(['1.0.0', '1.1.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.1.0'));
  // The pin already matches, so without the reordered guard the no-op branch
  // would print its rebuild promise before refusing.
  fs.appendFileSync(path.join(repo, 'README.md'), '\nlocal edit\n');
  const stub = stubNpm();

  const result = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--apply', '--build', '--tag', '1.1.0'],
    upstream.dir,
    createCache(),
    stub.env,
  );

  assert.equal(result.code, 1);
  assert.match(result.stderr, /tracked tree is dirty/);
  assert.doesNotMatch(
    `${result.stdout}\n${result.stderr}`,
    /rebuilding the existing pin/,
  );
  assert.equal(fs.existsSync(stub.log), false);
});

toolsTest('update accepts a v-prefixed tag', () => {
  const upstream = createUpstream(['1.0.0', 'v1.1.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));

  const result = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--tag', '1.1.0'],
    upstream.dir,
    createCache(),
  );

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /1\.1\.0 \(v1\.1\.0\)/);
});

toolsTest('update accepts a v-prefixed --tag when upstream tags are unprefixed', () => {
  const upstream = createUpstream(['1.0.0', '1.1.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));

  const result = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--tag', 'v1.1.0'],
    upstream.dir,
    createCache(),
  );

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /1\.0\.0 -> 1\.1\.0 \(1\.1\.0\)/);
});

toolsTest('update refuses a dirty tracked tree on --apply', () => {
  const upstream = createUpstream(['1.0.0', '1.1.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));
  fs.appendFileSync(path.join(repo, 'README.md'), '\nlocal edit\n');

  const result = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--apply', '--tag', '1.1.0'],
    upstream.dir,
    createCache(),
  );

  assert.equal(result.code, 1);
  assert.match(result.stderr, /tracked tree is dirty/);
  assert.match(fs.readFileSync(path.join(repo, PINS[0]), 'utf8'), /GEOLITH_VERSION="1\.0\.0"/);
});

toolsTest('update rejects --build without --apply', () => {
  const upstream = createUpstream(['1.0.0', '1.1.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));

  const result = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--build', '--tag', '1.1.0'],
    upstream.dir,
    createCache(),
  );

  assert.equal(result.code, 2);
  assert.match(result.stderr, /--build requires --apply/);
});

toolsTest('update refuses an unreleased ref unless allowed, then warns', () => {
  const upstream = createUpstream(['1.0.0'], { unreleased: 1 });
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));

  const refused = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--ref', upstream.head],
    upstream.dir,
    createCache(),
  );
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /releases-only/);

  const before = hashPins(repo);
  const allowed = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--ref', upstream.head, '--allow-unreleased'],
    upstream.dir,
    createCache(),
  );
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.match(allowed.stderr, /releases-only/);
  assert.match(allowed.stdout, /untagged /);
  assert.doesNotMatch(allowed.stdout, /REHEARSAL ONLY/);
  assert.equal(hashPins(repo), before);
});

toolsTest('update --apply on an unreleased ref prints the rehearsal warning and does not commit', () => {
  const upstream = createUpstream(['1.0.0'], { unreleased: 1 });
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));
  const head = git(repo, 'rev-parse', 'HEAD');

  const result = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--apply', '--ref', upstream.head, '--allow-unreleased'],
    upstream.dir,
    createCache(),
  );

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /REHEARSAL ONLY/);
  assert.match(result.stdout, /not a MAJOR\.MINOR\.PATCH release tag/);
  assert.match(result.stdout, /Do not commit or ship/);
  assert.ok(
    result.stdout.includes('git restore -- .'),
    'the exact revert command is printed',
  );
  // The rehearsal box must be the single closing block, with no release advice.
  assert.equal(result.stdout.trimEnd().endsWith('git restore -- .'), true);
  assert.doesNotMatch(result.stdout, /Commit the pin/);
  assert.doesNotMatch(result.stdout, /CHANGELOG/);
  assert.doesNotMatch(result.stdout, /next steps/);
  // A rehearsal never commits; the fixture HEAD must still be the pin commit.
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.match(
    fs.readFileSync(path.join(repo, PINS[0]), 'utf8'),
    new RegExp(`^GEOLITH_REF="\\$\\{GEOLITH_REF:-${upstream.head}\\}"$`, 'm'),
  );
});

toolsTest('untagged --apply --build ends with the rehearsal block and no commit advice', () => {
  const upstream = createUpstream(['1.0.0'], { unreleased: 1 });
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));
  const stub = stubNpm();

  const result = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--apply', '--build', '--ref', upstream.head, '--allow-unreleased'],
    upstream.dir,
    createCache(),
    stub.env,
  );

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /REHEARSAL ONLY/);
  assert.equal(result.stdout.trimEnd().endsWith('git restore -- .'), true);
  assert.doesNotMatch(result.stdout, /Commit the pin/);
  assert.doesNotMatch(result.stdout, /CHANGELOG/);
  assert.doesNotMatch(result.stdout, /next steps/);
  assert.deepEqual(fs.readFileSync(stub.log, 'utf8').trim().split('\n'), [
    'run engine:build',
    'run engine:sync-artifacts',
  ]);
});

toolsTest('untagged --apply --build on an already pinned ref rebuilds and ends with the rehearsal block', () => {
  const upstream = createUpstream(['1.0.0'], { unreleased: 1 });
  const repo = createWorkingRepo(upstream, {
    version: '1.0.0',
    ref: upstream.head,
    date: git(upstream.dir, 'log', '-1', '--format=%cs'),
  });
  const stub = stubNpm();

  const result = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--apply', '--build', '--ref', upstream.head, '--allow-unreleased'],
    upstream.dir,
    createCache(),
    stub.env,
  );

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /already pinned/);
  assert.match(result.stdout, /rebuilding the existing pin/);
  assert.equal(result.stdout.trimEnd().endsWith('git restore -- .'), true);
  assert.doesNotMatch(result.stdout, /Commit the pin/);
  assert.doesNotMatch(result.stdout, /CHANGELOG/);
  assert.doesNotMatch(result.stdout, /next steps/);
  assert.deepEqual(fs.readFileSync(stub.log, 'utf8').trim().split('\n'), [
    'run engine:build',
    'run engine:sync-artifacts',
  ]);
});

toolsTest('update --apply rewrites every pin copy and is idempotent', () => {
  const upstream = createUpstream(['1.0.0', '1.1.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));

  const first = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--apply', '--tag', '1.1.0'],
    upstream.dir,
    createCache(),
  );
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /NOT rebuilt/);
  assert.doesNotMatch(first.stdout, /REHEARSAL ONLY/);
  // The advice must be runnable after this dirty-tree state: explicit build
  // commands on a clean tree, never a re-run that the guard would refuse.
  assert.match(first.stdout, /Commit the pin/);
  assert.match(first.stdout, /npm run engine:build && npm run engine:sync-artifacts/);
  assert.doesNotMatch(first.stdout, /re-run with --apply --build/i);

  const build = fs.readFileSync(path.join(repo, PINS[0]), 'utf8');
  const version = fs.readFileSync(path.join(repo, PINS[1]), 'utf8');
  const readme = fs.readFileSync(path.join(repo, PINS[2]), 'utf8');
  const development = fs.readFileSync(path.join(repo, PINS[3]), 'utf8');
  const date = upstream.dates['1.1.0'];

  assert.match(build, /^GEOLITH_VERSION="1\.1\.0"$/m);
  assert.match(build, new RegExp(`^GEOLITH_REF="\\$\\{GEOLITH_REF:-${upstream.tagObjects['1.1.0']}\\}"$`, 'm'));
  assert.match(build, new RegExp(`^# Geolith 1\\.1\\.0 \\(${date}\\)$`, 'm'));
  assert.match(version, /^export const GEOLITH_VERSION = '1\.1\.0';$/m);
  assert.match(readme, /\[Geolith\]\(https:\/\/gitlab\.com\/jgemu\/geolith\) 1\.1\.0/);
  assert.match(
    development,
    new RegExp(
      `^\\| Core \\| \`gitlab\\.com/jgemu/geolith\` \\| \`${upstream.tagObjects['1.1.0']}\` \\(1\\.1\\.0\\) \\|`,
      'm',
    ),
  );

  // The rewritten file must still satisfy the shapes version.test.mjs parses.
  assert.equal(build.match(/^GEOLITH_VERSION="([0-9]+\.[0-9]+\.[0-9]+)"$/m)[1], '1.1.0');
  assert.match(
    build.match(/^GEOLITH_REF="\$\{GEOLITH_REF:-([0-9a-f]{40}|v?[0-9]+\.[0-9]+\.[0-9]+)\}"$/m)[1],
    /^[0-9a-f]{40}$/,
  );
  assert.equal(
    build.match(/^# Geolith ([0-9]+\.[0-9]+\.[0-9]+) \(\d{4}-\d{2}-\d{2}\)/m)[1],
    '1.1.0',
  );

  const afterFirst = hashPins(repo);
  // The apply left the tree dirty; the guard is the first thing an apply checks
  // now, so commit the pin before exercising the idempotent second run.
  git(repo, 'commit', '-am', 'fixture: pin 1.1.0');
  const second = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--apply', '--tag', '1.1.0'],
    upstream.dir,
    createCache(),
  );
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /already pinned/);
  assert.equal(hashPins(repo), afterFirst);
});

toolsTest('update preserves the build script mode and restores after a failed build', () => {
  const upstream = createUpstream(['1.0.0', '1.1.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.0.0'));
  const buildPath = path.join(repo, PINS[0]);
  const stub = stubNpm();
  const mode = () => fs.statSync(buildPath).mode & 0o777;
  assert.equal(mode(), 0o755);

  const failed = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--apply', '--build', '--tag', '1.1.0'],
    upstream.dir,
    createCache(),
    { ...stub.env, STUB_NPM_FAIL: '1' },
  );

  assert.notEqual(failed.code, 0);
  assert.match(failed.stderr, /restoring the original pin files/);
  // The failed build must leave no half-written pin or mode change behind, so
  // an immediate retry passes the dirty-tree precondition.
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(mode(), 0o755);
  assert.match(fs.readFileSync(buildPath, 'utf8'), /GEOLITH_VERSION="1\.0\.0"/);

  const retry = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--apply', '--build', '--tag', '1.1.0'],
    upstream.dir,
    createCache(),
    { ...stub.env, STUB_NPM_FAIL: '0' },
  );
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(mode(), 0o755);
  assert.match(fs.readFileSync(buildPath, 'utf8'), /GEOLITH_VERSION="1\.1\.0"/);
  assert.deepEqual(fs.readFileSync(stub.log, 'utf8').trim().split('\n'), [
    'run engine:build',
    'run engine:sync-artifacts',
  ]);
});

toolsTest('update --apply --build runs the build even when the pin already matches', () => {
  const upstream = createUpstream(['1.0.0', '1.1.0']);
  const repo = createWorkingRepo(upstream, pin(upstream, '1.1.0'));
  const before = hashPins(repo);
  const stub = stubNpm();

  const result = runScript(
    repo,
    'tools/update-geolith.sh',
    ['--apply', '--build', '--tag', '1.1.0'],
    upstream.dir,
    createCache(),
    stub.env,
  );

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /already pinned/);
  assert.equal(hashPins(repo), before);
  assert.deepEqual(fs.readFileSync(stub.log, 'utf8').trim().split('\n'), [
    'run engine:build',
    'run engine:sync-artifacts',
  ]);
});

// --- build script drift guard ----------------------------------------------

toolsTest('build script maps the checkout paths out of __FILE__', () => {
  // The wasm embeds __FILE__ through libchdr's dr_flac.h, so both trees must be
  // remapped or builds at different paths stop hashing identically.
  const build = fs.readFileSync(path.join(repoRoot, PINS[0]), 'utf8');
  assert.ok(
    build.includes('-ffile-prefix-map="${SRC_DIR}"=/geolith'),
    'Geolith sources map to /geolith',
  );
  assert.ok(
    build.includes('-ffile-prefix-map="${CHDR_DIR}"=/libchdr'),
    'libchdr sources map to /libchdr',
  );
});

toolsTest('build script resets to the pin and applies tracked core patches', () => {
  const build = fs.readFileSync(path.join(repoRoot, PINS[0]), 'utf8');
  const patchesDir = path.join(repoRoot, 'engine/scripts/patches');
  const patches = fs
    .readdirSync(patchesDir)
    .filter((file) => file.endsWith('.patch'));
  assert.ok(patches.length > 0, 'core patch directory has at least one patch');
  assert.match(build, /PATCH_DIR="\$\{PROJECT_DIR\}\/scripts\/patches"/);
  assert.match(
    build,
    /git -C "\$\{SRC_DIR\}" reset --hard --quiet "\$\{GEOLITH_REF\}"/,
  );
  assert.match(build, /git -C "\$\{SRC_DIR\}" apply --check "\$\{patch\}"/);
  assert.match(
    build,
    /git -C "\$\{SRC_DIR\}" apply --whitespace=nowarn "\$\{patch\}"/,
  );
  assert.ok(
    fs.existsSync(CORE_PATCH_PATH),
    'tracked core patch exists',
  );

  // Apply the real patch to a synthetic pinned-context tree: this exercises
  // git apply itself, rejects a second raw apply, and proves the patched
  // sources contain the helper the build compiles.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neoweb-geolith-patch-'));
  try {
    writeSyntheticPinTree(tmp);
    const check = runGitApply(tmp, true);
    assert.equal(check.status, 0, `git apply --check failed: ${check.stderr}`);
    const apply = runGitApply(tmp);
    assert.equal(apply.status, 0, `git apply failed: ${apply.stderr}`);
    assert.notEqual(
      runGitApply(tmp, true).status,
      0,
      'raw second apply is rejected without the build reset',
    );
    const patchedC = fs.readFileSync(path.join(tmp, 'src/geo_cd.c'), 'utf8');
    const patchedH = fs.readFileSync(path.join(tmp, 'src/geo_cd.h'), 'utf8');
    assert.match(patchedC, /int geo_cd_vector_table_is_cart\(void\) \{\s*return vectable != 0;/);
    assert.match(
      patchedC,
      /int geo_cd_game_started\(void\) \{\s*return geo_cd_game_started_pred\(vectable, pram\);/,
    );
    assert.match(patchedH, /static inline int geo_cd_game_started_pred\(/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // A changed upstream context must fail loudly, matching the build guard.
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'neoweb-geolith-patch-bad-'));
  try {
    writeSyntheticPinTree(bad);
    const cPath = path.join(bad, 'src/geo_cd.c');
    fs.writeFileSync(
      cPath,
      fs
        .readFileSync(cPath, 'utf8')
        .replace(
          'int geo_cd_sector_decoded_this_frame(void) {',
          'int changed_upstream_context(void) {',
        ),
    );
    const mismatch = runGitApply(bad, true);
    assert.notEqual(mismatch.status, 0, 'mismatched context must fail');
    assert.match(mismatch.stderr, /patch failed|does not apply/);
  } finally {
    fs.rmSync(bad, { recursive: true, force: true });
  }

  // Docker mounts the whole engine project at /workspace, so scripts/patches
  // is visible to the container build unchanged.
  const docker = fs.readFileSync(
    path.join(repoRoot, 'engine/scripts/build-geolith-docker.sh'),
    'utf8',
  );
  assert.match(docker, /-v "\$PROJECT_DIR:\/workspace"/);
});

toolsTest('shipped wasm embeds no absolute checkout path', () => {
  // Guards the shipped artifact, not just the build script: a dropped or
  // ineffective flag would put the build root back into the binary.
  const wasm = fs.readFileSync(
    path.join(repoRoot, 'app/public/engine/geolith.wasm'),
  );
  assert.equal(wasm.includes('/Users/'), false, 'no /Users/ path');
  assert.equal(wasm.includes('/home/'), false, 'no /home/ path');
});
