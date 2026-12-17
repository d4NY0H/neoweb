/**
 * IndexedDB adapter for quick saves (DOM-only; the rules live in
 * `save-state.ts`).
 *
 * Two stores per database: `states` holds the bytes and `meta` the fields the
 * menu needs, so opening the menu never deserialises a multi-megabyte disc
 * state. States are hundreds of KB for a cartridge (222,757 bytes measured for
 * turfmast) and the core's disc constant is ~7.8 MB, so IndexedDB is the only
 * local option; localStorage is far too small. Every failure is a
 * `StateStoreError` with a code the player maps to a toast, so a browser that
 * blocks storage (private mode, iOS eviction) degrades to a message instead of
 * an unhandled rejection.
 */

import {
  MAX_SAVED_GAMES,
  STATE_DB_NAME,
  STATE_DB_VERSION,
  STATE_META_STORE_NAME,
  STATE_STORE_NAME,
  evictionVictims,
  isSaveStateMeta,
  isSaveStateRecord,
  type SaveStateMeta,
  type SaveStateRecord,
  type StateStoreErrorCode,
} from './save-state';

/** Index on the metadata store, used to order records by `savedAt`. */
const SAVED_AT_INDEX = 'savedAt';

export class StateStoreError extends Error {
  readonly code: StateStoreErrorCode;
  /**
   * The database connection itself is gone (closed under us, or WebKit's
   * "Connection to Indexed Database server lost"). The store that threw is
   * dead for good; a freshly opened one usually works again.
   */
  readonly connectionLost: boolean;

  constructor(code: StateStoreErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'StateStoreError';
    this.code = code;
    this.connectionLost = isConnectionLost(cause);
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * True for errors that mean the connection is unusable rather than one
 * request failing: `InvalidStateError` from `transaction()` on a closed or
 * closing connection, and WebKit's `UnknownError` after its IndexedDB server
 * went away (iOS, often after the app was in the background). Neither fires
 * the connection's `close` event reliably.
 */
export function isConnectionLost(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  const message = String((error as { message?: unknown } | null)?.message ?? '');
  return (
    name === 'InvalidStateError' ||
    name === 'UnknownError' ||
    /connection to indexed database server lost/i.test(message)
  );
}

/** True when `error` came from a store whose connection died. */
export function stateStoreConnectionLost(error: unknown): boolean {
  return error instanceof StateStoreError && error.connectionLost;
}

/** Map any failure from this module (or an unexpected one) to a toast code. */
export function stateStoreErrorCode(error: unknown): StateStoreErrorCode {
  return error instanceof StateStoreError ? error.code : 'read';
}

function storageError(
  code: StateStoreErrorCode,
  detail: string,
  cause?: unknown,
): StateStoreError {
  return new StateStoreError(code, `neoweb: ${detail}`, cause);
}

function failReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** IndexedDB reports a full disk as QuotaExceededError (code 22). */
function requestError(
  error: DOMException | null,
  fallback: 'read' | 'write',
): StateStoreError {
  if (error?.name === 'QuotaExceededError') {
    return storageError('quota', 'not enough storage for the save state', error);
  }
  return storageError(
    fallback,
    `save-state ${fallback} failed: ${error?.message ?? 'unknown error'}`,
    error,
  );
}

function runRequest<T>(request: IDBRequest<T>, code: 'read' | 'write'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(requestError(request.error, code));
  });
}

/** Run `work` and drop the store when its failure says the connection died. */
async function guardConnection<T>(store: StateStore, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (stateStoreConnectionLost(error)) store.markLost();
    throw error;
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(STATE_DB_NAME, STATE_DB_VERSION);
    } catch (error) {
      reject(storageError('unavailable', `IndexedDB is blocked (${failReason(error)})`, error));
      return;
    }
    // Create whatever is missing: a fresh database gets both stores, and a
    // legacy v1 database (states only) gains the metadata store in place.
    request.onupgradeneeded = () => {
      const db = request.result;
      const upgrade = request.transaction;
      if (!db.objectStoreNames.contains(STATE_STORE_NAME)) {
        db.createObjectStore(STATE_STORE_NAME, { keyPath: 'fingerprint' });
      }
      const meta = db.objectStoreNames.contains(STATE_META_STORE_NAME)
        ? upgrade?.objectStore(STATE_META_STORE_NAME)
        : db.createObjectStore(STATE_META_STORE_NAME, {
            keyPath: 'fingerprint',
          });
      if (meta && !meta.indexNames.contains(SAVED_AT_INDEX)) {
        meta.createIndex(SAVED_AT_INDEX, 'savedAt');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(storageError('unavailable', `could not open ${STATE_DB_NAME}`, request.error));
    // Another tab holding an older connection would otherwise hang the open.
    request.onblocked = () =>
      reject(storageError('unavailable', `${STATE_DB_NAME} is blocked by another tab`));
  });
}

/**
 * Ask once per page for persistent storage, fire-and-forget. Browsers may evict
 * site data under pressure (notably iOS); persistence is a hint, not a
 * guarantee. Firefox answers `persist()` with a permission prompt that can stay
 * open indefinitely, so nothing (open, save, load) may wait on it.
 */
let persistenceRequested = false;

function requestPersistence(): void {
  if (persistenceRequested) return;
  persistenceRequested = true;
  try {
    const pending = navigator.storage?.persist?.();
    void pending?.catch(() => {
      // ignore: the store still works for this session
    });
  } catch {
    // ignore: the store still works for this session
  }
}

export class StateStore {
  private lost = false;

  private constructor(
    private readonly db: IDBDatabase,
    private readonly invalidate: () => void,
  ) {}

  /**
   * The connection died without a `close` event: tell the owner once, so it
   * drops this store and the next action opens a new connection.
   */
  markLost(): void {
    if (this.lost) return;
    this.lost = true;
    try {
      this.db.close();
    } catch {
      // already closed
    }
    this.invalidate();
  }

  /**
   * Open (or create) the database. `onInvalidate` runs when another tab
   * upgrades or the connection closes, so the caller can drop its cached
   * store instead of using a dead one. Persistence is requested best-effort
   * and never awaited.
   */
  static async open(onInvalidate?: () => void): Promise<StateStore> {
    const db = await openDatabase();
    const invalidate = (): void => {
      try {
        onInvalidate?.();
      } catch {
        // a broken callback must not take the store down
      }
    };
    db.onversionchange = () => {
      db.close();
      invalidate();
    };
    db.onclose = invalidate;
    requestPersistence();
    return new StateStore(db, invalidate);
  }

  /** One transaction; a closed/blocked database becomes a typed error. */
  private transaction(stores: string[], mode: IDBTransactionMode): IDBTransaction {
    try {
      return this.db.transaction(stores, mode);
    } catch (error) {
      throw storageError(
        mode === 'readwrite' ? 'write' : 'read',
        `save-state database is not usable: ${failReason(error)}`,
        error,
      );
    }
  }

  /** Metadata only: no state bytes, so this is cheap on every menu open. */
  getMeta(fingerprint: string): Promise<SaveStateMeta | null> {
    return guardConnection(this, async () => {
      const store = this.transaction([STATE_META_STORE_NAME], 'readonly').objectStore(
        STATE_META_STORE_NAME,
      );
      const value: unknown = await runRequest(store.get(fingerprint), 'read');
      if (!isSaveStateMeta(value)) {
        // A record written by a future shape must not break the menu: treat it
        // as absent and let the next save overwrite it.
        return null;
      }
      return value;
    });
  }

  /** The bytes, fetched only when the user actually loads. */
  getRecord(fingerprint: string): Promise<SaveStateRecord | null> {
    return guardConnection(this, async () => {
      const store = this.transaction([STATE_STORE_NAME], 'readonly').objectStore(
        STATE_STORE_NAME,
      );
      const value: unknown = await runRequest(store.get(fingerprint), 'read');
      return isSaveStateRecord(value) ? value : null;
    });
  }

  /**
   * Write metadata and bytes, evicting the oldest games beyond the cap, all in
   * one transaction. Resolves on commit, so "State saved" cannot appear for a
   * record the database did not keep; a failed eviction aborts the save too.
   * `replaces` names older keys of the same game (`SaveStateKeys.legacyKey`):
   * they are deleted in the same transaction, before eviction counts the
   * records, so a superseded save never holds one of the places.
   */
  put(record: SaveStateRecord, replaces: readonly string[] = []): Promise<void> {
    return guardConnection(this, () => this.putRecord(record, replaces));
  }

  private putRecord(
    record: SaveStateRecord,
    replaces: readonly string[],
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let transaction: IDBTransaction;
      try {
        transaction = this.transaction(
          [STATE_STORE_NAME, STATE_META_STORE_NAME],
          'readwrite',
        );
      } catch (error) {
        reject(error);
        return;
      }
      const fail = (error: unknown): StateStoreError =>
        error instanceof StateStoreError
          ? error
          : storageError('write', `could not store the save state: ${failReason(error)}`, error);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(requestError(transaction.error, 'write'));
      transaction.onabort = () => reject(requestError(transaction.error, 'write'));

      const records = transaction.objectStore(STATE_STORE_NAME);
      const metas = transaction.objectStore(STATE_META_STORE_NAME);
      const meta: SaveStateMeta = {
        fingerprint: record.fingerprint,
        label: record.label,
        system: record.system,
        coreVersion: record.coreVersion,
        appVersion: record.appVersion,
        savedAt: record.savedAt,
        ...(record.region === undefined ? {} : { region: record.region }),
        ...(record.uniBios === undefined ? {} : { uniBios: record.uniBios }),
      };
      let cursor: IDBRequest<IDBCursor | null>;
      try {
        for (const key of replaces) {
          if (key === record.fingerprint) continue;
          records.delete(key);
          metas.delete(key);
        }
        records.put(record);
        metas.put(meta);
        // Requests run in order, so the cursor no longer sees the replaced keys.
        cursor = metas.index(SAVED_AT_INDEX).openKeyCursor();
      } catch (error) {
        try {
          transaction.abort();
        } catch {
          // already aborting
        }
        reject(fail(error));
        return;
      }

      // The cursor is ordered by savedAt ascending and includes the record just
      // written. Delete the oldest others inside the same transaction: either
      // the new save and the evictions commit, or nothing does.
      const keys: string[] = [];
      cursor.onsuccess = () => {
        const result = cursor.result;
        if (result) {
          keys.push(String(result.primaryKey));
          result.continue();
          return;
        }
        const victims = evictionVictims(
          keys.map((fingerprint, index) => ({ fingerprint, savedAt: index })),
          record.fingerprint,
          MAX_SAVED_GAMES,
        );
        for (const victim of victims) {
          records.delete(victim);
          metas.delete(victim);
        }
      };
      cursor.onerror = () => {
        try {
          transaction.abort();
        } catch {
          // already aborting
        }
      };
    });
  }

  remove(fingerprint: string): Promise<void> {
    return guardConnection(this, async () => {
      const transaction = this.transaction(
        [STATE_STORE_NAME, STATE_META_STORE_NAME],
        'readwrite',
      );
      transaction.objectStore(STATE_STORE_NAME).delete(fingerprint);
      transaction.objectStore(STATE_META_STORE_NAME).delete(fingerprint);
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(requestError(transaction.error, 'write'));
        transaction.onabort = () => reject(requestError(transaction.error, 'write'));
      });
    });
  }

  close(): void {
    this.db.close();
  }
}

export async function openStateStore(
  onInvalidate?: () => void,
): Promise<StateStore> {
  return StateStore.open(onInvalidate);
}
