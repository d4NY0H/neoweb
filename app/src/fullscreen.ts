/**
 * Fullscreen helpers with a graceful fallback for browsers that do not support
 * the element Fullscreen API (notably iOS Safari, where only `<video>` can go
 * fullscreen). The fallback pins the element with the `.pseudo-fullscreen`
 * CSS class; the class is styled in `styles.css`.
 */

const PSEUDO_FULLSCREEN_CLASS = 'pseudo-fullscreen';

type FullscreenCapableElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

type FullscreenCapableDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

type FullscreenListener = (fullscreen: boolean) => void;

const listeners = new Set<FullscreenListener>();
let pseudoFullscreenTarget: HTMLElement | null = null;
let documentListenersBound = false;

/** The element in native (standard or webkit) fullscreen, without the fallback. */
export function nativeFullscreenElement(): Element | null {
  const doc = document as FullscreenCapableDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

export function isFullscreen(): boolean {
  return nativeFullscreenElement() !== null || pseudoFullscreenTarget !== null;
}

function notify(): void {
  const fullscreen = isFullscreen();
  for (const listener of listeners) {
    try {
      listener(fullscreen);
    } catch (error) {
      console.warn('[neoweb] fullscreen listener threw', error);
    }
  }
}

function bindDocumentListeners(): void {
  if (documentListenersBound) return;
  documentListenersBound = true;
  document.addEventListener('fullscreenchange', notify);
  document.addEventListener('webkitfullscreenchange', notify);
}

function applyPseudoFullscreen(element: HTMLElement): void {
  if (pseudoFullscreenTarget === element) return;
  clearPseudoFullscreen();
  pseudoFullscreenTarget = element;
  element.classList.add(PSEUDO_FULLSCREEN_CLASS);
  notify();
}

function clearPseudoFullscreen(): void {
  if (!pseudoFullscreenTarget) return;
  pseudoFullscreenTarget.classList.remove(PSEUDO_FULLSCREEN_CLASS);
  pseudoFullscreenTarget = null;
}

/**
 * Request fullscreen for `element`. Must be called synchronously from a user
 * gesture (e.g. a click handler) for the browser to honour it.
 *
 * If native fullscreen is unavailable, its request is rejected, or it throws,
 * `.pseudo-fullscreen` is applied instead. Rejections are logged, never fatal.
 * `onRefused` runs only when the API exists but refused the request, typically
 * for lack of a user gesture; not when the browser has no API at all.
 */
export function enterFullscreen(element: HTMLElement, onRefused?: () => void): void {
  bindDocumentListeners();

  const target = element as FullscreenCapableElement;
  const request =
    target.requestFullscreen?.bind(target) ??
    target.webkitRequestFullscreen?.bind(target);

  if (!request) {
    console.warn(
      '[neoweb] Fullscreen API unavailable; using the pseudo-fullscreen fallback.',
    );
    applyPseudoFullscreen(element);
    return;
  }

  clearPseudoFullscreen();
  try {
    const result = request() as Promise<void> | void;
    if (result && typeof result.then === 'function') {
      result.catch((error: unknown) => {
        console.warn(
          '[neoweb] Fullscreen request rejected; using the pseudo-fullscreen fallback.',
          error,
        );
        applyPseudoFullscreen(element);
        onRefused?.();
      });
    }
  } catch (error) {
    console.warn(
      '[neoweb] Fullscreen request threw; using the pseudo-fullscreen fallback.',
      error,
    );
    applyPseudoFullscreen(element);
    onRefused?.();
  }
}

/**
 * Leave fullscreen — whichever mode is active. Missing APIs and rejected
 * promises are tolerated and logged.
 */
export function exitFullscreen(): void {
  bindDocumentListeners();
  clearPseudoFullscreen();

  const doc = document as FullscreenCapableDocument;
  if (!nativeFullscreenElement()) {
    notify();
    return;
  }

  const exit =
    doc.exitFullscreen?.bind(doc) ??
    doc.webkitExitFullscreen?.bind(doc);
  if (!exit) {
    notify();
    return;
  }
  try {
    const result = exit() as Promise<void> | void;
    if (result && typeof result.then === 'function') {
      result.catch((error: unknown) => {
        console.warn('[neoweb] Fullscreen exit rejected.', error);
        notify();
      });
    }
  } catch (error) {
    console.warn('[neoweb] Fullscreen exit threw.', error);
    notify();
  }
}

/** Toggle fullscreen for `element` (native or pseudo). */
export function toggleFullscreen(element: HTMLElement, onRefused?: () => void): void {
  if (isFullscreen()) {
    exitFullscreen();
  } else {
    enterFullscreen(element, onRefused);
  }
}

/**
 * Subscribe to fullscreen changes (including the pseudo-fullscreen fallback).
 * Returns an unsubscribe function.
 */
export function onFullscreenChange(listener: FullscreenListener): () => void {
  bindDocumentListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
