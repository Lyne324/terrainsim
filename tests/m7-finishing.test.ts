// M7 finishing tests: confirmation before discarding the
// computed history, lock toggles without regeneration
// (shape/crust state-only, velocity via the edit log), and
// what regeneration / cancel keeps and drops.

import { describe, expect, it } from 'vitest';
import {
  PLAYBACK_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../src/config/defaults.ts';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
  type ManualInitialSpec,
} from '../src/core/init/index.ts';
import {
  buildProject,
  parseProject,
  serializeProject,
} from '../src/io/project.ts';
import {
  discardConfirmMessage,
  lossDescription,
  shouldProceed,
} from '../src/ui/confirmLoss.ts';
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

describe('discard confirmation (M7 finishing item 1)', () => {
  it('does not prompt when nothing would be lost', () => {
    expect(lossDescription({ completedSteps: 0, editCount: 0 })).toBeNull();
    expect(
      discardConfirmMessage('初期状態の生成', {
        completedSteps: 0,
        editCount: 0,
        eventCount: 0,
      }),
    ).toBeNull();
    let asked = false;
    expect(
      shouldProceed(
        '初期状態の生成',
        { completedSteps: 0, editCount: 0 },
        () => {
          asked = true;
          return false;
        },
      ),
    ).toBe(true);
    expect(asked).toBe(false);
  });

  it('names the computed steps, edits and events that disappear', () => {
    const message = discardConfirmMessage(
      'ロックした要素以外を再生成',
      { completedSteps: 120, editCount: 3, eventCount: 2 },
      'ロックした要素は残ります。',
    );
    expect(message).toContain('ロックした要素以外を再生成');
    expect(message).toContain('計算済みの履歴 120 ステップ');
    expect(message).toContain('編集ログ 3 件');
    expect(message).toContain('イベント記録 2 件');
    expect(message).toContain('ロックした要素は残ります');
    // Step-0 edits alone are still a loss worth confirming.
    expect(
      discardConfirmMessage('初期状態の生成', {
        completedSteps: 0,
        editCount: 1,
      }),
    ).toContain('編集ログ 1 件');
  });

  it('cancel decision is false and confirm is asked exactly once', () => {
    let asks = 0;
    const proceed = shouldProceed(
      'プロジェクトの読み込み',
      { completedSteps: 10, editCount: 1 },
      () => {
        asks += 1;
        return false;
      },
    );
    expect(proceed).toBe(false);
    expect(asks).toBe(1);
  });
});

interface Harness {
  engine: SimulationWorkerEngine;
  events: WorkerEvent[];
  queue: (() => void)[];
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
    queue,
    drain: () => {
      while (queue.length > 0) queue.shift()!();
    },
  };
}

function init(
  harness: Harness,
  requestId: number,
  options: {
    manualInitial?: ManualInitialSpec;
    editLog?: EditLogEntry[];
    durationMyr?: number;
  } = {},
): void {
  harness.engine.handle({
    type: 'init',
    requestId,
    seed: 9,
    subdivision: 5,
    initialConfig: structuredClone(DEFAULT_INITIAL_GENERATION_CONFIG),
    process: defaultProcess(),
    durationMyr: options.durationMyr ?? 30,
    frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    checkpointMemoryBudgetBytes: PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
    manualInitial: options.manualInitial,
    editLog: options.editLog,
  });
}

function runToEnd(harness: Harness, requestId = 1): void {
  harness.engine.handle({ type: 'run', requestId });
  harness.drain();
}

/** Runs until at least `target` steps are computed, then pauses. */
function runUntil(harness: Harness, target: number): number {
  harness.engine.handle({ type: 'run', requestId: 1 });
  let completed = 0;
  while (harness.queue.length > 0 && completed < target) {
    harness.queue.shift()!();
    for (const event of harness.events) {
      if (event.type === 'progress') {
        completed = Math.max(completed, event.completedSteps);
      }
      if (event.type === 'frameReady') {
        completed = Math.max(completed, event.frame.step);
      }
    }
  }
  harness.engine.handle({ type: 'pause', requestId: 1 });
  harness.drain();
  return completed;
}

function lastFrame(events: WorkerEvent[]) {
  let frame: Extract<WorkerEvent, { type: 'frameReady' }>['frame'] | null =
    null;
  for (const event of events) {
    if (event.type === 'frameReady') frame = event.frame;
    if (event.type === 'historyReplaced') frame = event.frame;
    if (event.type === 'ready') frame = event.frame;
  }
  if (frame === null) throw new Error('no frame');
  return frame;
}

function frameHash(events: WorkerEvent[]): string {
  const frame = lastFrame(events);
  let hash = 0;
  for (let cell = 0; cell < frame.elevationM.length; cell += 1) {
    hash = (hash * 31 + frame.elevationM[cell]! + frame.plateIndex[cell]!) | 0;
  }
  return `${frame.step}:${hash}`;
}

describe('velocity lock toggle without regeneration', () => {
  it('keeps history, records the toggle, and replays identically', { timeout: 180_000 }, () => {
    const toggled = makeHarness();
    init(toggled, 1);
    const tip = runUntil(toggled, 10);
    expect(tip).toBeGreaterThanOrEqual(10);
    expect(tip).toBeLessThan(30);
    const framesBefore = toggled.events.filter(
      (event) => event.type === 'frameReady',
    ).length;
    toggled.engine.handle({
      type: 'edit',
      requestId: 1,
      edit: { kind: 'velocityLock', plateId: 1, locked: true },
    });
    const applied = toggled.events.filter(
      (event) => event.type === 'editApplied',
    );
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({
      entry: { step: tip, edit: { kind: 'velocityLock', plateId: 1, locked: true } },
    });
    runToEnd(toggled);
    // History before the toggle was not discarded: frames
    // kept arriving on top of the retained ones.
    expect(
      toggled.events.filter((event) => event.type === 'frameReady').length,
    ).toBeGreaterThan(framesBefore);
    expect(lastFrame(toggled.events).step).toBe(30);

    // Replay from the edit log (project load path) matches.
    const replay = makeHarness();
    init(replay, 1, {
      editLog: [
        { step: tip, edit: { kind: 'velocityLock', plateId: 1, locked: true } },
      ],
    });
    runToEnd(replay);
    expect(frameHash(replay.events)).toBe(frameHash(toggled.events));

    // The locked plate holds its step-0 omega at the tip.
    const ready = toggled.events.find((event) => event.type === 'ready');
    if (ready?.type !== 'ready') throw new Error('no ready event');
    const slot0 = ready.frame.plateIds.indexOf(1);
    const final = lastFrame(toggled.events);
    const slotFinal = final.plateIds.indexOf(1);
    expect(slot0).toBeGreaterThanOrEqual(0);
    expect(slotFinal).toBeGreaterThanOrEqual(0);
    for (let axis = 0; axis < 3; axis += 1) {
      expect(final.omega[slotFinal * 3 + axis]).toBeCloseTo(
        ready.frame.omega[slot0 * 3 + axis]!,
        6,
      );
    }
  });

  it('unlock toggle also replays identically', { timeout: 180_000 }, () => {
    const toggled = makeHarness();
    init(toggled, 1, { manualInitial: { velocityLockedPlateIds: [1] } });
    const tip = runUntil(toggled, 10);
    toggled.engine.handle({
      type: 'edit',
      requestId: 1,
      edit: { kind: 'velocityLock', plateId: 1, locked: false },
    });
    runToEnd(toggled);
    const replay = makeHarness();
    init(replay, 1, {
      manualInitial: { velocityLockedPlateIds: [1] },
      editLog: [
        { step: tip, edit: { kind: 'velocityLock', plateId: 1, locked: false } },
      ],
    });
    runToEnd(replay);
    expect(frameHash(replay.events)).toBe(frameHash(toggled.events));
  });
});

describe('regeneration keeps locks, drops history and edits', () => {
  it('re-init resets steps/edits but the lock spec still applies', { timeout: 180_000 }, () => {
    const manualInitial: ManualInitialSpec = {
      shapeLockedPlateIds: [0],
      velocityLockedPlateIds: [1],
    };
    const harness = makeHarness();
    init(harness, 1, { manualInitial });
    runUntil(harness, 10);
    harness.engine.handle({
      type: 'edit',
      requestId: 1,
      edit: { kind: 'velocityLock', plateId: 2, locked: true },
    });
    runToEnd(harness);
    expect(lastFrame(harness.events).step).toBe(30);

    // Regenerate: a fresh init on the same engine.
    const eventsBefore = harness.events.length;
    init(harness, 2, { manualInitial });
    const ready = harness.events
      .slice(eventsBefore)
      .find((event) => event.type === 'ready');
    if (ready?.type !== 'ready') throw new Error('no ready event');
    expect(ready.frame.step).toBe(0);
    runToEnd(harness, 2);
    // No edit from the previous history is replayed.
    expect(
      harness.events
        .slice(eventsBefore)
        .filter((event) => event.type === 'editApplied'),
    ).toHaveLength(0);

    const fresh = makeHarness();
    init(fresh, 1, { manualInitial });
    runToEnd(fresh);
    expect(frameHash(harness.events.slice(eventsBefore))).toBe(
      frameHash(fresh.events),
    );
  });
});

describe('crust lock recorded without regeneration', () => {
  it('crustLockApplied=false leaves the initial crust untouched', () => {
    const grid = createSphereGrid(5);
    const config = structuredClone(DEFAULT_INITIAL_GENERATION_CONFIG);
    const base = generateInitialState(grid, config, 21);
    const mask = new Uint8Array(grid.cellCount);
    const elevation = new Int16Array(grid.cellCount);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (grid.positions[cell * 3 + 2]! > 0.7) {
        mask[cell] = 1;
        elevation[cell] = 1200;
      }
    }
    const recorded = generateInitialState(grid, config, 21, {
      crustLockMask: mask,
      crustLockElevationM: elevation,
      crustLockApplied: false,
    });
    expect([...recorded.crustType]).toEqual([...base.crustType]);
    expect([...recorded.thickness]).toEqual([...base.thickness]);
    expect([...recorded.age]).toEqual([...base.age]);

    const applied = generateInitialState(grid, config, 21, {
      crustLockMask: mask,
      crustLockElevationM: elevation,
      crustLockApplied: true,
    });
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (mask[cell] === 1) expect(applied.crustType[cell]).toBe(1);
    }
  });

  it('project round trip keeps the flag and velocityLock edits', () => {
    // Subdivision 6 is the project-file minimum.
    const grid = createSphereGrid(6);
    const mask = new Uint8Array(grid.cellCount);
    mask[0] = 1;
    const elevation = new Int16Array(grid.cellCount);
    elevation[0] = 800;
    const project = buildProject({
      name: 'finishing',
      seed: 9,
      subdivision: 6,
      initialConfig: structuredClone(DEFAULT_INITIAL_GENERATION_CONFIG),
      initialProcess: defaultProcess(),
      durationMyr: 30,
      dtMyr: 1,
      radiusKm: 6371,
      seaLevelM: 0,
      frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
      checkpointMemoryBudgetBytes:
        PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
      editLog: [
        { step: 10, edit: { kind: 'velocityLock', plateId: 1, locked: true } },
        { step: 12, edit: { kind: 'velocityLock', plateId: 1, locked: false } },
      ],
      positionMyr: 0,
      completedSteps: 0,
      view: {},
      manualInitial: {
        shapeLockedPlateIds: [0],
        velocityLockedPlateIds: [],
        crustLockMask: mask,
        crustLockElevationM: elevation,
        crustLockApplied: false,
      },
    });
    const parsed = parseProject(serializeProject(project));
    expect(parsed.runtime.manualInitial?.crustLockApplied).toBe(false);
    expect(parsed.runtime.manualInitial?.crustLockMask?.[0]).toBe(1);
    expect(parsed.runtime.editLog).toEqual([
      { step: 10, edit: { kind: 'velocityLock', plateId: 1, locked: true } },
      { step: 12, edit: { kind: 'velocityLock', plateId: 1, locked: false } },
    ]);
    expect(parsed.warnings).toEqual([]);
  });
});
