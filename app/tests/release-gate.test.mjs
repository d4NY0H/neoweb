/**
 * The release gate must not be able to skip the engine artifact drift test, or
 * let `make -C engine typecheck` install engine dependencies (which can rewrite
 * engine/package-lock.json). Runs tools/release.sh --apply in a throwaway
 * repository with a stub `npm`, so no real gate or release happens.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// tools/ is not part of the public export; skip there with a reason.
const skip = fs.existsSync(path.join(repoRoot, 'tools/release.sh'))
  ? false
  : 'private tooling is not part of this checkout (tools/ is not exported)';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'neoweb-release-gate-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));

function write(file, contents, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { mode });
}

/** Run `release.sh --apply` in a fresh repository; `prepare` adds engine files. */
function release(name, prepare) {
  const dir = path.join(base, name);
  write(
    path.join(dir, 'tools/release.sh'),
    fs.readFileSync(path.join(repoRoot, 'tools/release.sh')),
    0o755,
  );
  write(path.join(dir, 'package.json'), '{ "version": "0.1.0" }\n');
  write(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n');
  write(path.join(dir, 'engine/package.json'), '{}\n');
  write(path.join(dir, '.gitignore'), 'node_modules/\nbin/\ncalls\n');
  // The stub records the call and fails, so the script stops at its first step.
  write(
    path.join(dir, 'bin/npm'),
    '#!/bin/sh\necho "$NEOWEB_REQUIRE_ENGINE_ARTIFACTS $*" >>calls\nexit 7\n',
    0o755,
  );
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: dir },
    );
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  prepare?.(dir);
  const result = spawnSync('bash', ['tools/release.sh', '--apply', '0.2.0'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}` },
  });
  const calls = path.join(dir, 'calls');
  return { ...result, calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '' };
}

function installEngine(dir) {
  write(path.join(dir, 'engine/node_modules/typescript/bin/tsc'), '');
  write(path.join(dir, 'engine/node_modules/@wasm-gaming/engine-specs/package.json'), '{}');
}

test('release stops before the gate without engine dependencies', { skip }, () => {
  const result = release('missing');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /engine dependencies are missing.*npm ci/);
  assert.equal(result.calls, '');
});

test('release stops before make could run npm install', { skip }, () => {
  const result = release('stale', (dir) => {
    installEngine(dir);
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(dir, 'engine/node_modules'), past, past);
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /newer than engine\/node_modules.*npm ci/);
  assert.equal(result.calls, '');
});

test('the release gate runs npm test with the artifact test required', { skip }, () => {
  const result = release('ready', installEngine);
  assert.equal(result.calls, '1 test\n', result.stderr);
});

test('a required artifact test fails instead of skipping without the dependencies', () => {
  const dir = path.join(base, 'artifacts');
  const file = path.join(dir, 'app/tests/engine-artifacts.test.mjs');
  write(file, fs.readFileSync(path.join(repoRoot, 'app/tests/engine-artifacts.test.mjs')));
  fs.cpSync(path.join(repoRoot, 'app/public/engine'), path.join(dir, 'app/public/engine'), {
    recursive: true,
  });
  const run = (required) => {
    const env = { ...process.env, NEOWEB_REQUIRE_ENGINE_ARTIFACTS: required };
    // Otherwise the child reports to this runner instead of on its own.
    delete env.NODE_TEST_CONTEXT;
    return spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], {
      encoding: 'utf8',
      env,
    });
  };
  const optional = run('');
  assert.equal(optional.status, 0, optional.stdout);
  assert.match(optional.stdout, /# skipped 1/);
  const enforced = run('1');
  assert.equal(enforced.status, 1, enforced.stdout);
  assert.match(enforced.stdout, /engine dependencies are not installed/);
});
