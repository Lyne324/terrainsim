// M6 stage C history storage tests: record conversion,
// thinning to the storage budgets, and validation of
// corrupt records (which must throw before anything is
// applied, leaving the running state untouched).

import { describe, expect, it } from 'vitest';
import { DEFAULT_INITIAL_GENERATION_CONFIG } from '../src/core/init/index.ts';
import { createSphereGrid } from '../src/core/grid.ts';
import { generateInitialState } from '../src/core/init/index.ts';
import {
  captureCheckpoint,
  createSimState,
  serializeCheckpoint,
} from '../src/core/sim.ts';
import {
  HistoryStorageError,
  recordToSnapshot,
  snapshotToRecord,
} from '../src/io/history.ts';
import { captureFrame } from '../src/playback/frame.ts';
import type { HistorySnapshot } from '../src/playback/history.ts';
import { SIMULATION_PROCESS_DEFAULTS } from '../src/config/defaults.ts';
import type { SimulationProcessSettings } from '../src/worker/protocol.ts';

function process(): SimulationProcessSettings {
  return {
    motionAlpha: SIMULATION_PROCESS_DEFAULTS.motionAlpha,
    motionRelaxationTauMyr: SIMULATION_PROCESS_DEFAULTS.motionRelaxationTauMyr,
    seaLevelMode: SIMULATION_PROCESS_DEFAULTS.seaLevelMode,
    eventCollisionLockEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventCollisionLockEnabled,
    eventSlabBreakoffEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSlabBreakoffEnabled,
    eventSmallPlateMergeEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSmallPlateMergeEnabled,
    eventSubductionInitiationEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSubductionInitiationEnabled,
    eventContinentalRiftEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventContinentalRiftEnabled,
    volcanoEnabled: SIMULATION_PROCESS_DEFAULTS.volcanoEnabled,
    erosionEnabled: SIMULATION_PROCESS_DEFAULTS.erosionEnabled,
    erosionCoefficientK: SIMULATION_PROCESS_DEFAULTS.erosionCoefficientK,
    hotspotCount: SIMULATION_PROCESS_DEFAULTS.hotspotCount,
    hotspotSeed: 1,
  };
}

function makeSnapshot(): HistorySnapshot {
  const grid = createSphereGrid(5);
  const state = createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 1),
    grid,
    {},
    1,
  );
  const frame = captureFrame(state);
  const checkpoint = serializeCheckpoint(captureCheckpoint(state));
  return {
    id: 'test-history',
    name: 'テスト履歴',
    seed: 1,
    subdivision: 5,
    initialConfig: DEFAULT_INITIAL_GENERATION_CONFIG,
    initialProcess: process(),
    process: process(),
    durationMyr: 100,
    totalSteps: 100,
    dtMyr: 1,
    frameIntervalSteps: 1,
    plateCapacity: state.plates.capacity,
    frameBudgetBytes: 400_000_000,
    checkpointBudgetBytes: 200_000_000,
    completedSteps: 0,
    positionMyr: 0,
    editLog: [],
    events: [],
    frames: [frame],
    checkpoints: [{ step: 0, buffer: checkpoint }],
  };
}

describe('history storage records (stage C)', () => {
  it('round-trips a snapshot through the stored record', () => {
    const snapshot = makeSnapshot();
    const { record, result } = snapshotToRecord(snapshot);
    expect(record.format).toBe('tectosim-history');
    expect(record.version).toBe(1);
    expect(result.storedFrames).toBe(1);
    expect(result.storedCheckpoints).toBe(1);
    const restored = recordToSnapshot(record);
    expect(restored.id).toBe(snapshot.id);
    expect(restored.frames[0]!.elevationM).toEqual(
      snapshot.frames[0]!.elevationM,
    );
    expect(restored.checkpoints[0]!.buffer.byteLength).toBe(
      snapshot.checkpoints[0]!.buffer.byteLength,
    );
  });

  it('thins oversized checkpoint series to the storage budget', () => {
    const snapshot = makeSnapshot();
    // Three 50 MB buffers exceed the 128 MB checkpoint
    // storage budget; thinning keeps first and latest.
    const big = new ArrayBuffer(50_000_000);
    snapshot.checkpoints = [
      { step: 0, buffer: snapshot.checkpoints[0]!.buffer },
      { step: 50, buffer: big },
      { step: 100, buffer: big.slice(0) },
      { step: 150, buffer: big.slice(0) },
    ];
    const { result } = snapshotToRecord(snapshot);
    expect(result.thinnedCheckpoints).toBe(true);
    expect(result.storedCheckpoints).toBeLessThan(4);
  });

  it('rejects corrupt records', () => {
    const { record } = snapshotToRecord(makeSnapshot());
    expect(() => recordToSnapshot(null)).toThrow(HistoryStorageError);
    expect(() => recordToSnapshot({ ...record, format: 'other' })).toThrow(
      HistoryStorageError,
    );
    expect(() => recordToSnapshot({ ...record, version: 99 })).toThrow(
      HistoryStorageError,
    );
    expect(() =>
      recordToSnapshot({
        ...record,
        checkpoints: [{ step: 0, buffer: new ArrayBuffer(8) }],
      }),
    ).toThrow(HistoryStorageError);
    expect(() =>
      recordToSnapshot({ ...record, frames: [{ step: 0 }] }),
    ).toThrow(HistoryStorageError);
    expect(() =>
      recordToSnapshot({ ...record, completedSteps: Number.NaN }),
    ).toThrow(HistoryStorageError);
  });
});
