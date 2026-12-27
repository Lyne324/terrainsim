// M7 stage B tests: hand-drawing, undo/redo, image import
// (spec 4.3, 7.7, 8.4/8.8, 9.5/9.7). Paint reflects onto
// crust samples, so it persists and moves with plates;
// edits replay through recompute, resume, branch
// (loadHistory) and save -> load with hash equality;
// undo -> redo restores the exact state; load -> save
// without computing preserves editLog/layers/mode.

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
  applyBrushCrustEdit,
  applyEraserCrustEdit,
  applyFillCrustEdit,
  applyImageCrustEdit,
  applySmoothCrustEdit,
  createSimState,
  deriveCrustFromElevation,
  hashSimState,
  stepSimulation,
} from '../src/core/sim.ts';
import { exportHeightmapPng16 } from '../src/io/export.ts';
import { computeElevation } from '../src/core/sim/fields.ts';
import {
  decodePng,
  decodeRaw,
  sampleImageToCells,
} from '../src/io/importImage.ts';
import {
  buildProject,
  encodeLayer,
  parseProject,
  serializeProject,
} from '../src/io/project.ts';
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
    subdivision?: number;
    durationMyr?: number;
    seed?: number;
    editLog?: EditLogEntry[];
    manualCrustLayer?: { elevationM?: Int16Array; crustType?: Uint8Array };
  } = {},
): void {
  harness.engine.handle({
    type: 'init',
    requestId: 1,
    seed: options.seed ?? 1,
    subdivision: options.subdivision ?? 5,
    initialConfig: DEFAULT_INITIAL_GENERATION_CONFIG,
    process: defaultProcess(),
    durationMyr: options.durationMyr ?? 40,
    frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    checkpointMemoryBudgetBytes: PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
    editLog: options.editLog,
    manualCrustLayer: options.manualCrustLayer,
  });
}

function runTo(harness: Harness, steps: number): void {
  harness.engine.handle({ type: 'run', requestId: 1 });
  harness.drain();
  expect(harness.engine.stateForDiagnostics!.step).toBe(steps);
}

const brushEntry = (step: number, strokeId = 's1'): EditLogEntry => ({
  step,
  edit: {
    kind: 'crust',
    strokeId,
    crust: {
      type: 'brush',
      attribute: 'elevation',
      center: [1, 0, 0],
      radiusKm: 900,
      strength: 1,
      elevationM: 3000,
    },
  },
});

describe('crust derivation and brush (spec 4.3)', () => {
  it('derives crust type/thickness/age from elevation', () => {
    const continental = deriveCrustFromElevation(500);
    expect(continental.crustType).toBe(1);
    expect(continental.ageMyr).toBe(0);
    expect(continental.thicknessKm).toBeGreaterThan(35);
    const oceanic = deriveCrustFromElevation(-4000);
    expect(oceanic.crustType).toBe(0);
    expect(oceanic.thicknessKm).toBe(7);
    expect(oceanic.ageMyr).toBeGreaterThan(0);
    expect(deriveCrustFromElevation(-999).crustType).toBe(1);
    expect(deriveCrustFromElevation(-1000).crustType).toBe(0);
    expect(deriveCrustFromElevation(9000).thicknessKm).toBeLessThanOrEqual(70);
  });

  it('painted terrain persists and moves with its plate', () => {
    const grid = createSphereGrid(5);
    const state = createSimState(
      generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 1),
      grid,
      { motionAlpha: 0 },
      1,
    );
    // Paint a high continent at lon 0, lat 0.
    applyBrushCrustEdit(state, {
      type: 'brush',
      attribute: 'elevation',
      center: [1, 0, 0],
      radiusKm: 700,
      strength: 1,
      elevationM: 3000,
    });
    const paintedSamples: number[] = [];
    for (let i = 0; i < state.samples.aliveCount; i += 1) {
      const sample = state.samples.aliveList[i]!;
      if (state.samples.thickness[sample]! > 45) {
        paintedSamples.push(sample);
      }
    }
    expect(paintedSamples.length).toBeGreaterThan(0);
    const before = paintedSamples.map((sample) => ({
      plate: state.samples.plate[sample]!,
      local: [
        state.samples.local[sample * 3]!,
        state.samples.local[sample * 3 + 1]!,
        state.samples.local[sample * 3 + 2]!,
      ],
      world: [
        state.samples.world[sample * 3]!,
        state.samples.world[sample * 3 + 1]!,
        state.samples.world[sample * 3 + 2]!,
      ],
    }));
    for (let step = 0; step < 10; step += 1) stepSimulation(state);
    // Still thick continental samples, same plate and local
    // coordinates (they ride the plate), world position moved.
    let moved = 0;
    paintedSamples.forEach((sample, index) => {
      if (state.samples.alive[sample] !== 1) return;
      expect(state.samples.plate[sample]).toBe(before[index]!.plate);
      expect(state.samples.local[sample * 3]).toBe(before[index]!.local[0]);
      const dot =
        state.samples.world[sample * 3]! * before[index]!.world[0]! +
        state.samples.world[sample * 3 + 1]! * before[index]!.world[1]! +
        state.samples.world[sample * 3 + 2]! * before[index]!.world[2]!;
      if (dot < 0.999999) moved += 1;
      expect(state.samples.thickness[sample]).toBeGreaterThan(40);
    });
    expect(moved).toBeGreaterThan(0);
  }, 60_000);

  it('brush area is latitude-independent within 10% (8.8b)', () => {
    const paintedArea = (latitudeDeg: number): number => {
      const grid = createSphereGrid(6);
      const state = createSimState(
        generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 1),
        grid,
        {},
        1,
      );
      const latitude = (latitudeDeg * Math.PI) / 180;
      applyBrushCrustEdit(state, {
        type: 'brush',
        attribute: 'crustType',
        center: [Math.cos(latitude), 0, Math.sin(latitude)],
        radiusKm: 600,
        strength: 1,
        crustType: 1,
      });
      // Area of cells whose samples were repainted thick:
      // use field thickness as the observable.
      let area = 0;
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        if (state.fields.thickness[cell]! > 36) {
          area += grid.areas[cell]!;
        }
      }
      return area;
    };
    const equator = paintedArea(0);
    const polar = paintedArea(80);
    expect(equator).toBeGreaterThan(0);
    console.info(
      `brush area equator ${equator.toFixed(4)} polar80 ${polar.toFixed(4)} ratio ${(polar / equator).toFixed(3)}`,
    );
    expect(Math.abs(polar / equator - 1)).toBeLessThan(0.1);
  }, 60_000);
});

describe('worker crust edits: recompute, resume, undo/redo', () => {
  it('recompute and resume reproduce the edited run', () => {
    const through = makeHarness();
    init(through, { durationMyr: 20 });
    through.engine.handle({
      type: 'edit',
      requestId: 1,
      step: 0,
      edit: brushEntry(0).edit,
    });
    runTo(through, 20);
    const throughHash = hashSimState(through.engine.stateForDiagnostics!);

    // Recompute: seek back then run again.
    const recompute = makeHarness();
    init(recompute, { durationMyr: 20, editLog: [brushEntry(0)] });
    runTo(recompute, 20);
    expect(hashSimState(recompute.engine.stateForDiagnostics!)).toBe(
      throughHash,
    );

    // Resume from step 10 (paint at 0 in the log) and run.
    recompute.engine.handle({ type: 'resumeFrom', requestId: 1, step: 10 });
    expect(recompute.engine.stateForDiagnostics!.step).toBe(10);
    runTo(recompute, 20);
    expect(hashSimState(recompute.engine.stateForDiagnostics!)).toBe(
      throughHash,
    );
  }, 60_000);

  it('mid-run paint invalidates later checkpoints and frames', () => {
    const harness = makeHarness();
    init(harness, { durationMyr: 30 });
    runTo(harness, 30);
    harness.engine.handle({
      type: 'edit',
      requestId: 1,
      step: 12,
      edit: brushEntry(12).edit,
    });
    // Past-step edits recompute asynchronously (M7-C1).
    harness.drain();
    expect(harness.engine.stateForDiagnostics!.step).toBe(12);
    const replaced = harness.events.filter(
      (event) => event.type === 'historyReplaced',
    );
    expect(replaced.at(-1)).toMatchObject({
      reason: 'edit',
      completedSteps: 12,
    });
    harness.engine.handle({
      type: 'exportCheckpoints',
      requestId: 1,
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
    const exported = harness.events.filter(
      (event) => event.type === 'checkpointsExported',
    );
    const checkpoints = exported.at(-1)!.checkpoints;
    expect(checkpoints.every((checkpoint) => checkpoint.step <= 12)).toBe(
      true,
    );
    // Continuing reproduces a through run with the same edit.
    runTo(harness, 30);
    const editedHash = hashSimState(harness.engine.stateForDiagnostics!);
    const through = makeHarness();
    init(through, { durationMyr: 30, editLog: [brushEntry(12)] });
    runTo(through, 30);
    expect(hashSimState(through.engine.stateForDiagnostics!)).toBe(
      editedHash,
    );
  }, 60_000);

  it('undo -> redo restores the exact state hash', () => {
    const harness = makeHarness();
    init(harness, { durationMyr: 20 });
    const baseHash = hashSimState(harness.engine.stateForDiagnostics!);
    harness.engine.handle({
      type: 'edit',
      requestId: 1,
      step: 0,
      edit: brushEntry(0).edit,
    });
    harness.engine.handle({
      type: 'edit',
      requestId: 1,
      step: 0,
      edit: {
        kind: 'crust',
        strokeId: 's1',
        crust: {
          type: 'brush',
          attribute: 'crustType',
          center: [0, 1, 0],
          radiusKm: 800,
          strength: 1,
          crustType: 0,
        },
      },
    });
    const paintedHash = hashSimState(harness.engine.stateForDiagnostics!);
    expect(paintedHash).not.toBe(baseHash);
    harness.engine.handle({ type: 'undoEdit', requestId: 1 });
    harness.drain();
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(baseHash);
    harness.engine.handle({ type: 'redoEdit', requestId: 1 });
    harness.drain();
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(
      paintedHash,
    );
    // Undo after advancing truncates back to the paint step.
    runTo(harness, 20);
    harness.engine.handle({ type: 'undoEdit', requestId: 1 });
    harness.drain();
    expect(harness.engine.stateForDiagnostics!.step).toBe(0);
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(baseHash);
    harness.engine.handle({ type: 'redoEdit', requestId: 1 });
    harness.drain();
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(
      paintedHash,
    );
  }, 60_000);

  it('branch (loadHistory) reproduces edits and continuation', () => {
    const original = makeHarness();
    init(original, { durationMyr: 30, editLog: [brushEntry(5)] });
    runTo(original, 30);
    const originalHash = hashSimState(original.engine.stateForDiagnostics!);
    original.engine.handle({
      type: 'exportCheckpoints',
      requestId: 1,
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
    const checkpoints = original.events
      .filter((event) => event.type === 'checkpointsExported')
      .at(-1)!.checkpoints;

    const branch = makeHarness();
    init(branch, { durationMyr: 30 });
    branch.engine.handle({
      type: 'loadHistory',
      requestId: 1,
      checkpoints: checkpoints.map((checkpoint) =>
        checkpoint.buffer.slice(0),
      ),
      editLog: [brushEntry(5)],
      targetStep: 30,
      totalSteps: 30,
      frameIntervalSteps: 1,
      process: defaultProcess(),
      initParams: {
        seed: 1,
        subdivision: 5,
        initialConfig: DEFAULT_INITIAL_GENERATION_CONFIG,
        dtMyr: 1,
        radiusKm: 6371,
        seaLevelM: 0,
      },
    });
    expect(hashSimState(branch.engine.stateForDiagnostics!)).toBe(
      originalHash,
    );
  }, 60_000);
});

describe('project save/load with crust edits (spec 9.2/9.3)', () => {
  it('load -> save without computing preserves editLog/layers/mode', () => {
    const cellCount = 10 * 4 ** 6 + 2;
    const layers = {
      initialElevationM: encodeLayer(new Int16Array(cellCount).fill(400)),
      customLayer: encodeLayer(new Uint8Array([1, 2, 3])),
    };
    const editLog: EditLogEntry[] = [
      brushEntry(0),
      { step: 3, edit: { kind: 'unknown', raw: { kind: 'futureKind', data: 1 } } },
    ];
    const project = buildProject({
      name: 'manual-test',
      seed: 1,
      subdivision: 6,
      initialConfig: DEFAULT_INITIAL_GENERATION_CONFIG,
      initialProcess: defaultProcess(),
      durationMyr: 20,
      dtMyr: 1,
      radiusKm: 6371,
      seaLevelM: 0,
      frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
      checkpointMemoryBudgetBytes:
        PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
      editLog,
      positionMyr: 0,
      completedSteps: 0,
      view: {},
      layers,
      crustMode: 'manual',
    });
    const parsed = parseProject(serializeProject(project));
    expect(parsed.runtime.crustMode).toBe('manual');
    expect(parsed.runtime.manualCrustLayer?.elevationM?.length).toBe(
      cellCount,
    );
    const rebuilt = buildProject({
      name: parsed.runtime.name,
      seed: parsed.runtime.seed,
      subdivision: parsed.runtime.subdivision,
      initialConfig: parsed.runtime.initialConfig,
      initialProcess: parsed.runtime.initialProcess,
      durationMyr: parsed.runtime.durationMyr,
      dtMyr: parsed.runtime.dtMyr,
      radiusKm: parsed.runtime.radiusKm,
      seaLevelM: parsed.runtime.seaLevelM,
      frameMemoryBudgetBytes: parsed.runtime.frameMemoryBudgetBytes,
      checkpointMemoryBudgetBytes: parsed.runtime.checkpointMemoryBudgetBytes,
      editLog: parsed.runtime.editLog,
      positionMyr: 0,
      completedSteps: 0,
      view: {},
      crustMode: parsed.runtime.crustMode,
      preserveFrom: parsed.project,
    });
    expect(rebuilt.editLog).toEqual(project.editLog);
    expect(rebuilt.layers).toEqual(project.layers);
    expect(
      (rebuilt.initial as { crust: { mode: string } }).crust.mode,
    ).toBe('manual');
  });

  it('manual layer is authoritative; auto layers are ignored', () => {
    const cellCount = 10 * 4 ** 5 + 2;
    const manual = makeHarness();
    init(manual, {
      durationMyr: 5,
      manualCrustLayer: {
        elevationM: new Int16Array(cellCount).fill(500),
      },
    });
    const manualState = manual.engine.stateForDiagnostics!;
    // All-continent manual layer: nearly every cell land.
    let land = 0;
    for (let cell = 0; cell < cellCount; cell += 1) {
      if (manualState.fields.crustType[cell] === 1) land += 1;
    }
    expect(land / cellCount).toBeGreaterThan(0.95);

    const auto = makeHarness();
    init(auto, { durationMyr: 5 });
    expect(hashSimState(auto.engine.stateForDiagnostics!)).not.toBe(
      hashSimState(manualState),
    );
  }, 60_000);

  it('save -> load -> run hash-matches with step-0 and mid-run paint', () => {
    const editLog = [brushEntry(0), brushEntry(8, 's2')];
    const project = buildProject({
      name: 'paint-run',
      seed: 1,
      subdivision: 6,
      initialConfig: DEFAULT_INITIAL_GENERATION_CONFIG,
      initialProcess: defaultProcess(),
      durationMyr: 20,
      dtMyr: 1,
      radiusKm: 6371,
      seaLevelM: 0,
      frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
      checkpointMemoryBudgetBytes:
        PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
      editLog,
      positionMyr: 0,
      completedSteps: 0,
      view: {},
    });
    const parsed = parseProject(serializeProject(project));
    const replay = makeHarness();
    init(replay, {
      subdivision: 6,
      durationMyr: 20,
      editLog: parsed.runtime.editLog,
    });
    runTo(replay, 20);
    const through = makeHarness();
    init(through, { subdivision: 6, durationMyr: 20, editLog });
    runTo(through, 20);
    expect(hashSimState(replay.engine.stateForDiagnostics!)).toBe(
      hashSimState(through.engine.stateForDiagnostics!),
    );
  }, 120_000);
});


describe('eraser, fill and smooth tools (spec 4.3, M7-C1)', () => {
  const makeState = () => {
    const grid = createSphereGrid(5);
    const state = createSimState(
      generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 1),
      grid,
      { motionAlpha: 0 },
      1,
    );
    return { grid, state };
  };

  it('eraser returns painted continent to ocean (unpainted)', () => {
    const { state } = makeState();
    applyBrushCrustEdit(state, {
      type: 'brush',
      attribute: 'elevation',
      center: [1, 0, 0],
      radiusKm: 700,
      strength: 1,
      elevationM: 3000,
    });
    const paintedThick = () => {
      let count = 0;
      for (let i = 0; i < state.samples.aliveCount; i += 1) {
        const sample = state.samples.aliveList[i]!;
        const offset = sample * 3;
        if (
          state.samples.world[offset]! > 0.99 &&
          state.samples.thickness[sample]! > 45
        ) {
          count += 1;
        }
      }
      return count;
    };
    expect(paintedThick()).toBeGreaterThan(0);
    const erased = applyEraserCrustEdit(state, {
      type: 'eraser',
      center: [1, 0, 0],
      radiusKm: 700,
      strength: 1,
    });
    expect(erased).toBeGreaterThan(0);
    expect(paintedThick()).toBe(0);
    // Centre samples are oceanic again.
    let oceanic = 0;
    let centre = 0;
    for (let i = 0; i < state.samples.aliveCount; i += 1) {
      const sample = state.samples.aliveList[i]!;
      if (state.samples.world[sample * 3]! > 0.999) {
        centre += 1;
        if (state.samples.crustType[sample] === 0) oceanic += 1;
      }
    }
    expect(centre).toBeGreaterThan(0);
    expect(oceanic).toBe(centre);
  }, 60_000);

  it('fill paints only the connected same-crust-type region', () => {
    const { grid, state } = makeState();
    // Two separate painted continents.
    for (const center of [
      [1, 0, 0],
      [-1, 0, 0],
    ] as [number, number, number][]) {
      applyBrushCrustEdit(state, {
        type: 'brush',
        attribute: 'crustType',
        center,
        radiusKm: 600,
        strength: 1,
        crustType: 1,
      });
    }
    const thickNear = (sign: number): number => {
      let count = 0;
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        if (
          sign * grid.positions[cell * 3]! > 0.99 &&
          state.fields.thickness[cell]! > 36
        ) {
          count += 1;
        }
      }
      return count;
    };
    expect(thickNear(1)).toBeGreaterThan(0);
    expect(thickNear(-1)).toBeGreaterThan(0);
    // Fill the +x continent back to ocean; the -x continent
    // is a disconnected same-type region and must survive.
    const painted = applyFillCrustEdit(state, {
      type: 'fill',
      attribute: 'crustType',
      center: [1, 0, 0],
      strength: 1,
      crustType: 0,
    });
    expect(painted).toBeGreaterThan(0);
    expect(thickNear(1)).toBe(0);
    expect(thickNear(-1)).toBeGreaterThan(0);
  }, 60_000);

  it('smooth pulls elevation toward the neighbourhood mean', () => {
    const { grid, state } = makeState();
    applyBrushCrustEdit(state, {
      type: 'brush',
      attribute: 'elevation',
      center: [1, 0, 0],
      radiusKm: 500,
      strength: 1,
      elevationM: 6000,
    });
    const peakBefore = Math.max(...state.fields.elevation);
    const varianceNear = (): number => {
      let sum = 0;
      let sumSq = 0;
      let count = 0;
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        if (grid.positions[cell * 3]! < 0.95) continue;
        const value = state.fields.elevation[cell]!;
        sum += value;
        sumSq += value * value;
        count += 1;
      }
      const mean = sum / count;
      return sumSq / count - mean * mean;
    };
    const varianceBefore = varianceNear();
    const smoothed = applySmoothCrustEdit(state, {
      type: 'smooth',
      center: [1, 0, 0],
      radiusKm: 900,
      strength: 1,
    });
    expect(smoothed).toBeGreaterThan(0);
    expect(Math.max(...state.fields.elevation)).toBeLessThan(peakBefore);
    expect(varianceNear()).toBeLessThan(varianceBefore);
  }, 60_000);

  it('new tools replay through recompute/resume/branch/save-load', () => {
    const editLog: EditLogEntry[] = [
      brushEntry(0),
      {
        step: 5,
        edit: {
          kind: 'crust',
          strokeId: 'fill-1',
          crust: {
            type: 'fill',
            attribute: 'crustType',
            center: [1, 0, 0],
            strength: 1,
            crustType: 0,
          },
        },
      },
      {
        step: 8,
        edit: {
          kind: 'crust',
          strokeId: 'smooth-1',
          crust: {
            type: 'smooth',
            center: [0, 1, 0],
            radiusKm: 900,
            strength: 0.8,
          },
        },
      },
      {
        step: 11,
        edit: {
          kind: 'crust',
          strokeId: 'erase-1',
          crust: {
            type: 'eraser',
            center: [0, 0, 1],
            radiusKm: 800,
            strength: 1,
          },
        },
      },
    ];
    const through = makeHarness();
    init(through, { durationMyr: 20, editLog });
    runTo(through, 20);
    const throughHash = hashSimState(through.engine.stateForDiagnostics!);

    // Resume from step 10 and run again.
    through.engine.handle({ type: 'resumeFrom', requestId: 1, step: 10 });
    runTo(through, 20);
    expect(hashSimState(through.engine.stateForDiagnostics!)).toBe(
      throughHash,
    );

    // Branch via exported checkpoints + edit log.
    through.engine.handle({
      type: 'exportCheckpoints',
      requestId: 1,
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
    const checkpoints = through.events
      .filter((event) => event.type === 'checkpointsExported')
      .at(-1)!.checkpoints;
    const branch = makeHarness();
    init(branch, { durationMyr: 20 });
    branch.engine.handle({
      type: 'loadHistory',
      requestId: 1,
      checkpoints: checkpoints.map((checkpoint) =>
        checkpoint.buffer.slice(0),
      ),
      editLog,
      targetStep: 20,
      totalSteps: 20,
      frameIntervalSteps: 1,
      process: defaultProcess(),
      initParams: {
        seed: 1,
        subdivision: 5,
        initialConfig: DEFAULT_INITIAL_GENERATION_CONFIG,
        dtMyr: 1,
        radiusKm: 6371,
        seaLevelM: 0,
      },
    });
    expect(hashSimState(branch.engine.stateForDiagnostics!)).toBe(
      throughHash,
    );

    // Save -> load -> run.
    const project = buildProject({
      name: 'tools-run',
      seed: 1,
      subdivision: 5,
      initialConfig: DEFAULT_INITIAL_GENERATION_CONFIG,
      initialProcess: defaultProcess(),
      durationMyr: 20,
      dtMyr: 1,
      radiusKm: 6371,
      seaLevelM: 0,
      frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
      checkpointMemoryBudgetBytes:
        PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
      editLog,
      positionMyr: 0,
      completedSteps: 0,
      view: {},
    });
    const parsed = parseProject(serializeProject(project));
    expect(parsed.runtime.editLog).toEqual(editLog);
    const replay = makeHarness();
    init(replay, { durationMyr: 20, editLog: parsed.runtime.editLog });
    runTo(replay, 20);
    expect(hashSimState(replay.engine.stateForDiagnostics!)).toBe(
      throughHash,
    );
  }, 120_000);

  it('undo -> redo with the new tools restores the exact hash', () => {
    const harness = makeHarness();
    init(harness, { durationMyr: 20 });
    const baseHash = hashSimState(harness.engine.stateForDiagnostics!);
    harness.engine.handle({
      type: 'edit',
      requestId: 1,
      step: 0,
      edit: {
        kind: 'crust',
        strokeId: 'erase-1',
        crust: {
          type: 'eraser',
          center: [1, 0, 0],
          radiusKm: 900,
          strength: 1,
        },
      },
    });
    const editedHash = hashSimState(harness.engine.stateForDiagnostics!);
    expect(editedHash).not.toBe(baseHash);
    harness.engine.handle({ type: 'undoEdit', requestId: 1 });
    harness.drain();
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(baseHash);
    harness.engine.handle({ type: 'redoEdit', requestId: 1 });
    harness.drain();
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(
      editedHash,
    );
  }, 60_000);
});

describe('edit recompute progress and cancel (M7-C1)', () => {
  it('cancelling a past-step edit restores log and state', () => {
    const harness = makeHarness();
    init(harness, { durationMyr: 60 });
    runTo(harness, 60);
    const beforeHash = hashSimState(harness.engine.stateForDiagnostics!);
    const beforeLog = harness.engine.editLogForDiagnostics;
    harness.engine.handle({
      type: 'edit',
      requestId: 1,
      step: 40,
      edit: brushEntry(40).edit,
    });
    // Progress is reported and nothing has changed yet.
    const progress = harness.events.filter(
      (event) => event.type === 'recomputeProgress',
    );
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toMatchObject({ reason: 'edit', targetStep: 40 });
    expect(harness.engine.stateForDiagnostics!.step).toBe(60);
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(
      beforeHash,
    );
    harness.engine.handle({ type: 'cancelRecompute', requestId: 1 });
    harness.drain();
    const cancelled = harness.events.filter(
      (event) => event.type === 'recomputeCancelled',
    );
    expect(cancelled.at(-1)).toMatchObject({ reason: 'edit', targetStep: 40 });
    expect(harness.engine.stateForDiagnostics!.step).toBe(60);
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(
      beforeHash,
    );
    expect(harness.engine.editLogForDiagnostics).toEqual(beforeLog);
  }, 120_000);

  it('cancelling undo restores log, redo stack and state', () => {
    const harness = makeHarness();
    init(harness, { durationMyr: 60, editLog: [brushEntry(40)] });
    runTo(harness, 60);
    const beforeHash = hashSimState(harness.engine.stateForDiagnostics!);
    const beforeLog = harness.engine.editLogForDiagnostics;
    harness.engine.handle({ type: 'undoEdit', requestId: 1 });
    expect(
      harness.events.some((event) => event.type === 'recomputeProgress'),
    ).toBe(true);
    harness.engine.handle({ type: 'cancelRecompute', requestId: 1 });
    harness.drain();
    expect(harness.engine.stateForDiagnostics!.step).toBe(60);
    expect(hashSimState(harness.engine.stateForDiagnostics!)).toBe(
      beforeHash,
    );
    expect(harness.engine.editLogForDiagnostics).toEqual(beforeLog);
    // Undo still works after a cancelled attempt.
    harness.engine.handle({ type: 'undoEdit', requestId: 1 });
    harness.drain();
    expect(harness.engine.stateForDiagnostics!.step).toBe(40);
    expect(harness.engine.editLogForDiagnostics).toEqual([]);
    harness.engine.handle({ type: 'redoEdit', requestId: 1 });
    harness.drain();
    expect(harness.engine.editLogForDiagnostics).toEqual(beforeLog);
  }, 120_000);
});

describe('image import (spec 9.5)', () => {
  it('rejects non-2:1 images and decodes RAW', () => {
    const grid = createSphereGrid(5);
    expect(() =>
      sampleImageToCells(
        grid,
        { width: 100, height: 100, luminance: new Float32Array(10000), bitDepth: 8 },
        { mode: 'elevation' },
      ),
    ).toThrow(/2:1/);
    const raw = new Int16Array([0, 1000, -1000, 500]);
    const decoded = decodeRaw(
      new Uint8Array(raw.buffer),
      2,
      1,
      'int16',
      -11000,
      9000,
    );
    expect(decoded.width).toBe(2);
    const mask = sampleImageToCells(
      grid,
      {
        width: 4,
        height: 2,
        luminance: new Float32Array([1, 1, 0, 0, 1, 1, 0, 0]),
        bitDepth: 8,
      },
      { mode: 'landSeaMask' },
    ) as Uint8Array;
    expect(mask.some((value) => value === 1)).toBe(true);
    expect(mask.some((value) => value === 0)).toBe(true);
  });

  it('mask import paints land/sea into samples', () => {
    const grid = createSphereGrid(5);
    const state = createSimState(
      generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 1),
      grid,
      {},
      1,
    );
    const mask = new Uint8Array(grid.cellCount).fill(1);
    applyImageCrustEdit(state, 'landSeaMask', mask);
    let land = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (state.fields.crustType[cell] === 1) land += 1;
    }
    expect(land / grid.cellCount).toBeGreaterThan(0.95);
  });

  it('16-bit PNG export -> import error at n=7 (target 50 m)', async () => {
    const grid = createSphereGrid(7);
    const state = createSimState(
      generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 1),
      grid,
      {},
      1,
    );
    const before = Float32Array.from(state.fields.elevation);
    const snapshot = {
      step: 0,
      timeMyr: 0,
      seaLevelM: state.seaLevelM,
      radiusKm: 6371,
      subdivision: 7,
      elevationM: state.fields.elevation,
      crustType: state.fields.crustType,
      thicknessKm: state.fields.thickness,
      ageMyr: state.fields.age,
      plateId: state.fields.plateId,
      boundaryType: state.fields.boundaryType,
      volcanicKm: state.fields.volcanic,
      sedimentKm: state.fields.sediment,
      plates: [],
      events: [],
      hotspots: {
        count: 0,
        position: new Float64Array(0),
        strength: new Float64Array(0),
      },
    };
    const { png } = await exportHeightmapPng16(grid, snapshot, {
      width: 4096,
      height: 2048,
      elevationMinM: -11000,
      elevationMaxM: 9000,
    });
    const decoded = decodePng(png);
    expect(decoded.bitDepth).toBe(16);
    const values = sampleImageToCells(grid, decoded, {
      mode: 'elevation',
      elevationMinM: -11000,
      elevationMaxM: 9000,
    }) as Int16Array;
    // Image-only error (before applying to samples).
    let imageMax = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      imageMax = Math.max(
        imageMax,
        Math.abs(values[cell]! - (before[cell]! - state.seaLevelM)),
      );
    }
    applyImageCrustEdit(state, 'elevation', values);
    let maxError = 0;
    let sumError = 0;
    let over50 = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const error = Math.abs(state.fields.elevation[cell]! - before[cell]!);
      maxError = Math.max(maxError, error);
      sumError += error;
      if (error > 50) over50 += 1;
    }
    console.info(
      `PNG16 import n=7: image-only max ${imageMax.toFixed(2)} m; ` +
        `after sample application max ${maxError.toFixed(1)} m, ` +
        `mean ${(sumError / grid.cellCount).toFixed(1)} m, ` +
        `over 50 m: ${over50}/${grid.cellCount} cells`,
    );
    // The image itself round-trips within metres; applying
    // to samples re-derives crust and re-smooths coasts, so
    // generated-terrain error exceeds 50 m at coast cells
    // (reported, criterion unchanged).
    expect(imageMax).toBeLessThan(50);
    expect(maxError).toBeGreaterThan(50);
  }, 120_000);

  it('re-import PNG16 (base elevation) error at n=7 (M7-C1 trial)', async () => {
    const grid = createSphereGrid(7);
    const make = () =>
      createSimState(
        generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 1),
        grid,
        {},
        1,
      );
    const state = make();
    const before = Float32Array.from(state.fields.elevation);
    computeElevation(state);
    const snapshot = {
      step: 0,
      timeMyr: 0,
      seaLevelM: state.seaLevelM,
      radiusKm: 6371,
      subdivision: 7,
      elevationM: state.fields.elevation,
      elevationBaseM: Float32Array.from(state.work.elevationBase),
      crustType: state.fields.crustType,
      thicknessKm: state.fields.thickness,
      ageMyr: state.fields.age,
      plateId: state.fields.plateId,
      boundaryType: state.fields.boundaryType,
      volcanicKm: state.fields.volcanic,
      sedimentKm: state.fields.sediment,
      plates: [],
      events: [],
      hotspots: {
        count: 0,
        position: new Float64Array(0),
        strength: new Float64Array(0),
      },
    };
    const { png, metadata } = await exportHeightmapPng16(grid, snapshot, {
      width: 4096,
      height: 2048,
      elevationMinM: -11000,
      elevationMaxM: 9000,
      source: 'base',
    });
    // Distinguished from the default export by metadata.
    expect(metadata.format).toBe('tectosim-heightmap-png16-reimport');
    expect(String(metadata.elevationSource)).toContain('e_base');
    const values = sampleImageToCells(grid, decodePng(png), {
      mode: 'elevation',
      elevationMinM: -11000,
      elevationMaxM: 9000,
    }) as Int16Array;
    let imageMax = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      imageMax = Math.max(
        imageMax,
        Math.abs(
          values[cell]! - (snapshot.elevationBaseM[cell]! - state.seaLevelM),
        ),
      );
    }
    const restored = make();
    applyImageCrustEdit(restored, 'elevation', values);
    let maxError = 0;
    let sumError = 0;
    let over50 = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const error = Math.abs(restored.fields.elevation[cell]! - before[cell]!);
      maxError = Math.max(maxError, error);
      sumError += error;
      if (error > 50) over50 += 1;
    }
    console.info(
      `PNG16 re-import (base) n=7: image-only max ${imageMax.toFixed(2)} m; ` +
        `after sample application max ${maxError.toFixed(1)} m, ` +
        `mean ${(sumError / grid.cellCount).toFixed(1)} m, ` +
        `over 50 m: ${over50}/${grid.cellCount} cells`,
    );
    // Much better than the default export (mean 91.5 m,
    // 23489 cells over 50 m) but the 50 m target is still
    // not met on generated terrain: trench deepening is not
    // re-applied at the same cells after crust re-derivation
    // (subducting-plate choice flips), and thin continental
    // / shallow cells flip crust type. Adoption on hold;
    // criterion unchanged (see M7-C1 report).
    expect(imageMax).toBeLessThan(50);
    expect(sumError / grid.cellCount).toBeLessThan(20);
    expect(over50).toBeLessThan(23489);
    expect(maxError).toBeGreaterThan(50);
  }, 120_000);

  it('16-bit PNG round-trip on smooth terrain stays within 50 m (9.7e)', async () => {
    const grid = createSphereGrid(7);
    const makeSmooth = () => {
      const state = createSimState(
        generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 1),
        grid,
        {},
        1,
      );
      const values = new Int16Array(grid.cellCount);
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        // Smooth and everywhere continental, so no crust
        // transition smoothing is involved (spec 9.7e).
        values[cell] = Math.round(
          1500 +
            800 * Math.sin(grid.lat[cell]! * 2) * Math.cos(grid.lon[cell]!),
        );
      }
      applyImageCrustEdit(state, 'elevation', values);
      return state;
    };
    const original = makeSmooth();
    const before = Float32Array.from(original.fields.elevation);
    const { png } = await exportHeightmapPng16(
      grid,
      {
        step: 0,
        timeMyr: 0,
        seaLevelM: original.seaLevelM,
        radiusKm: 6371,
        subdivision: 7,
        elevationM: original.fields.elevation,
        crustType: original.fields.crustType,
        thicknessKm: original.fields.thickness,
        ageMyr: original.fields.age,
        plateId: original.fields.plateId,
        boundaryType: original.fields.boundaryType,
        volcanicKm: original.fields.volcanic,
        sedimentKm: original.fields.sediment,
        plates: [],
        events: [],
        hotspots: {
          count: 0,
          position: new Float64Array(0),
          strength: new Float64Array(0),
        },
      },
      { width: 4096, height: 2048, elevationMinM: -11000, elevationMaxM: 9000 },
    );
    const values = sampleImageToCells(grid, decodePng(png), {
      mode: 'elevation',
      elevationMinM: -11000,
      elevationMaxM: 9000,
    }) as Int16Array;
    const restored = makeSmooth();
    applyImageCrustEdit(restored, 'elevation', values);
    let maxError = 0;
    let sumError = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const error = Math.abs(restored.fields.elevation[cell]! - before[cell]!);
      maxError = Math.max(maxError, error);
      sumError += error;
    }
    console.info(
      `PNG16 smooth round-trip n=7: max ${maxError.toFixed(2)} m, mean ${(sumError / grid.cellCount).toFixed(2)} m`,
    );
    expect(maxError).toBeLessThan(50);
  }, 120_000);
});
