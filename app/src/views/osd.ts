/**
 * On-screen touch controls (OSD).
 *
 * Layout: one circular 8-way
 * d-pad under the left thumb, a Neo Geo CD diamond (D top, B right, A bottom,
 * C left) under the right thumb, Select in the bottom-left corner, Start in
 * the bottom-right corner and a small utility cluster (fullscreen, menu).
 * Closing the game lives in the options menu, not beside the controls, so it
 * cannot be hit by accident. The controls live in reserved rails (landscape)
 * or the bottom band (portrait); in landscape the picture uses the full height,
 * so the rails may overlap its outer edges.
 *
 * Select does double duty on coin-operated hardware. Coin is a real system
 * input (REG_STATUS_A), separate from the joystick's Select bit
 * (REG_STATUS_B): MVS games and homebrew that poll the coin slot never see
 * Select, and UniBIOS only turns Select into a credit while its game-select
 * soft DIP allows it. So on `mvs`/`uni` the pill sends Select *and* coin 1,
 * like the arcade "Select/Coin" button; on AES and the CD systems it sends
 * Select only. The pair is deliberate: UniBIOS still counts one credit, and
 * the pad bit keeps Select usable for Start+Select and after the BIOS is
 * switched to AES mode at boot (A+B+C) or in its menus.
 *
 * Input is committed synchronously in the pointer event through EngineInput
 * (setPadMask), so there is no rAF/state round-trip between touch and the
 * engine mask. Menu/display actions are app-level and go through callbacks.
 */

import type { Action, EngineInput } from '../player/input';

const SECTOR = Math.PI / 4;
const DEADZONE_RATIO = 0.18;
const MIN_DEADZONE_PX = 20;
const HYSTERESIS = (10 * Math.PI) / 180;

/** Sector 0 points right; sectors run clockwise in screen coordinates. */
const DIR_ACTIONS: readonly Action[][] = [
  ['right'],
  ['right', 'down'],
  ['down'],
  ['down', 'left'],
  ['left'],
  ['left', 'up'],
  ['up'],
  ['up', 'right'],
];

const PAD_DIRS: readonly Action[] = ['up', 'down', 'left', 'right'];

const ICON_FULLSCREEN = `
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none"
       stroke="currentColor" stroke-width="2" stroke-linecap="round"
       stroke-linejoin="round" aria-hidden="true">
    <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
  </svg>`;

const ICON_FULLSCREEN_EXIT = `
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none"
       stroke="currentColor" stroke-width="2" stroke-linecap="round"
       stroke-linejoin="round" aria-hidden="true">
    <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
  </svg>`;

const ICON_MENU = `
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none"
       stroke="currentColor" stroke-width="2" stroke-linecap="round"
       aria-hidden="true">
    <path d="M4 7h16M4 12h16M4 17h16" />
  </svg>`;

const OSD_MARKUP = `
  <div class="nw-pad" data-control="dpad" role="group" aria-label="Directional pad, 8-way">
    <button type="button" class="nw-pad__dir nw-pad__dir--up" data-dir="up" aria-label="Up"><span aria-hidden="true">▲</span></button>
    <button type="button" class="nw-pad__dir nw-pad__dir--right" data-dir="right" aria-label="Right"><span aria-hidden="true">▶</span></button>
    <button type="button" class="nw-pad__dir nw-pad__dir--down" data-dir="down" aria-label="Down"><span aria-hidden="true">▼</span></button>
    <button type="button" class="nw-pad__dir nw-pad__dir--left" data-dir="left" aria-label="Left"><span aria-hidden="true">◀</span></button>
    <span class="nw-pad__hub" aria-hidden="true"></span>
  </div>
  <div class="nw-face" role="group" aria-label="Face buttons">
    <button type="button" class="nw-face__btn nw-face__btn--a" data-action="a" aria-label="A button">A</button>
    <button type="button" class="nw-face__btn nw-face__btn--b" data-action="b" aria-label="B button">B</button>
    <button type="button" class="nw-face__btn nw-face__btn--c" data-action="c" aria-label="C button">C</button>
    <button type="button" class="nw-face__btn nw-face__btn--d" data-action="d" aria-label="D button">D</button>
  </div>
  <button type="button" class="nw-corner nw-corner--select" data-osd-action="select" aria-label="Select">SELECT</button>
  <button type="button" class="nw-corner nw-corner--start" data-osd-action="start" aria-label="Start">START</button>
  <div class="nw-tools" role="group" aria-label="Display and session controls">
    <button type="button" class="nw-tool" data-osd-action="fullscreen" aria-label="Enter fullscreen" aria-pressed="false">${ICON_FULLSCREEN}</button>
    <button type="button" class="nw-tool" data-osd-action="menu" aria-label="Open menu" aria-haspopup="dialog" aria-expanded="false">${ICON_MENU}</button>
  </div>
`;

export interface OsdActions {
  menu(): void;
  fullscreen(): void;
}

export interface OsdOptions {
  /**
   * Coin-operated hardware (MVS, UniBIOS): Select inserts a credit. AES and
   * CD systems have no coin slot, so Select stays the joystick's Select bit.
   */
  selectInsertsCoin: boolean;
}

export interface OsdHandle {
  /** Sync the fullscreen icon/label after a fullscreenchange. */
  setFullscreen(fullscreen: boolean): void;
  /** Reflect the menu dialog state on the menu button. */
  setMenuOpen(open: boolean): void;
  destroy(): void;
}

export function mountOsd(
  container: HTMLElement,
  input: EngineInput,
  actions: OsdActions,
  options: OsdOptions,
): OsdHandle {
  container.innerHTML = OSD_MARKUP;

  const pad = container.querySelector<HTMLElement>('.nw-pad')!;
  const faceCluster = container.querySelector<HTMLElement>('.nw-face')!;
  const faceButtons = Array.from(
    container.querySelectorAll<HTMLButtonElement>('.nw-face__btn'),
  );
  const padButtons = Array.from(
    container.querySelectorAll<HTMLButtonElement>('.nw-pad__dir'),
  );
  const fullscreenButton = container.querySelector<HTMLButtonElement>(
    '[data-osd-action="fullscreen"]',
  )!;
  const menuButton = container.querySelector<HTMLButtonElement>(
    '[data-osd-action="menu"]',
  )!;
  const selectButton = container.querySelector<HTMLButtonElement>(
    '[data-osd-action="select"]',
  )!;
  const startButton = container.querySelector<HTMLButtonElement>(
    '[data-osd-action="start"]',
  )!;
  if (options.selectInsertsCoin) {
    selectButton.setAttribute('aria-label', 'Select and insert coin');
    selectButton.title = 'Select and insert coin';
  }
  if (
    !pad ||
    !faceCluster ||
    faceButtons.length !== 4 ||
    padButtons.length !== 4 ||
    !fullscreenButton ||
    !menuButton ||
    !selectButton ||
    !startButton
  ) {
    throw new Error('neoweb: OSD markup did not mount correctly');
  }

  /** pointerId -> the actions that pointer currently holds. */
  const pointerActions = new Map<number, Set<Action>>();
  /** control element -> the pointerId that owns it (one pointer per control). */
  const controlOwner = new Map<Element, number>();

  let padSector: number | null = null;
  let destroyed = false;

  function setPadVisual(actionsNow: readonly Action[] | null): void {
    for (const button of padButtons) {
      const dir = button.dataset.dir as Action;
      button.classList.toggle('is-active', actionsNow?.includes(dir) ?? false);
    }
    pad.classList.toggle('is-active', (actionsNow?.length ?? 0) > 0);
  }

  function syncFaceActive(): void {
    faceCluster.classList.toggle(
      'is-active',
      faceButtons.some((button) => button.classList.contains('is-pressed')),
    );
  }

  function pressFor(pointerId: number, next: readonly Action[]): void {
    const prev = pointerActions.get(pointerId) ?? new Set<Action>();
    const nextSet = new Set(next);
    for (const action of nextSet) {
      if (!prev.has(action)) input.press(action);
    }
    for (const action of prev) {
      if (!nextSet.has(action)) input.release(action);
    }
    pointerActions.set(pointerId, nextSet);
  }

  function releasePointer(pointerId: number): void {
    const held = pointerActions.get(pointerId);
    if (held) {
      for (const action of held) input.release(action);
      pointerActions.delete(pointerId);
    }
    for (const [control, owner] of controlOwner) {
      if (owner !== pointerId) continue;
      controlOwner.delete(control);
      control.classList.remove('is-pressed');
      if (control === pad) {
        padSector = null;
        setPadVisual(null);
      }
    }
    syncFaceActive();
  }

  function releaseAllPointers(): void {
    for (const pointerId of [...pointerActions.keys()]) {
      releasePointer(pointerId);
    }
  }

  /** Resolve the 8-way sector for a pointer position relative to the pad. */
  function directionsFor(event: PointerEvent): Action[] | null {
    const rect = pad.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const dx = event.clientX - (rect.left + rect.width / 2);
    const dy = event.clientY - (rect.top + rect.height / 2);
    const distance = Math.hypot(dx, dy);
    // Dead zone: a resting thumb in the hub must not walk.
    if (distance < Math.max(MIN_DEADZONE_PX, DEADZONE_RATIO * rect.width)) {
      padSector = null;
      return null;
    }
    const angle = Math.atan2(dy, dx);
    let index = Math.round(angle / SECTOR) & 7;
    // 10° hysteresis: keep the previous sector near a boundary so a thumb
    // resting between two directions does not flicker.
    if (padSector !== null) {
      const delta = Math.abs(angle - padSector * SECTOR);
      const wrapped = Math.min(delta, 2 * Math.PI - delta);
      if (wrapped < SECTOR / 2 + HYSTERESIS) index = padSector;
    }
    padSector = index;
    return DIR_ACTIONS[index] ?? null;
  }

  const isPrimaryPointer = (event: PointerEvent): boolean =>
    event.pointerType !== 'mouse' || event.button === 0;

  function onPadDown(event: PointerEvent): void {
    if (destroyed || !isPrimaryPointer(event)) return;
    if (controlOwner.has(pad)) return;
    event.preventDefault();
    controlOwner.set(pad, event.pointerId);
    pad.setPointerCapture(event.pointerId);
    const dirs = directionsFor(event);
    pressFor(event.pointerId, dirs ?? []);
    setPadVisual(dirs);
  }

  function onPadMove(event: PointerEvent): void {
    if (controlOwner.get(pad) !== event.pointerId) return;
    event.preventDefault();
    const dirs = directionsFor(event);
    pressFor(event.pointerId, dirs ?? []);
    setPadVisual(dirs);
  }

  function onPadEnd(event: PointerEvent): void {
    if (controlOwner.get(pad) !== event.pointerId) return;
    releasePointer(event.pointerId);
  }

  pad.addEventListener('pointerdown', onPadDown);
  pad.addEventListener('pointermove', onPadMove);
  pad.addEventListener('pointerup', onPadEnd);
  pad.addEventListener('pointercancel', onPadEnd);
  pad.addEventListener('lostpointercapture', onPadEnd);

  // ------------------------------------------------------------ face buttons
  for (const button of faceButtons) {
    const action = button.dataset.action as Action | undefined;
    if (!action) continue;

    button.addEventListener('pointerdown', (event) => {
      if (destroyed || !isPrimaryPointer(event)) return;
      if (controlOwner.has(button)) return;
      event.preventDefault();
      controlOwner.set(button, event.pointerId);
      button.setPointerCapture(event.pointerId);
      pressFor(event.pointerId, [action]);
      button.classList.add('is-pressed');
      syncFaceActive();
    });

    const end = (event: PointerEvent): void => {
      if (controlOwner.get(button) !== event.pointerId) return;
      releasePointer(event.pointerId);
    };
    button.addEventListener('pointerup', end);
    button.addEventListener('pointercancel', end);
    button.addEventListener('lostpointercapture', end);
  }

  // ----------------------------------------------------- Select / Start pills
  function bindHold(
    button: HTMLButtonElement,
    onDown: () => void,
    onUp: () => void,
  ): void {
    let held = false;
    const press = (event: Event): void => {
      if (destroyed) return;
      if (event instanceof PointerEvent) {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        button.setPointerCapture(event.pointerId);
      }
      event.preventDefault();
      if (held) return;
      held = true;
      button.classList.add('is-pressed');
      onDown();
    };
    const release = (): void => {
      if (!held) return;
      held = false;
      button.classList.remove('is-pressed');
      onUp();
    };
    button.addEventListener('pointerdown', press);
    button.addEventListener('pointerup', release);
    button.addEventListener('pointercancel', release);
    button.addEventListener('lostpointercapture', release);
    button.addEventListener('keydown', (event) => {
      if (event.code !== 'Space' && event.code !== 'Enter') return;
      event.preventDefault();
      event.stopPropagation();
      press(event);
    });
    button.addEventListener('keyup', (event) => {
      if (event.code !== 'Space' && event.code !== 'Enter') return;
      event.preventDefault();
      event.stopPropagation();
      release();
    });
    button.addEventListener('blur', release);
  }

  bindHold(
    selectButton,
    () => {
      // The pad Select bit is what the BIOS/game sees as SELECT (UniBIOS opens
      // its in-game menu on Start+Select and maps Select to a credit in console
      // mode). The coin bit is what arcade games and homebrew poll for a
      // credit. Coin hardware gets both: verified on UniBIOS 4.0, where the
      // pair still adds exactly one credit, and the pad bit keeps Select
      // working after the BIOS switches itself to AES mode.
      input.press('select');
      if (options.selectInsertsCoin) input.pressSystem('coin1');
    },
    () => {
      input.release('select');
      if (options.selectInsertsCoin) input.releaseSystem('coin1');
    },
  );
  bindHold(
    startButton,
    () => input.press('start'),
    () => input.release('start'),
  );

  // ------------------------------------------------------- utility buttons
  menuButton.addEventListener('click', () => actions.menu());
  fullscreenButton.addEventListener('click', () => actions.fullscreen());

  // -------------------------------------------- keyboard / screen-reader path
  // OSD buttons are real buttons. Space/Enter presses the control; the event
  // is stopped so the engine's Enter=Start alias cannot fire as well.
  function bindKeyboard(button: HTMLButtonElement, action: Action): void {
    let held = false;
    const release = (): void => {
      if (!held) return;
      held = false;
      input.release(action);
      button.classList.remove('is-pressed', 'is-active');
      if (PAD_DIRS.includes(action)) pad.classList.remove('is-active');
      syncFaceActive();
    };
    button.addEventListener('keydown', (event) => {
      if (event.code !== 'Space' && event.code !== 'Enter') return;
      event.preventDefault();
      event.stopPropagation();
      if (held) return;
      held = true;
      input.press(action);
      if (PAD_DIRS.includes(action)) {
        button.classList.add('is-active');
        pad.classList.add('is-active');
      } else {
        button.classList.add('is-pressed');
      }
      syncFaceActive();
    });
    button.addEventListener('keyup', (event) => {
      if (event.code !== 'Space' && event.code !== 'Enter') return;
      event.preventDefault();
      event.stopPropagation();
      release();
    });
    button.addEventListener('blur', release);
  }

  for (const button of padButtons) {
    const dir = button.dataset.dir as Action | undefined;
    if (dir) bindKeyboard(button, dir);
  }
  for (const button of faceButtons) {
    const action = button.dataset.action as Action | undefined;
    if (action) bindKeyboard(button, action);
  }

  // Space/Enter on any focused OSD button must not reach the engine's
  // Enter=Start alias; the button's own click still fires.
  container.addEventListener('keydown', (event) => {
    if (event.code === 'Enter' || event.code === 'Space') {
      event.stopPropagation();
    }
  });

  const onBlur = (): void => releaseAllPointers();
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') releaseAllPointers();
  };
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVisibility);

  return {
    setFullscreen(fullscreen: boolean): void {
      fullscreenButton.innerHTML = fullscreen
        ? ICON_FULLSCREEN_EXIT
        : ICON_FULLSCREEN;
      fullscreenButton.setAttribute(
        'aria-label',
        fullscreen ? 'Exit fullscreen' : 'Enter fullscreen',
      );
      fullscreenButton.setAttribute('aria-pressed', String(fullscreen));
    },
    setMenuOpen(open: boolean): void {
      menuButton.setAttribute('aria-expanded', String(open));
      menuButton.setAttribute(
        'aria-label',
        open ? 'Close menu' : 'Open menu',
      );
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
      releaseAllPointers();
      controlOwner.clear();
      container.replaceChildren();
    },
  };
}
