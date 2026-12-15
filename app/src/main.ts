import './styles.css';

import type { SelectedFiles } from './assets';
import { readCoreOptions, type CoreOptions } from './core-options';
import { ensureCrossOriginIsolation } from './isolation';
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
  coreOptions: CoreOptions;
  engine: GeolithEngine | null;
  audioContext: AudioContext | null;
}

export const appState: AppState = {
  files: { rom: null, bios: null, bios2: null, disc: [] },
  system: 'uni',
  coreOptions: readCoreOptions(),
  engine: null,
  audioContext: null,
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

const rootElement = document.getElementById('app');
if (!rootElement) {
  throw new Error('neoweb: #app root element is missing from index.html');
}
const root: HTMLElement = rootElement;

let cleanupCurrentView: ViewCleanup | null = null;

function renderRoute(): void {
  const next = routeFromHash();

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
  cleanupCurrentView = views[next](root, appState);

  document.title =
    next === 'player' ? 'neoweb — Player' : 'neoweb — Neo Geo in the browser';
}

/**
 * Dev-only: preload file-picker fixtures from the URL so real-device and
 * simulator tests can reach the player without scriptable file pickers.
 * Resolves to null in production and in normal dev sessions.
 */
async function bootstrap(): Promise<void> {
  if (await ensureCrossOriginIsolation()) return;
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
