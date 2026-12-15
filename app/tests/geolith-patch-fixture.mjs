/**
 * Synthetic pinned-Geolith fixture for host-side core-patch tests.
 *
 * Builds tiny `src/geo_cd.c`/`src/geo_cd.h` files whose context around the
 * tracked patch hunks matches the pinned 0.5.1 sources (with filler comments
 * so the hunk line numbers line up). Tests can then run the real `git apply`
 * from the build script and compile the patched header without checking out or
 * downloading the upstream Geolith repository.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
export const CORE_PATCH_PATH = path.join(
  repoRoot,
  'engine/scripts/patches/0001-geo-cd-vectable-getter.patch',
);

export function writeSyntheticPinTree(dir) {
  const src = path.join(dir, 'src');
  fs.mkdirSync(src, { recursive: true });

  const cLines = [];
  while (cLines.length < 1949) cLines.push('/* filler */');
  cLines.push(
    '',
    'int geo_cd_sector_decoded_this_frame(void) {',
    '    return sector_decoded_this_frame;',
    '}',
    '',
    'void geo_cd_clear_sector_decoded(void) {',
    '    sector_decoded_this_frame = 0;',
    '}',
  );
  fs.writeFileSync(path.join(src, 'geo_cd.c'), `${cLines.join('\n')}\n`);

  const hLines = ['#ifndef GEO_CD_H', '#define GEO_CD_H'];
  while (hLines.length < 68) hLines.push('/* filler */');
  hLines.push(
    'void geo_cd_set_speed_hack(int enabled);',
    'void geo_cd_set_dma_len_limit(int enabled);',
    '',
    '// Loading skip — returns 1 if a CD sector was decoded this frame',
    'int geo_cd_sector_decoded_this_frame(void);',
    'void geo_cd_clear_sector_decoded(void);',
    '',
    '#endif',
  );
  fs.writeFileSync(path.join(src, 'geo_cd.h'), `${hLines.join('\n')}\n`);

  const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
  if (init.status !== 0) {
    throw new Error(`git init failed in fixture: ${init.stderr || init.error}`);
  }
}

export function runGitApply(dir, check = false, patchPath = CORE_PATCH_PATH) {
  return spawnSync(
    'git',
    ['apply', ...(check ? ['--check'] : ['--whitespace=nowarn']), patchPath],
    { cwd: dir, encoding: 'utf8' },
  );
}
