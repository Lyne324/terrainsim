// M6 stage B worker tests (spec 7.3/10.4): checkpoints are
// captured every 50 steps and at the final step, seek
// recomputes unsaved steps without disturbing the main
// computation state, 1-step stepping works through seek,
// and loadCheckpoint resumes from a serialized checkpoint
// reproducing the original continuation.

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
  computeForces,
  createSimState,
  hashSimState,
  stepSimulation,
} from '../src/core/sim.ts';
import { captureFrame } from '../src/playback/frame.ts';
import { SimulationWorkerEngine } from '../src/worker/engine.ts';
import type {
  SimulationProcessSettings,
  WorkerEvent,
} from '../src/worker/protocol.ts';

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

interface Harness {
  engine: SimulationWorkerEngine;
  events: WorkerEvent[];
  drain: () => void;
}

function makeHarness(): Harness {
  const events: WorkerEvent[] = [];
  const queue: (() => void)[] = [];
  const engine = new SimulationWorkerEngine(
    (event) => events.push(event),
    (callback) => queue.push(callback),
  );
  return {
    engine,
    events,
    drain: () => {
      while (queue.length > 0) queue.shift()!();
    },
  };
}

function init(
  harness: Harness,
  options: {
    durationMyr?: number;
    checkpointMemoryBudgetBytes?: number;
  } = {},
): void {
  harness.engine.handle({
    type: 'init',
    requestId: 1,
    seed: 1,
    subdivision: 5,
    initialConfig: DEFAULT_INITIAL_GENERATION_CONFIG,
    process: defaultProcess(),
    durationMyr: options.durationMyr ?? 120,
    frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    checkpointMemoryBudgetBytes:
      options.checkpointMemoryBudgetBytes ??
      PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
  });
}

function directFrameAt(step: number) {
  const grid = createSphereGrid(5);
  const process = defaultProcess();
  const state = createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 1),
    grid,
    {
      motionAlpha: process.motionAlpha,
      motionRelaxationTauMyr: process.motionRelaxationTauMyr,
      seaLevelMode: process.seaLevelMode,
      eventCollisionLockEnabled: process.eventCollisionLockEnabled,
      eventSlabBreakoffEnabled: process.eventSlabBreakoffEnabled,
      eventSmallPlateMergeEnabled: process.eventSmallPlateMergeEnabled,
      eventSubductionInitiationEnabled:
        process.eventSubductionInitiationEnabled,
      eventContinentalRiftEnabled: process.eventContinentalRiftEnabled,
      volcanoEnabled: process.volcanoEnabled,
      erosionEnabled: process.erosionEnabled,
      erosionCoefficientK: process.erosionCoefficientK,
      hotspotCount: process.hotspotCount,
    },
    1,
  );
  computeForces(state);
  for (let index = 0; index < step; index += 1) stepSimulation(state);
  return captureFrame(state);
}

describe('worker checkpoints and seek (stage B)', () => {
  it('captures every 50 steps plus final, seek recomputes exactly', () => {
    const harness = makeHarness();
    init(harness, { durationMyr: 120 });
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();

    const checkpointEvents = harness.events.flatMap((event) =>
      event.type === 'checkpointReady' ? [event] : [],
    );
    expect(checkpointEvents.map((event) => event.step)).toEqual([
      0, 50, 100, 120,
    ]);
    for (const event of checkpointEvents) {
      expect(event.byteLength).toBeGreaterThan(0);
      expect(event.retainedBytes).toBeLessThanOrEqual(
        PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
      );
      expect(event.intervalSteps).toBe(50);
    }
    expect(harness.engine.checkpointInfoForDiagnostics?.steps).toEqual([
      0, 50, 100, 120,
    ]);

    const mainState = harness.engine.stateForDiagnostics!;
    expect(mainState.step).toBe(120);
    const mainHash = hashSimState(mainState);

    // Recompute an unsaved step and the next one (1-step
    // stepping reuses the scratch state).
    harness.engine.handle({ type: 'seek', requestId: 1, timeMyr: 73 });
    harness.engine.handle({ type: 'seek', requestId: 1, timeMyr: 74 });
    harness.engine.handle({ type: 'seek', requestId: 1, timeMyr: 30 });
    // Stage C: seek recompute is chunked (progress/cancel),
    // so queued seeks complete through the scheduler.
    harness.drain();
    const seekFrames = harness.events.flatMap((event) =>
      event.type === 'seekFrame' ? [event.frame] : [],
    );
    expect(seekFrames.map((frame) => frame.step)).toEqual([73, 74, 30]);
    for (const frame of seekFrames) {
      const expected = directFrameAt(frame.step);
      expect(frame.elevationM).toEqual(expected.elevationM);
      expect(frame.plateIndex).toEqual(expected.plateIndex);
      expect(frame.packedTypes).toEqual(expected.packedTypes);
      expect(frame.plateIds).toEqual(expected.plateIds);
      expect(frame.seaLevelM).toBe(expected.seaLevelM);
    }

    // Main computation state untouched by recompute.
    expect(mainState.step).toBe(120);
    expect(hashSimState(mainState)).toBe(mainHash);
  }, 300_000);

  it('loadCheckpoint resumes and reproduces the continuation', () => {
    const harness = makeHarness();
    init(harness, { durationMyr: 120 });
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();
    const finalHash = hashSimState(harness.engine.stateForDiagnostics!);
    // Checkpoint buffers are exported on demand (the main
    // thread retains no copies).
    harness.engine.handle({
      type: 'exportCheckpoints',
      requestId: 1,
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
    const exported = harness.events.flatMap((event) =>
      event.type === 'checkpointsExported' ? [event.checkpoints] : [],
    )[0]!;
    expect(exported.map((checkpoint) => checkpoint.step)).toEqual([
      0, 50, 100, 120,
    ]);
    const atFifty = exported.find((checkpoint) => checkpoint.step === 50)!;

    harness.engine.handle({
      type: 'loadCheckpoint',
      requestId: 1,
      checkpoint: atFifty.buffer,
    });
    const state = harness.engine.stateForDiagnostics!;
    expect(state.step).toBe(50);
    expect(harness.engine.checkpointInfoForDiagnostics?.steps).toEqual([0, 50]);
    const readyEvents = harness.events.filter(
      (event) => event.type === 'ready',
    );
    const lastReady = readyEvents[readyEvents.length - 1]!;
    expect(lastReady.type).toBe('ready');
    if (lastReady.type === 'ready') {
      expect(lastReady.frame.step).toBe(50);
      expect(lastReady.metadata.checkpointIntervalSteps).toBe(50);
    }

    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();
    expect(state.step).toBe(120);
    expect(hashSimState(state)).toBe(finalHash);
    expect(harness.engine.checkpointInfoForDiagnostics?.steps).toEqual([
      0, 50, 100, 120,
    ]);
  }, 300_000);

  it('widens the checkpoint interval under a small budget', () => {
    const harness = makeHarness();
    // n=5 checkpoint is about 1.8 MB; 5 MB cannot retain
    // the 50-step series for 500 steps.
    init(harness, {
      durationMyr: 500,
      checkpointMemoryBudgetBytes: 5_000_000,
    });
    const ready = harness.events.find((event) => event.type === 'ready');
    expect(ready?.type).toBe('ready');
    if (ready?.type === 'ready') {
      expect(ready.metadata.checkpointIntervalSteps).toBeGreaterThan(50);
      expect(ready.metadata.checkpointBudgetBytes).toBe(5_000_000);
    }
  }, 60_000);
});
