/**
 * Landing status model — the pure decision layer behind the start page.
 *
 * The view owns the DOM, the labels, the persistence and the file pickers; this
 * module only turns the current selection into the status text, tone, blocker
 * and BIOS details. It imports nothing so `node --test` can load it directly
 * (type stripping cannot resolve the app's extensionless imports).
 */

export const REQUIRED_ROM_TEXT =
  'Required — choose a .neo cartridge image (or a disc image for a CD system)';
export const REQUIRED_BIOS_TEXT =
  'Required — choose a MAME-format .zip matching the selected system';
export const DISC_SYSTEM_NOTE = 'This disc image needs a CD system.';
export const CARTRIDGE_SYSTEM_NOTE =
  'This cartridge needs a cartridge system (AES, MVS or Universe BIOS).';
export const BIOS_DETAILS_POINTER = 'BIOS zip problem — see details.';
export const BIOS_DETAILS_MAX = 200;
export const NO_FILE_SELECTED_TEXT = 'No file selected';
export const SECOND_BIOS_MISSING_TEXT = 'second BIOS missing — select neocdz.zip too';
export const MAIN_BIOS_MISSING_TEXT = 'main BIOS missing — add the zip it belongs to';
export const SECOND_BIOS_SUFFIX = ' (second BIOS)';
export const BIOS_CHECK_UNAVAILABLE_TEXT =
  'BIOS check unavailable — the engine BIOS helper did not load. Reload the page.';
export const BIOS_INSPECT_UNAVAILABLE_TEXT =
  'BIOS check unavailable — the BIOS zip could not be inspected. Choose another zip or reload the page.';
export const IGNORED_BIOS_NOTE_TEXT =
  'ignored — a zip for the same BIOS role is already selected.';

export type StatusTone = 'empty' | 'pending' | 'ok' | 'error';
export type RowSlot = 'rom' | 'bios';
export type StartBlocker = RowSlot | 'system' | null;

export interface StatusModel {
  tone: StatusTone;
  text: string;
}

export interface RomStatusInput {
  /** ROM row file name, or null when the row is empty. */
  fileName: string | null;
  /** Pre-formatted size for the main file (or the whole disc set). */
  sizeText: string | null;
  /** Track-file count when the pick was a .cue plus tracks; null otherwise. */
  trackCount: number | null;
  /** True when the pick is a CD disc image, for the "(CD disc image)" suffix. */
  discKind: boolean;
  /** Inspection error on the ROM slot, if any. */
  error: string | null;
  /** True once Start was pressed: an empty row shows the required text. */
  startAttempt: boolean;
}

export interface BiosFileSummary {
  name: string;
  sizeText: string;
}

export interface BiosStatusInput {
  main: BiosFileSummary | null;
  second: BiosFileSummary | null;
  mainError: string | null;
  secondError: string | null;
  /** Read failures stay inline even when long; engine messages go to details. */
  mainErrorAlwaysInline: boolean;
  secondErrorAlwaysInline: boolean;
  /** Non-blocking note for a stray file dropped on the BIOS row. */
  note: string | null;
  startAttempt: boolean;
  /**
   * Defensive fallback: cdf/cdt only need a second neocdz.zip when the main
   * neocd.zip lacks 000-lo.lo; MAME main archives include it on their own.
   */
  needsSecondBios: boolean;
}

export interface BiosDetailModel {
  slot: 'bios' | 'bios2';
  message: string;
}

export interface BiosStatusModel extends StatusModel {
  details: BiosDetailModel[];
}

export interface StartBlockerInput {
  romPresent: boolean;
  romError: string | null;
  biosPresent: boolean;
  biosError: string | null;
  bios2Error: string | null;
  needsSecondBios: boolean;
  bios2Present: boolean;
  /** Disc image classified on a cartridge-only system. */
  discOnNonCd: boolean;
  /** `.neo` cartridge classified on a CD system. */
  cartridgeOnCd: boolean;
}

export function romNoFileStatus(): StatusModel {
  return { tone: 'empty', text: NO_FILE_SELECTED_TEXT };
}

export function romCheckingStatus(fileName: string): StatusModel {
  return { tone: 'pending', text: `Checking ${fileName}…` };
}

/** ROM row text and tone: pending/error/no-file, or the file summary. */
export function romStatus(input: RomStatusInput): StatusModel {
  if (input.startAttempt && !input.fileName) {
    return { tone: 'error', text: REQUIRED_ROM_TEXT };
  }
  if (input.error) return { tone: 'error', text: input.error };
  if (!input.fileName) return romNoFileStatus();
  if (input.trackCount !== null) {
    return {
      tone: 'ok',
      text: `${input.fileName} + ${input.trackCount} track file(s) · ${input.sizeText} (CD disc image)`,
    };
  }
  return {
    tone: 'ok',
    text: `${input.fileName} · ${input.sizeText}${
      input.discKind ? ' (CD disc image)' : ''
    }`,
  };
}

/** Engine messages with a member list (or very long) go into <details>. */
export function needsBiosDetails(message: string): boolean {
  return message.includes('found:') || message.length > BIOS_DETAILS_MAX;
}

/**
 * One status line for the BIOS row, which can hold a main and an aux zip.
 * Details are returned without labels: the view owns the slot labels.
 */
export function biosStatus(input: BiosStatusInput): BiosStatusModel {
  const parts: string[] = [];
  if (input.main) parts.push(`${input.main.name} · ${input.main.sizeText}`);
  if (input.second) {
    parts.push(`${input.second.name} · ${input.second.sizeText}${SECOND_BIOS_SUFFIX}`);
  }
  const names = parts.join(' + ');

  // Keep the row in step with start(): a green row must never hide a blocker.
  const problems: string[] = [];
  const details: BiosDetailModel[] = [];
  const addError = (
    slot: 'bios' | 'bios2',
    message: string,
    alwaysInline: boolean,
  ): void => {
    if (!alwaysInline && needsBiosDetails(message)) {
      details.push({ slot, message });
    } else {
      problems.push(message);
    }
  };
  if (input.mainError) {
    addError('bios', input.mainError, input.mainErrorAlwaysInline);
  }
  if (input.secondError) {
    addError('bios2', input.secondError, input.secondErrorAlwaysInline);
  }
  if (!input.main && input.second) problems.push(MAIN_BIOS_MISSING_TEXT);
  if (!input.main && !input.second && input.startAttempt) {
    problems.push(REQUIRED_BIOS_TEXT);
  }
  if (input.needsSecondBios && input.main && !input.second) {
    problems.push(SECOND_BIOS_MISSING_TEXT);
  }
  if (details.length) problems.push(BIOS_DETAILS_POINTER);

  const text = [names, ...problems, input.note]
    .filter((part) => !!part)
    .join(' — ');
  const tone: StatusTone = problems.length
    ? 'error'
    : input.note
      ? 'pending'
      : names
        ? 'ok'
        : 'empty';
  return { tone, text: text || NO_FILE_SELECTED_TEXT, details };
}

/** Note for duplicate same-role BIOS zips in a single selection. */
export function ignoredBiosNote(names: readonly string[]): string | null {
  if (!names.length) return null;
  const quoted = names.map((name) => `“${name}”`).join(', ');
  return `${quoted} ${IGNORED_BIOS_NOTE_TEXT}`;
}

/**
 * BIOS row note from the stray-file note and ignored duplicates, each reported
 * once so the stray message is never repeated.
 */
export function biosRowNote(
  strayNote: string | null,
  ignoredNames: readonly string[],
): string | null {
  const parts = [strayNote, ignoredBiosNote(ignoredNames)].filter(
    (part): part is string => !!part,
  );
  return parts.length ? parts.join(' ') : null;
}

/** First problem that blocks Start, in the order the user must fix them. */
export function firstBlocker(input: StartBlockerInput): StartBlocker {
  if (!input.romPresent || input.romError) return 'rom';
  if (!input.biosPresent || input.biosError || input.bios2Error) return 'bios';
  if (input.needsSecondBios && !input.bios2Present) return 'bios';
  if (input.discOnNonCd || input.cartridgeOnCd) return 'system';
  return null;
}

/** System note: visible only when the game and the system do not fit. */
export function discNote(
  discKind: boolean,
  isCd: boolean,
  cartridge: boolean,
): string {
  if (discKind && !isCd) return DISC_SYSTEM_NOTE;
  return cartridge && isCd ? CARTRIDGE_SYSTEM_NOTE : '';
}
