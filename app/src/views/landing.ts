/**
 * Landing view — the start page.
 *
 * The view owns the file pickers, drag & drop zone and system selector, and
 * shows every problem inline on the row or field it belongs to.
 * It mutates the shared `appState` but never boots the engine itself: pressing
 * a start CTA checks the selection, marks the first blocker, (optionally)
 * requests fullscreen *inside the click gesture*, then routes to `#/play`.
 */

import {
  MAX_BIOS_ZIP_BYTES,
  routeBiosFiles,
  detectSystemForFiles,
  extensionOf,
  formatBytes,
  inspectAsset,
  loadDiscModule,
  readZipMemberNames,
  resetDiscModuleLoad,
  type AssetKind,
  type AssetSlot,
} from '../assets';
import {
  CORE_OPTION_LABELS,
  CORE_REGION_LABELS,
  CORE_REGIONS,
  effectiveCoreOptions,
  isCoreRegion,
  regionSelectable,
  writeCoreOptions,
  type CoreOptions,
} from '../core-options';
import {
  GEOLITH_SYSTEMS,
  isCdSystem,
  SYSTEM_LABELS,
  type GeolithSystem,
} from '../engine-types';
import { enterFullscreen } from '../fullscreen';
import { ISOLATION_NOTICES } from '../isolation';
import type { AppState } from '../main';
import { APP_VERSION, GEOLITH_VERSION } from '../version';
import {
  biosHasLoTables,
  biosHint,
  biosSystemProblem,
  cartBiosRegionProblem,
  classifyBiosMembers,
} from '../player/bios-members';
import { buildVfsFromFiles } from '../player/cue-vfs';
import {
  BIOS_CHECK_UNAVAILABLE_TEXT,
  BIOS_INSPECT_UNAVAILABLE_TEXT,
  NO_FILE_SELECTED_TEXT,
  biosRowNote,
  biosStatus,
  discNote as discNoteText,
  firstBlocker as firstStartBlocker,
  romCheckingStatus,
  romNoFileStatus,
  romStatus,
  type BiosDetailModel,
  type BiosFileSummary,
  type StartBlocker,
  type StatusModel,
  type StatusTone,
} from './landing-status';
import {
  START_GUARD_EXPIRED,
  START_GUARD_HEADER_MS,
  START_GUARD_TIMEOUT_TEXT,
  START_GUARD_VALIDATE_MS,
  START_GUARD_VFS_MS,
  START_GUARD_ZIP_MS,
  awaitDeadline,
  startDeadline,
  type StartDeadline,
} from './start-guard';

const SLOT_LABELS: Readonly<Record<AssetSlot, string>> = {
  rom: 'ROM',
  bios: 'BIOS',
  bios2: 'Second BIOS',
};

/** Slots that have their own row in the UI (the BIOS picker takes both). */
const ROW_SLOTS = ['rom', 'bios'] as const;
type RowSlot = (typeof ROW_SLOTS)[number];

/** Outcome of one BIOS pick, so the drop summary can report skipped files. */
interface BiosPickResult {
  applied: boolean;
  /** Files from this pick that landed in a BIOS slot; the rest were skipped. */
  added: number;
}

const SLOT_HINTS: Readonly<Record<RowSlot, string>> = {
  rom: '.neo cartridge. CD: select the .cue and all its tracks (bin, img, iso, wav, flac) together, or one .chd',
  bios: 'MAME-format BIOS zip for the selected system. cdf/cdt: neocd.zip with 000-lo.lo is enough',
};

const SLOT_ACCEPT: Readonly<Record<RowSlot, string>> = {
  // No filter: mobile pickers grey out extensions they do not know (.cue).
  rom: '',
  bios: '.zip',
};

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function isGeolithSystem(value: string): value is GeolithSystem {
  return (GEOLITH_SYSTEMS as readonly string[]).includes(value);
}

function isDiscKind(kind: AssetKind | null): boolean {
  return kind === 'cd-disc-chd' || kind === 'cd-disc-files';
}

/**
 * Drop summary text: action only. When a BIOS pick skipped a file (a duplicate,
 * a stray game or a discarded BIOS family), say how many files were actually
 * added; the row note explains why.
 */
function dropSummaryText(
  applied: boolean,
  added: number,
  files: readonly File[],
): string {
  const names =
    files.length > 1 ? `${files.length} files` : (files[0]?.name ?? 'file');
  if (!applied) return `Ignored: ${names}`;
  if (added < files.length) {
    return `Added: ${added} of ${files.length} files`;
  }
  return `Added: ${names}`;
}

function fileRow(slot: RowSlot): string {
  const label = SLOT_LABELS[slot];
  return `
    <div class="file-row" data-file-row="${slot}">
      <div class="file-row-head">
        <span class="file-label">${escapeHtml(label)}</span>
        <span class="file-hint">${escapeHtml(SLOT_HINTS[slot])}</span>
      </div>
      <div class="file-row-body">
        <button type="button" class="btn btn-quiet" data-pick="${slot}">Choose file(s)…</button>
        <input
          type="file"
          class="visually-hidden"
          data-input="${slot}"
          accept="${SLOT_ACCEPT[slot]}"
          multiple
          tabindex="-1"
          aria-hidden="true"
        />
        <span class="file-status" data-status="${slot}" data-tone="empty" role="status">
          ${escapeHtml(NO_FILE_SELECTED_TEXT)}
        </span>
      </div>
    </div>
  `;
}

export function renderLanding(root: HTMLElement, state: AppState): () => void {
  const systemOptions = GEOLITH_SYSTEMS.map(
    (system) =>
      `<option value="${system}">${escapeHtml(SYSTEM_LABELS[system])}</option>`,
  ).join('');

  const regionOptions = CORE_REGIONS.map(
    (region) =>
      `<option value="${region}">${escapeHtml(CORE_REGION_LABELS[region])}</option>`,
  ).join('');

  root.innerHTML = `
    <section class="landing">
      <header class="hero">
        <p class="eyebrow">SNK Neo Geo · WebAssembly</p>
        <h1 class="wordmark">neoweb</h1>
        <p class="pitch">Neo Geo AES/MVS/CD emulator — runs entirely in your browser</p>
        ${
          state.isolationNotice
            ? `<p class="hero-notice" role="alert" data-isolation-notice>${ISOLATION_NOTICES[state.isolationNotice]}</p>`
            : ''
        }
        <p class="legal">
          Powered by the
          <a href="https://gitlab.com/jgemu/geolith" target="_blank" rel="noopener">Geolith</a>
          ${escapeHtml(GEOLITH_VERSION)} core · neoweb v${escapeHtml(APP_VERSION)} ·
          <a href="./licenses.txt" target="_blank" rel="noopener">Licenses</a>
        </p>
        <div class="cta-row">
          <button type="button" class="btn btn-primary btn-lg" data-action="start-fullscreen">
            Start in fullscreen
          </button>
          <button type="button" class="btn btn-secondary btn-lg" data-action="start-windowed">
            Start windowed
          </button>
        </div>
        <p class="legal">
          Bring your own ROMs. neoweb ships no games or BIOS files — only use dumps
          you are allowed to use.
        </p>
      </header>

      <div class="landing-grid">
        <section class="panel" aria-labelledby="library-heading">
          <div class="panel-head">
            <h2 id="library-heading">Library</h2>
            <p class="panel-note">Files are read locally and never uploaded.</p>
          </div>

          <p class="drop-hint">
            Pick files per row, or drop them directly onto a row.
          </p>
          <p class="drop-summary" data-drop-summary role="status" aria-live="polite"></p>

          <div class="file-rows">
            ${fileRow('rom')}
            ${fileRow('bios')}
            <details class="bios-details" data-bios-details hidden>
              <summary class="bios-details-summary">Show details</summary>
              <div class="bios-details-body" data-bios-details-body></div>
            </details>
          </div>

          <p class="bios-hint" data-bios-hint></p>
        </section>

        <section class="panel" aria-labelledby="system-heading">
          <div class="panel-head">
            <h2 id="system-heading">System</h2>
            <p class="panel-note">The system decides which BIOS zip is required.</p>
          </div>

          <label class="field-label" for="system-select">Hardware</label>
          <select
            id="system-select"
            class="select"
            data-system
            aria-describedby="disc-note"
          >
            ${systemOptions}
          </select>

          <p
            id="disc-note"
            class="disc-note"
            data-disc-note
            role="status"
            aria-live="polite"
          ></p>

          <p class="start-hint">
            Controls: arrow keys, Z/X/C/V buttons, 1 to start, 5 to insert a coin.
            Gamepads with a standard mapping are polled automatically.
          </p>
        </section>
        <details class="core-options" data-core-options>
          <summary class="core-options-summary">${escapeHtml(CORE_OPTION_LABELS.title)}</summary>
          <div class="core-options-body">
            <section class="core-options-group" data-core-group="cd" aria-labelledby="core-options-cd-heading">
              <h2 class="field-label core-options-heading" id="core-options-cd-heading">${escapeHtml(CORE_OPTION_LABELS.cdGroup)}</h2>
              <div class="core-options-row">
                <button
                  type="button"
                  class="nw-switch core-switch"
                  role="switch"
                  aria-checked="false"
                  aria-describedby="core-options-cd-fast-note"
                  data-core-switch="cdSkipLoading"
                >
                  <span>${escapeHtml(CORE_OPTION_LABELS.cdSkipLoading)}</span>
                  <span class="nw-switch__track" aria-hidden="true"></span>
                </button>
                <p class="core-options-note" id="core-options-cd-fast-note">${escapeHtml(CORE_OPTION_LABELS.cdSkipLoadingNote)}</p>
              </div>
            </section>
            <section class="core-options-group" data-core-group="hacks" aria-labelledby="core-options-hacks-heading">
              <h2 class="field-label core-options-heading" id="core-options-hacks-heading">${escapeHtml(CORE_OPTION_LABELS.hacksGroup)}</h2>
              <div class="core-options-row">
                <button
                  type="button"
                  class="nw-switch core-switch"
                  role="switch"
                  aria-checked="false"
                  aria-describedby="core-options-overclock-note"
                  data-core-switch="overclock"
                >
                  <span>${escapeHtml(CORE_OPTION_LABELS.overclock)}</span>
                  <span class="nw-switch__track" aria-hidden="true"></span>
                </button>
                <p class="core-options-note" id="core-options-overclock-note">${escapeHtml(CORE_OPTION_LABELS.overclockNote)}</p>
              </div>
            </section>
            <section class="core-options-group" data-core-group="region" aria-labelledby="core-options-region-heading">
              <h2 class="field-label core-options-heading" id="core-options-region-heading">${escapeHtml(CORE_OPTION_LABELS.regionGroup)}</h2>
              <div class="core-options-row">
                <label class="visually-hidden" for="core-region-select">${escapeHtml(CORE_OPTION_LABELS.region)}</label>
                <select
                  id="core-region-select"
                  class="select core-region-select"
                  data-core-region
                  aria-describedby="core-options-region-note"
                >
                  ${regionOptions}
                </select>
                <p class="core-options-note" id="core-options-region-note" data-core-region-note>${escapeHtml(CORE_OPTION_LABELS.regionNote)}</p>
              </div>
            </section>
          </div>
        </details>
      </div>
    </section>
  `;

  const query = <T extends Element>(selector: string): T => {
    const element = root.querySelector<T>(selector);
    if (!element) throw new Error(`neoweb: landing element missing: ${selector}`);
    return element;
  };

  const dropSummary = query<HTMLParagraphElement>('[data-drop-summary]');
  const systemSelect = query<HTMLSelectElement>('[data-system]');
  const discNote = query<HTMLParagraphElement>('[data-disc-note]');
  const biosHintLine = query<HTMLParagraphElement>('[data-bios-hint]');
  const biosDetails = query<HTMLDetailsElement>('[data-bios-details]');
  const biosDetailsBody = query<HTMLElement>('[data-bios-details-body]');
  const coreOptionsDetails = query<HTMLDetailsElement>('[data-core-options]');
  coreOptionsDetails.open = false;
  /** The on/off options; the region has its own selector. */
  type SwitchKey = Exclude<keyof CoreOptions, 'region'>;
  const coreSwitches: Record<SwitchKey, HTMLButtonElement> = {
    cdSkipLoading: query<HTMLButtonElement>(
      '[data-core-switch="cdSkipLoading"]',
    ),
    overclock: query<HTMLButtonElement>('[data-core-switch="overclock"]'),
  };
  const regionSelect = query<HTMLSelectElement>('[data-core-region]');
  const regionNote = query<HTMLParagraphElement>('[data-core-region-note]');

  const inputs = {} as Record<RowSlot, HTMLInputElement>;
  const pickButtons = {} as Record<RowSlot, HTMLButtonElement>;
  const statusElements = {} as Record<RowSlot, HTMLElement>;
  for (const slot of ROW_SLOTS) {
    inputs[slot] = query<HTMLInputElement>(`[data-input="${slot}"]`);
    pickButtons[slot] = query<HTMLButtonElement>(`[data-pick="${slot}"]`);
    statusElements[slot] = query<HTMLElement>(`[data-status="${slot}"]`);
  }

  /** Per-slot inspection errors (null = no known problem). */
  const slotErrors: Record<AssetSlot, string | null> = {
    rom: null,
    bios: null,
    bios2: null,
  };
  /** Slots whose current error is a short read failure: always inline, never in <details>. */
  const inlineErrors = new Set<'bios' | 'bios2'>();
  /**
   * BIOS error text currently owned by checkCdBios, per slot. Tracking the
   * exact text (and file) means only a CD-owned error is ever cleared, never a
   * genuine file-level error that happens to sit on the same row.
   */
  const cdBiosError: Record<
    'bios' | 'bios2',
    { text: string; file: File } | null
  > = { bios: null, bios2: null };
  /** The cartridge BIOS error currently owned by checkBiosForSystem. */
  let cartBiosError: { text: string; file: File } | null = null;
  /** Classified headers, used to catch e.g. a disc image on a cartridge system. */
  const slotKinds: Record<AssetSlot, AssetKind | null> = {
    rom: null,
    bios: null,
    bios2: null,
  };
  /** Inspection in flight, so Start can ask the user to wait a moment. */
  const pending = new Set<RowSlot>();
  /** Monotonic tokens so a slow header read cannot overwrite a newer pick. */
  const inspectionTokens: Record<RowSlot, number> = {
    rom: 0,
    bios: 0,
  };
  /** Invalidates a running auto-detect when a pick or system change wins. */
  let detectToken = 0;
  /** Invalidates a running cartridge-BIOS check when a pick wins. */
  let biosSystemToken = 0;
  /** Identifies the newest validation tail; an older expiry must not write. */
  let validationToken = 0;
  /** Live watchdog timers, cancelled when the view is disposed. */
  const liveDeadlines = new Set<StartDeadline>();
  /** Selection-phase watchdogs, superseded by a newer pick on the same row. */
  let romSelectionGuard: StartDeadline | null = null;
  let biosSelectionGuard: StartDeadline | null = null;
  /** The newest validation tail, so a newer pick frees its busy slot at once. */
  let activeTail: { guard: StartDeadline; release: () => void } | null = null;

  /** True once Start was pressed; required text and marks stay live after it. */
  let startAttempt = false;
  let disposed = false;
  /** Invalidates a running checkCdBios when a pick or system change wins. */
  let cdBiosToken = 0;
  /** In-flight post-selection validation; Start must wait for it to settle. */
  let validating = 0;
  /** Non-blocking note for a stray file dropped on the BIOS row. */
  let biosNote: string | null = null;
  /**
   * Result of inspecting the cdf/cdt main zip for 000-lo.lo. The File is kept
   * with the answer so a replaced or cleared main never reuses a stale result.
   */
  let mainLoTablesFile: File | null = null;
  let mainHasLoTables = false;
  /** Last ROM row status; the required text overrides it while Start is active. */
  let romStatusModel: StatusModel = romNoFileStatus();

  systemSelect.value = state.system;
  updateSystemUi();

  /** The region the selected system really runs (USA on the Universe BIOS). */
  function effectiveRegion(): CoreOptions['region'] {
    return effectiveCoreOptions(state.coreOptions, state.system).region;
  }

  function updateCoreOptionsUi(): void {
    // The Universe BIOS keeps its own region: the selector shows the USA
    // hardware it runs on and stays disabled; the stored choice comes back on
    // the other systems.
    const selectable = regionSelectable(state.system);
    const region = effectiveRegion();
    if (regionSelect.value !== region) regionSelect.value = region;
    regionSelect.disabled = !selectable;
    const note = !selectable
      ? CORE_OPTION_LABELS.regionUniNote
      : state.system === 'cdu'
        ? CORE_OPTION_LABELS.regionCduNote
        : isCdSystem(state.system)
          ? CORE_OPTION_LABELS.regionCdNote
          : CORE_OPTION_LABELS.regionNote;
    if (regionNote.textContent !== note) regionNote.textContent = note;
    for (const key of Object.keys(coreSwitches) as SwitchKey[]) {
      const control = coreSwitches[key];
      const checked = String(state.coreOptions[key] === true);
      if (control.getAttribute('aria-checked') !== checked) {
        control.setAttribute('aria-checked', checked);
      }
    }
  }

  function updateSystemUi(): void {
    const text = discNoteText(
      isDiscKind(slotKinds.rom),
      isCdSystem(state.system),
      slotKinds.rom === 'neo-cartridge',
    );
    if (discNote.textContent !== text) discNote.textContent = text;
    biosHintLine.textContent = `BIOS expected: ${biosHint(state.system, effectiveRegion())}.`;
    updateCoreOptionsUi();
    updateMarks();
  }

  function setStatus(slot: RowSlot, tone: StatusTone, text: string): void {
    const element = statusElements[slot];
    element.dataset.tone = tone;
    element.textContent = text;
  }

  function setRomStatus(status: StatusModel): void {
    romStatusModel = status;
    renderRomStatus();
  }

  function renderRomStatus(): void {
    const required = startAttempt && !state.files.rom;
    const status = required
      ? romStatus({
          fileName: null,
          sizeText: null,
          trackCount: null,
          discKind: false,
          error: null,
          startAttempt: true,
        })
      : romStatusModel;
    setStatus('rom', status.tone, status.text);
    updateMarks();
  }

  function renderBiosDetails(details: BiosDetailModel[]): void {
    biosDetails.hidden = details.length === 0;
    if (!details.length) biosDetails.open = false;
    biosDetailsBody.replaceChildren();
    for (const detail of details) {
      const paragraph = document.createElement('p');
      const label = document.createElement('span');
      label.className = 'bios-details-label';
      label.textContent = `${SLOT_LABELS[detail.slot]}:`;
      paragraph.append(label, document.createTextNode(` ${detail.message}`));
      biosDetailsBody.append(paragraph);
    }
  }

  /**
   * Defensive fallback: true when a cdf/cdt main still lacks 000-lo.lo. An
   * empty/no-main keeps the conservative answer; a main zip is complete once
   * its member list is known to contain 000-lo.lo.
   */
  function needsSecondBios(): boolean {
    if (state.system !== 'cdf' && state.system !== 'cdt') return false;
    const main = state.files.bios;
    if (!main) return true;
    return !(main === mainLoTablesFile && mainHasLoTables);
  }

  /** One status line for the BIOS row, which can hold a main and an aux zip. */
  function renderBiosStatus(): void {
    // An expired attempt may involve a pick that was never applied (a hung
    // route/inspection), so the row must not name the previous selection or
    // imply which slot failed. The message is file-neutral; the slot errors
    // still drive firstBlocker.
    if (
      slotErrors.bios === START_GUARD_TIMEOUT_TEXT ||
      slotErrors.bios2 === START_GUARD_TIMEOUT_TEXT
    ) {
      setStatus('bios', 'error', START_GUARD_TIMEOUT_TEXT);
      renderBiosDetails([]);
      updateMarks();
      return;
    }
    const summarize = (file: File | null): BiosFileSummary | null =>
      file ? { name: file.name, sizeText: formatBytes(file.size) } : null;
    const status = biosStatus({
      main: summarize(state.files.bios),
      second: summarize(state.files.bios2),
      mainError: slotErrors.bios,
      secondError: slotErrors.bios2,
      mainErrorAlwaysInline: inlineErrors.has('bios'),
      secondErrorAlwaysInline: inlineErrors.has('bios2'),
      note: biosNote,
      startAttempt,
      needsSecondBios: needsSecondBios(),
    });
    setStatus('bios', status.tone, status.text);
    renderBiosDetails(status.details);
    updateMarks();
  }

  /** First problem that blocks Start, in the order the user must fix them. */
  function firstBlocker(): StartBlocker {
    return firstStartBlocker({
      romPresent: !!state.files.rom,
      romError: slotErrors.rom,
      biosPresent: !!state.files.bios,
      biosError: slotErrors.bios,
      bios2Error: slotErrors.bios2,
      needsSecondBios: needsSecondBios(),
      bios2Present: !!state.files.bios2,
      discOnNonCd: isDiscKind(slotKinds.rom) && !isCdSystem(state.system),
      cartridgeOnCd:
        slotKinds.rom === 'neo-cartridge' && isCdSystem(state.system),
    });
  }

  /** Red mark on the first blocker only; before Start there is none. */
  function updateMarks(): void {
    for (const row of root.querySelectorAll<HTMLElement>('[data-file-row]')) {
      row.removeAttribute('data-invalid');
    }
    systemSelect.removeAttribute('aria-invalid');
    if (!startAttempt) return;
    const blocker = firstBlocker();
    if (blocker === 'system') {
      systemSelect.setAttribute('aria-invalid', 'true');
    } else if (blocker) {
      root
        .querySelector(`[data-file-row="${blocker}"]`)
        ?.setAttribute('data-invalid', 'true');
    }
  }

  /** Track a watchdog so disposal can cancel every timer still ticking. */
  function trackDeadline(ms: number, onExpire: () => void): StartDeadline {
    let guard: StartDeadline;
    guard = startDeadline(ms, () => {
      liveDeadlines.delete(guard);
      if (!disposed) onExpire();
    });
    liveDeadlines.add(guard);
    return guard;
  }

  /** Success/error path: stop a watchdog and stop tracking it. */
  function settleDeadline(guard: StartDeadline): void {
    liveDeadlines.delete(guard);
    guard.settle();
  }

  /** Dispose or a superseding pick: stop the timer without an expiry. */
  function cancelDeadline(guard: StartDeadline): void {
    liveDeadlines.delete(guard);
    guard.cancel();
  }

  /** True when an attempt must not continue or write back. */
  function stopped(guard: StartDeadline): boolean {
    return guard.expired || guard.cancelled;
  }

  /**
   * A new pick or tail supersedes the running tail: free its busy slot now
   * instead of waiting for its deadline. Cancellation resolves the deadline, so
   * `awaitDeadline` abandons the current step immediately; a hung promise
   * itself cannot be interrupted, but its late result is token-checked and
   * ignored.
   */
  function releaseActiveTail(): void {
    const tail = activeTail;
    if (!tail) return;
    activeTail = null;
    cancelDeadline(tail.guard);
    tail.release();
  }

  /**
   * Put the blocking watchdog error on the BIOS row. The error is registered
   * with both owners (CD and cartridge check) so a later successful check can
   * clear it; until then Start stays blocked.
   */
  function markBiosTimeout(): void {
    const slot: 'bios' | 'bios2' = state.files.bios ? 'bios' : 'bios2';
    const file = state.files[slot];
    slotErrors[slot] = START_GUARD_TIMEOUT_TEXT;
    inlineErrors.add(slot);
    if (file) {
      if (slot === 'bios') {
        cdBiosError.bios = { text: START_GUARD_TIMEOUT_TEXT, file };
        cartBiosError = { text: START_GUARD_TIMEOUT_TEXT, file };
      } else {
        cdBiosError.bios2 = { text: START_GUARD_TIMEOUT_TEXT, file };
      }
    }
    // A hung module import is retried by the next pick instead of being cached.
    resetDiscModuleLoad();
    renderBiosStatus();
  }

  /**
   * The post-pick tail expired: invalidate every late result of the abandoned
   * attempt, then put a blocking error on the row. Start stays blocked until a
   * fresh pick succeeds; a timeout is never a silent skip.
   */
  function expireValidation(): void {
    cdBiosToken++;
    biosSystemToken++;
    detectToken++;
    markBiosTimeout();
  }

  /** Await one tail step; false when it expired or the attempt was stopped. */
  async function stepFinished(
    guard: StartDeadline,
    work: Promise<unknown>,
  ): Promise<boolean> {
    if (stopped(guard)) return false;
    return (await awaitDeadline(guard, work)) !== START_GUARD_EXPIRED;
  }

  /**
   * Run the post-pick checks in order, stopping at the deadline. Each step is
   * checked before it starts and abandoned when it expires, so a late settle of
   * a hung step cannot start the next one.
   */
  async function runValidationSteps(
    guard: StartDeadline,
    steps: ReadonlyArray<() => Promise<void>>,
  ): Promise<void> {
    for (const step of steps) {
      if (stopped(guard)) return;
      if (!(await stepFinished(guard, step()))) return;
    }
    if (!stopped(guard)) renderBiosStatus();
  }

  /**
   * ROM row: one .neo, or a .cue with all its tracks. True when usable, false
   * when the pick was empty or unusable, null when a newer pick superseded it.
   */
  async function selectRomFiles(selection: File[]): Promise<boolean | null> {
    // A new pick supersedes a tail that is still running from an earlier one.
    releaseActiveTail();
    const cue = selection.find((f) => extensionOf(f.name) === '.cue');
    const file = cue ?? selection[0] ?? null;
    const disc = cue || selection.length > 1 ? selection : [];
    state.files.rom = file;
    state.files.disc = disc;

    // A new pick supersedes a read that is still running on this row.
    if (romSelectionGuard) {
      cancelDeadline(romSelectionGuard);
      romSelectionGuard = null;
    }
    const token = ++inspectionTokens.rom;
    // Any tail from an earlier pick is stale from this moment on.
    cdBiosToken++;
    biosSystemToken++;
    detectToken++;
    // The watchdog error belongs to the abandoned attempt; a fresh pick retries.
    if (slotErrors.rom === START_GUARD_TIMEOUT_TEXT) slotErrors.rom = null;

    if (!file) {
      slotErrors.rom = null;
      slotKinds.rom = null;
      pending.delete('rom');
      setRomStatus(romNoFileStatus());
      updateSystemUi();
      return false;
    }

    pending.add('rom');
    setRomStatus(romCheckingStatus(file.name));
    // An expired attempt is invalidated, not skipped: the row keeps a blocking
    // error so Start cannot run past the unfinished check.
    const guard = trackDeadline(
      disc.length ? START_GUARD_VFS_MS : START_GUARD_HEADER_MS,
      () => {
        if (token !== inspectionTokens.rom) return;
        inspectionTokens.rom++;
        pending.delete('rom');
        slotErrors.rom = START_GUARD_TIMEOUT_TEXT;
        slotKinds.rom = null;
        if (disc.length) resetDiscModuleLoad();
        setRomStatus(
          romStatus({
            fileName: file.name,
            sizeText: formatBytes(file.size),
            trackCount: null,
            discKind: false,
            error: START_GUARD_TIMEOUT_TEXT,
            startAttempt,
          }),
        );
        updateSystemUi();
      },
    );
    romSelectionGuard = guard;
    let usable = false;

    try {
      let kind: AssetKind | null;
      let error: string | null = null;
      let sizeText: string;
      let trackCount: number | null = null;
      if (disc.length) {
        const vfs = await awaitDeadline(guard, buildVfsFromFiles(disc));
        if (vfs === START_GUARD_EXPIRED) return null;
        const size = disc.reduce((sum, f) => sum + f.size, 0);
        kind = 'cd-disc-files';
        sizeText = formatBytes(size);
        trackCount = vfs.files.size - 1;
      } else {
        const inspection = await awaitDeadline(guard, inspectAsset('rom', file));
        if (inspection === START_GUARD_EXPIRED) return null;
        kind = inspection.kind;
        error = inspection.error;
        // A lone .cue never reaches this branch; the others are one file.
        sizeText = formatBytes(file.size);
      }
      if (disposed || token !== inspectionTokens.rom) return null;

      slotErrors.rom = error;
      slotKinds.rom = kind;
      setRomStatus(
        romStatus({
          fileName: file.name,
          sizeText,
          trackCount,
          discKind: isDiscKind(kind),
          error,
          startAttempt,
        }),
      );
      usable = error === null;
    } catch (error) {
      if (disposed || token !== inspectionTokens.rom) return null;
      slotErrors.rom =
        error instanceof Error ? error.message : 'Unknown file read error.';
      slotKinds.rom = null;
      setRomStatus(
        romStatus({
          fileName: file.name,
          sizeText: formatBytes(file.size),
          trackCount: null,
          discKind: false,
          error: slotErrors.rom,
          startAttempt,
        }),
      );
    } finally {
      settleDeadline(guard);
      if (romSelectionGuard === guard) romSelectionGuard = null;
      if (token === inspectionTokens.rom) pending.delete('rom');
    }

    updateSystemUi();
    return usable;
  }

  /**
   * BIOS row: one MAME zip, or both CD zips for cdf/cdt. Routing reads the
   * archives and is independent of the hardware selector; a pick that fills
   * only one role keeps the other existing file, so the second zip can be
   * added in a later pick.
   */
  async function selectBiosFiles(
    selection: File[],
  ): Promise<BiosPickResult | null> {
    // A new pick supersedes a tail that is still running from an earlier one.
    releaseActiveTail();
    // A new pick supersedes a read that is still running on this row.
    if (biosSelectionGuard) {
      cancelDeadline(biosSelectionGuard);
      biosSelectionGuard = null;
    }
    const token = ++inspectionTokens.bios;
    cdBiosToken++;
    // Any tail from an earlier pick is stale from this moment on.
    biosSystemToken++;
    detectToken++;
    // The watchdog error belongs to the abandoned attempt; a fresh pick retries.
    if (slotErrors.bios === START_GUARD_TIMEOUT_TEXT) slotErrors.bios = null;
    if (slotErrors.bios2 === START_GUARD_TIMEOUT_TEXT) slotErrors.bios2 = null;
    pending.add('bios');
    setStatus('bios', 'pending', 'Checking BIOS…');

    // An expired routing/inspection attempt is invalidated, not skipped: the
    // row keeps a blocking error until a fresh pick succeeds.
    const guard = trackDeadline(START_GUARD_ZIP_MS, () => {
      if (token !== inspectionTokens.bios) return;
      inspectionTokens.bios++;
      cdBiosToken++;
      pending.delete('bios');
      markBiosTimeout();
    });
    biosSelectionGuard = guard;

    try {
      const current = [state.files.bios, state.files.bios2].filter(
        (file): file is File => !!file,
      );
      const pair = await awaitDeadline(guard, routeBiosFiles(selection, current));
      if (pair === START_GUARD_EXPIRED) return null;
      if (disposed || token !== inspectionTokens.bios) return null;

      const strayNote = pair.stray
        ? `“${pair.stray.name}” looks like a game, not a BIOS. Use the ROM row for it.`
        : null;
      const note = biosRowNote(
        strayNote,
        pair.ignored.map((file) => file.name),
      );

      if (!pair.picked) {
        // Nothing usable: keep the current selection and only report the file.
        biosNote = note;
        renderBiosStatus();
        return { applied: false, added: 0 };
      }

      const nextMain = pair.main;
      const nextAux = pair.aux;
      state.files.bios = nextMain;
      state.files.bios2 = nextAux;
      slotErrors.bios = null;
      slotErrors.bios2 = null;
      inlineErrors.delete('bios');
      inlineErrors.delete('bios2');
      // A new pick owns its errors now; both checks start from scratch.
      cdBiosError.bios = null;
      cdBiosError.bios2 = null;
      cartBiosError = null;
      slotKinds.bios = null;
      slotKinds.bios2 = null;
      biosNote = note;

      const check = async (
        slot: 'bios' | 'bios2',
        file: File | null,
      ): Promise<void> => {
        if (!file) return;
        try {
          const inspection = await awaitDeadline(guard, inspectAsset(slot, file));
          if (inspection === START_GUARD_EXPIRED) return;
          if (disposed || token !== inspectionTokens.bios) return;
          slotErrors[slot] = inspection.error;
          slotKinds[slot] = inspection.kind;
        } catch (error) {
          if (disposed || token !== inspectionTokens.bios) return;
          slotErrors[slot] =
            error instanceof Error ? error.message : 'Unknown file read error.';
          slotKinds[slot] = null;
        }
      };
      await check('bios', nextMain);
      if (guard.expired || disposed || token !== inspectionTokens.bios) {
        return null;
      }
      // Member names are cached from routing/inspection above; this refresh
      // still runs under the selection guard so a hung read cannot stall here.
      let mainMembers: string[] | null = null;
      if (nextMain) {
        const names = await awaitDeadline(guard, readZipMemberNames(nextMain));
        if (names === START_GUARD_EXPIRED) return null;
        mainMembers = names;
      }
      if (guard.expired || disposed || token !== inspectionTokens.bios) {
        return null;
      }
      mainLoTablesFile = nextMain;
      mainHasLoTables = biosHasLoTables(mainMembers);
      await check('bios2', nextAux);

      if (guard.expired || disposed || token !== inspectionTokens.bios) {
        return null;
      }
      renderBiosStatus();
      // The router counts only the picked files that landed in a BIOS slot, so
      // duplicates, strays and a discarded BIOS family stay out of the count.
      return { applied: true, added: pair.added };
    } finally {
      settleDeadline(guard);
      if (biosSelectionGuard === guard) biosSelectionGuard = null;
      if (token === inspectionTokens.bios) pending.delete('bios');
    }
  }

  /**
   * Follow the selected files: a disc image selects a CD system, a .neo
   * image a cartridge, and the BIOS decides aes vs mvs/uni and cdz vs the front
   * loader.
   * A manual choice in the dropdown disables this for the session.
   */
  async function autoDetectSystem(): Promise<void> {
    if (state.systemManual) return;
    const token = ++detectToken;
    const detected = await detectSystemForFiles(
      { ...state.files },
      state.system,
    );
    if (disposed || token !== detectToken) return;
    if (!detected || detected === state.system) return;
    state.system = detected;
    systemSelect.value = detected;
    updateSystemUi();
  }

  /**
   * Drop the BIOS errors the CD check currently owns. A genuine file-level
   * error (different text or a different file) is left on the row.
   */
  function clearCdBiosErrors(): void {
    for (const slot of ['bios', 'bios2'] as const) {
      const owned = cdBiosError[slot];
      cdBiosError[slot] = null;
      if (
        owned &&
        slotErrors[slot] === owned.text &&
        state.files[slot] === owned.file
      ) {
        slotErrors[slot] = null;
        inlineErrors.delete(slot);
      }
    }
  }

  /**
   * Validate CD BIOS archives by member name (same rules the engine applies),
   * so a wrong neocd/neocdz assignment is reported on the landing page instead
   * of after the player has already booted.
   */
  async function checkCdBios(): Promise<void> {
    const token = ++cdBiosToken;
    const system = state.system;
    if (!isCdSystem(system)) {
      // A CD-only BIOS error must not block Start on a cartridge system.
      clearCdBiosErrors();
      renderBiosStatus();
      return;
    }
    // Nothing to check: do not load the helper (a hung import would then be
    // reported against a row that has no file to fix).
    if (!state.files.bios && !state.files.bios2) return;
    const module = await loadDiscModule();
    // A stale attempt (expired or superseded) must not start any more reads.
    if (disposed || token !== cdBiosToken) return;
    if (!module) {
      if (disposed || token !== cdBiosToken || system !== state.system) return;
      const file = state.files.bios;
      if (!file) return;
      // The promise is cleared on failure, so a later pick or system change
      // retries the load; until then the check, not the row, is unavailable.
      slotErrors.bios = BIOS_CHECK_UNAVAILABLE_TEXT;
      cdBiosError.bios = { text: BIOS_CHECK_UNAVAILABLE_TEXT, file };
      inlineErrors.add('bios');
      renderBiosStatus();
      return;
    }

    const isFrontTop = system === 'cdf' || system === 'cdt';
    if (isFrontTop) {
      const main = state.files.bios;
      // Recompute from the cached member list; a hung read is abandoned by
      // the validation watchdog's token bump and never writes back.
      const names = main ? await readZipMemberNames(main) : null;
      if (disposed || token !== cdBiosToken || system !== state.system) return;
      if (state.files.bios !== main) return;
      mainLoTablesFile = main;
      mainHasLoTables = biosHasLoTables(names);
    }

    const check = async (
      slot: 'bios' | 'bios2',
      role: 'main' | 'aux',
    ): Promise<void> => {
      const file = state.files[slot];
      // An oversized file was already rejected; do not read it into memory.
      if (!file || file.size > MAX_BIOS_ZIP_BYTES) return;
      const apply = (message: string | null, readError = false): void => {
        if (
          disposed ||
          token !== cdBiosToken ||
          system !== state.system ||
          state.files[slot] !== file
        ) {
          return; // a newer check, another system or another file owns the slot
        }
        const owned = cdBiosError[slot];
        if (message === null) {
          cdBiosError[slot] = null;
          if (
            owned &&
            slotErrors[slot] === owned.text &&
            state.files[slot] === owned.file
          ) {
            slotErrors[slot] = null;
            inlineErrors.delete(slot);
          }
          return;
        }
        cdBiosError[slot] = { text: message, file };
        if (readError) inlineErrors.add(slot);
        else inlineErrors.delete(slot);
        slotErrors[slot] = message;
      };
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        try {
          await module.normalizeBiosZip(bytes, system, role);
          apply(null);
        } catch (error) {
          let message = (error as Error).message.replace(/^geolith:\s*/, '');
          if (slot === 'bios2') {
            try {
              const names = module
                .readZipEntries(bytes)
                .map((entry) => entry.name.toLowerCase());
              if (names.some((n) => /\.(cue|iso|chd)$/.test(n))) {
                message =
                  `“${file.name}” is the disc image, not an auxiliary BIOS. ` +
                  'For cdf/cdt choose neocd.zip with 000-lo.lo as the single BIOS zip.';
              }
            } catch {
              // not a readable zip: keep the engine message
            }
          }
          apply(message);
        }
      } catch {
        // A read failure is short: keep it on the row (never in <details>).
        apply(
          `Could not read “${file.name}”. The file may have moved or access was denied.`,
          true,
        );
      }
    };

    await check('bios', 'main');
    if (disposed || token !== cdBiosToken || system !== state.system) return;
    // An aux zip that is present is still validated as before; the dynamic
    // needsSecondBios only decides whether its absence is an error.
    if (isFrontTop) await check('bios2', 'aux');
    if (disposed || token !== cdBiosToken || system !== state.system) return;
    renderBiosStatus();
  }

  /** Drop the cartridge-BIOS error only when the check still owns it. */
  function clearCartBiosError(): void {
    const owned = cartBiosError;
    cartBiosError = null;
    if (
      owned &&
      slotErrors.bios === owned.text &&
      state.files.bios === owned.file
    ) {
      slotErrors.bios = null;
      inlineErrors.delete('bios');
    }
  }

  /**
   * On a cartridge system, reject a BIOS zip that is a CD BIOS, a disc image,
   * or has no cartridge markers at all; for that a trimmed set with any
   * cartridge entry (or the sfix/sm1 pair) stays valid. One deliberate
   * exception to "negative markers only" (owner decision): the one main BIOS
   * ROM the core extracts for the system and region must be present (on the
   * Universe BIOS: any uni-bios_*.rom), because the core cannot boot without
   * exactly that file. See `cartBiosRegionProblem`.
   */
  async function checkBiosForSystem(): Promise<void> {
    if (isCdSystem(state.system)) {
      // The CD check owns BIOS validation on those systems.
      clearCartBiosError();
      return;
    }
    const file = state.files.bios;
    if (!file) {
      clearCartBiosError();
      return;
    }
    const token = ++biosSystemToken;
    const names = await readZipMemberNames(file);
    if (names === null) {
      if (
        disposed ||
        token !== biosSystemToken ||
        state.files.bios !== file ||
        isCdSystem(state.system)
      ) {
        return;
      }
      // A genuine inspection error wins; otherwise the row must not go green.
      if (slotErrors.bios === null) {
        slotErrors.bios = BIOS_INSPECT_UNAVAILABLE_TEXT;
        cartBiosError = { text: BIOS_INSPECT_UNAVAILABLE_TEXT, file };
        inlineErrors.add('bios');
      }
      return;
    }
    if (
      disposed ||
      token !== biosSystemToken ||
      state.files.bios !== file ||
      isCdSystem(state.system)
    ) {
      return;
    }
    // Negative markers first; then the one main BIOS ROM the core extracts
    // for this system (any Universe BIOS version on uni).
    const problem =
      biosSystemProblem(file.name, classifyBiosMembers(names), false) ??
      cartBiosRegionProblem(file.name, names, state.system, effectiveRegion());
    if (problem === null) {
      clearCartBiosError();
      return;
    }
    slotErrors.bios = problem;
    cartBiosError = { text: problem, file };
    inlineErrors.add('bios');
  }

  /**
   * Run the post-selection tail (auto-detect, CD BIOS check, status render)
   * under a watchdog while keeping Start blocked. A counter, not a boolean, so
   * overlapping and stale pipelines each release only their own slot.
   *
   * On expiry the attempt's tokens are bumped, its busy slot is released and
   * the row gets a blocking error (`expireValidation`). The abandoned steps are
   * observed but never write back.
   */
  async function withValidation(
    run: (guard: StartDeadline) => Promise<void>,
  ): Promise<boolean> {
    // A newer tail supersedes the older one: free its busy slot immediately so
    // a successful new pick is not held back by the old deadline.
    releaseActiveTail();
    validating++;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      validating--;
    };
    const attempt = ++validationToken;
    // A newer tail supersedes older checks; bump their tokens up front so a
    // late read from a previous pick cannot write back.
    cdBiosToken++;
    biosSystemToken++;
    detectToken++;
    const guard = trackDeadline(START_GUARD_VALIDATE_MS, () => {
      // Always free this attempt's busy slot, even when superseded.
      release();
      if (attempt !== validationToken) return;
      expireValidation();
    });
    activeTail = { guard, release };
    try {
      await run(guard);
      return !stopped(guard);
    } catch (error) {
      // A late read error on an expired or superseded attempt is already
      // explained (or irrelevant); it must not replace the row message or
      // escape unhandled.
      if (stopped(guard)) return false;
      throw error;
    } finally {
      if (activeTail?.guard === guard) activeTail = null;
      settleDeadline(guard);
      release();
    }
  }

  function start(fullscreen: boolean): void {
    if (pending.size > 0 || validating > 0) {
      dropSummary.textContent =
        'Still checking the selected files — try again in a moment.';
      return;
    }

    startAttempt = true;
    renderRomStatus();
    renderBiosStatus();
    updateMarks();

    const blocker = firstBlocker();
    if (blocker) {
      // Move keyboard focus to the first thing that needs attention.
      if (blocker === 'system') systemSelect.focus();
      else pickButtons[blocker].focus();
      return;
    }

    // Request fullscreen and unlock AudioContext synchronously inside the click
    // gesture, *before* navigation/booting, so Safari counts both as user-initiated.
    if (typeof AudioContext !== 'undefined') {
      if (!state.audioContext || state.audioContext.state === 'closed') {
        state.audioContext = new AudioContext({ latencyHint: 'interactive' });
      }
      if (state.audioContext.state === 'suspended') {
        void state.audioContext.resume();
      }
    }
    if (fullscreen) {
      const appRoot = document.getElementById('app') ?? root;
      enterFullscreen(appRoot);
    }
    // The player's Close steps back onto this entry instead of pushing `#/`.
    state.playerPushedFromLanding = true;
    location.hash = '#/play';
  }

  inputs.rom.addEventListener('change', () => {
    const picked = [...(inputs.rom.files ?? [])];
    inputs.rom.value = '';
    void selectRomFiles(picked).then(async (applied) => {
      if (applied === null) return;
      biosNote = null;
      await withValidation((guard) =>
        runValidationSteps(guard, [
          autoDetectSystem,
          checkCdBios,
          checkBiosForSystem,
        ]),
      );
    });
  });
  inputs.bios.addEventListener('change', () => {
    const picked = [...(inputs.bios.files ?? [])];
    inputs.bios.value = '';
    void selectBiosFiles(picked).then(async (result) => {
      if (result === null) return;
      await withValidation((guard) =>
        runValidationSteps(guard, [
          autoDetectSystem,
          checkCdBios,
          checkBiosForSystem,
        ]),
      );
    });
  });
  for (const slot of ROW_SLOTS) {
    pickButtons[slot].addEventListener('click', () => {
      inputs[slot].click();
    });
  }

  /** Route a drop onto one row and refresh the derived UI. */
  async function dropIntoSlot(slot: RowSlot, files: File[]): Promise<void> {
    let applied = false;
    let added = 0;
    if (slot === 'rom') {
      const result = await selectRomFiles(files);
      if (result === null) return;
      applied = result;
      added = result ? files.length : 0;
    } else {
      const result = await selectBiosFiles(files);
      if (result === null) return;
      applied = result.applied;
      added = result.added;
    }
    const completed = await withValidation((guard) =>
      runValidationSteps(guard, [
        autoDetectSystem,
        checkCdBios,
        checkBiosForSystem,
      ]),
    );
    // A tail that expired did not finish the check: do not claim the file was
    // added while the row asks the user to pick it again.
    if (!completed) return;
    dropSummary.textContent = dropSummaryText(applied, added, files);
  }

  // Drag & drop is per row (ROM / BIOS). The BIOS row takes one zip or both CD
  // zips; the ROM row also takes a .cue with its tracks.
  for (const row of root.querySelectorAll<HTMLElement>('[data-file-row]')) {
    const slot = row.dataset.fileRow as RowSlot | undefined;
    if (!slot) continue;
    row.addEventListener('dragover', (event) => {
      event.preventDefault();
      row.classList.add('is-dragover');
    });
    row.addEventListener('dragleave', () => row.classList.remove('is-dragover'));
    row.addEventListener('drop', (event) => {
      event.preventDefault();
      event.stopPropagation();
      row.classList.remove('is-dragover');
      const files = [...(event.dataTransfer?.files ?? [])];
      if (files.length) void dropIntoSlot(slot, files);
    });
  }

  // A file that misses the rows must not be opened by the browser: that leaves
  // the page and loses the selection. The rows handle their own events first.
  const carriesFiles = (event: DragEvent): boolean =>
    event.dataTransfer?.types.includes('Files') ?? false;
  const refuseDragOver = (event: DragEvent): void => {
    if (event.defaultPrevented || !carriesFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
  };
  const refuseDrop = (event: DragEvent): void => {
    if (carriesFiles(event)) event.preventDefault();
  };
  window.addEventListener('dragover', refuseDragOver);
  window.addEventListener('drop', refuseDrop);

  regionSelect.addEventListener('change', () => {
    const value = regionSelect.value;
    if (!regionSelectable(state.system) || !isCoreRegion(value)) return;
    state.coreOptions.region = value;
    writeCoreOptions(state.coreOptions);
    updateSystemUi();
    // The required MVS/AES BIOS ROM depends on the region. This tail
    // supersedes a pick's running checks (their tokens are bumped), so it runs
    // the same steps as a pick: re-checking only the cartridge BIOS would drop
    // the pick's auto-detection and CD BIOS check. Auto-detection still
    // honours a manual system choice and is a no-op for unchanged files.
    void withValidation((guard) =>
      runValidationSteps(guard, [
        autoDetectSystem,
        checkCdBios,
        checkBiosForSystem,
      ]),
    );
  });

  for (const key of Object.keys(coreSwitches) as SwitchKey[]) {
    coreSwitches[key].addEventListener('click', () => {
      state.coreOptions[key] = !state.coreOptions[key];
      updateCoreOptionsUi();
      writeCoreOptions(state.coreOptions);
    });
  }

  systemSelect.addEventListener('change', () => {
    const value = systemSelect.value;
    state.systemManual = true; // an explicit choice wins over file-based detection
    state.system = isGeolithSystem(value) ? value : 'uni';
    updateSystemUi();
    const current = [state.files.bios, state.files.bios2].filter(
      (file): file is File => !!file,
    );
    void selectBiosFiles(current).then(async (result) => {
      if (result === null) return;
      await withValidation((guard) =>
        runValidationSteps(guard, [checkCdBios, checkBiosForSystem]),
      );
    });
  });

  for (const button of root.querySelectorAll<HTMLButtonElement>(
    '[data-action^="start-"]',
  )) {
    button.addEventListener('click', () => {
      start(button.dataset.action === 'start-fullscreen');
    });
  }

  /**
   * Closing a game comes back here: the BIOS selection stays and is shown
   * again, the game is cleared so the next one is picked deliberately.
   */
  async function restoreSelection(): Promise<void> {
    state.files.rom = null;
    state.files.disc = [];
    const { bios, bios2 } = state.files;
    if (bios || bios2) {
      const restored = await selectBiosFiles(
        [bios, bios2].filter((file): file is File => !!file),
      );
      if (restored === null) return;
    }
    if (!disposed) {
      await withValidation((guard) =>
        runValidationSteps(guard, [checkCdBios, checkBiosForSystem]),
      );
    }
  }

  void restoreSelection();

  return () => {
    disposed = true;
    window.removeEventListener('dragover', refuseDragOver);
    window.removeEventListener('drop', refuseDrop);
    // No timer may fire against a torn-down view.
    for (const guard of liveDeadlines) guard.cancel();
    liveDeadlines.clear();
    romSelectionGuard = null;
    biosSelectionGuard = null;
    activeTail = null;
  };
}
