import './styles.css';

import type { SelectedFiles } from './assets';
import { readCoreOptions, type CoreOptions } from './core-options';
import {
  ensureCrossOriginIsolation,
  ISOLATION_NOTICES,
  type IsolationNotice,
} from './isolation';
import type { GeolithEngine, GeolithSystem } from './engine-types';
import { renderLanding } from './views/landing';
import { renderPlayer } from './views/player';

/**
 * Central application state. Views receive this object (views deliberately do
 * not import the router), mutate the persisted selections, and the player view
 * stores the live engine instance here so it can be destroyed on navigation.
 */
export interface AppState {
  files: SelectedFiles;
  system: GeolithSystem;
  /** True once the user picked the system; file-based detection stays off. */
  systemManual: boolean;
  coreOptions: CoreOptions;
  engine: GeolithEngine | null;
  audioContext: AudioContext | null;
  /**
   * True while the current `#/play` entry was pushed by the landing page's
   * Start in this document, so the entry below it is the landing page. Closing
   * the game then goes back to that entry instead of pushing a new one.
   */
  playerPushedFromLanding: boolean;
  /** Set while running without isolation; the library page says why. */
  isolationNotice: IsolationNotice | null;
}

export const appState: AppState = {
  files: { rom: null, bios: null, bios2: null, disc: [] },
  system: 'uni',
  systemManual: false,
  coreOptions: readCoreOptions(),
  engine: null,
  audioContext: null,
  playerPushedFromLanding: false,
  isolationNotice: null,
};

type ViewName = 'landing' | 'player';
type ViewCleanup = () => void;
type ViewRenderer = (root: HTMLElement, state: AppState) => ViewCleanup;

const views: Record<ViewName, ViewRenderer> = {
  landing: renderLanding,
  player: renderPlayer,
};

/** Tiny hash router: `#/` → landing, `#/play` → player. */
function routeFromHash(): ViewName {
  const route = location.hash.replace(/^#\/?/, '').split('?')[0] ?? '';
  return route === 'play' ? 'player' : 'landing';
}

/**
 * The landing page clears the game when it is shown again, so a `#/play`
 * entry reached through Back/Forward, a reload or a bookmark has nothing to
 * boot. Such an entry never shows a "No ROM selected" error: reached from the
 * library it is stepped back over, on a fresh load it is replaced by the
 * library.
 */
function hasGameSelected(state: AppState): boolean {
  return state.files.rom !== null || state.files.disc.length > 0;
}

const LANDING_TITLE = 'neoweb — Neo Geo in the browser';

const rootElement = document.getElementById('app');
if (!rootElement) {
  throw new Error('neoweb: #app root element is missing from index.html');
}
const root: HTMLElement = rootElement;

let cleanupCurrentView: ViewCleanup | null = null;

function renderRoute(): void {
  let next = routeFromHash();
  const onLanding = cleanupCurrentView !== null && root.dataset.view === 'landing';
  if (next === 'player' && !hasGameSelected(appState)) {
    // Forward from the library onto a stale entry: step back to the library
    // entry we came from. Replacing instead would leave two library entries,
    // and one Back press would do nothing visible.
    if (onLanding) {
      history.back();
      return;
    }
    history.replaceState(history.state, '', '#/');
    next = 'landing';
  }
  // Already showing the library (e.g. after the step back): keep it as it is.
  if (next === 'landing' && onLanding) return;

  if (cleanupCurrentView) {
    try {
      cleanupCurrentView();
    } catch (error) {
      console.warn('[neoweb] view cleanup failed', error);
    }
    cleanupCurrentView = null;
  }

  root.replaceChildren();
  root.dataset.view = next;
  // Default title first: a view may set its own (the player names the game).
  document.title = next === 'player' ? 'neoweb — Player' : LANDING_TITLE;
  cleanupCurrentView = views[next](root, appState);
}

/** The service worker became ready after start-up gave up on it. */
function onIsolationLate(): void {
  appState.isolationNotice = 'finished';
  // No reload: a game may be running. Without the library on screen, its next
  // render reads the state.
  const notice = root.querySelector('[data-isolation-notice]');
  if (notice) notice.textContent = ISOLATION_NOTICES.finished;
}

/**
 * Dev-only: preload file-picker fixtures from the URL so real-device and
 * simulator tests can reach the player without scriptable file pickers.
 * Resolves to null in production and in normal dev sessions.
 */
async function bootstrap(): Promise<void> {
  try {
    const isolation = await ensureCrossOriginIsolation(undefined, onIsolationLate);
    if (isolation === 'reload') return;
    if (isolation !== 'ready') appState.isolationNotice ??= isolation;
  } catch (error) {
    appState.isolationNotice = 'failed';
    // Isolation is an optimisation (worker engine); never a reason to stay blank.
    console.warn('[neoweb] cross-origin isolation check failed', error);
  }
  try {
    if (import.meta.env.DEV) {
      const { applyDevFixture } = await import('./dev-fixtures');
      const fixture = await applyDevFixture();
      if (fixture) {
        appState.files = fixture.files;
        appState.system = fixture.system;
        history.replaceState(null, '', '#/play');
      }
    }
  } catch (error) {
    console.error('[neoweb] dev fixture failed', error);
  }
  window.addEventListener('hashchange', renderRoute);
  renderRoute();
}

void bootstrap();
