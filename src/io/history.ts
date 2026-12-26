// IndexedDB persistence for computed histories (spec 7.7,
// 9.3, 10.7; M6 stage C).
//
// What is stored, and why (measured 2026-12-26 with
// bench/m6-persistence.ts; see the stage C report):
// frames and checkpoints are both stored, each thinned to
// its storage budget. Frames alone cannot resume
// computation, and checkpoints alone would lose the
// playback history (recomputing 500 steps at n=7 takes
// minutes), so a restore needs both: frames for immediate
// playback, the checkpoint series plus edit log for exact
// continuation and seek recompute. At n=7 a full 500-step
// history is about 330 MB of frames and 152 MB of
// checkpoints, which is too much to write blindly, so each
// series is thinned (every second entry dropped, first and
// latest kept) until it fits its budget; thinning only
// widens frame/checkpoint spacing, it never changes
// results. Quota failures and corrupt records surface as
// HistoryStorageError and never touch the running state:
// records are fully validated before anything is applied.

import { PLAYBACK_DEFAULTS } from '../config/defaults.ts';
import { deserializeCheckpoint } from '../core/sim.ts';
import { frameByteLength, type PlaybackFrame } from '../playback/frame.ts';
import type {
  HistoryCheckpoint,
  HistorySnapshot,
} from '../playback/history.ts';

export const HISTORY_FORMAT = 'tectosim-history';
export const HISTORY_FORMAT_VERSION = 1;

const DB_NAME = 'tectosim';
const DB_VERSION = 1;
const STORE_NAME = 'histories';

export class HistoryStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryStorageError';
  }
}

interface HistoryRecord extends Omit<HistorySnapshot, 'frames'> {
  format: typeof HISTORY_FORMAT;
  version: number;
  savedAt: number;
  frames: PlaybackFrame[];
}

export interface HistorySummary {
  id: string;
  name: string;
  savedAt: number;
  seed: number;
  subdivision: number;
  completedSteps: number;
  totalSteps: number;
  byteLength: number;
}

export interface SaveHistoryResult {
  byteLength: number;
  storedFrames: number;
  storedCheckpoints: number;
  thinnedFrames: boolean;
  thinnedCheckpoints: boolean;
}

function thinToBudget<T>(
  items: readonly T[],
  byteLength: (item: T) => number,
  budgetBytes: number,
): { items: T[]; thinned: boolean } {
  let kept = [...items];
  let thinned = false;
  const total = () => kept.reduce((sum, item) => sum + byteLength(item), 0);
  while (kept.length > 2 && total() > budgetBytes) {
    const next: T[] = [];
    for (let index = 0; index < kept.length; index += 2) {
      next.push(kept[index]!);
    }
    const latest = kept[kept.length - 1]!;
    if (next[next.length - 1] !== latest) next.push(latest);
    kept = next;
    thinned = true;
  }
  return { items: kept, thinned };
}

function snapshotByteLength(snapshot: HistorySnapshot): number {
  return (
    snapshot.frames.reduce((sum, frame) => sum + frameByteLength(frame), 0) +
    snapshot.checkpoints.reduce(
      (sum, checkpoint) => sum + checkpoint.buffer.byteLength,
      0,
    )
  );
}

/**
 * Converts a snapshot to the stored record, thinning the
 * frame and checkpoint series to their storage budgets.
 * Exported for tests; saveHistory is the IndexedDB entry.
 */
export function snapshotToRecord(snapshot: HistorySnapshot): {
  record: HistoryRecord;
  result: SaveHistoryResult;
} {
  const frames = thinToBudget(
    snapshot.frames,
    frameByteLength,
    PLAYBACK_DEFAULTS.historyFrameStorageBudgetBytes,
  );
  const checkpoints = thinToBudget(
    snapshot.checkpoints,
    (checkpoint: HistoryCheckpoint) => checkpoint.buffer.byteLength,
    PLAYBACK_DEFAULTS.historyCheckpointStorageBudgetBytes,
  );
  const record: HistoryRecord = {
    ...snapshot,
    format: HISTORY_FORMAT,
    version: HISTORY_FORMAT_VERSION,
    savedAt: Date.now(),
    frames: frames.items,
    checkpoints: checkpoints.items,
    editLog: structuredClone(snapshot.editLog),
    events: structuredClone(snapshot.events),
  };
  return {
    record,
    result: {
      byteLength: snapshotByteLength(record),
      storedFrames: frames.items.length,
      storedCheckpoints: checkpoints.items.length,
      thinnedFrames: frames.thinned,
      thinnedCheckpoints: checkpoints.thinned,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Validates a stored record and converts it back to a
 * snapshot. Throws HistoryStorageError on any problem;
 * callers apply nothing until this returns, so corrupt data
 * cannot disturb the running state.
 */
export function recordToSnapshot(value: unknown): HistorySnapshot {
  if (!isRecord(value)) {
    throw new HistoryStorageError('保存データが壊れています（形式不明）');
  }
  if (value.format !== HISTORY_FORMAT) {
    throw new HistoryStorageError('保存データの形式が違います');
  }
  if (value.version !== HISTORY_FORMAT_VERSION) {
    throw new HistoryStorageError(
      `保存データのバージョン ${String(value.version)} は未対応です`,
    );
  }
  const record = value as unknown as HistoryRecord;
  const numericFields = [
    'seed',
    'subdivision',
    'durationMyr',
    'totalSteps',
    'dtMyr',
    'frameIntervalSteps',
    'completedSteps',
    'positionMyr',
  ] as const;
  for (const field of numericFields) {
    if (!Number.isFinite(record[field])) {
      throw new HistoryStorageError(`保存データが壊れています（${field}）`);
    }
  }
  if (
    !Array.isArray(record.frames) ||
    !Array.isArray(record.checkpoints) ||
    !Array.isArray(record.editLog) ||
    !Array.isArray(record.events) ||
    record.checkpoints.length === 0
  ) {
    throw new HistoryStorageError('保存データが壊れています（履歴なし）');
  }
  let previousStep = -1;
  for (const checkpoint of record.checkpoints) {
    if (
      !isRecord(checkpoint) ||
      !Number.isInteger(checkpoint.step) ||
      !(checkpoint.buffer instanceof ArrayBuffer)
    ) {
      throw new HistoryStorageError(
        '保存データが壊れています（チェックポイント）',
      );
    }
    if (checkpoint.step <= previousStep) {
      throw new HistoryStorageError(
        '保存データが壊れています（チェックポイント順序）',
      );
    }
    previousStep = checkpoint.step;
    try {
      const data = deserializeCheckpoint(checkpoint.buffer);
      if (data.step !== checkpoint.step) {
        throw new Error('step mismatch');
      }
    } catch {
      throw new HistoryStorageError(
        '保存データが壊れています（チェックポイント内容）',
      );
    }
  }
  previousStep = -1;
  for (const frame of record.frames) {
    if (
      !isRecord(frame) ||
      !Number.isInteger(frame.step) ||
      !(frame.elevationM instanceof Int16Array) ||
      !(frame.plateIndex instanceof Uint8Array) ||
      !(frame.packedTypes instanceof Uint8Array) ||
      frame.elevationM.length !== frame.plateIndex.length ||
      frame.elevationM.length !== frame.packedTypes.length
    ) {
      throw new HistoryStorageError('保存データが壊れています（フレーム）');
    }
    if (frame.step < previousStep) {
      throw new HistoryStorageError('保存データが壊れています（フレーム順序）');
    }
    previousStep = frame.step;
  }
  const snapshot: HistorySnapshot = {
    id: record.id,
    name: record.name,
    seed: record.seed,
    subdivision: record.subdivision,
    initialConfig: record.initialConfig,
    initialProcess: record.initialProcess,
    process: record.process,
    durationMyr: record.durationMyr,
    totalSteps: record.totalSteps,
    dtMyr: record.dtMyr,
    frameIntervalSteps: record.frameIntervalSteps,
    plateCapacity: record.plateCapacity,
    frameBudgetBytes: record.frameBudgetBytes,
    checkpointBudgetBytes: record.checkpointBudgetBytes,
    completedSteps: record.completedSteps,
    positionMyr: record.positionMyr,
    editLog: record.editLog,
    events: record.events,
    frames: record.frames,
    checkpoints: record.checkpoints,
  };
  return snapshot;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new HistoryStorageError('この環境ではIndexedDBが使えません'));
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
        new HistoryStorageError(
          `保存領域を開けません: ${request.error?.message ?? '不明なエラー'}`,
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
            new HistoryStorageError(
              error?.name === 'QuotaExceededError'
                ? '保存容量が不足しています。古い保存を削除してください'
                : `保存に失敗しました: ${error?.message ?? '不明なエラー'}`,
            ),
          );
        };
        transaction.oncomplete = () => database.close();
        transaction.onerror = () => database.close();
      }),
  );
}

export async function saveHistory(
  snapshot: HistorySnapshot,
): Promise<SaveHistoryResult> {
  const { record, result } = snapshotToRecord(snapshot);
  // Best-effort quota pre-check so the failure is reported
  // before a long write; the write itself is authoritative.
  if (
    typeof navigator !== 'undefined' &&
    navigator.storage?.estimate !== undefined
  ) {
    try {
      const estimate = await navigator.storage.estimate();
      if (
        estimate.quota !== undefined &&
        estimate.usage !== undefined &&
        estimate.usage + result.byteLength > estimate.quota
      ) {
        throw new HistoryStorageError(
          '保存容量が不足しています。古い保存を削除してください',
        );
      }
    } catch (caught) {
      if (caught instanceof HistoryStorageError) throw caught;
      // Estimate failures are not fatal; the write decides.
    }
  }
  await runTransaction('readwrite', (store) => store.put(record));
  return result;
}

export async function loadHistory(id: string): Promise<HistorySnapshot> {
  const value = await runTransaction<unknown>('readonly', (store) =>
    store.get(id),
  );
  if (value === undefined) {
    throw new HistoryStorageError('保存データが見つかりません');
  }
  return recordToSnapshot(value);
}

export async function listHistories(): Promise<HistorySummary[]> {
  const values = await runTransaction<unknown[]>('readonly', (store) =>
    store.getAll(),
  );
  const summaries: HistorySummary[] = [];
  for (const value of values) {
    if (!isRecord(value) || value.format !== HISTORY_FORMAT) continue;
    const record = value as unknown as HistoryRecord;
    summaries.push({
      id: record.id,
      name: record.name,
      savedAt: record.savedAt,
      seed: record.seed,
      subdivision: record.subdivision,
      completedSteps: record.completedSteps,
      totalSteps: record.totalSteps,
      byteLength: snapshotByteLength(record),
    });
  }
  summaries.sort((a, b) => b.savedAt - a.savedAt);
  return summaries;
}

export async function deleteHistory(id: string): Promise<void> {
  await runTransaction('readwrite', (store) => store.delete(id));
}
