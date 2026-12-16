/**
 * Dev-only fixture loader for simulator / real-device testing.
 *
 * The normal flow needs file-picker taps, which are not scriptable in the iOS
 * Simulator. In `vite dev` this module can preload the same `File` objects from
 * URLs instead, so the full boot path (worker, streaming VFS, presentation,
 * audio) can be exercised on real Safari.
 *
 * It is dead code in production builds: the whole body is behind
 * `import.meta.env.DEV`, which Vite folds to `false`.
 *
 * Usage (serve fixtures through the dev server, e.g. with a local symlink
 * `app/public/fixtures` — see docs/DEVELOPMENT.md):
 *
 *   http://localhost:5173/?fixture=cd-small
 *   http://localhost:5173/?fixtureRom=/fixtures/cd-small/game.cue
 *     &fixtureDisc=/fixtures/cd-small/game.cue,/fixtures/cd-small/game.bin
 *     &fixtureBios=/fixtures/neocdz.zip
 *
 * `?fixture=` is a shortcut for the local test assets (see FIXTURE_SHORTCUTS);
 * the explicit `fixtureRom`/`fixtureBios` parameters win.
 *
 * Optional parameters:
 *   fixtureBios2   optional second/auxiliary BIOS zip
 *   fixtureSystem  force a hardware system (e.g. `cdz`, `mvs`)
 *   fixtureDisc    comma-separated cue/track URLs selected together
 */

import { detectSystemForFiles, type SelectedFiles } from './assets';
import { GEOLITH_SYSTEMS, type GeolithSystem } from './engine-types';

export interface DevFixture {
  files: SelectedFiles;
  system: GeolithSystem;
}

/**
 * Shortcuts for the local test assets (/tmp/neoweb-fixtures + the gitignored
 * `app/public/fixtures` symlink). Keep them small: the dev loader fetches the
 * whole file into memory, so the 763 MB disc is intentionally not listed.
 */
const FIXTURE_SHORTCUTS: Readonly<
  Record<string, { rom: string; disc?: string[]; bios?: string; system?: GeolithSystem }>
> = {
  'cd-small': {
    rom: '/fixtures/cd-small/game.cue',
    disc: ['/fixtures/cd-small/game.cue', '/fixtures/cd-small/game.bin'],
    bios: '/fixtures/neocdz.zip',
  },
  cart: { rom: '/fixtures/turfmast.neo', bios: '/fixtures/neogeo.zip' },
  // CHD fixtures (created locally with chdman; app/public/fixtures symlink).
  // `chd-small` is the 4.4 MB data-track-only image (fast, no music);
  // `chd-full` is the full 243 MB Tumble Pop image (heavy fetch; desktop/
  // simulator only — on a real phone prefer the file picker).
  'chd-small': {
    rom: '/fixtures/disc-small.chd',
    bios: '/fixtures/neocdz.zip',
  },
  'chd-full': {
    rom: '/fixtures/tumblepcd.chd',
    bios: '/fixtures/neocdz.zip',
  },
};

function fileNameFromUrl(url: string): string {
  try {
    const path = new URL(url, document.baseURI).pathname;
    return decodeURIComponent(path.split('/').pop() || 'fixture.bin');
  } catch {
    return 'fixture.bin';
  }
}

async function fetchFixtureFile(url: string): Promise<File> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`fixture ${url}: HTTP ${response.status}`);
  }
  const blob = await response.blob();
  if (blob.type.startsWith('text/html')) {
    // A missing fixture falls through to the dev server's app shell.
    throw new Error(
      `fixture ${url}: the dev server returned HTML, not a file — check the name ` +
        `(available shortcuts: ${Object.keys(FIXTURE_SHORTCUTS).join(', ')})`,
    );
  }
  return new File([blob], fileNameFromUrl(url), {
    type: blob.type || 'application/octet-stream',
  });
}

/** Preload the fixtures named in the URL, or null when there are none. */
export async function applyDevFixture(): Promise<DevFixture | null> {
  if (!import.meta.env.DEV) return null;
  const params = new URLSearchParams(location.search);
  const shortcutName = params.get('fixture');
  const shortcut = shortcutName ? FIXTURE_SHORTCUTS[shortcutName] : undefined;
  if (shortcutName && !shortcut) {
    throw new Error(
      `unknown fixture shortcut “${shortcutName}” (available: ${Object.keys(FIXTURE_SHORTCUTS).join(', ')})`,
    );
  }
  const romUrl = params.get('fixtureRom') ?? shortcut?.rom;
  const biosUrl = params.get('fixtureBios') ?? shortcut?.bios;
  if (!romUrl) return null;

  const [rom, bios, bios2] = await Promise.all([
    fetchFixtureFile(romUrl),
    biosUrl ? fetchFixtureFile(biosUrl) : Promise.resolve(null),
    params.get('fixtureBios2') ? fetchFixtureFile(params.get('fixtureBios2')!) : Promise.resolve(null),
  ]);

  const disc: File[] = [];
  const discUrls =
    params.get('fixtureDisc')?.split(',') ?? (params.has('fixtureRom') ? [] : shortcut?.disc ?? []);
  for (const url of discUrls.map((entry) => entry.trim()).filter(Boolean)) {
    disc.push(await fetchFixtureFile(url));
  }

  const files: SelectedFiles = { rom, bios, bios2, disc };
  const forcedSystem =
    (params.get('fixtureSystem') as GeolithSystem | null) ?? shortcut?.system ?? null;
  const system =
    forcedSystem && GEOLITH_SYSTEMS.includes(forcedSystem)
      ? forcedSystem
      : (await detectSystemForFiles(files, 'uni')) ?? 'uni';

  console.info(
    `[neoweb:dev-fixture] rom=${rom.name} bios=${bios?.name ?? '-'} system=${system}` +
      (disc.length ? ` disc=${disc.length} files` : ''),
  );
  return { files, system };
}
