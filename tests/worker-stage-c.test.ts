// M6 stage C worker tests (spec 7.6/7.7): edits are
// recorded in a step-numbered edit log and replayed by
// recompute, so an edited run reproduces exactly through
// seek, resume-from-here and loadHistory (branch switch /
// persistence restore). Branches are independent: changing
// one history does not change another (7.8e). Discrete
// events are reported for the timeline markers, and seek
// recompute reports progress and can be cancelled.

import { describe, expect, it } from 'vitest';
import {
  PLAYBACK_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../src/config/defaults.ts';
import { DEFAULT_INITIAL_GENERATION_CONFIG } from '../src/core/init/index.ts';
import { hashSimState } from '../src/core/sim.ts';
import { SimulationWorkerEngine } from '../src/worker/engine.ts';
import type {
  EditLogEntry,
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
  drainUntil: (predicate: () => boolean) => void;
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
    drainUntil: (predicate) => {
      while (queue.length > 0 && !predicate()) queue.shift()!();
    },
  };
}

function init(
  harness: Harness,
  options: { subdivision?: number; durationMyr?: number; seed?: number } = {},
): void {
  harness.engine.handle({
    type: 'init',
    requestId: 1,
    seed: options.seed ?? 1,
    subdivision: options.subdivision ?? 5,
    initialConfig: DEFAULT_INITIAL_GENERATION_CONFIG,
    process: defaultProcess(),
    durationMyr: options.durationMyr ?? 160,
    frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    checkpointMemoryBudgetBytes: PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
  });
}

function completedSteps(harness: Harness): number {
  let steps = 0;
  for (const event of harness.events) {
    if (event.type === 'progress') steps = event.completedSteps;
  }
  return steps;
}

function checkpointBuffers(
  harness: Harness,
): { step: number; buffer: ArrayBuffer }[] {
  return harness.events.flatMap((event) =>
    event.type === 'checkpointReady'
      ? [{ step: event.step, buffer: event.checkpoint }]
      : [],
  );
}

describe('worker edit log, resume and branches (stage C)', () => {
  it('replays mid-run edits through seek and resume exactly', () => {
    const harness = makeHarness();
    init(harness, { subdivision: 6, durationMyr: 90 });
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drainUntil(() => completedSteps(harness) >= 30);
    const editStep = harness.engine.stateForDiagnostics!.step;
    expect(editStep).toBeGreaterThanOrEqual(30);
    expect(editStep).toBeLessThan(90);
    harness.engine.handle({
      type: 'edit',
      requestId: 1,
      edit: {
        kind: 'process',
        settings: {
          ...defaultProcess(),
          motionAlpha: 0.3,
          seaLevelMode: 'fixed',
          eventContinentalRiftEnabled: false,
          erosionCoefficientK: 100,
          hotspotCount: defaultProcess().hotspotCount + 3,
          hotspotSeed: 4242,
        },
      },
    });
    const plateId = harness.engine.stateForDiagnostics!.plates.id.find(
      (id, slot) =>
        harness.engine.stateForDiagnostics!.plates.active[slot] === 1 && id > 0,
    )!;
    const omega = harness.engine.stateForDiagnostics!.plates.omega;
    const slot = harness.engine.stateForDiagnostics!.plates.id.indexOf(plateId);
    harness.engine.handle({
      type: 'edit',
      requestId: 1,
      edit: {
        kind: 'plateOmega',
        plateId,
        omega: [
          omega[slot * 3]! * 0.5,
          omega[slot * 3 + 1]! * 0.5,
          omega[slot * 3 + 2]! * 0.5,
        ],
      },
    });
    harness.drain();
    expect(completedSteps(harness)).toBe(90);
    const editedHash = hashSimState(harness.engine.stateForDiagnostics!);
    const log = harness.engine.editLogForDiagnostics;
    expect(log.map((entry) => entry.step)).toEqual([editStep, editStep]);
    const applied = harness.events.flatMap((event) =>
      event.type === 'editApplied' ? [event.entry.step] : [],
    );
    expect(applied).toEqual([editStep, editStep]);

    // Seek into the edited interval: the recomputed frame
    // must equal the frame captured during the original run.
    const originalFrame = harness.events.flatMap((event) =>
      event.type === 'frameReady' && event.frame.step === editStep + 15
        ? [event.frame]
        : [],
    )[0]!;
    harness.events.length = 0;
    harness.engine.handle({
      type: 'seek',
      requestId: 1,
      timeMyr: editStep + 15,
    });
    harness.drain();
    const seekFrame = harness.events.flatMap((event) =>
      event.type === 'seekFrame' ? [event.frame] : [],
    )[0]!;
    expect(seekFrame.elevationM).toEqual(originalFrame.elevationM);
    expect(seekFrame.plateIndex).toEqual(originalFrame.plateIndex);
    // Main state untouched by seek.
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(editedHash);

    // Resume from before the edits and recompute: replaying
    // the log must reproduce the edited run bit for bit.
    harness.engine.handle({ type: 'resumeFrom', requestId: 1, step: 20 });
    expect(harness.engine.stateForDiagnostics!.step).toBe(20);
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(editedHash);
  }, 120_000);

  it('branches are independent and loadHistory restores exactly', () => {
    const harness = makeHarness();
    init(harness, { durationMyr: 160 });
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();
    const originalHash = hashSimState(harness.engine.stateForDiagnostics!);
    const originalCheckpoints = checkpointBuffers(harness).map(
      (checkpoint) => ({
        step: checkpoint.step,
        buffer: checkpoint.buffer.slice(0),
      }),
    );
    const originalLog: EditLogEntry[] = harness.engine.editLogForDiagnostics;

    // Branch: resume at 60, edit, compute a different future.
    harness.engine.handle({ type: 'resumeFrom', requestId: 1, step: 60 });
    harness.engine.handle({
      type: 'edit',
      requestId: 1,
      edit: {
        kind: 'process',
        settings: { ...defaultProcess(), motionAlpha: 0 },
      },
    });
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();
    const branchHash = hashSimState(harness.engine.stateForDiagnostics!);
    expect(branchHash).not.toBe(originalHash);

    // Switching back restores the original history exactly,
    // unaffected by the branch edits (7.8e).
    harness.engine.handle({
      type: 'loadHistory',
      requestId: 1,
      checkpoints: originalCheckpoints.map((checkpoint) =>
        checkpoint.buffer.slice(0),
      ),
      editLog: originalLog,
      targetStep: 160,
      totalSteps: 200,
      frameIntervalSteps: 1,
      process: defaultProcess(),
    });
    expect(harness.engine.stateForDiagnostics!.step).toBe(160);
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(
      originalHash,
    );

    // Continuing the restored history matches an uninterrupted
    // run to the same step (persistence-restore acceptance).
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();
    const continuedHash = hashSimState(harness.engine.stateForDiagnostics!);
    const reference = makeHarness();
    init(reference, { durationMyr: 200 });
    reference.engine.handle({ type: 'run', requestId: 1 });
    reference.drain();
    expect(continuedHash).toBe(
      hashSimState(reference.engine.stateForDiagnostics!),
    );
  }, 120_000);

  it('reports discrete events and seek progress, and cancels seek', () => {
    const harness = makeHarness();
    init(harness, { subdivision: 6, durationMyr: 120, seed: 3 });
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();
    const reported = harness.events.flatMap((event) =>
      event.type === 'eventLog' ? event.events : [],
    );
    expect(reported.length).toBe(
      harness.engine.stateForDiagnostics!.eventLog.count,
    );
    for (const event of reported) {
      expect(event.position).toHaveLength(3);
      expect(event.timeMyr).toBeGreaterThan(0);
    }

    harness.events.length = 0;
    harness.engine.handle({ type: 'seek', requestId: 1, timeMyr: 49 });
    harness.engine.handle({ type: 'cancelSeek', requestId: 1 });
    harness.drain();
    expect(harness.events.some((event) => event.type === 'seekProgress')).toBe(
      true,
    );
    expect(harness.events.some((event) => event.type === 'seekCancelled')).toBe(
      true,
    );
    expect(harness.events.some((event) => event.type === 'seekFrame')).toBe(
      false,
    );
    // Main state still at the tip.
    expect(harness.engine.stateForDiagnostics!.step).toBe(120);
  }, 120_000);

  it('rejects corrupt history without disturbing the running state', () => {
    const harness = makeHarness();
    init(harness, { durationMyr: 60 });
    harness.engine.handle({ type: 'run', requestId: 1 });
    harness.drain();
    const before = hashSimState(harness.engine.stateForDiagnostics!);
    harness.events.length = 0;
    harness.engine.handle({
      type: 'loadHistory',
      requestId: 1,
      checkpoints: [new ArrayBuffer(16)],
      editLog: [],
      targetStep: 60,
      totalSteps: 60,
      frameIntervalSteps: 1,
      process: defaultProcess(),
    });
    expect(harness.events.some((event) => event.type === 'error')).toBe(true);
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(before);
  }, 120_000);
});
