// M7 stage A history files (spec 9.1/9.3): .tectohist
// zip export/import round trip reusing the M6-C snapshot
// thinning and validation; corrupt files are rejected
// before anything is applied.

import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  PLAYBACK_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../src/config/defaults.ts';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  captureCheckpoint,
  createSimState,
  serializeCheckpoint,
  stepSimulation,
} from '../src/core/sim.ts';
import {
  HistoryFileError,
  exportHistoryFile,
  importHistoryFile,
} from '../src/io/historyFile.ts';
import { buildProject } from '../src/io/project.ts';
import { captureFrame } from '../src/playback/frame.ts';
import type { HistorySnapshot } from '../src/playback/history.ts';
import type { SimulationProcessSettings } from '../src/worker/protocol.ts';

function defaultProcess(): SimulationProcessSettings {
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
  const initial = generateInitialState(
    grid,
    DEFAULT_INITIAL_GENERATION_CONFIG,
    3,
  );
  const sim = createSimState(initial, grid, {}, 3);
  const frames = [captureFrame(sim)];
  const checkpoints = [
    { step: 0, buffer: serializeCheckpoint(captureCheckpoint(sim)) },
  ];
  for (let step = 0; step < 5; step += 1) {
    stepSimulation(sim);
    frames.push(captureFrame(sim));
  }
  checkpoints.push({
    step: 5,
    buffer: serializeCheckpoint(captureCheckpoint(sim)),
  });
  return {
    id: 'history-test',
    name: '履歴テスト',
    kind: 'saved',
    seed: 3,
    subdivision: 5,
    initialConfig: structuredClone(DEFAULT_INITIAL_GENERATION_CONFIG),
    initialProcess: defaultProcess(),
    process: defaultProcess(),
    durationMyr: 100,
    totalSteps: 100,
    dtMyr: 1,
    frameIntervalSteps: 1,
    plateCapacity: sim.plates.capacity,
    frameBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    checkpointBudgetBytes: PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
    completedSteps: 5,
    positionMyr: 5,
    editLog: [{ step: 2, edit: { kind: 'frameInterval', intervalSteps: 2 } }],
    events: [],
    frames,
    checkpoints,
  };
}

describe('.tectohist history file', () => {
  it('exports and re-imports frames, checkpoints and project', async () => {
    const snapshot = makeSnapshot();
    const project = buildProject({
      name: 'history-world',
      seed: 3,
      subdivision: 6,
      initialConfig: snapshot.initialConfig,
      initialProcess: snapshot.initialProcess,
      durationMyr: 100,
      dtMyr: 1,
      radiusKm: 6371,
      seaLevelM: 0,
      frameMemoryBudgetBytes: snapshot.frameBudgetBytes,
      checkpointMemoryBudgetBytes: snapshot.checkpointBudgetBytes,
      editLog: snapshot.editLog,
      positionMyr: 5,
      completedSteps: 5,
      view: {},
    });
    const exported = await exportHistoryFile(snapshot, project);
    expect(exported.bytes[0]).toBe(0x50); // 'P'
    expect(exported.bytes[1]).toBe(0x4b); // 'K'
    expect(exported.storedFrames).toBe(snapshot.frames.length);
    expect(exported.storedCheckpoints).toBe(2);

    const imported = await importHistoryFile(exported.bytes);
    expect(imported.project.meta.name).toBe('history-world');
    expect(imported.snapshot.name).toBe('履歴テスト');
    expect(imported.snapshot.completedSteps).toBe(5);
    expect(imported.snapshot.editLog).toEqual(snapshot.editLog);
    expect(imported.snapshot.frames).toHaveLength(snapshot.frames.length);
    expect(imported.snapshot.frames[5]!.elevationM).toEqual(
      snapshot.frames[5]!.elevationM,
    );
    expect(imported.snapshot.frames[5]!.plateIds).toEqual(
      snapshot.frames[5]!.plateIds,
    );
    expect(imported.snapshot.checkpoints.map((c) => c.step)).toEqual([0, 5]);
    expect(imported.snapshot.checkpoints[1]!.buffer.byteLength).toBe(
      snapshot.checkpoints[1]!.buffer.byteLength,
    );
  }, 60_000);

  it('rejects corrupt files without applying anything', async () => {
    await expect(
      importHistoryFile(new Uint8Array([1, 2, 3, 4])),
    ).rejects.toBeInstanceOf(HistoryFileError);
    const noManifest = zipSync({ 'frames/x.bin': strToU8('x') });
    await expect(importHistoryFile(noManifest)).rejects.toThrow(
      /manifest\.json/,
    );
    const badManifest = zipSync({
      'manifest.json': strToU8('{"format":"other"}'),
    });
    await expect(importHistoryFile(badManifest)).rejects.toThrow(/形式/);
  });
});
