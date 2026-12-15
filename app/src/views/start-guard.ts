/**
 * Landing start-guard watchdog.
 *
 * The landing page blocks Start while a picked file is being read or checked
 * (`pending`/`validating` in `landing.ts`). A file read that never settles
 * (a removable/network file, a broken File handle, a browser bug) used to leave
 * that guard busy forever, so Start answered "Still checking…" until a reload.
 *
 * A deadline does **not** let Start proceed: it invalidates the attempt (the
 * caller bumps its tokens), releases the busy guard and writes an error onto
 * the row, so Start stays blocked until the user picks the file again and the
 * fresh check succeeds. This is deliberately not a silent skip.
 *
 * Budgets are split because a cheap header probe and a full zip read have very
 * different legitimate durations:
 * - `HEADER`: 8 bytes (`File.slice(0, 8).arrayBuffer()`). A real 763 MB CHD is
 *   only header-probed on the landing page, so this budget does not scale with
 *   the image size; a slow phone still answers an 8-byte read in well under a
 *   second. 6 s means "the handle is broken", not "the file is big".
 * - `VFS`: the cue sheet only (a few KB; tracks stay as Blob handles, never
 *   copied), plus the lazy disc helper. 15 s covers a slow module load.
 * - `ZIP`: every selected BIOS zip (one, or two when an older cdf/cdt main is
 *   paired with neocdz.zip) read in full through the disc helper, including
 *   the module load and member listing. 20 s keeps a slow SD card from being
 *   mistaken for a hang and covers two near-32 MB zips read one after the other.
 * - `VALIDATE`: the post-pick tail may read two BIOS zips and run two engine
 *   checks; 30 s covers both sequentially.
 *
 * This module has no imports: the Node test foundation loads it directly with
 * the TypeScript type stripper, which cannot resolve the app's extensionless
 * imports.
 */

/** 8-byte header probe: a hang here is a broken handle, not a big file. */
export const START_GUARD_HEADER_MS = 6000;

/** Cue sheet + disc helper load; no track data is read on the landing page. */
export const START_GUARD_VFS_MS = 15000;

/** Every selected BIOS zip (up to two with an older cdf/cdt pair), full read via the helper. */
export const START_GUARD_ZIP_MS = 20000;

/** Post-pick validation tail: up to two zip reads plus engine checks. */
export const START_GUARD_VALIDATE_MS = 30000;

/** Shown on the row whose check expired. Start is blocked by it. */
export const START_GUARD_TIMEOUT_TEXT =
  'Checking took too long. Choose the file again.';

/** Injectable timer pair so the unit tests never wait on a real clock. */
export interface StartDeadlineTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const systemTimers: StartDeadlineTimers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Sentinel returned by `awaitDeadline` when the deadline fired first. */
export const START_GUARD_EXPIRED: unique symbol = Symbol(
  'neoweb.start-guard-expired',
);
export type StartGuardExpired = typeof START_GUARD_EXPIRED;

export interface StartDeadline {
  /** True once the deadline fired (the attempt is invalid). */
  readonly expired: boolean;
  /**
   * True when a superseding attempt or disposal cancelled the deadline. A
   * cancelled attempt is treated as expired by `awaitDeadline`, but it never
   * runs `onExpire` (the caller is superseding it, not reporting a timeout).
   */
  readonly cancelled: boolean;
  /**
   * Resolves when the deadline fires or the attempt is cancelled; never
   * rejects. It does not resolve on a normal `settle`.
   */
  readonly whenExpired: Promise<void>;
  /**
   * Stop the timer on the success/error path. Returns false when the deadline
   * had already fired, so a late settle is a no-op.
   */
  settle(): boolean;
  /** Stop the timer without expiring it (dispose or a superseding pick). */
  cancel(): void;
}

/**
 * Arm a deadline. `onExpire` runs exactly once, synchronously from the timer,
 * before `whenExpired` continuations resume. The timer is cleared by `settle`
 * and `cancel`; both are idempotent and a late `settle` never re-fires.
 */
export function startDeadline(
  ms: number,
  onExpire: () => void,
  timers: StartDeadlineTimers = systemTimers,
): StartDeadline {
  let settled = false;
  let expired = false;
  let cancelled = false;
  let resolveExpired = (): void => {};
  const whenExpired = new Promise<void>((resolve) => {
    resolveExpired = resolve;
  });

  const handle = timers.set(() => {
    if (settled) return;
    settled = true;
    expired = true;
    resolveExpired();
    onExpire();
  }, ms);

  return {
    get expired(): boolean {
      return expired;
    },
    get cancelled(): boolean {
      return cancelled;
    },
    whenExpired,
    settle(): boolean {
      if (settled) return false;
      settled = true;
      timers.clear(handle);
      return true;
    },
    cancel(): void {
      if (settled) return;
      settled = true;
      cancelled = true;
      timers.clear(handle);
      // Let an awaiting `awaitDeadline` abandon the step immediately. A hung
      // work promise cannot be interrupted, but its late result is ignored by
      // the call site's token checks; `onExpire` must not run for a supersede.
      resolveExpired();
    },
  };
}

/**
 * Await `work` but stop waiting as soon as the deadline fires or the attempt is
 * cancelled.
 *
 * Resolves with the value when the work finished first, `START_GUARD_EXPIRED`
 * when the deadline or a cancellation won, and rethrows a real work error. The
 * abandoned work is still observed afterwards, so its late rejection cannot
 * surface as an unhandled rejection; a value that arrives in the same turn as
 * the expiry is treated as expired so a half-settled attempt cannot write back.
 */
export async function awaitDeadline<T>(
  deadline: StartDeadline,
  work: Promise<T>,
): Promise<T | StartGuardExpired> {
  // Both handlers are attached immediately: the rejection is observed even
  // when this promise loses the race and is abandoned.
  const settled = work.then(
    (value) => ({ status: 'value' as const, value }),
    (error: unknown) => ({ status: 'error' as const, error }),
  );
  const outcome = await Promise.race([
    settled,
    deadline.whenExpired.then(() => ({ status: 'expired' as const })),
  ]);
  if (deadline.expired || deadline.cancelled || outcome.status === 'expired') {
    return START_GUARD_EXPIRED;
  }
  if (outcome.status === 'error') throw outcome.error;
  return outcome.value;
}
