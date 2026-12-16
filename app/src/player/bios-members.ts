/**
 * BIOS zip member markers shared by the landing router and the cartridge
 * BIOS check. Import-free so `node --test` can load it directly.
 *
 * The cartridge markers are deliberately broad negative markers, not a
 * completeness check: any set that keeps a cartridge entry or the sfix/sm1
 * pair must still pass. Renamed archives pass; renamed members without a
 * marker do not.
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
