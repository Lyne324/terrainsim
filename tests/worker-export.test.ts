// M7 stage A worker export state (spec 9.4): full fields
// at an arbitrary computed step, recomputed from the
// nearest checkpoint with edit-log replay (frames do not
// retain thickness/age), without disturbing the main
// computation; progress and cancellation.

import { describe, expect, it } from 'vitest';
import {
  PLAYBACK_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../src/config/defaults.ts';
import { DEFAULT_INITIAL_GENERATION_CONFIG } from '../src/core/init/index.ts';
import { hashSimState } from '../src/core/sim.ts';
import { SimulationWorkerEngine } from '../src/worker/engine.ts';
import type {
  ExportSnapshot,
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
  drainUntilStep: (step: number) => void;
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
    drainUntilStep: (step) => {
      while (
        queue.length > 0 &&
        (engine.stateForDiagnostics?.step ?? 0) < step
      ) {
        queue.shift()!();
      }
    },
  };
}

function initAndRun(harness: Harness, durationMyr: number): void {
  harness.engine.handle({
    type: 'init',
    requestId: 1,
    seed: 2,
    subdivision: 5,
    initialConfig: structuredClone(DEFAULT_INITIAL_GENERATION_CONFIG),
    process: defaultProcess(),
    durationMyr,
    frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    checkpointMemoryBudgetBytes: PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
  });
  harness.engine.handle({ type: 'run', requestId: 1 });
}

function exportSnapshots(harness: Harness): ExportSnapshot[] {
  return harness.events
    .filter((event) => event.type === 'exportReady')
    .map((event) => (event as { snapshot: ExportSnapshot }).snapshot);
}

describe('worker exportState', () => {
  it('recomputes full fields at an arbitrary computed step', () => {
    const harness = makeHarness();
    initAndRun(harness, 20);
    harness.drainUntilStep(8);
    harness.engine.handle({
      type: 'edit',
      requestId: 1,
      edit: {
        kind: 'process',
        settings: { ...defaultProcess(), erosionCoefficientK: 0 },
      },
    });
    harness.drain();
    expect(harness.engine.stateForDiagnostics?.step).toBe(20);
    const tipHash = hashSimState(harness.engine.stateForDiagnostics!);

    harness.engine.handle({ type: 'exportState', requestId: 1, step: 7 });
    harness.drain();
    harness.engine.handle({ type: 'exportState', requestId: 1, step: 20 });
    harness.drain();

    const [at7, at20] = exportSnapshots(harness);
    expect(at7?.step).toBe(7);
    expect(at20?.step).toBe(20);
    // Fields frames do not retain are present and sane.
    expect(at7!.thicknessKm.length).toBe(at7!.elevationM.length);
    expect(at7!.ageMyr.length).toBe(at7!.elevationM.length);
    expect(Math.max(...at7!.thicknessKm)).toBeGreaterThan(7);
    expect(at7!.plates.length).toBeGreaterThan(0);
    const areaSum = at7!.plates.reduce(
      (sum, plate) => sum + plate.areaFraction,
      0,
    );
    expect(areaSum).toBeCloseTo(1, 5);
    // Export at the tip matches the main state fields, and
    // exporting did not disturb computation.
    const fields = harness.engine.stateForDiagnostics!.fields;
    expect(at20!.elevationM).toEqual(fields.elevation);
    expect(at20!.thicknessKm).toEqual(fields.thickness);
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(tipHash);
    expect(
      harness.events.some((event) => event.type === 'exportProgress'),
    ).toBe(true);
  }, 60_000);

  it('rejects uncomputed steps and supports cancellation', () => {
    const harness = makeHarness();
    initAndRun(harness, 10);
    harness.drain();
    harness.engine.handle({ type: 'exportState', requestId: 1, step: 11 });
    const errors = harness.events.filter((event) => event.type === 'error');
    expect(errors).toHaveLength(1);

    harness.engine.handle({ type: 'exportState', requestId: 1, step: 5 });
    harness.engine.handle({ type: 'cancelExport', requestId: 1 });
    harness.drain();
    expect(
      harness.events.some((event) => event.type === 'exportCancelled'),
    ).toBe(true);
    expect(exportSnapshots(harness)).toHaveLength(0);
  }, 60_000);
});
