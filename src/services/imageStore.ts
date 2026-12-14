/** Local accident prevention. The server has the separate, shared billing limit. */
export interface RecipeImageStore {
  read(key: string, now: number): Promise<string | undefined>;
  write(key: string, image: string, now: number): Promise<void>;
  readUsage(day: string): Promise<number>;
  reserve(day: string, requestId: string, now: number, limit: number): Promise<void>;
  release(day: string, requestId: string, refund: boolean): Promise<void>;
}

export const IMAGE_CACHE_MAX_ENTRIES = 20;
export const IMAGE_CACHE_MAX_BYTES = 24 * 1024 * 1024;
export const IMAGE_LEASE_MS = 120_000;
export const IMAGE_DATABASE_NAME = 'veggie-chef-images';

export class RecipeImageError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RecipeImageError';
    this.code = code;
  }
}

type CacheEntry = { key: string; image: string; bytes: number; touchedAt: number };
type Control = {
  key: 'control';
  day: string;
  used: number;
  active?: { requestId: string; day: string; expiresAt: number };
};

const storageError = () => new RecipeImageError(
  'IMAGE_STORAGE_UNAVAILABLE',
  '画像の保存先を利用できないため、新しい画像は生成できません。レシピはそのまま利用できます。',
);

function controlRecord(value: unknown): Control | undefined {
  if (value === undefined) return undefined;
  const state = value as Control;
  if (!state || state.key !== 'control' || !/^\d{4}-\d{2}-\d{2}$/.test(state.day)
    || !Number.isSafeInteger(state.used) || state.used < 0
    || (state.active !== undefined && (!state.active
      || typeof state.active.requestId !== 'string'
      || !/^\d{4}-\d{2}-\d{2}$/.test(state.active.day)
      || !Number.isFinite(state.active.expiresAt)))) {
    // A corrupt counter must never silently reset the budget.
    throw storageError();
  }
  return state;
}

export class IndexedDbRecipeImageStore implements RecipeImageStore {
  private database: Promise<IDBDatabase> | undefined;

  private open(): Promise<IDBDatabase> {
    if (this.database) return this.database;
    if (typeof indexedDB === 'undefined') return Promise.reject(storageError());
    this.database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(IMAGE_DATABASE_NAME, 1);
      let rejected = false;
      const fail = () => {
        rejected = true;
        this.database = undefined;
        reject(storageError());
      };
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('control')) db.createObjectStore('control', { keyPath: 'key' });
      };
      request.onerror = fail;
      request.onblocked = fail;
      request.onsuccess = () => {
        const db = request.result;
        if (rejected) {
          db.close();
          return;
        }
        db.onversionchange = () => {
          db.close();
          this.database = undefined;
        };
        resolve(db);
      };
    }).catch((error) => {
      this.database = undefined;
      throw error;
    });
    return this.database;
  }

  private async transaction<T>(
    storeName: string,
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore, done: (value: T) => void, fail: (error: unknown) => void) => void,
  ): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      let result: T;
      let failure: unknown;
      const tx = db.transaction(storeName, mode);
      const fail = (error: unknown) => {
        failure = error;
        tx.abort();
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = tx.onerror = () => reject(failure ?? storageError());
      try {
        run(tx.objectStore(storeName), (value) => { result = value; }, fail);
      } catch (error) {
        fail(error);
      }
    });
  }

  async read(key: string, now: number): Promise<string | undefined> {
    return this.transaction('images', 'readwrite', (store, done, fail) => {
      const request = store.get(key);
      request.onsuccess = () => {
        try {
          const entry = request.result as CacheEntry | undefined;
          if (!entry) return done(undefined);
          if (typeof entry.image !== 'string' || !entry.image.startsWith('data:image/')) {
            store.delete(key);
            return done(undefined);
          }
          store.put({ ...entry, touchedAt: now });
          done(entry.image);
        } catch (error) { fail(error); }
      };
    });
  }

  async write(key: string, image: string, now: number): Promise<void> {
    // Counting UTF-16 bytes is deliberately conservative for browser storage.
    const entry: CacheEntry = { key, image, bytes: (key.length + image.length) * 2, touchedAt: now };
    if (entry.bytes > IMAGE_CACHE_MAX_BYTES) throw storageError();
    return this.transaction('images', 'readwrite', (store, done, fail) => {
      const request = store.getAll();
      request.onsuccess = () => {
        try {
          const entries = (request.result as CacheEntry[]).filter((item) => item.key !== key);
          entries.sort((a, b) => a.touchedAt - b.touchedAt);
          let bytes = entry.bytes + entries.reduce((total, item) => total + (item.image.length + item.key.length) * 2, 0);
          while (entries.length + 1 > IMAGE_CACHE_MAX_ENTRIES || bytes > IMAGE_CACHE_MAX_BYTES) {
            const oldest = entries.shift()!;
            bytes -= (oldest.image.length + oldest.key.length) * 2;
            store.delete(oldest.key);
          }
          store.put(entry);
          done(undefined);
        } catch (error) { fail(error); }
      };
    });
  }

  async readUsage(day: string): Promise<number> {
    return this.transaction('control', 'readonly', (store, done, fail) => {
      const request = store.get('control');
      request.onsuccess = () => {
        try {
          const state = controlRecord(request.result);
          done(state?.day === day ? state.used : 0);
        } catch (error) { fail(error); }
      };
    });
  }

  async reserve(day: string, requestId: string, now: number, limit: number): Promise<void> {
    // IndexedDB serializes these read/write transactions across tabs. Checking
    // the last slot and claiming the lease therefore happen atomically.
    return this.transaction('control', 'readwrite', (store, done, fail) => {
      const request = store.get('control');
      request.onsuccess = () => {
        try {
          const previous = controlRecord(request.result);
          if (previous?.active && previous.active.expiresAt > now) {
            throw new RecipeImageError('IMAGE_BUSY', '別の画像を生成中です。終わってから選んでください。');
          }
          const used = previous?.day === day ? previous.used : 0;
          if (used >= limit) {
            throw new RecipeImageError('BROWSER_DAILY_LIMIT', `このブラウザーでは本日の画像生成上限（${limit}回）に達しました。保存済みの画像とレシピは引き続き使えます。`);
          }
          store.put({
            key: 'control', day, used: used + 1,
            active: { requestId, day, expiresAt: now + IMAGE_LEASE_MS },
          } satisfies Control);
          done(undefined);
        } catch (error) { fail(error); }
      };
    });
  }

  async release(day: string, requestId: string, refund: boolean): Promise<void> {
    return this.transaction('control', 'readwrite', (store, done, fail) => {
      const request = store.get('control');
      request.onsuccess = () => {
        try {
          const state = controlRecord(request.result);
          // A late response may not release a newer request's lease.
          if (state?.active?.requestId === requestId) {
            if (refund && state.day === day) state.used = Math.max(0, state.used - 1);
            delete state.active;
            store.put(state);
          }
          done(undefined);
        } catch (error) { fail(error); }
      };
    });
  }
}
