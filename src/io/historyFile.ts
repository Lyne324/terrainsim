// History files (.tectohist, spec 9.1/9.3, M7 stage A):
// a zip holding manifest.json, frames/*.bin and
// checkpoints/*.bin (each deflate-compressed by the zip
// container), so a computed history opens without
// recomputation on another machine.
//
// Reuse vs M6 stage C: the snapshot is thinned to the same
// storage budgets as the IndexedDB history store
// (snapshotToRecord) and validated on import by the same
// recordToSnapshot, so a corrupt history file is rejected
// before anything is applied, exactly like a corrupt
// IndexedDB record. The manifest also embeds the project
// file, so the settings + edit log travel with the
// history and can reproduce it by recomputation as well.
//
// Frame .bin layout (version 1): elevationM Int16 LE,
// then plateIndex Uint8, then packedTypes Uint8, each
// cellCount long; the per-frame plate table and scalars
// are in the manifest. Checkpoint .bin files are the
// serialized checkpoint format verbatim
// (core/sim/checkpoint.ts).

import { strFromU8, strToU8, unzip, zip } from 'fflate';
import type { JsonRecord, ProjectFile } from '../config/types.ts';
import type { PlaybackFrame } from '../playback/frame.ts';
import type { HistorySnapshot } from '../playback/history.ts';
import { recordToSnapshot, snapshotToRecord } from './history.ts';
import { parseProjectValue } from './project.ts';
import type { ValidationIssue } from '../config/validate.ts';

export const HISTORY_FILE_FORMAT = 'tectosim-history-file';
export const HISTORY_FILE_VERSION = 1;

export class HistoryFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryFileError';
  }
}

export interface ExportedHistoryFile {
  bytes: Uint8Array;
  storedFrames: number;
  storedCheckpoints: number;
  thinnedFrames: boolean;
  thinnedCheckpoints: boolean;
}

export interface ImportedHistoryFile {
  snapshot: HistorySnapshot;
  project: ProjectFile;
  warnings: ValidationIssue[];
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function frameToBin(frame: PlaybackFrame): Uint8Array {
  const cellCount = frame.elevationM.length;
  const bytes = new Uint8Array(cellCount * 4);
  bytes.set(
    new Uint8Array(
      frame.elevationM.buffer,
      frame.elevationM.byteOffset,
      frame.elevationM.byteLength,
    ),
    0,
  );
  bytes.set(frame.plateIndex, cellCount * 2);
  bytes.set(frame.packedTypes, cellCount * 3);
  return bytes;
}

function frameFromBin(meta: JsonRecord, bytes: Uint8Array): PlaybackFrame {
  if (bytes.byteLength % 4 !== 0) {
    throw new HistoryFileError('フレームデータの長さが不正です');
  }
  const cellCount = bytes.byteLength / 4;
  const elevationBytes = new Uint8Array(cellCount * 2);
  elevationBytes.set(bytes.subarray(0, cellCount * 2));
  const numberArray = (key: string): number[] => {
    const value = meta[key];
    if (
      !Array.isArray(value) ||
      !value.every((item) => typeof item === 'number' && Number.isFinite(item))
    ) {
      throw new HistoryFileError(`フレームの ${key} が不正です`);
    }
    return value as number[];
  };
  if (
    typeof meta.step !== 'number' ||
    typeof meta.timeMyr !== 'number' ||
    typeof meta.seaLevelM !== 'number'
  ) {
    throw new HistoryFileError('フレームのメタデータが不正です');
  }
  return {
    step: meta.step,
    timeMyr: meta.timeMyr,
    seaLevelM: meta.seaLevelM,
    elevationM: new Int16Array(elevationBytes.buffer),
    plateIndex: bytes.slice(cellCount * 2, cellCount * 3),
    packedTypes: bytes.slice(cellCount * 3, cellCount * 4),
    plateIds: new Uint16Array(numberArray('plateIds')),
    plateActive: new Uint8Array(numberArray('plateActive')),
    omega: new Float32Array(numberArray('omega')),
    quaternion: new Float32Array(numberArray('quaternion')),
    forceByType: new Float32Array(numberArray('forceByType')),
  };
}

function zipAsync(files: Record<string, Uint8Array>): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const entries: Record<string, [Uint8Array, { level: 6 }]> = {};
    for (const [name, data] of Object.entries(files)) {
      entries[name] = [data, { level: 6 }];
    }
    zip(entries, (error, data) => {
      if (error)
        reject(new HistoryFileError(`zip化に失敗しました: ${error.message}`));
      else resolve(data);
    });
  });
}

function unzipAsync(bytes: Uint8Array): Promise<Record<string, Uint8Array>> {
  return new Promise((resolve, reject) => {
    unzip(bytes, (error, data) => {
      if (error) {
        reject(
          new HistoryFileError(
            `履歴ファイルを開けません（zipとして読めません）: ${error.message}`,
          ),
        );
      } else resolve(data);
    });
  });
}

/**
 * Exports a history snapshot + its project file as
 * .tectohist bytes. Frames/checkpoints are thinned to the
 * IndexedDB storage budgets first (same rule as saving),
 * so the file stays bounded; thinning only widens spacing.
 */
export async function exportHistoryFile(
  snapshot: HistorySnapshot,
  project: ProjectFile,
  onProgress?: (message: string) => void,
): Promise<ExportedHistoryFile> {
  const { record, result } = snapshotToRecord(snapshot);
  const files: Record<string, Uint8Array> = {};
  const frameMetas: JsonRecord[] = [];
  record.frames.forEach((frame, index) => {
    const name = `frames/frame-${String(index).padStart(6, '0')}.bin`;
    files[name] = frameToBin(frame);
    frameMetas.push({
      file: name,
      step: frame.step,
      timeMyr: frame.timeMyr,
      seaLevelM: frame.seaLevelM,
      plateIds: [...frame.plateIds],
      plateActive: [...frame.plateActive],
      omega: [...frame.omega],
      quaternion: [...frame.quaternion],
      forceByType: [...frame.forceByType],
    });
  });
  const checkpointMetas: JsonRecord[] = [];
  record.checkpoints.forEach((checkpoint, index) => {
    const name = `checkpoints/checkpoint-${String(index).padStart(6, '0')}.bin`;
    files[name] = new Uint8Array(checkpoint.buffer);
    checkpointMetas.push({ file: name, step: checkpoint.step });
  });
  const manifest = {
    format: HISTORY_FILE_FORMAT,
    version: HISTORY_FILE_VERSION,
    savedAt: new Date(record.savedAt).toISOString(),
    project,
    snapshot: {
      id: record.id,
      name: record.name,
      kind: record.kind ?? 'saved',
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
      radiusKm: record.radiusKm,
      seaLevelM: record.seaLevelM,
      crustMode: record.crustMode,
      completedSteps: record.completedSteps,
      positionMyr: record.positionMyr,
      editLog: record.editLog,
      events: record.events,
    },
    frames: frameMetas,
    checkpoints: checkpointMetas,
  };
  files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2));
  onProgress?.(
    `履歴をzip化しています（フレーム${record.frames.length}件・チェックポイント${record.checkpoints.length}件）`,
  );
  const bytes = await zipAsync(files);
  return {
    bytes,
    storedFrames: result.storedFrames,
    storedCheckpoints: result.storedCheckpoints,
    thinnedFrames: result.thinnedFrames,
    thinnedCheckpoints: result.thinnedCheckpoints,
  };
}

/**
 * Imports .tectohist bytes. Everything is parsed and
 * validated (manifest, project, frames, checkpoint
 * contents via recordToSnapshot) before returning, so a
 * corrupt file cannot disturb the running state.
 */
export async function importHistoryFile(
  bytes: Uint8Array,
): Promise<ImportedHistoryFile> {
  const files = await unzipAsync(bytes);
  const manifestBytes = files['manifest.json'];
  if (manifestBytes === undefined) {
    throw new HistoryFileError('manifest.json がありません');
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(strFromU8(manifestBytes));
  } catch {
    throw new HistoryFileError('manifest.json がJSONとして読めません');
  }
  if (!isRecord(manifest) || manifest.format !== HISTORY_FILE_FORMAT) {
    throw new HistoryFileError('履歴ファイルの形式が違います');
  }
  if (manifest.version !== HISTORY_FILE_VERSION) {
    throw new HistoryFileError(
      `履歴ファイルのバージョン ${String(manifest.version)} は未対応です`,
    );
  }
  if (
    !isRecord(manifest.snapshot) ||
    !Array.isArray(manifest.frames) ||
    !Array.isArray(manifest.checkpoints)
  ) {
    throw new HistoryFileError('manifest.json の内容が不正です');
  }
  const parsed = parseProjectValue(manifest.project);

  const frames: PlaybackFrame[] = [];
  for (const meta of manifest.frames) {
    if (!isRecord(meta) || typeof meta.file !== 'string') {
      throw new HistoryFileError('フレーム一覧が不正です');
    }
    const data = files[meta.file];
    if (data === undefined) {
      throw new HistoryFileError(`${meta.file} がありません`);
    }
    frames.push(frameFromBin(meta, data));
  }
  const checkpoints: { step: number; buffer: ArrayBuffer }[] = [];
  for (const meta of manifest.checkpoints) {
    if (
      !isRecord(meta) ||
      typeof meta.file !== 'string' ||
      typeof meta.step !== 'number'
    ) {
      throw new HistoryFileError('チェックポイント一覧が不正です');
    }
    const data = files[meta.file];
    if (data === undefined) {
      throw new HistoryFileError(`${meta.file} がありません`);
    }
    const copy = new Uint8Array(data);
    checkpoints.push({ step: meta.step, buffer: copy.buffer });
  }

  const snapshotRecord = {
    ...manifest.snapshot,
    format: 'tectosim-history',
    version: 1,
    savedAt: Date.now(),
    frames,
    checkpoints,
  };
  let snapshot: HistorySnapshot;
  try {
    snapshot = recordToSnapshot(snapshotRecord);
  } catch (caught) {
    throw new HistoryFileError(
      caught instanceof Error ? caught.message : String(caught),
    );
  }
  return { snapshot, project: parsed.project, warnings: parsed.warnings };
}
