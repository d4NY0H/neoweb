import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const files = ['tools/release.sh', 'docs/DEVELOPMENT.md'].map((name) =>
  path.join(repoRoot, name),
);
const skip = files.every((file) => fs.existsSync(file))
  ? false
  : 'tools/ and docs/ are not exported';

test('release.sh and DEVELOPMENT.md give the same publish commands', { skip }, () => {
  const [release, docs] = files.map((file) =>
    (fs.readFileSync(file, 'utf8').match(/rsync -a[^\n]*/g) ?? []),
  );
  assert.equal(release.length, 2);
  assert.deepEqual(release, docs);
});
