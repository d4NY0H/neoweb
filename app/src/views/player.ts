/**
 * Player view — hosts the emulator once a ROM/BIOS pair has been chosen.
 *
 * There is no persistent chrome bar: the stage fills the viewport and all
 * session/display actions live in the on-screen controls (fullscreen, menu)
 * plus the options menu, which also holds Reset game and Close game. On
 * touch devices the controls sit in reserved rails (landscape) or the bottom
 * band (portrait); in landscape the picture uses the full stage height, so the
 * rails may overlap its outer edges. The options menu is a transient dialog
 * over the picture and pauses the emulator while it is open.
 *
 * Engine artifacts are served statically from `public/engine/` and loaded with
 * a dynamic `import()` (main thread) or a module worker.
 */

import {
  formatBytes,
  inspectAsset,
  readAssetBytes,
  readZipMemberNames,
} from '../assets';
import {
  hasCoinSlot,
  isCdSystem,
  type GeolithEngine,
  type GeolithEngineEvent,
  type GeolithSdkModule,
} from '../engine-types';
import {
  enterFullscreen,
  exitFullscreen,
  isFullscreen,
  nativeFullscreenElement,
  onFullscreenChange,
  toggleFullscreen,
} from '../fullscreen';
import {
  CORE_REGION_LABELS,
  effectiveCoreOptions,
  type CoreRegion,
} from '../core-options';
import { newestUniBios } from '../player/bios-members';
import {
  DEV_ENGINE_NONCE,
  engineAssetUrl,
  engineAssetVersion,
} from '../engine-urls';
import type { AppState } from '../main';
import { GamepadPoller } from '../player/gamepad';
import {
  menuMoveForKey,
  nextMenuIndex,
  type MenuMove,
} from '../player/menu-nav';
import { EngineInput } from '../player/input';
import { buildVfsFromFiles, type DiscVfs } from '../player/cue-vfs';
import { scanlineLayout } from '../player/scanline-layout';
import { gameContentDigest } from '../player/game-digest';
import {
  NO_SAVE_HINT,
  checkCompatibility,
  loadStateHint,
  pickSaveMeta,
  saveLabel,
  saveStateKeys,
  stateStorageMessage,
  uniBiosNotice,
  type SaveStateFile,
  type SaveStateKeys,
  type SaveStateMeta,
  DAMAGED_STATE_MESSAGE,
  hashStateBytes,
  stateBytesIntact,
} from '../player/save-state';
import {
  StateStore,
  StateStoreError,
  openStateStore,
  stateStoreConnectionLost,
  stateStoreErrorCode,
} from '../player/state-store';
import {
  canUseWorker,
  createWorkerEngine,
  type WorkerEngine,
} from '../player/worker-engine';
import { ScreenWakeLock } from '../player/wake-lock';
import { APP_VERSION, GEOLITH_VERSION } from '../version';
import { mountOsd, type OsdHandle } from './osd';

/** OSD visibility override (on/off), persisted per browser. */
const OSD_FORCE_KEY = 'neoweb.osd.force';
/** FPS HUD preference, persisted per browser. */
const FPS_KEY = 'neoweb.hud.fps';
/** Optional CRT scanline overlay, persisted per browser. Default off. */
const SCANLINES_KEY = 'neoweb.crt.scanlines';

/** Escape hatch for development: ?engine=main forces the main-thread path. */
const FORCE_MAIN_ENGINE =
  new URLSearchParams(location.search).get('engine') === 'main';

/**
 * Upper bound for a main-thread engine's final savedata write after
 * destroy(); matches the worker path's cap. The SDK emits `exit` once the
 * write settled (milliseconds normally).
 */
const MAIN_EXIT_FLUSH_TIMEOUT_MS = 10000;

/**
 * Settles when the previous main-thread engine emitted `exit` (its final
 * savedata write settled) or the cap ran out. The next main-thread boot waits
 * for it, so it cannot restore save files the old instance is still writing
 * and later overwrite that last save. The worker path has the same guard in
 * worker-engine.ts.
 */
let previousMainEngineExit: Promise<void> = Promise.resolve();

/**
 * Destroy a main-thread engine and publish its bounded exit as
 * `previousMainEngineExit`. `exited` must resolve on the instance's `exit`.
 */
function destroyMainEngine(instance: GeolithEngine, exited: Promise<void>): void {
  previousMainEngineExit = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, MAIN_EXIT_FLUSH_TIMEOUT_MS);
    void exited.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  instance.destroy();
}

type OverlayMode = 'loading' | 'error' | 'audio' | 'hidden';

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage may be unavailable (private mode); the setting still applies
  }
}

const GAMEPAD_FULLSCREEN_HINT =
  'A gamepad cannot switch to full screen. Press F or tap the fullscreen button.';

export function renderPlayer(root: HTMLElement, state: AppState): () => void {
  const gameName = saveLabel(state.files.rom?.name ?? '');

  root.innerHTML = `
    <section class="nw-player" data-player tabindex="-1">
      <div class="nw-stage" data-stage>
        <canvas class="nw-canvas" data-canvas role="img" aria-label="Game screen"></canvas>
        <div class="nw-crt" data-crt hidden aria-hidden="true"></div>
        <div class="nw-osd" data-osd role="group" aria-label="On-screen game controls"></div>
        <div class="nw-fps" data-fps hidden aria-hidden="true"></div>
      </div>
      <span class="visually-hidden" data-status role="status" aria-live="polite">LOADING</span>

      <div class="player-overlay" data-overlay data-state="loading" role="status" aria-live="polite">
        <div class="overlay-card" data-overlay-card tabindex="-1">
          <p class="overlay-kicker">neoweb</p>
          <h2 class="overlay-title" data-overlay-title>Loading engine…</h2>
          <p class="overlay-detail" data-overlay-detail>Reading the ROM and BIOS locally.</p>
          <div class="overlay-actions" data-overlay-actions hidden>
            <button type="button" class="btn btn-primary" data-audio-action="resume" hidden>Resume audio</button>
            <button type="button" class="btn btn-secondary" data-audio-action="continue" hidden>Continue without sound</button>
            <button type="button" class="btn btn-primary" data-overlay-back data-action="close">Back to library</button>
          </div>
        </div>
      </div>

      <button type="button" class="nw-sound-badge" data-sound-badge hidden>
        <span class="nw-sound-badge__dot" aria-hidden="true"></span>
        <span data-sound-badge-label>Sound off · retry</span>
      </button>

      <div class="nw-menu" data-menu hidden>
        <div class="nw-menu__card" role="dialog" aria-modal="true" aria-labelledby="nw-menu-title">
          <header class="nw-menu__header">
            <div class="nw-menu__heading">
              <p class="nw-menu__kicker">neoweb</p>
              <h2 class="nw-menu__title" id="nw-menu-title" data-menu-title>—</h2>
            </div>
            <span class="nw-menu__fps" data-menu-fps aria-hidden="true">—</span>
          </header>

          <section class="nw-menu__section" aria-labelledby="nw-menu-display">
            <h3 class="nw-menu__section-title" id="nw-menu-display">Display</h3>
            <button type="button" class="nw-switch" data-switch="fps" role="switch" aria-checked="false">
              <span>FPS counter</span>
              <span class="nw-switch__track" aria-hidden="true"></span>
            </button>
            <button type="button" class="nw-switch" data-switch="controls" role="switch" aria-checked="true">
              <span>Touch controls</span>
              <span class="nw-switch__track" aria-hidden="true"></span>
            </button>
            <button type="button" class="nw-switch" data-switch="scanlines" role="switch" aria-checked="false">
              <span>Scanlines</span>
              <span class="nw-switch__track" aria-hidden="true"></span>
            </button>
          </section>

          <section class="nw-menu__section" aria-labelledby="nw-menu-session">
            <h3 class="nw-menu__section-title" id="nw-menu-session">Session</h3>
            <button type="button" class="nw-menu__action nw-menu__action--primary" data-menu-action="resume">Resume</button>
            <div class="nw-menu__row">
              <button type="button" class="nw-menu__action" data-menu-action="state-save" disabled>Save state</button>
              <button type="button" class="nw-menu__action" data-menu-action="state-load" disabled aria-describedby="nw-state-hint">Load state</button>
            </div>
            <p class="nw-menu__hint nw-menu__hint--state" id="nw-state-hint" data-state-hint hidden></p>
            <div class="nw-menu__row">
              <button type="button" class="nw-menu__action" data-menu-action="fullscreen">Fullscreen</button>
              <button type="button" class="nw-menu__action" data-menu-action="reset">Reset game</button>
            </div>
            <button type="button" class="nw-menu__action nw-menu__action--danger" data-menu-action="close">Close game</button>
          </section>

          <p class="nw-menu__hint">Esc / M toggles this menu · F fullscreen<br>Gamepad: D-pad moves · A selects · B or Start closes</p>
        </div>
      </div>

      <div class="nw-toast" data-toast role="status" aria-live="polite" hidden></div>
    </section>
  `;

  const query = <T extends Element>(selector: string): T => {
    const element = root.querySelector<T>(selector);
    if (!element) throw new Error(`neoweb: player element missing: ${selector}`);
    return element;
  };

  const playerElement = query<HTMLElement>('[data-player]');
  const stage = query<HTMLDivElement>('[data-stage]');
  const canvas = query<HTMLCanvasElement>('[data-canvas]');
  const crt = query<HTMLDivElement>('[data-crt]');
  const overlay = query<HTMLDivElement>('[data-overlay]');
  const overlayTitle = query<HTMLHeadingElement>('[data-overlay-title]');
  const overlayDetail = query<HTMLParagraphElement>('[data-overlay-detail]');
  const overlayActions = query<HTMLDivElement>('[data-overlay-actions]');
  const overlayCard = query<HTMLDivElement>('[data-overlay-card]');
  const overlayBackAction = query<HTMLButtonElement>('[data-overlay-back]');
  const audioResumeAction = query<HTMLButtonElement>('[data-audio-action="resume"]');
  const audioContinueAction = query<HTMLButtonElement>('[data-audio-action="continue"]');
  const soundBadge = query<HTMLButtonElement>('[data-sound-badge]');
  const soundBadgeLabel = query<HTMLSpanElement>('[data-sound-badge-label]');
  const menu = query<HTMLDivElement>('[data-menu]');
  const menuTitle = query<HTMLHeadingElement>('[data-menu-title]');
  const menuFps = query<HTMLSpanElement>('[data-menu-fps]');
  const menuFullscreenAction = query<HTMLButtonElement>(
    '[data-menu-action="fullscreen"]',
  );
  const saveStateAction = query<HTMLButtonElement>('[data-menu-action="state-save"]');
  const loadStateAction = query<HTMLButtonElement>('[data-menu-action="state-load"]');
  const stateHint = query<HTMLParagraphElement>('[data-state-hint]');
  const fpsSwitch = query<HTMLButtonElement>('[data-switch="fps"]');
  const controlsSwitch = query<HTMLButtonElement>('[data-switch="controls"]');
  const scanlinesSwitch = query<HTMLButtonElement>('[data-switch="scanlines"]');
  const fpsHud = query<HTMLDivElement>('[data-fps]');
  const statusElement = query<HTMLSpanElement>('[data-status]');
  const toast = query<HTMLDivElement>('[data-toast]');
  const osdContainer = query<HTMLDivElement>('[data-osd]');

  menuTitle.textContent = gameName;
  canvas.setAttribute(
    'aria-label',
    `Game screen: ${gameName}, ${state.system.toUpperCase()} hardware`,
  );
  document.title = `neoweb — ${gameName}`;

  const input = new EngineInput();
  const hasFinePointer = window.matchMedia('(pointer: fine) and (hover: hover)').matches;

  let engine: GeolithEngine | null = null;
  /** Resolves on `exit` of the main-thread `engine`; null on the worker path. */
  let mainEngineExited: Promise<void> | null = null;
  let osd: OsdHandle | null = null;
  let disposed = false;
  let booted = false;
  let paused = false;
  let closing = false;
  let menuOpen = false;
  let lastFps = 0;
  let engineMode: 'worker' | 'main' = 'main';
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let previousFocus: HTMLElement | null = null;
  /** The control that carries the gamepad highlight (`is-pad-focus`). */
  let padFocused: HTMLElement | null = null;
  /** The audio watchdog reported a dead ring consumer (worker path only). */
  let audioStalled = false;
  /** Owner of the watchdog; null on the main-thread path, which has none. */
  let audioEngine: WorkerEngine | null = null;
  /** A recovery attempt is in flight; the overlay/badge actions are disabled. */
  let audioRecoveryBusy = false;
  /** True while the gamepad's A button is clicking a control. */
  let gamepadClick = false;
  /**
   * The window-filling fallback is active only because a gamepad press was
   * refused: the next key press or tap asks for real fullscreen instead of
   * leaving it.
   */
  let fullscreenUpgrade = false;
  /** An IndexedDB call is in flight; both state buttons stay disabled. */
  let stateBusy = false;
  /** The current game has a record this core can load. */
  let loadStateReady = false;
  let stateStorePromise: Promise<StateStore> | null = null;
  /** The menu opened on `pagehide` without asking IndexedDB; ask on return. */
  let stateRefreshDeferred = false;
  /** Set once at boot from file metadata plus a bounded content sample. */
  let gameSaveKeys: SaveStateKeys | null = null;
  /**
   * Universe BIOS version this game runs (the newest in the BIOS zip, as the
   * engine picks it); null on other systems or when the zip cannot be read.
   */
  let gameUniBios: string | null = null;
  /** The engine stopped for good (worker crash or core failure). */
  let engineFailed = false;

  const poller = new GamepadPoller(
    {
      setGamepadState: (masks, sys) => engine?.setGamepadState(masks, sys),
    },
    () => openMenu(true),
    {
      move: (direction) => moveMenuFocus(direction, true),
      activate: () => activateMenuFocus(),
      // B/Start leave the menu only; an overlay needs an explicit choice.
      close: () => closeMenu(),
    },
  );

  const wakeLock = new ScreenWakeLock({
    // Throws without the API (old browser, insecure context); that is handled.
    request: async () => navigator.wakeLock.request('screen'),
    visible: () => document.visibilityState !== 'hidden',
  });

  /** The screen stays on only while the game is actually running. */
  function syncWakeLock(): void {
    wakeLock.update(
      booted && !paused && !closing && !engineFailed && !audioStalled,
    );
  }

  // -------------------------------------------------------------- settings
  const storedOsd = readStored(OSD_FORCE_KEY);
  let osdPreference: 'on' | 'off' | null =
    storedOsd === 'on' || storedOsd === 'off' ? storedOsd : null;
  let osdVisible = osdPreference ? osdPreference === 'on' : !hasFinePointer;
  let showFps = readStored(FPS_KEY) === 'on';
  let showScanlines = readStored(SCANLINES_KEY) === '1';
  /** True once the engine has set a real canvas size (not the HTML default). */
  let pictureSized = false;
  let autoHiddenForGamepad = false;

  function setStatus(text: string): void {
    statusElement.textContent = text;
  }

  function renderFps(): void {
    const value = lastFps > 0 ? `${lastFps.toFixed(0)} FPS` : '—';
    menuFps.textContent = value;
    fpsHud.textContent = lastFps > 0 ? value : '';
    fpsHud.hidden = !showFps || lastFps <= 0;
  }

  function setShowFps(value: boolean, persist: boolean): void {
    showFps = value;
    fpsSwitch.setAttribute('aria-checked', String(value));
    if (persist) writeStored(FPS_KEY, value ? 'on' : 'off');
    renderFps();
  }

  // ------------------------------------------------------- scanline overlay
  /**
   * Places the scanline overlay over the picture only: the canvas element is
   * letterboxed by `object-fit: contain`, so its own box can include black
   * bars and rails. Compute the contained rect from the intrinsic aspect
   * (set by the engine to the cropped picture) and position in stage CSS px.
   * The gradient period is one source row (picture height / visible rows), so
   * the line count stays at the frame's row count at any display size; it is
   * hidden when the row period would fall below two device pixels.
   * Runs only on resize/layout change/DPR change/toggle, never per frame.
   */
  function positionScanlines(): void {
    const stageRect = stage.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();
    if (canvasRect.width <= 0 || canvasRect.height <= 0) return;
    // The intrinsic picture aspect is unknown until the engine sets the canvas
    // size. Until then the canvas keeps the HTML default 300x150; treat that
    // as unsized and use the Neo Geo resolution instead, so the overlay is
    // never positioned for a 2:1 picture.
    const intrinsicWidth = pictureSized && canvas.width > 0 ? canvas.width : 304;
    const intrinsicHeight = pictureSized && canvas.height > 0 ? canvas.height : 224;
    const layout = scanlineLayout({
      stage: {
        left: stageRect.left,
        top: stageRect.top,
      },
      canvas: {
        left: canvasRect.left,
        top: canvasRect.top,
        width: canvasRect.width,
        height: canvasRect.height,
      },
      intrinsicWidth,
      intrinsicHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
      // Below two device pixels per row the pattern reads as a grey veil, so
      // hide the overlay. The preference stays on; a bigger picture or a higher
      // DPR brings it back on the next layout/DPR pass.
      enabled: showScanlines,
    });
    crt.style.left = `${layout.left}px`;
    crt.style.top = `${layout.top}px`;
    crt.style.width = `${layout.width}px`;
    crt.style.height = `${layout.height}px`;
    // One scanline per source row, as CRT shaders do: the period scales with
    // the picture, so a 224-row frame always shows 224 lines rather than one
    // line per fixed number of CSS pixels. Overscan can make rows 208-240.
    crt.style.setProperty('--nw-scan-tile', `${layout.tile}px`);
    crt.hidden = layout.hidden;
  }

  function setScanlines(value: boolean, persist: boolean): void {
    showScanlines = value;
    scanlinesSwitch.setAttribute('aria-checked', String(value));
    crt.hidden = !value;
    if (persist) writeStored(SCANLINES_KEY, value ? '1' : '0');
    if (value) positionScanlines();
  }

  const canvasResizeObserver = new ResizeObserver(() => positionScanlines());
  canvasResizeObserver.observe(canvas);
  // The offscreen worker propagates the picture size to the placeholder canvas
  // asynchronously, so the element box can be laid out before the intrinsic
  // aspect is known. The HTML default 300x150 means "not sized yet"; the crop
  // itself is a fixed overscan option and does not change per game. The
  // attribute observer also covers the main-thread presentation path.
  const canvasSizeObserver = new MutationObserver(() => {
    if (
      canvas.width > 0 &&
      canvas.height > 0 &&
      !(canvas.width === 300 && canvas.height === 150)
    ) {
      pictureSized = true;
    }
    positionScanlines();
  });
  canvasSizeObserver.observe(canvas, { attributeFilter: ['width', 'height'] });
  // A monitor or browser-zoom change alters devicePixelRatio without resizing
  // the canvas, so the device-pixel row period can cross the hide threshold
  // with no layout signal. The resolution query only matches the current ratio,
  // so re-arm it for the new one after every change.
  let dprQuery: MediaQueryList | null = null;
  const onDprChange = (): void => {
    armDprWatch();
    positionScanlines();
  };
  function armDprWatch(): void {
    dprQuery?.removeEventListener('change', onDprChange);
    dprQuery = window.matchMedia(
      `(resolution: ${window.devicePixelRatio || 1}dppx)`,
    );
    dprQuery.addEventListener('change', onDprChange);
  }
  armDprWatch();
  const onWindowResize = (): void => positionScanlines();
  window.addEventListener('resize', onWindowResize, { passive: true });

  function setOsdVisible(visible: boolean, persist: boolean): void {
    osdVisible = visible;
    playerElement.classList.toggle('nw-osd-visible', visible);
    osdContainer.setAttribute('aria-hidden', String(!visible));
    controlsSwitch.setAttribute('aria-checked', String(visible));
    if (!visible) input.releaseAll();
    if (!persist) return;
    autoHiddenForGamepad = false;
    osdPreference = visible ? 'on' : 'off';
    writeStored(OSD_FORCE_KEY, visible ? 'on' : 'off');
    if (!visible) {
      showToast('Touch controls hidden — double-tap the picture for the menu.', 5000);
    }
  }

  // ------------------------------------------------------------ menu / pause
  function pauseGame(): void {
    if (!engine || !booted || paused || closing) return;
    paused = true;
    input.releaseAll();
    // The poller keeps running: while the menu is up it drives navigation, and
    // stopping it here used to strand a controller-only player. Menu mode sends
    // no game masks; closePlayer()/the unmount still stop it outright.
    engine.pause();
    syncWakeLock();
    setStatus('PAUSED');
  }

  function markRunning(): void {
    paused = false;
    poller.start();
    syncWakeLock();
    setStatus('RUNNING');
  }

  function resumeGame(): void {
    if (!engine || !booted || !paused || closing || engineFailed) return;
    // A dead ring consumer is not resumable from here: the picture would run on
    // the wall-clock fallback while the sound stayed off. The audio overlay
    // owns that decision (Resume audio / Continue without sound).
    if (audioStalled) return;
    engine.resume();
    markRunning();
  }

  function updateMenuState(): void {
    fpsSwitch.setAttribute('aria-checked', String(showFps));
    controlsSwitch.setAttribute('aria-checked', String(osdVisible));
    scanlinesSwitch.setAttribute('aria-checked', String(showScanlines));
    syncFullscreenUi(isFullscreen());
    renderFps();
  }

  /**
   * Open the menu. `fromGamepad` applies the pad-only highlight class; the
   * Start+Select combo uses it, keyboard/mouse opens rely on `:focus-visible`.
   * `refreshState` is false only from `pagehide`: IndexedDB work started while
   * the page unloads can keep it out of the bfcache, so the lookup is deferred
   * to `pageshow` / the tab becoming visible again.
   */
  function openMenu(fromGamepad = false, refreshState = true): void {
    if (disposed || closing || !booted || menuOpen || engineFailed) return;
    // The audio overlay is a modal decision; the menu must not stack on it and
    // offer a Resume that would silently bypass recovery. A recovery in flight
    // must not be interrupted by a pause it did not ask for either.
    if (audioStalled || audioRecoveryBusy) return;
    menuOpen = true;
    previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    pauseGame();
    // From here on the pad navigates the menu and stops feeding the game.
    poller.setMenuMode(true);
    menu.hidden = false;
    playerElement.classList.add('is-menu-open');
    osd?.setMenuOpen(true);
    updateMenuState();
    // The record can appear or expire while the menu is closed; ask every time
    // it opens so Load is never stale.
    stateRefreshDeferred = !refreshState;
    if (refreshState) void refreshStateAvailability();
    const resume = menu.querySelector<HTMLElement>('[data-menu-action="resume"]');
    resume?.focus();
    if (fromGamepad) setPadFocus(resume);
  }

  /**
   * Close the menu and restore focus. `reason` decides what happens to the
   * pause: a user-initiated close waits for an in-flight state request to
   * settle, while the two state actions close at once. Load additionally keeps
   * the game paused, because its state may only be applied and then resumed —
   * never followed by frames of the live state (see `loadStateNow`). `error`
   * (the engine stopped for good) closes without resuming anything.
   */
  function closeMenu(reason: 'user' | 'save' | 'load' | 'error' = 'user'): void {
    if (!menuOpen) return;
    // A user-initiated close (Esc/M, Resume, backdrop) must not resume the game
    // while a save/load is in flight. The menu can only be open at that point
    // when it was reopened after a state action closed it, and the reopened
    // menu shows both state actions disabled; the actions themselves close with
    // their own reason.
    if (stateBusy && reason === 'user') return;
    menuOpen = false;
    // Latch gamepad input until the pad is released: the button that activated
    // this item (or closed the menu) must not fire in the game.
    poller.setMenuMode(false);
    setPadFocus(null);
    menu.hidden = true;
    playerElement.classList.remove('is-menu-open');
    osd?.setMenuOpen(false);
    if (!closing && reason !== 'load' && reason !== 'error') resumeGame();
    // The sound path died while the menu was up (unreachable in practice: the
    // menu suspends the context): do not resume, show the recovery overlay.
    syncAudioOverlay();
    // `<body>`/`<html>` are the edge case where nothing in the player held focus
    // when the menu opened. Neither is a usable restore target, so fall back to
    // the player instead of dropping keyboard focus out of it.
    const restore =
      previousFocus &&
      previousFocus !== document.body &&
      previousFocus !== document.documentElement &&
      document.contains(previousFocus)
        ? previousFocus
        : null;
    (restore ?? playerElement).focus();
  }

  function toggleMenu(): void {
    if (menuOpen) closeMenu();
    else openMenu();
  }

  // --------------------------------------------- menu focus (pad / keyboard)
  /**
   * Menu buttons in DOM order, disabled ones included: the pure index helper
   * skips them. Read on every move, because availability changes while the
   * menu is open (the async metadata refresh can enable Load, a state request
   * disables Save/Load).
   */
  function menuControls(): HTMLButtonElement[] {
    return Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not([hidden])'));
  }

  /**
   * Highlight the gamepad-focused control. Browsers do not mark a focus ring
   * as `:focus-visible` for a programmatic focus from the poller loop, so the
   * class paints the same ring; pointer or keyboard interaction clears it.
   */
  function setPadFocus(element: HTMLElement | null): void {
    if (padFocused === element) return;
    padFocused?.classList.remove('is-pad-focus');
    padFocused = element;
    padFocused?.classList.add('is-pad-focus');
  }

  /** True while an error or "Sound stopped" overlay owns the screen. */
  function overlayDialogOpen(): boolean {
    return (
      !overlay.hidden &&
      (overlay.dataset.state === 'error' || overlay.dataset.state === 'audio')
    );
  }

  /** Buttons of the dialog that has the pad: an overlay, else the menu. */
  function dialogControls(): HTMLButtonElement[] {
    if (overlayDialogOpen()) {
      return Array.from(
        overlayActions.querySelectorAll<HTMLButtonElement>('button:not([hidden])'),
      );
    }
    return menuOpen ? menuControls() : [];
  }

  /** Move focus to the previous/next enabled control, wrapping at the ends. */
  function moveMenuFocus(direction: MenuMove, fromGamepad: boolean): void {
    const controls = dialogControls();
    const current = controls.indexOf(document.activeElement as HTMLButtonElement);
    const index = nextMenuIndex(
      controls.map((control) => !control.disabled),
      current,
      direction === 'next' ? 1 : -1,
    );
    if (index < 0) return;
    const target = controls[index];
    target.focus();
    if (fromGamepad) setPadFocus(target);
  }

  /**
   * Activate the focused control. With nothing focused (pointer interaction
   * moved it out of the buttons) the first enabled control is focused instead,
   * so a controller-only player can never be stuck without a target.
   */
  function activateMenuFocus(): void {
    // While a recovery runs, the focus is parked on the card: a second A must
    // not pick another button.
    if (overlayDialogOpen() && audioRecoveryBusy) return;
    const controls = dialogControls();
    const focused = controls.find(
      (control) => control === document.activeElement,
    );
    if (focused) {
      if (focused.disabled) return;
      gamepadClick = true;
      try {
        focused.click();
      } finally {
        gamepadClick = false;
      }
      return;
    }
    const index = nextMenuIndex(
      controls.map((control) => !control.disabled),
      -1,
      1,
    );
    if (index < 0) return;
    controls[index].focus();
    setPadFocus(controls[index]);
  }

  /**
   * Console reset (the core's reset line). NVRAM, cartridge SRAM, the memory
   * card and CD saves live outside the reset path and stay intact.
   */
  function resetGame(): void {
    if (!engine || !booted || closing) return;
    input.releaseAll();
    engine.reset();
    closeMenu();
  }

  /**
   * A record is keyed by the selected files and a bounded sample of their
   * content, so the same cartridge and BIOS find it again while another game,
   * BIOS, system or patched ROM does not. The Universe BIOS system leaves the
   * BIOS file out, so another Universe BIOS version finds the same save (see
   * `saveStateKeys`).
   */
  function buildSaveKeys(digest: number): SaveStateKeys {
    const files: SaveStateFile[] = [];
    const add = (role: SaveStateFile['role'], file: File | null): void => {
      if (!file) return;
      files.push({
        role,
        name: file.name,
        size: file.size,
        lastModified: file.lastModified,
      });
    };
    add('rom', state.files.rom);
    add('bios', state.files.bios);
    add('bios2', state.files.bios2);
    for (const disc of state.files.disc) add('disc', disc);
    // One save per region: the core refuses a state from another region.
    return saveStateKeys(state.system, files, digest, gameRegion());
  }

  /** The region the core runs for this game (USA on the Universe BIOS). */
  function gameRegion(): CoreRegion {
    return effectiveCoreOptions(state.coreOptions, state.system).region;
  }

  /** Null until boot has identified the game; both actions stay disabled. */
  function stateFingerprint(): string | null {
    return gameSaveKeys?.key ?? null;
  }

  /**
   * This game's save metadata: the record under the current key, or under
   * the legacy key when that one is newer (a Universe BIOS save from before
   * the key left the BIOS file out). Its `fingerprint` is where the bytes are.
   */
  async function findSaveMeta(): Promise<SaveStateMeta | null> {
    const keys = gameSaveKeys;
    if (!keys) return null;
    const current = await withStateStore((store) => store.getMeta(keys.key));
    if (!keys.legacyKey) return current;
    const legacyKey = keys.legacyKey;
    const legacy = await withStateStore((store) => store.getMeta(legacyKey));
    return pickSaveMeta(current, legacy);
  }

  function stateStore(): Promise<StateStore> {
    if (stateStorePromise) return stateStorePromise;
    // A lost store can report late (a `close` event after it was replaced):
    // only drop the cache while it still holds that store.
    const forget = (): void => {
      if (stateStorePromise === opening) stateStorePromise = null;
    };
    const opening: Promise<StateStore> = openStateStore(forget).catch((error: unknown) => {
      // A blocked/private-mode browser can recover (permission change), so a
      // later action may try to open again instead of caching the failure.
      forget();
      throw error;
    });
    stateStorePromise = opening;
    return opening;
  }

  /**
   * Run one store call. A connection that died under the cached store (iOS
   * drops it in the background without a `close` event) has already dropped
   * itself from the cache; retry once on a fresh connection instead of
   * failing every later action too.
   */
  async function withStateStore<T>(work: (store: StateStore) => Promise<T>): Promise<T> {
    try {
      return await work(await stateStore());
    } catch (error) {
      if (disposed || !stateStoreConnectionLost(error)) throw error;
      return work(await stateStore());
    }
  }

  function stateActionError(error: unknown, action: 'save' | 'load'): string {
    if (error instanceof StateStoreError) return stateStorageMessage(error.code);
    const text = error instanceof Error ? error.message : String(error);
    return action === 'save'
      ? `Could not save state: ${text}`
      : `Could not load state: ${text}`;
  }

  function setStateHint(text: string | null): void {
    stateHint.textContent = text ?? '';
    stateHint.hidden = !text;
  }

  /**
   * Enable Load only for a record this core can actually load. A storage
   * failure passes its own message and keeps Load disabled.
   */
  function applyStateAvailability(
    record: Pick<SaveStateMeta, 'coreVersion'> | null,
    storageHint?: string,
  ): void {
    const hint =
      storageHint ?? loadStateHint(record, { coreVersion: GEOLITH_VERSION });
    loadStateReady = storageHint === undefined && hint === null;
    saveStateAction.disabled = stateBusy || !booted;
    loadStateAction.disabled = stateBusy || !loadStateReady;
    setStateHint(hint);
  }

  async function refreshStateAvailability(): Promise<void> {
    const fingerprint = stateFingerprint();
    if (!booted || disposed || !fingerprint) return;
    try {
      // Metadata only: opening the menu must not read a multi-megabyte state.
      const record = await findSaveMeta();
      if (disposed) return;
      applyStateAvailability(record);
    } catch (error) {
      if (disposed) return;
      // No toast here: this runs every time the menu opens. The action itself
      // still reports the storage problem.
      applyStateAvailability(
        null,
        stateStorageMessage(stateStoreErrorCode(error)),
      );
    }
  }

  /**
   * Start an in-flight state action. Disabling the focused button would drop
   * focus to `<body>`, so park it on Resume first and keep keyboard users in
   * the dialog.
   */
  function beginStateRequest(): void {
    stateBusy = true;
    if (menu.contains(document.activeElement)) {
      menu.querySelector<HTMLElement>('[data-menu-action="resume"]')?.focus();
    }
    saveStateAction.disabled = true;
    loadStateAction.disabled = true;
  }

  /**
   * True when a state action can start, so a stray click cannot close the menu
   * (and resume the game) without a request behind it. Save is disabled only by
   * an in-flight request or a missing boot; Load additionally waits for a
   * compatible record (`loadStateReady`), which the disabled button already
   * enforces.
   */
  function stateActionReady(): boolean {
    return Boolean(engine) && booted && !stateBusy && stateFingerprint() !== null;
  }

  async function saveStateNow(): Promise<void> {
    const fingerprint = stateFingerprint();
    if (!engine || !booted || stateBusy || !fingerprint) return;
    beginStateRequest();
    try {
      const bytes = await engine.saveState();
      const record = {
        fingerprint,
        label: gameName,
        system: state.system,
        coreVersion: GEOLITH_VERSION,
        appVersion: APP_VERSION,
        savedAt: Date.now(),
        region: gameRegion(),
        ...(gameUniBios ? { uniBios: gameUniBios } : {}),
        bytes,
        bytesHash: hashStateBytes(bytes),
      };
      // A save under the current key supersedes one under the legacy key.
      const legacyKey = gameSaveKeys?.legacyKey;
      await withStateStore((store) =>
        store.put(record, legacyKey ? [legacyKey] : []),
      );
      if (!disposed) showToast('State saved');
    } catch (error) {
      if (!disposed) showToast(stateActionError(error, 'save'));
    } finally {
      stateBusy = false;
      if (!disposed) await refreshStateAvailability();
    }
  }

  async function loadStateNow(): Promise<void> {
    const fingerprint = stateFingerprint();
    if (!engine || !booted || stateBusy || !fingerprint) return;
    beginStateRequest();
    try {
      const meta = await findSaveMeta();
      if (!meta) {
        if (!disposed) showToast(NO_SAVE_HINT);
        return;
      }
      // Load is disabled for an incompatible record, but re-check: the record
      // can change between the menu refresh and the click.
      const compatibility = checkCompatibility(meta, {
        coreVersion: GEOLITH_VERSION,
      });
      if (!compatibility.ok) {
        if (!disposed) showToast(compatibility.message);
        return;
      }
      const record = await withStateStore((store) =>
        store.getRecord(meta.fingerprint),
      );
      if (!record) {
        if (!disposed) showToast(NO_SAVE_HINT);
        return;
      }
      if (!stateBytesIntact(record)) {
        if (!disposed) showToast(DAMAGED_STATE_MESSAGE, 8000);
        return;
      }
      await engine.loadState(record.bytes);
      if (!disposed) {
        // A state from another Universe BIOS version still loads; say so.
        const notice = uniBiosNotice(record.uniBios, gameUniBios);
        if (notice) showToast(notice, 8000);
        else showToast('State loaded');
      }
    } catch (error) {
      if (!disposed) showToast(stateActionError(error, 'load'));
    } finally {
      stateBusy = false;
      if (!disposed) {
        // The menu closed on the tap but the game stayed paused, so no frame of
        // the live state could run between the tap and the applied state (or the
        // error). Resume now, unless the player reopened the menu while the
        // request was in flight; resumeGame() still honours closing and a dead
        // audio consumer.
        if (!menuOpen) resumeGame();
        await refreshStateAvailability();
      }
    }
  }

  // -------------------------------------------------------------- fullscreen
  function syncFullscreenUi(fullscreen: boolean): void {
    if (!fullscreen) fullscreenUpgrade = false;
    // While an upgrade is pending, a key press or tap enters real fullscreen,
    // so the buttons offer that and not an exit.
    const shown = fullscreen && !fullscreenUpgrade;
    osd?.setFullscreen(shown);
    menuFullscreenAction.textContent = shown ? 'Exit fullscreen' : 'Fullscreen';
    menuFullscreenAction.setAttribute('aria-pressed', String(shown));
  }

  function toggleFullscreenForPlayer(): void {
    // Read now: a refusal arrives after the gamepad click has returned.
    const byGamepad = gamepadClick;
    const element = document.getElementById('app') ?? playerElement;
    if (fullscreenUpgrade && !byGamepad) {
      // Once only: if this is refused too, the fallback returns and the next
      // press leaves it.
      fullscreenUpgrade = false;
      enterFullscreen(element);
      return;
    }
    toggleFullscreen(element, () => {
      // A gamepad press is no user gesture.
      if (!byGamepad || disposed) return;
      fullscreenUpgrade = true;
      syncFullscreenUi(isFullscreen());
      showToast(GAMEPAD_FULLSCREEN_HINT, 8000);
    });
  }

  // --------------------------------------------------------------- overlays
  function showToast(message: string, durationMs = 5000): void {
    toast.textContent = message;
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
      toastTimer = null;
    }, durationMs);
  }

  /** Keep Tab inside a modal container (menu, audio overlay). */
  function trapTabKey(event: KeyboardEvent, container: HTMLElement): void {
    if (event.key !== 'Tab') return;
    const focusable = Array.from(
      container.querySelectorAll<HTMLElement>(
        'button:not([disabled]):not([hidden])',
      ),
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    // The audio overlay's card is a focus target of its own while the actions
    // are disabled; treat "not on a button" as the edge so Shift+Tab from the
    // card cannot escape backwards either.
    const onButton = active instanceof HTMLElement && focusable.includes(active);
    if (event.shiftKey) {
      if (active === first || !onButton) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || !onButton) {
      event.preventDefault();
      first.focus();
    }
  }

  // The degraded notice is about the OSD not fitting, not the chrome.
  const degradedLayout = window.matchMedia(
    '(orientation: landscape) and (max-width: 639px)',
  );
  const showDegradedNotice = (): void => {
    if (!degradedLayout.matches) return;
    showToast(
      'Rotate to portrait for touch controls; this landscape width only shows the menu and fullscreen buttons.',
      6000,
    );
  };
  degradedLayout.addEventListener('change', showDegradedNotice);

  function setOverlay(mode: OverlayMode, title?: string, detail?: string): void {
    const audio = mode === 'audio';
    overlay.dataset.state = mode;
    overlay.hidden = mode === 'hidden';
    if (title !== undefined) overlayTitle.textContent = title;
    if (detail !== undefined) overlayDetail.textContent = detail;
    overlayActions.hidden = mode !== 'error' && !audio;
    audioResumeAction.hidden = !audio;
    audioContinueAction.hidden = !audio;
    overlayBackAction.classList.toggle('btn-primary', !audio);
    overlayBackAction.classList.toggle('btn-quiet', audio);
    const alert = mode === 'error' || audio;
    overlay.setAttribute('role', alert ? 'alert' : 'status');
    overlay.setAttribute('aria-live', alert ? 'assertive' : 'polite');
    if (!audio) overlay.removeAttribute('aria-busy');
    syncPadMode();
  }

  /**
   * An overlay with buttons takes the pads away from the game, as the menu
   * does (the poller also runs after a failed boot). Entering the mode ignores
   * buttons already held; leaving it drops input until they are released.
   */
  function syncPadMode(): void {
    if (disposed || closing) return;
    if (overlayDialogOpen()) {
      poller.setMenuMode(true);
      poller.start();
      return;
    }
    setPadFocus(null);
    if (!menuOpen) poller.setMenuMode(false);
  }

  /** Focus an overlay button, with the pad ring when a controller is there. */
  function focusOverlayAction(button: HTMLButtonElement): void {
    button.focus();
    let connected = false;
    try {
      const pads = navigator.getGamepads?.() ?? [];
      connected = Array.from(pads).some((pad) => pad?.connected);
    } catch {
      // blocked by a permissions policy: no pad ring
    }
    setPadFocus(connected ? button : null);
  }

  // --------------------------------------------------------- audio stall UI
  /** True while the recoverable "Sound stopped" overlay owns the screen. */
  function audioOverlayOpen(): boolean {
    return !overlay.hidden && overlay.dataset.state === 'audio';
  }

  function setAudioActionsBusy(busy: boolean): void {
    audioRecoveryBusy = busy;
    if (
      busy &&
      overlay.contains(document.activeElement) &&
      document.activeElement !== overlayBackAction
    ) {
      // Disabling the focused button would drop focus to <body>, taking the Tab
      // trap and the Enter/Space guard with it. Park focus on the card; the
      // failure path focuses Resume again.
      overlayCard.focus();
    }
    audioResumeAction.disabled = busy;
    audioContinueAction.disabled = busy;
    if (busy) overlay.setAttribute('aria-busy', 'true');
    else overlay.removeAttribute('aria-busy');
  }

  function showAudioOverlay(detail?: string): void {
    if (disposed || closing) return;
    setOverlay(
      'audio',
      'Sound stopped',
      detail ??
        'The browser stopped delivering audio frames, so the game is paused and your progress is safe. Resume audio to rebuild the sound path.',
    );
    focusOverlayAction(audioResumeAction);
  }

  /** Pause and show the overlay once the player can actually see it. */
  function syncAudioOverlay(): void {
    if (!audioStalled || disposed || closing) return;
    if (menuOpen || document.visibilityState === 'hidden') return;
    if (audioOverlayOpen()) return;
    showAudioOverlay();
  }

  /**
   * Called by the engine once the ring consumer has been frozen for 3 s while
   * the context still reported `running`. The engine has stopped watching.
   */
  function onAudioStalled(): void {
    if (disposed || closing || audioStalled || engineFailed) return;
    // A fatal boot/worker error owns the screen; a late trip must not cover it.
    if (!overlay.hidden && overlay.dataset.state === 'error') return;
    audioStalled = true;
    pauseGame();
    setStatus('AUDIO STOPPED');
    syncAudioOverlay();
  }

  async function resumeAudioFromOverlay(): Promise<void> {
    if (!audioEngine || audioRecoveryBusy || disposed) return;
    setAudioActionsBusy(true);
    overlayDetail.textContent = 'Restarting the audio path…';
    const result = await audioEngine.resumeAudioPipeline();
    if (disposed || closing) return;
    setAudioActionsBusy(false);
    if (result.ok) {
      audioStalled = false;
      setOverlay('hidden');
      markRunning();
      playerElement.focus();
      showToast('Sound is back.', 3000);
      return;
    }
    // A hidden tab or a pause stopped the attempt; the engine kept the game
    // paused. Restore the overlay's actionable copy and keep the freeze.
    if (result.aborted) {
      showAudioOverlay();
      return;
    }
    // The engine left the game paused; keep the overlay up with the reason.
    showAudioOverlay(
      `Still no sound: ${result.reason}. Try again, continue without sound, or go back to the library.`,
    );
  }

  /**
   * The player accepts silence. The engine stops watching so it cannot pause
   * again, and a persistent badge offers a retry.
   */
  function continueWithoutSound(): void {
    if (!audioEngine || disposed || closing) return;
    audioStalled = false;
    audioEngine.continueWithoutAudio();
    setAudioActionsBusy(false);
    setOverlay('hidden');
    resumeGame();
    soundBadgeLabel.textContent = 'Sound off · retry';
    soundBadge.hidden = false;
    soundBadge.focus();
    showToast('Running without sound — the Sound off badge retries.', 5000);
  }

  async function retryAudioFromBadge(): Promise<void> {
    if (!audioEngine || audioRecoveryBusy || disposed) return;
    audioRecoveryBusy = true;
    // Do not disable the focused badge: that would drop focus to <body>. The
    // re-entry guard above makes a second Enter/Space harmless.
    soundBadge.setAttribute('aria-busy', 'true');
    soundBadgeLabel.textContent = 'Retrying sound…';
    const result = await audioEngine.resumeAudioPipeline();
    if (disposed || closing) return;
    soundBadge.removeAttribute('aria-busy');
    audioRecoveryBusy = false;
    soundBadgeLabel.textContent = 'Sound off · retry';
    if (result.ok) {
      audioStalled = false;
      soundBadge.hidden = true;
      playerElement.focus();
      showToast('Sound is back.', 3000);
      return;
    }
    // A hidden tab (or a new pause) stopped the attempt and the engine paused
    // the game. Show the menu so the frozen picture is explained when the tab
    // returns; the badge and the silence choice stay untouched.
    if (result.aborted) {
      openMenu();
      return;
    }
    showToast(`Still no sound: ${result.reason}.`, 5000);
  }

  let coreReady = false;
  let savedataNotice: string | null = null;

  /**
   * A running engine stopped for good: show why, keep the game frozen and
   * keep the menu (and its Resume) out of the way. Back to library stays.
   */
  function showEngineFailure(title: string, message: string): void {
    if (disposed || closing) return;
    engineFailed = true;
    syncWakeLock();
    if (menuOpen) closeMenu('error');
    input.releaseAll();
    setStatus('ERROR');
    showErrorOverlay(title, message);
  }

  function showErrorOverlay(title: string, message: string): void {
    setOverlay('error', title, message);
    focusOverlayAction(overlayBackAction);
  }

  function handleEngineEvent(event: GeolithEngineEvent): void {
    if (disposed) return;
    switch (event.type) {
      case 'frame':
        if (typeof event.fps === 'number') {
          lastFps = event.fps;
          renderFps();
        }
        return;
      case 'ready':
        setOverlay('hidden');
        positionScanlines();
        showDegradedNotice();
        syncConnectedGamepad();
        // The worker's event arrives after boot(), which may already have
        // paused a game that started in a hidden tab.
        setStatus(paused ? 'PAUSED' : 'RUNNING');
        coreReady = true;
        if (savedataNotice) showToast(savedataNotice, 8000);
        else if (hasFinePointer) showToast('Esc or M opens the menu.', 4500);
        if (document.visibilityState === 'hidden') openMenu();
        log('core ready');
        return;
      case 'exit':
        log('core stopped');
        return;
      case 'error': {
        // Main-thread path; the worker reports the same failure through
        // onError. The engine has already stopped its frame loop.
        const error = (event as { error?: unknown }).error;
        const text = error instanceof Error ? error.message : String(error);
        console.error('[neoweb] engine failed', error);
        showEngineFailure('The emulator stopped', text);
        return;
      }
      case 'savedata-error':
        // The engine reports each transition into failure once, not every
        // retry. Persistent: the player must know progress may not stick.
        console.warn('[neoweb] save data:', event.message);
        savedataNotice = `Game save data problem: ${event.message ?? 'unknown error'}`;
        // A restore problem arrives during boot; the ready handler shows it
        // instead of the menu hint so the boot toast cannot hide it.
        if (coreReady) showToast(savedataNotice, 8000);
        return;
      default:
        log('event', event);
    }
  }

  // --------------------------------------------------------------- gamepads
  function syncConnectedGamepad(): void {
    if (!osdVisible || osdPreference === 'on') return;
    const pads = navigator.getGamepads?.() ?? [];
    if (Array.from(pads).some((pad) => pad?.connected)) {
      autoHiddenForGamepad = true;
      setOsdVisible(false, false);
      showToast('Gamepad connected — Start+Select opens the menu.', 5000);
    }
  }

  function onGamepadConnected(): void {
    if (!osdVisible || osdPreference === 'on') return;
    autoHiddenForGamepad = true;
    setOsdVisible(false, false);
    showToast('Gamepad connected — Start+Select opens the menu.', 5000);
  }

  function onGamepadDisconnected(): void {
    if (!autoHiddenForGamepad) return;
    autoHiddenForGamepad = false;
    setOsdVisible(true, false);
    showToast('Gamepad disconnected — touch controls shown.', 4000);
  }

  /**
   * Destroy the running engine. A main-thread one also publishes its bounded
   * exit so the next main-thread boot waits for its final savedata write.
   */
  function destroyEngine(target: GeolithEngine): void {
    const exited = mainEngineExited;
    mainEngineExited = null;
    try {
      if (exited) destroyMainEngine(target, exited);
      else target.destroy();
    } catch (error) {
      console.warn('[neoweb] engine destroy failed', error);
    }
  }

  // --------------------------------------------------------------- close flow
  async function closePlayer(): Promise<void> {
    if (closing) return;
    closing = true;
    syncWakeLock();
    input.releaseAll();
    poller.stop();
    osd?.destroy();
    osd = null;
    input.detach();
    if (engine && booted) {
      try {
        engine.pause();
      } catch (error) {
        console.warn('[neoweb] engine pause failed', error);
      }
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    exitFullscreen();
    audioEngine = null;
    if (engine) {
      destroyEngine(engine);
      engine = null;
    }
    state.engine = null;
    setStatus('STOPPED');
    log('closed');
    leaveToLibrary();
  }

  /**
   * Return to the library without growing the history. When Start pushed this
   * `#/play` entry, step back onto the landing entry below it (one entry per
   * game in total); otherwise (dev fixture, no landing entry) replace this one.
   * Either way Back from the library never lands on a dead player.
   */
  function leaveToLibrary(): void {
    if (state.playerPushedFromLanding) {
      state.playerPushedFromLanding = false;
      history.back();
      // history.back() is asynchronous and could be swallowed (e.g. a page
      // that rewrote its history); never leave the user on a closed player.
      window.setTimeout(() => {
        if (!disposed && location.hash.startsWith('#/play')) location.replace('#/');
      }, 1000);
      return;
    }
    location.replace('#/');
  }

  // ------------------------------------------------------------------ wiring
  osd = mountOsd(
    osdContainer,
    input,
    {
      menu: () => toggleMenu(),
      fullscreen: () => toggleFullscreenForPlayer(),
    },
    { selectInsertsCoin: hasCoinSlot(state.system) },
  );
  setOsdVisible(osdVisible, false);
  setShowFps(showFps, false);
  setScanlines(showScanlines, false);
  syncFullscreenUi(isFullscreen());

  // Menu switches and actions.
  fpsSwitch.addEventListener('click', () => setShowFps(!showFps, true));
  controlsSwitch.addEventListener('click', () =>
    setOsdVisible(!osdVisible, true),
  );
  scanlinesSwitch.addEventListener('click', () =>
    setScanlines(!showScanlines, true),
  );
  // Close only on a press that started on the backdrop. The second tap of a
  // double-tap opens the menu on pointerdown, and its trailing click then hits
  // the freshly shown backdrop; without this guard that click closed the menu
  // again immediately.
  let menuBackdropPressed = false;
  menu.addEventListener('pointerdown', (event) => {
    menuBackdropPressed = event.target === menu;
    // A pointer takes over from the gamepad highlight; the native focus ring
    // (or the lack of one for a click) is the right feedback now.
    setPadFocus(null);
  });
  menu.addEventListener('click', (event) => {
    if (event.target === menu && menuBackdropPressed) closeMenu();
    menuBackdropPressed = false;
  });
  menu.addEventListener('keydown', (event) => {
    // Any key hands the highlight back to the keyboard focus ring.
    setPadFocus(null);
    // Do not let Enter/Space activate the engine's Enter=Start alias while a
    // menu button is being keyboard-activated.
    if (event.code === 'Enter' || event.code === 'Space') {
      event.stopPropagation();
    }
    const move = menuMoveForKey(event.code);
    if (move) {
      // Same movement as the gamepad; the page must not scroll and the engine's
      // key relay must not see the arrow while the menu has it.
      event.preventDefault();
      event.stopPropagation();
      moveMenuFocus(move, false);
    }
    trapTabKey(event, menu);
  });
  // Same guard and movement for the error and audio overlays: keys must work
  // their buttons, not the engine, and Tab stays inside the dialog.
  overlay.addEventListener('keydown', (event) => {
    if (!overlayDialogOpen()) return;
    setPadFocus(null);
    if (event.code === 'Enter' || event.code === 'Space') {
      event.stopPropagation();
      // A key still held from the game must not press the focused button.
      if (event.repeat) event.preventDefault();
    }
    const move = menuMoveForKey(event.code);
    if (move) {
      event.preventDefault();
      event.stopPropagation();
      moveMenuFocus(move, false);
    }
    trapTabKey(event, overlay);
  });
  overlay.addEventListener('pointerdown', () => setPadFocus(null));
  soundBadge.addEventListener('keydown', (event) => {
    if (event.code === 'Enter' || event.code === 'Space') {
      event.stopPropagation();
      // The Enter that chose "Continue without sound" must not retry at once.
      if (event.repeat) event.preventDefault();
    }
  });
  playerElement.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const audioAction = event.target.closest<HTMLElement>('[data-audio-action]');
    if (audioAction) {
      switch (audioAction.dataset.audioAction) {
        case 'resume':
          void resumeAudioFromOverlay();
          break;
        case 'continue':
          continueWithoutSound();
          break;
        default:
          break;
      }
      return;
    }
    if (event.target.closest('[data-sound-badge]')) {
      void retryAudioFromBadge();
      return;
    }
    const action = event.target.closest<HTMLElement>('[data-menu-action]');
    if (action) {
      switch (action.dataset.menuAction) {
        case 'resume':
          closeMenu();
          break;
        case 'fullscreen':
          toggleFullscreenForPlayer();
          break;
        case 'reset':
          resetGame();
          break;
        case 'state-save':
          // Start the request before closing: the engine call posts to the
          // worker before its first await, so the save is queued ahead of the
          // resumed frames. Then close in this same task, exactly like Reset.
          if (stateActionReady()) {
            void saveStateNow();
            closeMenu('save');
          }
          break;
        case 'state-load':
          // The menu closes at once, but the game stays paused until the state
          // has been applied: the record is read asynchronously, so resumed
          // frames would otherwise run the live state first.
          if (stateActionReady()) {
            void loadStateNow();
            closeMenu('load');
          }
          break;
        case 'close':
          if (!stateBusy) void closePlayer();
          break;
        default:
          break;
      }
      return;
    }
    if (event.target.closest('[data-action="close"]')) void closePlayer();
  });

  // Double-tap on the picture opens the menu, but only while the touch
  // controls are hidden: the visible OSD has its own menu button, and a
  // near-miss around a button must not open the menu. The two taps must land
  // close together within a short window, and the first tap must have ended
  // (pointerup), so taps in different corners and two fingers of one gesture
  // do not count.
  const DOUBLE_TAP_MS = 350;
  const DOUBLE_TAP_SLOP_PX = 48;
  let lastTapAt = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  let lastTapCompleted = false;
  const onPointerDown = (event: PointerEvent): void => {
    if (
      !event.isPrimary ||
      event.pointerType !== 'touch' ||
      menuOpen ||
      !booted ||
      osdVisible
    ) {
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('.nw-osd') || target?.closest('.nw-menu')) return;
    const now = event.timeStamp;
    const dx = event.clientX - lastTapX;
    const dy = event.clientY - lastTapY;
    if (
      lastTapCompleted &&
      lastTapAt !== 0 &&
      now - lastTapAt <= DOUBLE_TAP_MS &&
      dx * dx + dy * dy <= DOUBLE_TAP_SLOP_PX * DOUBLE_TAP_SLOP_PX
    ) {
      lastTapAt = 0;
      lastTapCompleted = false;
      openMenu();
      return;
    }
    lastTapAt = now;
    lastTapX = event.clientX;
    lastTapY = event.clientY;
    lastTapCompleted = false;
  };
  const onPointerUp = (event: PointerEvent): void => {
    if (event.pointerType !== 'touch' || !event.isPrimary) return;
    if (lastTapAt !== 0) lastTapCompleted = true;
  };
  const onPointerCancel = (event: PointerEvent): void => {
    if (event.pointerType !== 'touch' || !event.isPrimary) return;
    lastTapAt = 0;
    lastTapCompleted = false;
  };
  playerElement.addEventListener('pointerdown', onPointerDown, {
    passive: true,
  });
  playerElement.addEventListener('pointerup', onPointerUp, { passive: true });
  playerElement.addEventListener('pointercancel', onPointerCancel, {
    passive: true,
  });

  // Android fires contextmenu on a long-press; while a finger is held on the
  // OSD the browser menu must not appear. Scoped to the player so the landing
  // page keeps text selection, and the keyboard shortcut is a keydown handler,
  // not a context-menu gesture.
  playerElement.addEventListener('contextmenu', (event) => event.preventDefault());
  playerElement.addEventListener('dragstart', (event) => event.preventDefault());

  /**
   * The page may be discarded after this (tab closed, reload, navigation,
   * mobile tab killed in the background): pause the game, which also writes
   * changed savedata, and ask for a write in case it was already paused.
   * The write starts here; no browser guarantees it finishes once the page
   * unloads, which is why the engine also writes on pause and every 15 s.
   */
  function pauseAndFlushForHide(event?: Event): void {
    if (!booted || closing || !engine) return;
    // The audio overlay is already a paused modal: do not stack the menu, and
    // do not interrupt a recovery that is already running.
    if (!menuOpen && !audioStalled && !audioRecoveryBusy) {
      openMenu(false, event?.type !== 'pagehide');
    }
    try {
      void engine.flushSavedata();
    } catch (error) {
      console.warn('[neoweb] savedata flush failed', error);
    }
  }

  const onVisibilityChange = (): void => {
    // The browser drops the lock of a hidden page; ask again on return.
    syncWakeLock();
    if (document.visibilityState === 'hidden') {
      pauseAndFlushForHide();
      return;
    }
    if (document.visibilityState === 'visible') {
      syncAudioOverlay();
      refreshDeferredStateAvailability();
    }
  };

  /** Back from the bfcache (or visible again): run the lookup pagehide skipped. */
  function refreshDeferredStateAvailability(): void {
    if (!stateRefreshDeferred) return;
    stateRefreshDeferred = false;
    if (menuOpen) void refreshStateAvailability();
  }
  const onPageShow = (): void => {
    refreshDeferredStateAvailability();
  };
  window.addEventListener('pageshow', onPageShow);
  document.addEventListener('visibilitychange', onVisibilityChange, {
    passive: true,
  });
  // Browsers fire visibilitychange before pagehide on unload, but not every
  // engine does it for every navigation, and a bfcache entry only sees
  // pagehide. Both paths are idempotent.
  window.addEventListener('pagehide', pauseAndFlushForHide);

  const onWindowBlur = (): void => {
    input.releaseAll();
  };
  window.addEventListener('blur', onWindowBlur);

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!event.isTrusted || event.repeat || disposed || closing) return;
    switch (event.code) {
      case 'Escape':
        // In native fullscreen the browser consumes Esc to leave fullscreen.
        if (nativeFullscreenElement()) return;
        // The audio overlay is modal: Esc must not open the menu underneath.
        if (audioStalled) return;
        event.preventDefault();
        toggleMenu();
        break;
      case 'KeyM':
        if (audioStalled) return;
        event.preventDefault();
        toggleMenu();
        break;
      case 'KeyF':
        event.preventDefault();
        toggleFullscreenForPlayer();
        break;
      case 'Backquote':
        event.preventDefault();
        if (booted) setOsdVisible(!osdVisible, true);
        break;
      default:
        break;
    }
  };
  window.addEventListener('keydown', onKeyDown);

  window.addEventListener('gamepadconnected', onGamepadConnected);
  window.addEventListener('gamepaddisconnected', onGamepadDisconnected);

  const unsubscribeFullscreen = onFullscreenChange(syncFullscreenUi);
  syncFullscreenUi(isFullscreen());

  // Dev-only observability for the Playwright checks.
  const debugWindow = window as Window & {
    __neoweb?: {
      getInputMask: () => number;
      getFps: () => number;
      getMode: () => 'worker' | 'main';
      getStats: () => unknown;
      isMenuOpen: () => boolean;
      isAudioStalled: () => boolean;
    };
  };
  const debugHook = {
    getInputMask: (): number => input.maskValue,
    getFps: (): number => lastFps,
    getMode: (): 'worker' | 'main' => engineMode,
    getStats: (): unknown =>
      (engine as (GeolithEngine & { getLatencyStats?: () => unknown }) | null)
        ?.getLatencyStats?.() ?? null,
    isMenuOpen: (): boolean => menuOpen,
    isAudioStalled: (): boolean => audioStalled,
  };
  if (import.meta.env.DEV) debugWindow.__neoweb = debugHook;

  const log = (...args: unknown[]): void => {
    if (import.meta.env.DEV) console.info('[neoweb:player]', ...args);
  };

  /**
   * The tab went to the background during the boot: the hide handler skipped
   * it (nothing was booted yet), so pause now, with the menu up, instead of
   * letting the game run unseen. Checked right after start() on both paths
   * rather than on the engine's `ready` event, which the main thread gets
   * inside start() and the worker path only after boot() returned.
   */
  function pauseIfStartedHidden(): void {
    if (document.visibilityState === 'hidden') openMenu();
  }

  async function boot(): Promise<void> {
    // Landing created this while the Start click gesture was active. Whoever
    // boots the engine takes ownership; the engine closes it on destroy().
    const preUnlockedAudio = state.audioContext;
    state.audioContext = null;
    // Boot paths that end before an engine exists must not leave the audio
    // session open. `close()` rejects on a context that is already closed, so
    // check first (engine teardown also closes it).
    const releasePreUnlockedAudio = (): void => {
      if (preUnlockedAudio && preUnlockedAudio.state !== 'closed') {
        void preUnlockedAudio.close();
      }
    };
    try {
      const romFile = state.files.rom;
      const biosFile = state.files.bios;
      const bios2File = state.files.bios2;
      const looseDisc =
        state.files.disc.length > 0 && isCdSystem(state.system);

      if (!romFile && !looseDisc) {
        throw new Error(
          'No ROM selected. Return to the library and choose a .neo cartridge image.',
        );
      }
      if (!biosFile) {
        throw new Error(
          'No BIOS selected. Return to the library and choose a MAME-format BIOS zip.',
        );
      }

      setOverlay('loading', 'Checking files…', 'Validating local ROM and BIOS files.');
      if (!looseDisc && romFile) {
        const romInspection = await inspectAsset('rom', romFile);
        if (romInspection.error) throw new Error(romInspection.error);
        // Cartridge ROMs are read into memory; a disc image must never be.
        if (!isCdSystem(state.system) && romInspection.kind !== 'neo-cartridge') {
          throw new Error(
            'That is a disc image — switch the system to a CD variant (cdz/cdf/cdt).',
          );
        }
        if (isCdSystem(state.system) && romInspection.kind === 'neo-cartridge') {
          throw new Error(
            'That is a cartridge image — switch the system to aes, mvs or uni.',
          );
        }
      }
      const biosInspection = await inspectAsset('bios', biosFile);
      if (biosInspection.error) throw new Error(biosInspection.error);
      if (bios2File) {
        const bios2Inspection = await inspectAsset('bios2', bios2File);
        if (bios2Inspection.error) throw new Error(bios2Inspection.error);
      }
      if (disposed) {
        releasePreUnlockedAudio();
        return;
      }

      const useWorker = !FORCE_MAIN_ENGINE && canUseWorker();
      engineMode = useWorker ? 'worker' : 'main';
      log(useWorker ? 'starting worker engine' : 'starting main-thread engine');

      // Discs are only ever streamed: without the worker there is no
      // FileReaderSync, and unpacking an image into memory is not an option.
      if (isCdSystem(state.system) && !useWorker) {
        throw new Error(
          'CD games are streamed from your files and need the worker engine ' +
            '(cross-origin isolation / HTTPS). Open the app in a cross-origin-isolated context.',
        );
      }

      // Selected disc files stay File handles and are read in the worker
      // through FileReaderSync; only the (small) BIOS is read into memory.
      let discVfs: DiscVfs | undefined;
      if (looseDisc) {
        discVfs = await buildVfsFromFiles(state.files.disc);
        log('streaming disc files', `${discVfs.files.size - 1} track file(s)`);
      }

      // The only single-file disc is a CHD (inspectAsset rejects the rest). It
      // is randomly accessible, so the worker reads it through the same VFS.
      if (!discVfs && romFile && isCdSystem(state.system)) {
        discVfs = {
          discPath: `/disc/${romFile.name}`,
          files: new Map([[`/disc/${romFile.name}`, romFile]]),
        };
        setOverlay('loading', 'Opening CHD disc…', 'Reading the CHD through the engine VFS.');
        log('streaming chd', romFile.name, formatBytes(romFile.size));
      }
      if (disposed) {
        releasePreUnlockedAudio();
        return;
      }

      setOverlay('loading', 'Reading files…', 'Loading ROM and BIOS into memory.');
      const [rom, bios, bios2] = await Promise.all([
        discVfs || !romFile
          ? Promise.resolve(new Uint8Array(0))
          : readAssetBytes(romFile),
        readAssetBytes(biosFile),
        bios2File ? readAssetBytes(bios2File) : Promise.resolve(undefined),
      ]);
      if (disposed) {
        releasePreUnlockedAudio();
        return;
      }

      // The quick-save key includes a bounded content sample, so a patched or
      // re-downloaded ROM with unchanged metadata cannot share another game's
      // slot. Computed once per boot; the menu is unreachable until booted.
      gameSaveKeys = buildSaveKeys(
        await gameContentDigest(romFile, {
          streamed: isCdSystem(state.system),
          loaded: rom,
        }),
      );
      gameUniBios =
        state.system === 'uni'
          ? (newestUniBios(await readZipMemberNames(biosFile))?.label ?? null)
          : null;
      if (disposed) {
        releasePreUnlockedAudio();
        return;
      }

      setOverlay('loading', 'Loading engine…', 'Fetching the WebAssembly Geolith core.');
      // Every engine file carries the release (a per-page-load value in
      // dev), so the 10-minute cache cannot mix files from two releases
      // after a deploy (see engine-urls.ts).
      const assetVersion = engineAssetVersion(
        import.meta.env.DEV,
        APP_VERSION,
        DEV_ENGINE_NONCE,
      );
      const engineUrl = (name: string): string =>
        engineAssetUrl(
          `${import.meta.env.BASE_URL}engine/${name}`,
          document.baseURI,
          assetVersion,
        );
      const sdkUrl = engineUrl('geolith.sdk.js');
      // Module workers load the ESM wrapper around the classic Emscripten
      // loader (see engine/scripts/emit-esm-wrapper.mjs); the main thread
      // loads the classic loader itself.
      const workerJsUrl = engineUrl('geolith.esm.js');
      const mainJsUrl = engineUrl('geolith.js');
      const wasmUrl = engineUrl('geolith.wasm');
      log('engine sdk', sdkUrl, 'loader', workerJsUrl);

      const debugLog =
        new URLSearchParams(location.search).get('log') === 'debug'
          ? ('debug' as const)
          : undefined;
      const coreOptions = effectiveCoreOptions(state.coreOptions, state.system);
      const options = {
        system: state.system,
        // USA on the Universe BIOS, the stored choice elsewhere.
        region: coreOptions.region,
        gamepads: false,
        cdSkipLoading: coreOptions.cdSkipLoading,
        overclock: coreOptions.overclock,
        ...(debugLog ? { logLevel: debugLog } : {}),
      };

      // Present path for A/B runs: `?renderer=webgl2|2d-desync|auto` opts in
      // to an experimental tier. The default is the plain 2D path: the
      // tiers showed no measurable win on macOS Chrome or the A55, and plain 2D
      // avoids any desynchronized-canvas tearing risk.
      const forcedRenderer = new URLSearchParams(location.search).get('renderer');
      const renderer =
        forcedRenderer === 'webgl2' ||
        forcedRenderer === '2d-desync' ||
        forcedRenderer === 'auto' ||
        forcedRenderer === '2d'
          ? forcedRenderer
          : '2d';

      if (useWorker) {
        // A transferred OffscreenCanvas is the zero-copy path and works in
        // every engine we tested, including real Safari on iPad/iPhone-class
        // hardware; it is the default everywhere. Playwright's WebKit
        // build does not composite it, so automation uses `?present=main`,
        // which blits frames from a SAB ring on the main thread.
        const forcedPresentation = new URLSearchParams(location.search).get('present');
        const presentation =
          forcedPresentation === 'main' || forcedPresentation === 'offscreen'
            ? forcedPresentation
            : 'offscreen';
        log(`presentation: ${presentation}, renderer: ${renderer}`);
        const workerEngine = await createWorkerEngine({
          canvas,
          presentation,
          renderer,
          jsUrl: workerJsUrl,
          wasmUrl,
          assets: { rom, bios, bios2 },
          audioContext: preUnlockedAudio,
          vfs: discVfs,
          options,
          onEvent: handleEngineEvent,
          onAudioStalled,
          onError: (error) => {
            if (disposed) return;
            console.error('[neoweb] worker engine failed', error);
            // Before boot finished, boot() reports the same error itself.
            if (!booted) {
              showErrorOverlay('Emulator worker failed', error.message);
              return;
            }
            showEngineFailure('The emulator stopped', error.message);
          },
        });
        if (disposed) {
          workerEngine.destroy();
          return;
        }

        input.attach(workerEngine);
        engine = workerEngine;
        audioEngine = workerEngine;
        state.engine = workerEngine;
        booted = true;
        setOverlay('hidden');
        setStatus('RUNNING');
        workerEngine.start();
        positionScanlines();
        poller.start();
        pauseIfStartedHidden();
        syncWakeLock();
        log('started (worker)');
        return;
      }

      const sdk = (await import(/* @vite-ignore */ sdkUrl)) as GeolithSdkModule;
      if (disposed) {
        releasePreUnlockedAudio();
        return;
      }
      if (!sdk || typeof sdk.load !== 'function') {
        throw new Error(
          `The Geolith SDK at ${sdkUrl} does not expose load(). Are the engine artifacts present in app/public/engine?`,
        );
      }

      setOverlay(
        'loading',
        'Booting core…',
        `${state.system.toUpperCase()} · region ${CORE_REGION_LABELS[effectiveCoreOptions(state.coreOptions, state.system).region]}. Audio starts on the first input.`,
      );

      // The previous main-thread game may still be writing its savedata.
      await previousMainEngineExit;
      if (disposed) {
        releasePreUnlockedAudio();
        return;
      }

      let signalExit!: () => void;
      const exited = new Promise<void>((resolve) => {
        signalExit = resolve;
      });
      const instance = await sdk.load({
        canvasEl: canvas,
        jsUrl: mainJsUrl,
        wasmUrl,
        assets: { rom, bios, bios2 },
        options,
        renderer,
        audioContext: preUnlockedAudio,
        onEvent: (event) => {
          // Before handleEngineEvent, which ignores everything once disposed.
          if (event.type === 'exit') signalExit();
          handleEngineEvent(event);
        },
      });
      if (disposed) {
        destroyMainEngine(instance, exited);
        return;
      }

      mainEngineExited = exited;
      input.attach(instance);
      engine = instance;
      state.engine = instance;
      booted = true;
      setOverlay('hidden');
      setStatus('RUNNING');
      instance.start();
      positionScanlines();
      poller.start();
      pauseIfStartedHidden();
      syncWakeLock();
      log('started');
    } catch (error) {
      if (!engine) releasePreUnlockedAudio();
      if (disposed) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error('[neoweb] engine boot failed', error);
      engineFailed = true;
      syncWakeLock();
      if (menuOpen) closeMenu('error');
      setStatus('ERROR');
      showErrorOverlay('Could not start the emulator', message);
      audioEngine = null;
      if (engine) {
        destroyEngine(engine);
        engine = null;
        state.engine = null;
      }
    }
  }

  void boot();

  return () => {
    if (disposed) return;
    disposed = true;
    wakeLock.dispose();
    // Left through Back/Forward or a hash change: the landing entry below is
    // no longer known to be directly behind the next player.
    state.playerPushedFromLanding = false;
    input.releaseAll();
    input.detach();
    poller.destroy();
    canvasResizeObserver.disconnect();
    canvasSizeObserver.disconnect();
    dprQuery?.removeEventListener('change', onDprChange);
    window.removeEventListener('resize', onWindowResize);
    osd?.destroy();
    osd = null;
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', pauseAndFlushForHide);
    window.removeEventListener('pageshow', onPageShow);
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('gamepadconnected', onGamepadConnected);
    window.removeEventListener('gamepaddisconnected', onGamepadDisconnected);
    window.removeEventListener('keydown', onKeyDown);
    degradedLayout.removeEventListener('change', showDegradedNotice);
    unsubscribeFullscreen();
    if (toastTimer) clearTimeout(toastTimer);
    const store = stateStorePromise;
    stateStorePromise = null;
    if (store) void store.then((opened) => opened.close()).catch(() => {});
    audioEngine = null;
    if (engine) {
      destroyEngine(engine);
      engine = null;
    }
    state.engine = null;
    exitFullscreen();
    if (import.meta.env.DEV && debugWindow.__neoweb === debugHook) {
      delete debugWindow.__neoweb;
    }
    document.title = 'neoweb — Neo Geo in the browser';
  };
}
