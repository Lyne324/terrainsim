// M6 stage A worker engine tests (spec 7.4/10.4): the worker
// path must reproduce the direct path exactly, frames and
// progress must flow, and pause/cancel/edit must apply at a
// step boundary.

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
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';
import { captureFrame } from '../src/playback/frame.ts';
import { SimulationWorkerEngine } from '../src/worker/engine.ts';
import type {
  SimulationProcessSettings,
  WorkerEvent,
} from '../src/worker/protocol.ts';

function defaultProcess(
  overrides: Partial<SimulationProcessSettings> = {},
): SimulationProcessSettings {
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
    ...overrides,
  };
}

const FNV_OFFSET = 14695981039346656037n;
const FNV_PRIME = 1099511628211n;
const MASK_64 = (1n << 64n) - 1n;

function hashArray(hash: bigint, array: ArrayBufferView): bigint {
  const bytes = new Uint8Array(
    array.buffer,
    array.byteOffset,
    array.byteLength,
  );
  let result = hash;
  for (let index = 0; index < bytes.length; index += 1) {
    result ^= BigInt(bytes[index]!);
    result = (result * FNV_PRIME) & MASK_64;
  }
  return result;
}

function hashState(state: SimState): string {
  let hash = FNV_OFFSET;
  hash = hashArray(hash, state.fields.elevation);
  hash = hashArray(hash, state.fields.plateId);
  hash = hashArray(hash, state.fields.crustType);
  hash = hashArray(hash, state.fields.thickness);
  hash = hashArray(hash, state.fields.age);
  hash = hashArray(hash, state.fields.volcanic);
  hash = hashArray(hash, state.fields.sediment);
  hash = hashArray(hash, state.fields.boundaryType);
  hash = hashArray(hash, state.plates.omega);
  hash = hashArray(hash, state.plates.quaternion);
  hash = hashArray(hash, state.plates.active);
  hash = hashArray(
    hash,
    state.samples.local.subarray(0, state.samples.aliveCount * 3),
  );
  const scratch = new DataView(new ArrayBuffer(16));
  scratch.setFloat64(0, state.seaLevelM);
  scratch.setUint32(8, state.step);
  scratch.setUint32(12, state.plates.count);
  hash = hashArray(hash, new Uint8Array(scratch.buffer));
  return hash.toString(16).padStart(16, '0');
}

interface Harness {
  engine: SimulationWorkerEngine;
  events: WorkerEvent[];
  queue: (() => void)[];
  drain: () => void;
  runOneChunk: () => void;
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
    queue,
    drain: () => {
      while (queue.length > 0) queue.shift()!();
    },
    runOneChunk: () => {
      queue.shift()?.();
    },
  };
}

function init(
  harness: Harness,
  options: {
    subdivision?: number;
    durationMyr?: number;
    process?: SimulationProcessSettings;
    frameMemoryBudgetBytes?: number;
  } = {},
): void {
  harness.engine.handle({
    type: 'init',
    requestId: 1,
    seed: 1,
    subdivision: options.subdivision ?? 5,
    initialConfig: DEFAULT_INITIAL_GENERATION_CONFIG,
    process: options.process ?? defaultProcess(),
    durationMyr: options.durationMyr ?? 20,
    frameMemoryBudgetBytes:
      options.frameMemoryBudgetBytes ??
      PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    checkpointMemoryBudgetBytes: PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
  });
}

describe('worker engine identity (stage A confirmation)', () => {
  it('matches the direct path bit for bit over 20 steps', () => {
    const grid = createSphereGrid(5);
    const initial = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      1,
    );
    const process = defaultProcess();
    const direct = createSimState(
      initial,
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
    computeForces(direct);
    for (let step = 0; step < 20; step += 1) stepSimulation(direct);

    const harness = makeHarness();
    init(harness, { durationMyr: 20 });
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();

    const workerState = harness.engine.stateForDiagnostics!;
    expect(workerState.step).toBe(20);
    expect(hashState(workerState)).toBe(hashState(direct));

    const frames = harness.events.flatMap((event) =>
      event.type === 'ready' || event.type === 'frameReady'
        ? [event.frame]
        : [],
    );
    expect(frames.map((frame) => frame.step)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
    ]);
    const expectedFinal = captureFrame(direct);
    const actualFinal = frames[frames.length - 1]!;
    expect(actualFinal.elevationM).toEqual(expectedFinal.elevationM);
    expect(actualFinal.plateIndex).toEqual(expectedFinal.plateIndex);
    expect(actualFinal.packedTypes).toEqual(expectedFinal.packedTypes);
    expect(actualFinal.plateIds).toEqual(expectedFinal.plateIds);
    expect(actualFinal.seaLevelM).toBe(expectedFinal.seaLevelM);

    const progress = harness.events.filter(
      (event) => event.type === 'progress',
    );
    expect(progress[progress.length - 1]).toMatchObject({
      status: 'complete',
      completedSteps: 20,
      totalSteps: 20,
    });
  }, 60_000);

  it('widens the frame interval to fit a small budget, keeping the final frame', () => {
    const harness = makeHarness();
    // n=5 frame is about 49 KB; 200 KB fits 4 frames.
    init(harness, { durationMyr: 10, frameMemoryBudgetBytes: 200_000 });
    const ready = harness.events.find((event) => event.type === 'ready');
    expect(ready?.type).toBe('ready');
    if (ready?.type === 'ready') {
      expect(ready.metadata.frameIntervalSteps).toBe(4);
      expect(ready.metadata.totalSteps).toBe(10);
    }
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();
    const steps = harness.events.flatMap((event) =>
      event.type === 'ready' || event.type === 'frameReady'
        ? [event.frame.step]
        : [],
    );
    expect(steps).toEqual([0, 4, 8, 10]);
  }, 60_000);
});

describe('worker engine control', () => {
  it('pauses, cancels and resumes at step boundaries', () => {
    const harness = makeHarness();
    init(harness, { subdivision: 6, durationMyr: 10 });
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.runOneChunk();
    const afterChunk = harness.engine.stateForDiagnostics!.step;
    expect(afterChunk).toBeGreaterThan(0);
    expect(afterChunk).toBeLessThan(10);

    harness.engine.handle({ type: 'pause', requestId: 1 });
    harness.drain();
    expect(harness.engine.stateForDiagnostics!.step).toBe(afterChunk);

    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.runOneChunk();
    const afterResume = harness.engine.stateForDiagnostics!.step;
    expect(afterResume).toBeGreaterThan(afterChunk);

    harness.engine.handle({ type: 'cancel', requestId: 1 });
    harness.drain();
    expect(harness.engine.stateForDiagnostics!.step).toBe(afterResume);
    const statuses = harness.events.flatMap((event) =>
      event.type === 'progress' ? [event.status] : [],
    );
    expect(statuses).toContain('paused');
    expect(statuses).toContain('cancelled');

    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();
    expect(harness.engine.stateForDiagnostics!.step).toBe(10);
  }, 60_000);

  it('applies process edits to subsequently computed steps', () => {
    const harness = makeHarness();
    init(harness, {
      durationMyr: 5,
      process: defaultProcess({ motionAlpha: 0 }),
    });
    harness.engine.handle({
      type: 'edit',
      requestId: 1,
      edit: {
        kind: 'process',
        settings: defaultProcess({ motionAlpha: 1, hotspotCount: 2 }),
      },
    });
    const state = harness.engine.stateForDiagnostics!;
    expect(state.config.motionAlpha).toBe(1);
    expect(state.hotspots.count).toBe(2);
    expect(harness.events.some((event) => event.type === 'metadata')).toBe(
      true,
    );
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();
    expect(state.step).toBe(5);
  }, 60_000);

  it('rejects invalid checkpoint commands and stale requests', () => {
    const harness = makeHarness();
    init(harness, { durationMyr: 5 });
    // Step 2 has not been computed yet.
    harness.engine.handle({ type: 'seek', requestId: 1, timeMyr: 2 });
    harness.engine.handle({
      type: 'loadCheckpoint',
      requestId: 1,
      checkpoint: new ArrayBuffer(0),
    });
    harness.engine.handle({ type: 'run', requestId: 99 });
    const errors = harness.events.flatMap((event) =>
      event.type === 'error' ? [event.message] : [],
    );
    expect(errors).toHaveLength(3);
    expect(errors[0]).toMatch(/not been computed/);
    expect(errors[2]).toMatch(/Stale/);
  }, 60_000);
});
