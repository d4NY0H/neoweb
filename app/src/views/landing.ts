/**
 * Landing view — the start page.
 *
 * Structure only for now; a separate spec task refines the visual design of
 * this page. The view owns the file pickers, drag & drop zone, system selector
 * and the pre-boot validation messages. It mutates the shared `appState` but
 * never boots the engine itself: pressing a start CTA validates, (optionally)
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
  type AssetKind,
  type AssetSlot,
} from '../assets';
import {
  GEOLITH_SYSTEMS,
  isCdSystem,
  SYSTEM_BIOS_HINTS,
  SYSTEM_LABELS,
  type GeolithSystem,
} from '../engine-types';
import { enterFullscreen } from '../fullscreen';
import type { AppState } from '../main';
import { buildVfsFromFiles } from '../player/cue-vfs';

const SLOT_LABELS: Readonly<Record<AssetSlot, string>> = {
  rom: 'ROM',
  bios: 'BIOS',
  bios2: 'Second BIOS',
};

const SLOTS: readonly AssetSlot[] = ['rom', 'bios', 'bios2'];

/** Slots that have their own row in the UI (the BIOS picker takes both). */
const ROW_SLOTS = ['rom', 'bios'] as const;
type RowSlot = (typeof ROW_SLOTS)[number];

const SLOT_HINTS: Readonly<Record<RowSlot, string>> = {
  rom: '.neo cartridge. CD: select the .cue and all its tracks (bin, img, iso, wav, flac) together, or one .chd',
  bios: 'MAME-format BIOS zip for the selected system. cdf/cdt need two: select neocd.zip and neocdz.zip together',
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
          No file selected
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

  root.innerHTML = `
    <section class="landing">
      <header class="hero">
        <p class="eyebrow">SNK Neo Geo · WebAssembly</p>
        <h1 class="wordmark">neoweb</h1>
        <p class="pitch">Neo Geo AES/MVS/CD emulator — runs entirely in your browser</p>
        <p class="legal">
          Powered by the
          <a href="https://gitlab.com/jgemu/geolith" target="_blank" rel="noopener">Geolith</a>
          core · <a href="./licenses.txt" target="_blank" rel="noopener">Licenses</a>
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
          </div>

          <p class="bios-hint" data-bios-hint></p>
        </section>

        <section class="panel" aria-labelledby="system-heading">
          <div class="panel-head">
            <h2 id="system-heading">System</h2>
            <p class="panel-note">The system decides which BIOS zip is required.</p>
          </div>

          <label class="field-label" for="system-select">Hardware</label>
          <select id="system-select" class="select" data-system>
            ${systemOptions}
          </select>

          <p class="cd-note" data-cd-note hidden>
            <span class="badge">Experimental</span>
            Neo Geo CD support is early and may fail to boot. cdf/cdt additionally
            need a second BIOS zip (neocdz.zip).
          </p>

          <ul class="validation" data-validation aria-live="polite"></ul>

          <p class="start-hint">
            Controls: arrow keys, Z/X/C/V buttons, 1 to start, 5 to insert a coin.
            Gamepads with a standard mapping are polled automatically.
          </p>
        </section>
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
  const cdNote = query<HTMLParagraphElement>('[data-cd-note]');
  const biosHint = query<HTMLParagraphElement>('[data-bios-hint]');
  const validationList = query<HTMLUListElement>('[data-validation]');

  const inputs = {} as Record<RowSlot, HTMLInputElement>;
  const pickButtons = {} as Record<RowSlot, HTMLButtonElement>;
  const statusElements = {} as Record<RowSlot, HTMLElement>;
  for (const slot of ROW_SLOTS) {
    inputs[slot] = query<HTMLInputElement>(`[data-input="${slot}"]`);
    pickButtons[slot] = query<HTMLButtonElement>(`[data-pick="${slot}"]`);
    statusElements[slot] = query<HTMLElement>(`[data-status="${slot}"]`);
  }

  /** Per-slot validation errors (null = no known problem). */
  const slotErrors: Record<AssetSlot, string | null> = {
    rom: null,
    bios: null,
    bios2: null,
  };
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

  let showMissing = false;
  let disposed = false;
  /** Invalidates a running checkCdBios when a pick or system change wins. */
  let validationToken = 0;
  /** Non-blocking note for a stray file dropped on the BIOS row. */
  let biosNote: string | null = null;

  systemSelect.value = state.system;
  updateSystemUi();

  function updateSystemUi(): void {
    const cd = isCdSystem(state.system);
    cdNote.hidden = !cd;
    biosHint.textContent = `BIOS expected: ${SYSTEM_BIOS_HINTS[state.system]}.`;
  }

  function setStatus(slot: RowSlot, tone: string, text: string): void {
    const element = statusElements[slot];
    element.dataset.tone = tone;
    element.textContent = text;
  }

  /** One status line for the BIOS row, which can hold a main and an aux zip. */
  function renderBiosStatus(): void {
    const bios = state.files.bios;
    const bios2 = state.files.bios2;
    const parts: string[] = [];
    if (bios) parts.push(`${bios.name} · ${formatBytes(bios.size)}`);
    if (bios2) parts.push(`${bios2.name} · ${formatBytes(bios2.size)} (second BIOS)`);
    const names = parts.join(' + ');

    // Keep the row in step with start(): a green row must never hide a blocker.
    const problems: string[] = [];
    if (slotErrors.bios) problems.push(slotErrors.bios);
    else if (slotErrors.bios2) problems.push(slotErrors.bios2);
    if (!bios && bios2) {
      problems.push('main BIOS missing — add the zip it belongs to');
    }
    if (
      (state.system === 'cdf' || state.system === 'cdt') &&
      bios &&
      !bios2
    ) {
      problems.push('second BIOS missing — select neocdz.zip too');
    }

    const text = [names, ...problems, biosNote]
      .filter((part) => !!part)
      .join(' — ');
    const tone = problems.length
      ? 'error'
      : biosNote
        ? 'pending'
        : names
          ? 'ok'
          : 'empty';
    setStatus('bios', tone, text || 'No file selected');
  }

  /** ROM row: one .neo, or a .cue with all its tracks. */
  async function selectRomFiles(selection: File[]): Promise<void> {
    const cue = selection.find((f) => extensionOf(f.name) === '.cue');
    const file = cue ?? selection[0] ?? null;
    const disc = cue || selection.length > 1 ? selection : [];
    state.files.rom = file;
    state.files.disc = disc;
    const token = ++inspectionTokens.rom;

    if (!file) {
      slotErrors.rom = null;
      slotKinds.rom = null;
      pending.delete('rom');
      setStatus('rom', 'empty', 'No file selected');
      renderValidation();
      return;
    }

    pending.add('rom');
    setStatus('rom', 'pending', `Checking ${file.name}…`);

    try {
      let kind: AssetKind | null;
      let error: string | null = null;
      let status: string;
      if (disc.length) {
        const vfs = await buildVfsFromFiles(disc);
        const size = disc.reduce((sum, f) => sum + f.size, 0);
        kind = 'cd-disc-files';
        status = `${file.name} + ${vfs.files.size - 1} track file(s) · ${formatBytes(size)} (CD disc image)`;
      } else {
        const inspection = await inspectAsset('rom', file);
        kind = inspection.kind;
        error = inspection.error;
        // A lone .cue never reaches this branch; the others are one file.
        status = `${file.name} · ${formatBytes(file.size)}${
          isDiscKind(kind) ? ' (CD disc image)' : ''
        }`;
      }
      if (disposed || token !== inspectionTokens.rom) return;

      slotErrors.rom = error;
      slotKinds.rom = kind;
      setStatus('rom', error ? 'error' : 'ok', error ?? status);
    } catch (error) {
      if (disposed || token !== inspectionTokens.rom) return;
      slotErrors.rom =
        error instanceof Error ? error.message : 'Unknown file read error.';
      slotKinds.rom = null;
      setStatus('rom', 'error', slotErrors.rom ?? 'Unknown file read error.');
    } finally {
      if (token === inspectionTokens.rom) pending.delete('rom');
    }

    renderValidation();
  }

  /**
   * BIOS row: one MAME zip, or both CD zips for cdf/cdt. Routing reads the
   * archives and is independent of the hardware selector; a pick that fills
   * only one role keeps the other existing file, so the second zip can be
   * added in a later pick.
   */
  async function selectBiosFiles(selection: File[]): Promise<boolean | null> {
    const token = ++inspectionTokens.bios;
    validationToken++;
    pending.add('bios');
    setStatus('bios', 'pending', 'Checking BIOS…');

    try {
      const current = [state.files.bios, state.files.bios2].filter(
        (file): file is File => !!file,
      );
      const pair = await routeBiosFiles(selection, current);
      if (disposed || token !== inspectionTokens.bios) return null;

      const strayNote = pair.stray
        ? `“${pair.stray.name}” looks like a game, not a BIOS. Use the ROM row for it.`
        : null;

      if (!pair.picked) {
        // Nothing usable: keep the current selection and only report the file.
        biosNote = strayNote;
        renderBiosStatus();
        renderValidation();
        return false;
      }

      const nextMain = pair.main;
      const nextAux = pair.aux;
      state.files.bios = nextMain;
      state.files.bios2 = nextAux;
      slotErrors.bios = null;
      slotErrors.bios2 = null;
      slotKinds.bios = null;
      slotKinds.bios2 = null;
      biosNote = strayNote;

      const check = async (
        slot: 'bios' | 'bios2',
        file: File | null,
      ): Promise<void> => {
        if (!file) return;
        try {
          const inspection = await inspectAsset(slot, file);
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
      await check('bios2', nextAux);

      if (disposed || token !== inspectionTokens.bios) return null;
      renderBiosStatus();
      renderValidation();
      return true;
    } finally {
      if (token === inspectionTokens.bios) pending.delete('bios');
    }
  }

  interface ValidationMessage {
    tone: 'error' | 'warning' | 'info';
    text: string;
  }

  function collectMessages(): ValidationMessage[] {
    const messages: ValidationMessage[] = [];

    if (showMissing) {
      if (!state.files.rom) {
        messages.push({
          tone: 'error',
          text: 'ROM missing — choose a .neo cartridge image (or a disc image for a CD system).',
        });
      }
      if (!state.files.bios) {
        messages.push({
          tone: 'error',
          text: 'BIOS missing — choose a MAME-format .zip matching the selected system.',
        });
      }
    }

    for (const slot of SLOTS) {
      const error = slotErrors[slot];
      if (error) messages.push({ tone: 'error', text: `${SLOT_LABELS[slot]}: ${error}` });
    }

    if (
      isDiscKind(slotKinds.rom) &&
      !isCdSystem(state.system)
    ) {
      messages.push({
        tone: 'warning',
        text: 'That ROM is a disc image. Cartridge games need a .neo file — or switch the system to a CD variant.',
      });
    }

    if (isCdSystem(state.system)) {
      messages.push({
        tone: 'info',
        text: 'CD systems are experimental — expect rough edges and possible boot failures.',
      });
      if (
        (state.system === 'cdf' || state.system === 'cdt') &&
        !state.files.bios2
      ) {
        messages.push({
          tone: 'error',
          text: 'cdf/cdt also need neocdz.zip as the second BIOS — select both zips in the BIOS row.',
        });
      }
    }

    if (state.files.bios2 && !state.files.bios) {
      messages.push({
        tone: 'warning',
        text: 'A second BIOS is selected without a main BIOS — add the BIOS zip it belongs to.',
      });
    }

    return messages;
  }

  /** True until the user picks a system manually. */
  let systemAuto = true;

  /**
   * Follow the selected files: a disc image selects a CD system, a .neo
   * image a cartridge, and the BIOS decides aes vs mvs/uni and cdz vs the front
   * loader.
   * A manual choice in the dropdown disables this for the session.
   */
  async function autoDetectSystem(): Promise<void> {
    if (!systemAuto) return;
    const detected = await detectSystemForFiles(
      { ...state.files },
      state.system,
    );
    if (!detected || detected === state.system) return;
    state.system = detected;
    systemSelect.value = detected;
    updateSystemUi();
    renderValidation();
  }

  /**
   * Validate CD BIOS archives by member name (same rules the engine applies),
   * so a wrong neocd/neocdz assignment is reported on the landing page instead
   * of after the player has already booted.
   */
  async function checkCdBios(): Promise<void> {
    const token = ++validationToken;
    const system = state.system;
    if (!isCdSystem(system)) return;
    const module = await loadDiscModule();
    if (!module) return;

    const check = async (slot: AssetSlot, role: 'main' | 'aux'): Promise<void> => {
      const file = state.files[slot];
      // An oversized file was already rejected; do not read it into memory.
      if (!file || file.size > MAX_BIOS_ZIP_BYTES) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const apply = (message: string | null): void => {
        if (
          disposed ||
          token !== validationToken ||
          system !== state.system ||
          state.files[slot] !== file
        ) {
          return; // a newer validation, another system or another file owns the slot
        }
        slotErrors[slot] = message;
      };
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
                'For cdf/cdt select neocdz.zip together with neocd.zip in the BIOS row (it must contain 000-lo.lo).';
            }
          } catch {
            // not a readable zip: keep the engine message
          }
        }
        apply(message);
      }
    };

    await check('bios', 'main');
    if (system === 'cdf' || system === 'cdt') await check('bios2', 'aux');
    if (disposed || token !== validationToken || system !== state.system) return;
    renderBiosStatus();
    renderValidation();
  }

  function renderValidation(): void {
    const messages = collectMessages();
    validationList.replaceChildren();
    for (const message of messages) {
      const item = document.createElement('li');
      item.dataset.tone = message.tone;
      item.textContent = message.text;
      validationList.append(item);
    }
    validationList.hidden = messages.length === 0;
  }

  function start(fullscreen: boolean): void {
    showMissing = true;
    renderValidation();

    const kindWarning =
      isDiscKind(slotKinds.rom) &&
      !isCdSystem(state.system);

    const needsSecondBios =
      (state.system === 'cdf' || state.system === 'cdt') && !state.files.bios2;
    const blocking =
      !state.files.rom ||
      !state.files.bios ||
      needsSecondBios ||
      Boolean(slotErrors.rom || slotErrors.bios || slotErrors.bios2) ||
      kindWarning;

    if (pending.size > 0) {
      dropSummary.textContent =
        'Still checking the selected files — try again in a moment.';
      return;
    }

    if (blocking) {
      // Move keyboard focus to the first thing that needs attention.
      if (!state.files.rom) {
        pickButtons.rom.focus();
      } else if (!state.files.bios) {
        pickButtons.bios.focus();
      } else if (slotErrors.rom) {
        pickButtons.rom.focus();
      } else if (slotErrors.bios || slotErrors.bios2) {
        pickButtons.bios.focus();
      } else if (needsSecondBios) {
        pickButtons.bios.focus();
      } else {
        systemSelect.focus();
      }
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
    location.hash = '#/play';
  }

  inputs.rom.addEventListener('change', () => {
    const picked = [...(inputs.rom.files ?? [])];
    inputs.rom.value = '';
    void selectRomFiles(picked).then(async () => {
      biosNote = null;
      await autoDetectSystem();
      await checkCdBios();
      renderBiosStatus();
    });
  });
  inputs.bios.addEventListener('change', () => {
    const picked = [...(inputs.bios.files ?? [])];
    inputs.bios.value = '';
    void selectBiosFiles(picked).then(async (applied) => {
      if (applied === null) return;
      await autoDetectSystem();
      await checkCdBios();
      renderBiosStatus();
    });
  });
  for (const slot of ROW_SLOTS) {
    pickButtons[slot].addEventListener('click', () => {
      inputs[slot].click();
    });
  }

  /** Route a drop onto one row and refresh the derived UI. */
  async function dropIntoSlot(slot: RowSlot, files: File[]): Promise<void> {
    let applied: boolean | null = true;
    if (slot === 'rom') await selectRomFiles(files);
    else applied = await selectBiosFiles(files);
    if (applied === null) return;
    await autoDetectSystem();
    await checkCdBios();
    renderBiosStatus();
    const names =
      files.length > 1 ? `${files.length} files` : (files[0]?.name ?? 'file');
    dropSummary.textContent = applied
      ? `Added: ${names} → ${SLOT_LABELS[slot]}`
      : `Ignored: ${names} — a BIOS row only takes MAME BIOS zips.`;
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

  systemSelect.addEventListener('change', () => {
    const value = systemSelect.value;
    systemAuto = false; // an explicit choice wins over file-based detection
    state.system = isGeolithSystem(value) ? value : 'uni';
    updateSystemUi();
    const current = [state.files.bios, state.files.bios2].filter(
      (file): file is File => !!file,
    );
    void selectBiosFiles(current).then(async (applied) => {
      if (applied === null) return;
      await checkCdBios();
      renderBiosStatus();
    });
    renderValidation();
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
      await selectBiosFiles([bios, bios2].filter((file): file is File => !!file));
    }
    if (!disposed) await checkCdBios();
  }

  void restoreSelection();

  return () => {
    disposed = true;
  };
}
