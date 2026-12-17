/**
 * Keeps the screen on while a game is running (Screen Wake Lock API). A game
 * played with a controller only never touches the screen, so a phone would
 * otherwise dim and lock in the middle of it.
 *
 * Best effort: a browser without the API, or one that refuses the request,
 * changes nothing and reports nothing.
 *
 * Import-free (the browser API is injected), so `npm test` can load it.
 */

export interface WakeSentinel {
  release(): Promise<void>;
  addEventListener(type: 'release', listener: () => void): void;
}

export interface WakeLockHost {
  /** `navigator.wakeLock.request('screen')`; may throw or reject. */
  request(): Promise<WakeSentinel>;
  /** A hidden page cannot hold a lock. */
  visible(): boolean;
}

export class ScreenWakeLock {
  private wanted = false;
  private disposed = false;
  private pending = false;
  private sentinel: WakeSentinel | null = null;
  private readonly host: WakeLockHost;

  // No parameter property: Node's type stripping (npm test) rejects them.
  constructor(host: WakeLockHost) {
    this.host = host;
  }

  /**
   * Say whether the game is running, and call again when the page visibility
   * changes: the browser drops the lock of a hidden page.
   */
  update(running: boolean): void {
    if (this.disposed) return;
    this.wanted = running;
    if (!this.allowed()) {
      this.drop();
      return;
    }
    if (this.sentinel || this.pending) return;
    this.pending = true;
    void this.acquire();
  }

  /** Release for good; a request still in flight is released when it lands. */
  dispose(): void {
    this.disposed = true;
    this.drop();
  }

  private allowed(): boolean {
    return !this.disposed && this.wanted && this.host.visible();
  }

  private async acquire(): Promise<void> {
    let sentinel: WakeSentinel;
    try {
      sentinel = await this.host.request();
    } catch {
      // Unsupported or refused (battery saver, permissions policy). No retry
      // loop: the next pause/resume or visibility change asks again.
      this.pending = false;
      return;
    }
    this.pending = false;
    // Paused, closed or hidden while the request was in flight.
    if (!this.allowed()) {
      release(sentinel);
      return;
    }
    this.sentinel = sentinel;
    sentinel.addEventListener('release', () => {
      if (this.sentinel === sentinel) this.sentinel = null;
    });
  }

  private drop(): void {
    const sentinel = this.sentinel;
    this.sentinel = null;
    if (sentinel) release(sentinel);
  }
}

function release(sentinel: WakeSentinel): void {
  void sentinel.release().catch(() => {});
}
