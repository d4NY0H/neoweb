/**
 * Make the page cross-origin isolated on hosts without header support by
 * installing `coi-sw.js` and reloading once. Dev and preview servers send the
 * headers themselves, so nothing happens there.
 */

const RELOAD_KEY = 'neoweb:isolation-reload';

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

/** Resolves true when a reload is under way and the app should not start. */
export async function ensureCrossOriginIsolation(): Promise<boolean> {
  const store = sessionStore();
  if (window.crossOriginIsolated) {
    try {
      store?.removeItem(RELOAD_KEY);
    } catch {
      // nothing to clean up when storage is blocked
    }
    return false;
  }
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return false;
  // One attempt per tab: if isolation still fails, run without it. Without
  // session storage the attempt cannot be remembered across the reload, so do
  // not risk a reload loop and run without isolation (the browser blocks the
  // service worker in that case anyway).
  if (!store) return false;
  try {
    if (store.getItem(RELOAD_KEY)) return false;
  } catch {
    return false;
  }
  try {
    await navigator.serviceWorker.register('./coi-sw.js');
    await navigator.serviceWorker.ready;
  } catch (error) {
    console.warn('[neoweb] could not install the isolation service worker', error);
    return false;
  }
  try {
    store.setItem(RELOAD_KEY, '1');
  } catch {
    // Cannot remember the attempt: skip the reload rather than loop.
    return false;
  }
  window.location.reload();
  return true;
}
