/**
 * Make the page cross-origin isolated on hosts without header support by
 * installing `coi-sw.js` and reloading once. Dev and preview servers send the
 * headers themselves, so nothing happens there.
 */

const RELOAD_KEY = 'neoweb:isolation-reload';

/** Resolves true when a reload is under way and the app should not start. */
export async function ensureCrossOriginIsolation(): Promise<boolean> {
  if (window.crossOriginIsolated) {
    sessionStorage.removeItem(RELOAD_KEY);
    return false;
  }
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return false;
  // One attempt per tab: if isolation still fails, run without it.
  if (sessionStorage.getItem(RELOAD_KEY)) return false;
  try {
    await navigator.serviceWorker.register('./coi-sw.js');
    await navigator.serviceWorker.ready;
  } catch (error) {
    console.warn('[neoweb] could not install the isolation service worker', error);
    return false;
  }
  sessionStorage.setItem(RELOAD_KEY, '1');
  window.location.reload();
  return true;
}
