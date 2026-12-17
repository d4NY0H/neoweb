/**
 * tools/export-public.sh copies the committed tree, never the working tree.
 *
 * Each test builds a throwaway git repository with the script, tracked files in
 * the exported paths, an untracked private note inside an exported path and an
 * untracked file outside. A stub `npx` stands in for the Vite build, so nothing
 * here builds the real site or touches the network.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

// tools/ is not part of the public export; skip there with a reason.
const skip = fs.existsSync(path.join(repoRoot, 'tools/export-public.sh'))
  ? false
  : 'private tooling is not part of this checkout (tools/ is not exported)';
const toolsTest = (name, fn) => test(name, { skip }, fn);

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'neoweb-export-test-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));

let sequence = 0;

function git(cwd, ...args) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test Fixture',
      '-c',
      'user.email=fixture@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  ).trim();
}

function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

/** Fixture repo with one commit, then private untracked files on top. */
function createRepo() {
  const dir = path.join(base, `repo-${sequence++}`);
  write(
    path.join(dir, 'tools/export-public.sh'),
    fs.readFileSync(path.join(repoRoot, 'tools/export-public.sh')),
  );
  fs.chmodSync(path.join(dir, 'tools/export-public.sh'), 0o755);
  write(path.join(dir, '.gitignore'), 'node_modules/\n.tmp/\n');
  write(path.join(dir, 'package.json'), '{}\n');
  write(path.join(dir, 'README.md'), 'readme\n');
  write(path.join(dir, 'CHANGELOG.md'), 'notes\n');
  write(path.join(dir, 'app/src/main.ts'), 'export const committed = 1;\n');
  write(path.join(dir, 'engine/sdk.ts'), 'export {};\n');
  write(path.join(dir, 'docs/DEVELOPMENT.md'), 'private docs\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'fixture');
  fs.mkdirSync(path.join(dir, 'app/node_modules'));
  // Untracked, not ignored: the old working-tree copy exported these.
  write(path.join(dir, 'app/NOTES.md'), 'private note\n');
  write(path.join(dir, 'engine/scratch/todo.txt'), 'private todo\n');
  write(path.join(dir, 'docs/REVIEW.md'), 'private review\n');
  return dir;
}

/** A stub npx that only creates the requested --outDir. */
function stubNpx() {
  const bin = path.join(base, `bin-${sequence++}`);
  write(
    path.join(bin, 'npx'),
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = "--outDir" ]; then mkdir -p "$2"; fi',
      '  shift',
      'done',
      '',
    ].join('\n'),
  );
  fs.chmodSync(path.join(bin, 'npx'), 0o755);
  return { PATH: `${bin}:${process.env.PATH}` };
}

function runExport(repo, env = {}) {
  const result = spawnSync('bash', ['tools/export-public.sh'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...stubNpx(), ...env },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(dir, full));
    }
  };
  walk(dir);
  return out.sort();
}

toolsTest('export copies HEAD only and never untracked files', () => {
  const repo = createRepo();
  const result = runExport(repo);
  assert.equal(result.code, 0, result.stderr);

  const exported = path.join(repo, '.tmp/public/repo');
  assert.deepEqual(listFiles(exported), [
    '.gitignore',
    'CHANGELOG.md',
    'README.md',
    'app/src/main.ts',
    'engine/sdk.ts',
    'package.json',
  ]);
  assert.ok(fs.existsSync(path.join(repo, '.tmp/public/site/.nojekyll')));
  // The node_modules link used for the build is removed again.
  assert.equal(fs.existsSync(path.join(exported, 'app/node_modules')), false);
});

toolsTest('export refuses uncommitted changes to exported paths', () => {
  const repo = createRepo();
  write(path.join(repo, 'app/src/main.ts'), 'export const committed = 2;\n');

  const refused = runExport(repo);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /uncommitted changes/);
  assert.match(refused.stderr, /app\/src\/main\.ts/);
  assert.equal(fs.existsSync(path.join(repo, '.tmp/public/repo')), false);

  // The override exports HEAD, not the edited working copy.
  const forced = runExport(repo, { NEOWEB_EXPORT_ALLOW_DIRTY: '1' });
  assert.equal(forced.code, 0, forced.stderr);
  assert.match(forced.stderr, /not exported/);
  assert.equal(
    fs.readFileSync(path.join(repo, '.tmp/public/repo/app/src/main.ts'), 'utf8'),
    'export const committed = 1;\n',
  );
});

toolsTest('export still refuses a committed game or BIOS file', () => {
  const repo = createRepo();
  write(path.join(repo, 'app/public/neogeo.zip'), 'zip');
  git(repo, 'add', '-f', 'app/public/neogeo.zip');
  git(repo, 'commit', '-q', '-m', 'oops');

  const result = runExport(repo);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /game, BIOS or key files/);
});
