/**
 * Make the page cross-origin isolated on hosts without header support by
 * installing `coi-sw.js` and reloading once. Dev and preview servers send the
 * headers themselves, so nothing happens there.
 */

const RELOAD_KEY = 'neoweb:isolation-reload';

/**
 * How long to wait for the service worker to become active. `register()` can
 * succeed while the worker never activates, and nothing is rendered until this
 * settles.
 */
const WORKER_TIMEOUT_MS = 8000;

/**
 * `reload`: a reload is under way, do not start the app. `ready`: isolated,
 * start normally. The others start without isolation and tell the player:
 * `failed` may work on another try, `unavailable` cannot work in this browser
 * setup, so a reload does not help.
 */
export type IsolationResult = 'reload' | 'ready' | 'failed' | 'unavailable';

/** What the library page says; `finished` follows a late `failed`. */
export type IsolationNotice = 'failed' | 'unavailable' | 'finished';

export const ISOLATION_NOTICES: Record<IsolationNotice, string> = {
  failed:
    'neoweb could not finish its browser setup and runs in limited mode: CD games ' +
    'will not start. Reload the page; if this stays, close the tab and open neoweb again.',
  unavailable:
    'neoweb runs in limited mode: CD games will not start in this browser setup. ' +
    'They need HTTPS, service workers and browser storage (cookies) allowed.',
  finished: 'neoweb has finished its browser setup. Reload the page to enable CD games.',
};

/** `onLateReady` runs when the worker becomes ready after the timeout. */
async function activateWorker(timeoutMs: number, onLateReady?: () => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no active service worker after ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  const activation = (async () => {
    await navigator.serviceWorker.register('./coi-sw.js');
    await navigator.serviceWorker.ready;
  })();
  try {
    await Promise.race([activation, timeout]);
  } catch (error) {
    // Only fires after a timeout: a rejected activation stays rejected.
    void activation.then(onLateReady, () => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `sessionStorage`, or null when the browser blocks it. With all cookies
 * blocked, even reading the `sessionStorage` property throws a SecurityError;
 * that must not keep the app from starting.
 */
function sessionStore(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export async function ensureCrossOriginIsolation(
  timeoutMs = WORKER_TIMEOUT_MS,
  onLateReady?: () => void,
): Promise<IsolationResult> {
  const store = sessionStore();
  if (window.crossOriginIsolated) {
    try {
      store?.removeItem(RELOAD_KEY);
    } catch {
      // nothing to clean up when storage is blocked
    }
    return 'ready';
  }
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return 'unavailable';
  // One attempt per tab: if isolation still fails, run without it. Without
  // session storage the attempt cannot be remembered across the reload, so do
  // not risk a reload loop and run without isolation (the browser blocks the
  // service worker in that case anyway).
  if (!store) return 'unavailable';
  try {
    if (store.getItem(RELOAD_KEY)) return 'failed';
  } catch {
    return 'unavailable';
  }
  try {
    await activateWorker(timeoutMs, onLateReady);
  } catch (error) {
    // No reload and no remembered attempt: the next load tries again.
    console.warn('[neoweb] could not install the isolation service worker', error);
    return 'failed';
  }
  try {
    store.setItem(RELOAD_KEY, '1');
  } catch {
    // Cannot remember the attempt: skip the reload rather than loop.
    return 'unavailable';
  }
  window.location.reload();
  return 'reload';
}
