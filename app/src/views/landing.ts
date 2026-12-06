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

const SLOT_HINTS: Readonly<Record<AssetSlot, string>> = {
  rom: '.neo cartridge. CD: select the .cue and all its tracks (bin, img, iso, wav, flac) together, or one .chd',
  bios: 'MAME-format BIOS zip for the selected system',
  bios2: 'Optional: neocdz.zip for cdf/cdt, or irrmaze.zip for The Irritating Maze',
};

const SLOT_ACCEPT: Readonly<Record<AssetSlot, string>> = {
  // No filter: mobile pickers grey out extensions they do not know (.cue).
  rom: '',
  bios: '.zip',
  bios2: '.zip',
};

const SLOTS: readonly AssetSlot[] = ['rom', 'bios', 'bios2'];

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

function fileRow(slot: AssetSlot, optional: boolean): string {
  const label = SLOT_LABELS[slot];
  const optionalSuffix = optional
    ? ' <span class="badge badge-muted">Optional</span>'
    : '';
  return `
    <div class="file-row" data-file-row="${slot}">
      <div class="file-row-head">
        <span class="file-label">${escapeHtml(label)}${optionalSuffix}</span>
        <span class="file-hint">${escapeHtml(SLOT_HINTS[slot])}</span>
      </div>
      <div class="file-row-body">
        <button type="button" class="btn btn-quiet" data-pick="${slot}">${slot === 'rom' ? 'Choose file(s)…' : 'Choose file…'}</button>
        <input
          type="file"
          class="visually-hidden"
          data-input="${slot}"
          accept="${SLOT_ACCEPT[slot]}"
          ${slot === 'rom' ? 'multiple' : ''}
          tabindex="-1"
          aria-hidden="true"
        />
        <span class="file-status" data-status="${slot}" data-tone="empty" role="status">
          ${slot === 'bios2' ? 'No file selected (optional)' : 'No file selected'}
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
            ${fileRow('rom', false)}
            ${fileRow('bios', false)}
            ${fileRow('bios2', true)}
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

  const inputs = {} as Record<AssetSlot, HTMLInputElement>;
  const pickButtons = {} as Record<AssetSlot, HTMLButtonElement>;
  const statusElements = {} as Record<AssetSlot, HTMLElement>;
  for (const slot of SLOTS) {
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
  const pending = new Set<AssetSlot>();
  /** Monotonic tokens so a slow header read cannot overwrite a newer pick. */
  const inspectionTokens: Record<AssetSlot, number> = {
    rom: 0,
    bios: 0,
    bios2: 0,
  };

  let showMissing = false;
  let disposed = false;

  systemSelect.value = state.system;
  updateSystemUi();

  function updateSystemUi(): void {
    const cd = isCdSystem(state.system);
    cdNote.hidden = !cd;
    biosHint.textContent = `BIOS expected: ${SYSTEM_BIOS_HINTS[state.system]}.`;
  }

  function setStatus(slot: AssetSlot, tone: string, text: string): void {
    const element = statusElements[slot];
    element.dataset.tone = tone;
    element.textContent = text;
  }

  function emptyStatus(slot: AssetSlot): void {
    setStatus(
      slot,
      'empty',
      slot === 'bios2' ? 'No file selected (optional)' : 'No file selected',
    );
  }

  /**
   * Take a new selection for a row. Only the ROM row accepts several files: a
   * CD image as its .cue plus tracks.
   */
  async function selectFiles(slot: AssetSlot, selection: File[]): Promise<void> {
    const cue = selection.find((f) => extensionOf(f.name) === '.cue');
    const file = (slot === 'rom' ? cue : undefined) ?? selection[0] ?? null;
    const disc = slot === 'rom' && (cue || selection.length > 1) ? selection : [];
    state.files[slot] = file;
    if (slot === 'rom') state.files.disc = disc;
    const token = ++inspectionTokens[slot];

    if (!file) {
      slotErrors[slot] = null;
      slotKinds[slot] = null;
      pending.delete(slot);
      emptyStatus(slot);
      renderValidation();
      return;
    }

    pending.add(slot);
    setStatus(slot, 'pending', `Checking ${file.name}…`);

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
        const inspection = await inspectAsset(slot, file);
        kind = inspection.kind;
        error = inspection.error;
        // A lone .cue never reaches this branch; the others are one file.
        status = `${file.name} · ${formatBytes(file.size)}${
          isDiscKind(kind) ? ' (CD disc image)' : ''
        }`;
      }
      if (disposed || token !== inspectionTokens[slot]) return;

      slotErrors[slot] = error;
      slotKinds[slot] = kind;
      setStatus(slot, error ? 'error' : 'ok', error ?? status);
    } catch (error) {
      if (disposed || token !== inspectionTokens[slot]) return;
      slotErrors[slot] =
        error instanceof Error ? error.message : 'Unknown file read error.';
      slotKinds[slot] = null;
      setStatus(slot, 'error', slotErrors[slot] ?? 'Unknown file read error.');
    } finally {
      if (token === inspectionTokens[slot]) pending.delete(slot);
    }

    renderValidation();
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
          tone: 'info',
          text: 'cdf/cdt also need neocdz.zip as the second BIOS.',
        });
      }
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
    const system = state.system;
    if (!isCdSystem(system)) return;
    const module = await loadDiscModule();
    if (!module) return;

    const check = async (slot: AssetSlot, role: 'main' | 'aux'): Promise<void> => {
      const file = state.files[slot];
      // An oversized file was already rejected; do not read it into memory.
      if (!file || file.size > MAX_BIOS_ZIP_BYTES) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      try {
        await module.normalizeBiosZip(bytes, system, role);
        slotErrors[slot] = null;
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
                'For cdf/cdt put neocdz.zip in Second BIOS (it must contain 000-lo.lo).';
            }
          } catch {
            // not a readable zip: keep the engine message
          }
        }
        slotErrors[slot] = message;
      }
    };

    await check('bios', 'main');
    if (system === 'cdf' || system === 'cdt') await check('bios2', 'aux');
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

    const blocking =
      !state.files.rom ||
      !state.files.bios ||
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
      } else if (slotErrors.bios) {
        pickButtons.bios.focus();
      } else if (slotErrors.bios2) {
        pickButtons.bios2.focus();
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

  for (const slot of SLOTS) {
    inputs[slot].addEventListener('change', () => {
      const picked = [...(inputs[slot].files ?? [])];
      inputs[slot].value = '';
      void selectFiles(slot, picked).then(async () => {
        await autoDetectSystem();
        if (slot !== 'rom') await checkCdBios();
      });
    });
    pickButtons[slot].addEventListener('click', () => {
      inputs[slot].click();
    });
  }

  /** Assign dropped files to one specific row and refresh the derived UI. */
  async function dropIntoSlot(slot: AssetSlot, files: File[]): Promise<void> {
    await selectFiles(slot, files);
    await autoDetectSystem();
    await checkCdBios();
    const names = files.length > 1 && slot === 'rom' ? `${files.length} files` : files[0]?.name;
    dropSummary.textContent = `Added: ${names} → ${SLOT_LABELS[slot]}`;
  }

  // Drag & drop is per row (ROM / BIOS / Second BIOS), so a dropped file never
  // has to be guessed into a slot. The ROM row also takes a .cue with tracks.
  for (const row of root.querySelectorAll<HTMLElement>('[data-file-row]')) {
    const slot = row.dataset.fileRow as AssetSlot | undefined;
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
    void checkCdBios();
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
    await Promise.all([
      bios ? selectFiles('bios', [bios]) : null,
      bios2 ? selectFiles('bios2', [bios2]) : null,
    ]);
    if (!disposed) await checkCdBios();
  }

  void restoreSelection();

  return () => {
    disposed = true;
  };
}
