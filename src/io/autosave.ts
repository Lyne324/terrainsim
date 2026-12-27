// Project autosave (spec 9.3, M7 stage A): the project
// state (settings + edit log, not frames/checkpoints) is
// written to IndexedDB after a 2 s debounce following an
// edit, keeping the most recent 10 versions.
//
// This is deliberately a separate database from the M6-C
// history store (src/io/history.ts): histories are large
// computed results parked per branch, autosaves are small
// project documents rotated by time. Sharing a database
// would couple their version upgrades and pruning rules.
//
// The store is injectable so the debounce/prune logic is
// testable without IndexedDB.

import { IO_DEFAULTS } from '../config/defaults.ts';
import type { ProjectFile } from '../config/types.ts';

export interface AutosaveRecord {
  id: string;
  savedAt: number;
  name: string;
  project: ProjectFile;
}

export interface AutosaveSummary {
  id: string;
  savedAt: number;
  name: string;
  seed: number;
  subdivision: number;
}

export interface AutosaveStore {
  put(record: AutosaveRecord): Promise<void>;
  getAll(): Promise<AutosaveRecord[]>;
  delete(id: string): Promise<void>;
}

export class AutosaveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AutosaveError';
  }
}

const DB_NAME = 'tectosim-autosave';
const DB_VERSION = 1;
const STORE_NAME = 'projects';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new AutosaveError('この環境ではIndexedDBが使えません'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(
        new AutosaveError(
          `自動保存領域を開けません: ${request.error?.message ?? '不明なエラー'}`,
        ),
      );
  });
}

function runTransaction<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDatabase().then(
    (database) =>
      new Promise<T>((resolve, reject) => {
        const transaction = database.transaction(STORE_NAME, mode);
        const request = operation(transaction.objectStore(STORE_NAME));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => {
          const error = request.error;
          reject(
            new AutosaveError(
              error?.name === 'QuotaExceededError'
                ? '自動保存の容量が不足しています'
                : `自動保存に失敗しました: ${error?.message ?? '不明なエラー'}`,
            ),
          );
        };
        transaction.oncomplete = () => database.close();
        transaction.onerror = () => database.close();
      }),
  );
}

export const indexedDbAutosaveStore: AutosaveStore = {
  async put(record) {
    await runTransaction('readwrite', (store) => store.put(record));
  },
  async getAll() {
    const values = await runTransaction<unknown[]>('readonly', (store) =>
      store.getAll(),
    );
    return values.filter(
      (value): value is AutosaveRecord =>
        typeof value === 'object' &&
        value !== null &&
        typeof (value as AutosaveRecord).id === 'string' &&
        typeof (value as AutosaveRecord).savedAt === 'number',
    );
  },
  async delete(id) {
    await runTransaction('readwrite', (store) => store.delete(id));
  },
};

let autosaveCounter = 0;

/**
 * Writes one autosave version and prunes older versions
 * beyond the keep count. Returns the stored record.
 */
export async function saveAutosave(
  project: ProjectFile,
  store: AutosaveStore = indexedDbAutosaveStore,
  now: number = Date.now(),
  keepVersions: number = IO_DEFAULTS.autosaveKeepVersions,
): Promise<AutosaveRecord> {
  autosaveCounter += 1;
  const record: AutosaveRecord = {
    id: `autosave-${now}-${autosaveCounter}`,
    savedAt: now,
    name:
      typeof project.meta.name === 'string'
        ? project.meta.name
        : IO_DEFAULTS.defaultProjectName,
    project: structuredClone(project),
  };
  await store.put(record);
  const all = await store.getAll();
  all.sort((a, b) => b.savedAt - a.savedAt || (a.id < b.id ? 1 : -1));
  for (const stale of all.slice(keepVersions)) {
    await store.delete(stale.id);
  }
  return record;
}

export async function listAutosaves(
  store: AutosaveStore = indexedDbAutosaveStore,
): Promise<AutosaveSummary[]> {
  const all = await store.getAll();
  all.sort((a, b) => b.savedAt - a.savedAt || (a.id < b.id ? 1 : -1));
  return all.map((record) => ({
    id: record.id,
    savedAt: record.savedAt,
    name: record.name,
    seed: record.project.seed,
    subdivision: record.project.grid.subdivision,
  }));
}

export async function loadAutosave(
  id: string,
  store: AutosaveStore = indexedDbAutosaveStore,
): Promise<ProjectFile> {
  const all = await store.getAll();
  const record = all.find((candidate) => candidate.id === id);
  if (record === undefined) {
    throw new AutosaveError('自動保存が見つかりません');
  }
  return structuredClone(record.project);
}

/**
 * Debounced autosaver: schedule() is called on every edit;
 * the project supplier runs once, debounceMs after the
 * last edit, so a burst of slider movements writes one
 * version. Errors are reported through onError and never
 * thrown into the edit path.
 */
export class DebouncedAutosaver {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private supplier: (() => ProjectFile) | null = null;

  constructor(
    private readonly options: {
      debounceMs?: number;
      store?: AutosaveStore;
      onSaved?: (record: AutosaveRecord) => void;
      onError?: (error: Error) => void;
    } = {},
  ) {}

  schedule(supplier: () => ProjectFile): void {
    this.supplier = supplier;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.options.debounceMs ?? IO_DEFAULTS.autosaveDebounceMs);
  }

  /** Writes immediately if a save is pending. */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const supplier = this.supplier;
    this.supplier = null;
    if (supplier === null) return;
    try {
      const record = await saveAutosave(
        supplier(),
        this.options.store ?? indexedDbAutosaveStore,
      );
      this.options.onSaved?.(record);
    } catch (caught) {
      this.options.onError?.(
        caught instanceof Error ? caught : new Error(String(caught)),
      );
    }
  }

  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.supplier = null;
  }

  get pending(): boolean {
    return this.supplier !== null;
  }
}
