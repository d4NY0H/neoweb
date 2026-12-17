/**
 * BIOS zip member markers shared by the landing router and the cartridge
 * BIOS check. Import-free so `node --test` can load it directly.
 *
 * The cartridge markers are deliberately broad negative markers, not a
 * completeness check: any set that keeps a cartridge entry or the sfix/sm1
 * pair passes them. Renamed archives pass; renamed members without a marker
 * do not. The one deliberate exception (owner decision) is
 * `cartBiosRegionProblem`: the main BIOS ROM the core extracts for the chosen
 * system and region (on the Universe BIOS any uni-bios_*.rom) is required,
 * because the core needs exactly that file to boot.
 */

/** Front/top-loader CD BIOS members. */
export const CD_MAIN_MEMBERS: readonly string[] = [
  'front-sp1.bin',
  'top-sp1.bin',
];

/** Shared SNK zoom-table member required by every Neo Geo BIOS path. */
export const LO_TABLES_MEMBER = '000-lo.lo';

/** The Irritating Maze auxiliary BIOS marker. */
export const IRRMAZE_AUX_MEMBERS: readonly string[] = ['236-bios.sp1'];

/**
 * Cartridge main BIOS members. 000-lo.lo alone is *not* a marker: neogeo.zip,
 * aes.zip and neocdz.zip all carry it.
 */
export const CART_MAIN_RE =
  /^(sp-.*\.sp1|sp1?[-.].*\.(bin|sp1|rom)|vs-bios\.rom|japan-.*\.bin|neo-epo\.bin|neo-po\.bin|neodebug\.rom|uni-bios_.*\.rom|sp1\.jipan\.1024)$/i;

const DISC_MEMBER_RE = /\.(cue|iso|chd)$/i;

/** Basename of every member, lower-cased; null becomes an empty list. */
export function normalizeBiosMemberNames(
  names: readonly string[] | null,
): string[] {
  return (names ?? []).map((name) => {
    const i = name.lastIndexOf('/');
    return (i >= 0 ? name.slice(i + 1) : name).toLowerCase();
  });
}

/**
 * True when a BIOS archive directly contains 000-lo.lo. MAME neocd.zip sets
 * include it, so cdf/cdt need only that zip; the auxiliary neocdz.zip fallback
 * exists only for a repacked or trimmed main lacking 000-lo.lo.
 */
export function biosHasLoTables(names: readonly string[] | null): boolean {
  return (names ?? []).some((name) => {
    const i = name.lastIndexOf('/');
    return (i >= 0 ? name.slice(i + 1) : name) === LO_TABLES_MEMBER;
  });
}

export type BiosMemberKind =
  | 'disc'
  | 'front'
  | 'neocdz'
  | 'irrmaze'
  | 'cart'
  | 'unknown';

/**
 * Classify a BIOS zip by its member names. Precedence: disc image, front/top
 * loader, CDZ, The Irritating Maze, cartridge. `unknown` means no marker was
 * found (an empty or non-BIOS zip); 000-lo.lo alone stays unknown.
 */
export function classifyBiosMembers(
  names: readonly string[] | null,
): BiosMemberKind {
  const members = normalizeBiosMemberNames(names);
  if (members.some((name) => DISC_MEMBER_RE.test(name))) return 'disc';
  if (members.some((name) => CD_MAIN_MEMBERS.includes(name))) return 'front';
  if (members.includes('neocd.bin')) return 'neocdz';
  if (members.some((name) => IRRMAZE_AUX_MEMBERS.includes(name))) {
    // Before the cartridge markers: a non-merged irrmaze.zip also inherits
    // sfix/sm1 and other shared ROMs from its parent set.
    return 'irrmaze';
  }
  if (
    members.some((name) => CART_MAIN_RE.test(name)) ||
    (members.includes('sfix.sfix') && members.includes('sm1.sm1'))
  ) {
    return 'cart';
  }
  return 'unknown';
}

/**
 * Why a BIOS zip cannot serve the current system, or null when it can. This is
 * a negative-marker check only: it never requires a complete cartridge set.
 */
export function biosSystemProblem(
  name: string,
  kind: BiosMemberKind,
  isCd: boolean,
): string | null {
  if (isCd) return null;
  if (kind === 'front' || kind === 'neocdz') {
    return `“${name}” is a CD BIOS — switch Hardware to a CD system.`;
  }
  if (kind === 'unknown') {
    return `“${name}” contains no cartridge BIOS ROMs — choose a MAME neogeo.zip or aes.zip.`;
  }
  if (kind === 'disc') {
    // Defensive: the router maps disc zips to stray before they reach a slot.
    return `“${name}” contains a disc image, not a BIOS.`;
  }
  return null;
}

/* ------------------------------------------------------- Universe BIOS */

/** `uni-bios_<major>_<minor>[o].rom`; the `o` marks an older build. */
const UNI_BIOS_MEMBER_RE = /^uni-bios_(\d+)_(\d+)(o?)\.rom$/i;

/** One Universe BIOS member of a cartridge BIOS archive. */
export interface UniBiosVersion {
  /** Member name exactly as stored in the archive. */
  member: string;
  major: number;
  minor: number;
  /** `uni-bios_X_Yo.rom`: an older build of the same version number. */
  older: boolean;
  /** Display form, e.g. `4.0` or `2.3o`. */
  label: string;
}

/**
 * The newest Universe BIOS among raw zip member names, or null. Mirrors
 * `newestUniBios` in `engine/src/geolith.disc.ts`, which decides what the
 * engine really loads (a unit test keeps the two in step): root-level members
 * only, case ignored, ordered by major then minor, and a plain `X_Y` beats the
 * older `X_Yo` build of the same number. Versions newer than 4.0 count too.
 */
export function newestUniBios(
  names: readonly string[] | null,
): UniBiosVersion | null {
  let best: UniBiosVersion | null = null;
  for (const name of names ?? []) {
    if (name.includes('/') || name.includes('\\')) continue;
    const match = UNI_BIOS_MEMBER_RE.exec(name);
    if (!match) continue;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const older = match[3] !== '';
    if (
      !best ||
      major > best.major ||
      (major === best.major && minor > best.minor) ||
      (major === best.major && minor === best.minor && best.older && !older)
    ) {
      best = {
        member: name,
        major,
        minor,
        older,
        label: `${major}.${minor}${older ? 'o' : ''}`,
      };
    }
  }
  return best;
}

/* ------------------------------------------------- region BIOS members */

/** Regions, mirroring `GeolithRegion` (import-free copy). */
export type BiosRegion = 'us' | 'jp' | 'eu' | 'as';

/**
 * The main BIOS member the core's `geo_bios_load()` extracts for a cartridge
 * system and region. AES uses the Japanese ROM for Japan and the export ROM
 * for every other region. Null for `uni` (any Universe BIOS version, see
 * `newestUniBios`) and for systems this does not cover.
 */
export function cartMainBiosMember(
  system: string,
  region: BiosRegion,
): string | null {
  if (system === 'aes') return region === 'jp' ? 'neo-po.bin' : 'neo-epo.bin';
  if (system === 'mvs') {
    switch (region) {
      case 'jp':
        return 'japan-j3.bin';
      case 'as':
        return 'sp-45.sp1';
      case 'eu':
        return 'sp-s2.sp1';
      default:
        return 'sp-u2.sp1';
    }
  }
  return null;
}

/** Region names as the landing page shows them. */
export const BIOS_REGION_NAMES: Readonly<Record<BiosRegion, string>> = {
  us: 'USA',
  jp: 'Japan',
  eu: 'Europe',
  as: 'Asia',
};

/**
 * Why a cartridge BIOS zip cannot boot the chosen system and region, or null.
 * Checks only the one main BIOS ROM the core extracts for that pair, the way
 * the core finds it (archive root, case ignored); the rest of the set keeps
 * the negative-marker rule of `biosSystemProblem`.
 */
export function cartBiosRegionProblem(
  name: string,
  names: readonly string[] | null,
  system: string,
  region: BiosRegion,
): string | null {
  if (system === 'uni') {
    return newestUniBios(names)
      ? null
      : `“${name}” has no Universe BIOS (uni-bios_*.rom) — choose a neogeo.zip that contains one, or switch Hardware to MVS.`;
  }
  const member = cartMainBiosMember(system, region);
  if (!member) return null;
  const present = (names ?? []).some(
    (entry) => entry.toLowerCase() === member,
  );
  if (present) return null;
  const archive = system === 'aes' ? 'aes.zip' : 'neogeo.zip';
  return `“${name}” has no ${member}, the ${system.toUpperCase()} BIOS for the ${BIOS_REGION_NAMES[region]} region — choose a MAME ${archive} that contains it, or change the region.`;
}

const CD_BIOS_HINTS: Readonly<Record<string, string>> = {
  cdf: 'neocd.zip with front-sp1.bin and 000-lo.lo',
  cdt: 'neocd.zip with top-sp1.bin and 000-lo.lo',
  cdz: 'neocdz.zip with neocd.bin and 000-lo.lo',
  cdu: 'neocdz.zip with uni-bioscd33.rom and 000-lo.lo',
};

/**
 * Which MAME BIOS archive and members the selected system and region expect
 * (the landing page's `BIOS expected:` line). The CD BIOS files do not depend
 * on the region, and the Universe BIOS takes any version.
 */
export function biosHint(system: string, region: BiosRegion): string {
  if (system === 'uni') {
    return 'neogeo.zip with a Universe BIOS (uni-bios_*.rom, any version; the newest is used), 000-lo.lo, sfix.sfix and sm1.sm1';
  }
  const member = cartMainBiosMember(system, region);
  const regionName = BIOS_REGION_NAMES[region];
  if (system === 'mvs' && member) {
    return `neogeo.zip with ${member}, 000-lo.lo, sfix.sfix and sm1.sm1 (${regionName} region)`;
  }
  if (system === 'aes' && member) {
    return `aes.zip with ${member} and 000-lo.lo (${regionName} region)`;
  }
  return CD_BIOS_HINTS[system] ?? '';
}
