/**
 * Bound `audioWorklet.addModule` so a browser that never settles the promise
 * (blocked worklet in an embedded or restricted context) fails fast instead of
 * leaving the player on "Loading engine…" forever.
 *
 * The engine SDK carries a second copy (`engine/src/geolith.sdk.ts`) because
 * the two packages build independently. The 6 s value and the message must be
 * changed together in both places; the browser suite covers both paths.
 *
 * The module deliberately has no imports: the Node test foundation loads it
 * directly with the TypeScript type stripper, which cannot resolve the app's
 * extensionless imports.
 */

/** Six seconds is long enough for a slow real load, short enough to feel broken. */
export const WORKLET_ADD_MODULE_TIMEOUT_MS = 6000;

export const WORKLET_TIMEOUT_MESSAGE =
  'Audio could not start: the browser did not load the audio worklet within 6 s.';

/** Distinguishes the timeout from a real `addModule` rejection at the call site. */
export class WorkletModuleTimeoutError extends Error {
  constructor(message: string = WORKLET_TIMEOUT_MESSAGE) {
    super(message);
    this.name = 'WorkletModuleTimeoutError';
  }
}

/**
 * Resolve/reject like the load promise, but reject with a
 * `WorkletModuleTimeoutError` once `timeoutMs` elapses.
 *
 * A load that settles after the timeout is still handled, so its rejection
 * never escapes as an unhandled promise rejection. `timeoutMs` exists for the
 * unit tests; product call sites use the default.
 */
export function raceWorkletModuleLoad(
  load: Promise<unknown>,
  timeoutMs: number = WORKLET_ADD_MODULE_TIMEOUT_MS,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // The timed-out load may reject later; swallow that to keep it from
      // surfacing as an unhandled rejection.
      load.catch(() => {});
      reject(new WorkletModuleTimeoutError());
    }, timeoutMs);
    load.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
