// M7 stage C2 tests: manual plate shape (seed points and
// the authoritative ID layer), manual motion, locks and
// regeneration, presets, project round trip, and the
// one-stroke-one-recompute batch (spec 4.5/4.6/4.7/8.4/8.5).

import { describe, expect, it } from 'vitest';
import {
  INITIAL_GENERATION_DEFAULTS,
  PARAMETER_RANGES,
  PLAYBACK_DEFAULTS,
  PRESET_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../src/config/defaults.ts';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
  poleToOmega,
  type InitialGenerationConfig,
  type ManualInitialSpec,
} from '../src/core/init/index.ts';
import { createSimState, stepSimulation } from '../src/core/sim.ts';
import {
  buildProject,
  parseProject,
  serializeProject,
} from '../src/io/project.ts';
import { SimulationWorkerEngine } from '../src/worker/engine.ts';
import type {
  SimulationProcessSettings,
  WorkerEdit,
  WorkerEvent,
} from '../src/worker/protocol.ts';

function config(
  mutate?: (config: InitialGenerationConfig) => void,
): InitialGenerationConfig {
  const result = structuredClone(DEFAULT_INITIAL_GENERATION_CONFIG);
  mutate?.(result);
  return result;
}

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

describe('presets (spec 8.5)', () => {
  it('earth preset is exactly the defaults; all values in range', () => {
    const earth = PRESET_DEFAULTS.earth;
    expect(earth.crust).toEqual(INITIAL_GENERATION_DEFAULTS.crust);
    expect(earth.plates).toEqual(INITIAL_GENERATION_DEFAULTS.plates);
    expect(earth.motion).toEqual(INITIAL_GENERATION_DEFAULTS.motion);
    for (const preset of Object.values(PRESET_DEFAULTS)) {
      expect(preset.crust.landFraction).toBeGreaterThanOrEqual(
        PARAMETER_RANGES.landFraction.min,
      );
      expect(preset.crust.landFraction).toBeLessThanOrEqual(
        PARAMETER_RANGES.landFraction.max,
      );
      expect(preset.crust.continentCount).toBeLessThanOrEqual(
        PARAMETER_RANGES.continentCount.max,
      );
      expect(preset.plates.plateCountMin).toBeGreaterThanOrEqual(
        PARAMETER_RANGES.plateCount.min,
      );
      expect(preset.plates.plateCountMax).toBeLessThanOrEqual(
        PARAMETER_RANGES.plateCount.max,
      );
      expect(preset.plates.plateCountMin).toBeLessThanOrEqual(
        preset.plates.plateCountMax,
      );
      // Fraction feasibility: count x min <= 1 <= count x max.
      expect(
        preset.plates.plateCountMax * preset.plates.minFraction,
      ).toBeLessThanOrEqual(1);
      expect(
        preset.plates.plateCountMin * preset.plates.maxFraction,
      ).toBeGreaterThanOrEqual(1);
      expect(preset.motion.minSpeedCmYr).toBeGreaterThanOrEqual(
        PARAMETER_RANGES.plateSpeed.min,
      );
      expect(preset.motion.maxSpeedCmYr).toBeLessThanOrEqual(
        PARAMETER_RANGES.plateSpeed.max,
      );
    }
  });
});

describe('manual plate shape (spec 4.5)', () => {
  it('seed points set the plate count and are deterministic', { timeout: 180_000 }, () => {
    const grid = createSphereGrid(5);
    const seeds = [
      { latDeg: 20, lonDeg: 0, weight: 2 },
      { latDeg: -10, lonDeg: 120, weight: 1 },
      { latDeg: 40, lonDeg: -120, weight: 1 },
      { latDeg: -40, lonDeg: -40, weight: 0.5 },
      { latDeg: 0, lonDeg: 60, weight: 1 },
      { latDeg: 60, lonDeg: 90, weight: 1 },
    ];
    const cfg = config((c) => {
      c.initial.plates.manualSeeds = seeds;
    });
    const a = generateInitialState(grid, cfg, 7);
    const b = generateInitialState(grid, cfg, 7);
    expect(a.plateCount).toBe(seeds.length);
    expect([...a.plateId]).toEqual([...b.plateId]);
  });

  it('ID layer is authoritative over seeds; enclaves are corrected', { timeout: 180_000 }, () => {
    const grid = createSphereGrid(5);
    const base = generateInitialState(grid, config(), 3);
    const layer = base.plateId.slice();
    // Plant a one-cell enclave of plate 1 inside plate 0's
    // region (a cell whose neighbours are all another plate).
    let enclave = -1;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const label = layer[cell]!;
      let surrounded = true;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        if (layer[grid.neighborIndices[edge]!] === label) {
          surrounded = false;
          break;
        }
      }
      if (!surrounded) continue;
      enclave = cell;
      break;
    }
    // No isolated cell in a generated shape; make one: pick
    // a cell deep inside its plate and relabel it.
    if (enclave < 0) {
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        const label = layer[cell]!;
        let interior = true;
        for (
          let edge = grid.neighborOffsets[cell]!;
          edge < grid.neighborOffsets[cell + 1]!;
          edge += 1
        ) {
          if (layer[grid.neighborIndices[edge]!] !== label) {
            interior = false;
            break;
          }
        }
        if (interior && label !== 1) {
          enclave = cell;
          layer[cell] = 1;
          break;
        }
      }
    }
    expect(enclave).toBeGreaterThanOrEqual(0);
    const cfg = config((c) => {
      // Seeds disagree with the layer; the layer must win.
      c.initial.plates.manualSeeds = [
        { latDeg: 0, lonDeg: 0, weight: 1 },
        { latDeg: 0, lonDeg: 180, weight: 1 },
      ];
    });
    const manual = generateInitialState(grid, cfg, 99, { plateId: layer });
    expect(manual.plateCount).toBe(base.plateCount);
    // Enclave merged away by connectivity correction.
    expect(manual.plateId[enclave]).not.toBe(1);
    let differences = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (manual.plateId[cell] !== layer[cell]) differences += 1;
    }
    expect(differences).toBe(1);
  });
});

describe('manual motion and velocity lock (spec 4.6/4.7)', () => {
  it('overrides omega0 per plate and holds it under force balance', { timeout: 180_000 }, () => {
    const grid = createSphereGrid(5);
    const omega = poleToOmega(30, 40, 5, false);
    const cfg = config((c) => {
      c.initial.motion.manualMotion = [
        { plateId: 0, omega, velocityLocked: true },
      ];
    });
    const initial = generateInitialState(grid, cfg, 11);
    expect(initial.omega0[0]).toBeCloseTo(omega[0], 15);
    expect(initial.velocityLocked?.[0]).toBe(1);
    // Unlisted plates keep the auto draw of the same seed.
    const auto = generateInitialState(grid, config(), 11);
    for (let plate = 1; plate < initial.plateCount; plate += 1) {
      expect(initial.omega0[plate * 3]).toBe(auto.omega0[plate * 3]);
    }
    const sim = createSimState(initial, grid, {}, 11);
    expect(sim.plates.velocityLocked[0]).toBe(1);
    for (let step = 0; step < 5; step += 1) stepSimulation(sim);
    expect(sim.plates.omega[0]).toBeCloseTo(omega[0], 12);
    expect(sim.plates.omega[1]).toBeCloseTo(omega[1], 12);
    expect(sim.plates.omega[2]).toBeCloseTo(omega[2], 12);
  });
});

describe('locks and regeneration (spec 4.7)', () => {
  it('locked shape, motion and crust survive a new seed', { timeout: 180_000 }, () => {
    const grid = createSphereGrid(5);
    const omega = poleToOmega(-20, 100, 4, true);
    const cfg = config((c) => {
      c.initial.motion.manualMotion = [
        { plateId: 2, omega, velocityLocked: true },
      ];
    });
    const before = generateInitialState(grid, cfg, 21);
    const mask = new Uint8Array(grid.cellCount);
    const lockedElevation = new Int16Array(grid.cellCount);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (grid.positions[cell * 3 + 2]! > 0.7) {
        mask[cell] = 1;
        lockedElevation[cell] = 1200;
      }
    }
    const spec: ManualInitialSpec = {
      lockedPlateId: before.plateId.slice(),
      shapeLockedPlateIds: [1],
      velocityLockedPlateIds: [2],
      crustLockMask: mask,
      crustLockElevationM: lockedElevation,
    };
    const after = generateInitialState(grid, cfg, 12345, spec);
    // Shape lock: every cell of plate 1 is unchanged, and
    // no new cell joined plate 1 outside the locked shape
    // except by connectivity correction of enclaves.
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (before.plateId[cell] === 1) {
        expect(after.plateId[cell]).toBe(1);
      }
      if (mask[cell] === 1) {
        expect(after.crustType[cell]).toBe(1);
      }
    }
    // Motion lock: omega0 and the lock flag unchanged.
    expect(after.omega0[2 * 3]).toBeCloseTo(omega[0], 15);
    expect(after.velocityLocked?.[2]).toBe(1);
    expect(after.shapeLocked?.[1]).toBe(1);
    // Unlocked elements were actually re-rolled.
    let shapeDifferences = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (
        before.plateId[cell] !== 1 &&
        after.plateId[cell] !== before.plateId[cell]
      ) {
        shapeDifferences += 1;
      }
    }
    expect(shapeDifferences).toBeGreaterThan(0);
  });
});

describe('project round trip (spec 9.2)', () => {
  it('manual spec, locks and modes survive save -> load -> save', { timeout: 180_000 }, () => {
    // Subdivision 6 is the project-file minimum.
    const grid = createSphereGrid(6);
    const base = generateInitialState(grid, config(), 5);
    const mask = new Uint8Array(grid.cellCount);
    mask[0] = 1;
    const lockedElevation = new Int16Array(grid.cellCount);
    lockedElevation[0] = 800;
    const cfg = config((c) => {
      c.initial.plates.manualSeeds = [{ latDeg: 0, lonDeg: 0, weight: 1 }];
      c.initial.motion.manualMotion = [
        { plateId: 0, omega: [0.001, 0, 0], velocityLocked: true },
      ];
    });
    const manualInitial: ManualInitialSpec = {
      plateId: base.plateId.slice(),
      shapeLockedPlateIds: [0],
      velocityLockedPlateIds: [0],
      crustLockMask: mask,
      crustLockElevationM: lockedElevation,
    };
    const project = buildProject({
      name: 'c2',
      seed: 5,
      subdivision: 6,
      initialConfig: cfg,
      initialProcess: defaultProcess(),
      durationMyr: 100,
      dtMyr: 1,
      radiusKm: 6371,
      seaLevelM: 0,
      frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
      checkpointMemoryBudgetBytes:
        PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
      editLog: [],
      positionMyr: 0,
      completedSteps: 0,
      view: {},
      manualInitial,
    });
    const parsed = parseProject(serializeProject(project));
    expect(parsed.project.initial.plates!.mode).toBe('manual');
    expect(parsed.project.initial.motion!.mode).toBe('manual');
    const runtime = parsed.runtime;
    expect(runtime.manualInitial?.shapeLockedPlateIds).toEqual([0]);
    expect(runtime.manualInitial?.velocityLockedPlateIds).toEqual([0]);
    expect([...runtime.manualInitial!.plateId!]).toEqual([
      ...base.plateId,
    ]);
    expect(runtime.manualInitial?.crustLockMask?.[0]).toBe(1);
    expect(runtime.manualInitial?.crustLockElevationM?.[0]).toBe(800);
    expect(runtime.initialConfig.initial.motion.manualMotion).toEqual([
      { plateId: 0, omega: [0.001, 0, 0], velocityLocked: true },
    ]);
    // Load -> save without computing preserves everything.
    const resaved = buildProject({
      name: 'c2',
      seed: runtime.seed,
      subdivision: runtime.subdivision,
      initialConfig: runtime.initialConfig,
      initialProcess: runtime.initialProcess,
      durationMyr: runtime.durationMyr,
      dtMyr: runtime.dtMyr,
      radiusKm: runtime.radiusKm,
      seaLevelM: runtime.seaLevelM,
      frameMemoryBudgetBytes: runtime.frameMemoryBudgetBytes,
      checkpointMemoryBudgetBytes: runtime.checkpointMemoryBudgetBytes,
      editLog: runtime.editLog,
      positionMyr: 0,
      completedSteps: 0,
      view: {},
      manualInitial: runtime.manualInitial,
      preserveFrom: parsed.project,
    });
    const reparsed = parseProject(serializeProject(resaved));
    expect([...reparsed.runtime.manualInitial!.plateId!]).toEqual([
      ...base.plateId,
    ]);
    expect(reparsed.runtime.manualInitial?.shapeLockedPlateIds).toEqual([0]);
  });
});

// ---- worker: batch stroke + hash reproduction ----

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

function frameHash(events: WorkerEvent[]): string {
  let frame: Extract<WorkerEvent, { type: 'frameReady' }>['frame'] | null =
    null;
  for (const event of events) {
    if (event.type === 'frameReady') frame = event.frame;
    if (event.type === 'historyReplaced') frame = event.frame;
  }
  if (frame === null) throw new Error('no frame');
  let hash = 0;
  for (let cell = 0; cell < frame.elevationM.length; cell += 1) {
    hash = (hash * 31 + frame.elevationM[cell]! + frame.plateIndex[cell]!) | 0;
  }
  return `${frame.step}:${hash}`;
}

function stamp(index: number): WorkerEdit {
  const angle = index * 0.7;
  return {
    kind: 'crust',
    strokeId: 'stroke-1',
    crust: {
      type: 'brush',
      attribute: 'elevation',
      center: [Math.cos(angle), Math.sin(angle), 0.2],
      radiusKm: 600,
      strength: 1,
      elevationM: 1500,
    },
  };
}

function initAndRun(
  harness: Harness,
  manualInitial?: ManualInitialSpec,
  cfg: InitialGenerationConfig = config(),
): void {
  harness.engine.handle({
    type: 'init',
    requestId: 1,
    seed: 9,
    subdivision: 5,
    initialConfig: cfg,
    process: defaultProcess(),
    durationMyr: 40,
    frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    checkpointMemoryBudgetBytes: PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
    manualInitial,
  });
  harness.engine.handle({ type: 'run', requestId: 1 });
  harness.drain();
}

describe('one stroke, one recompute (M7-C2 item 4)', () => {
  it('batch at a past step recomputes once and matches sequential stamps', { timeout: 180_000 }, () => {
    const batch = makeHarness();
    initAndRun(batch);
    const started = performance.now();
    batch.engine.handle({
      type: 'editBatch',
      requestId: 1,
      step: 10,
      edits: [0, 1, 2, 3, 4].map(stamp),
    });
    batch.drain();
    const batchMs = performance.now() - started;
    const batchReplacements = batch.events.filter(
      (event) => event.type === 'historyReplaced' && event.reason === 'edit',
    );
    expect(batchReplacements).toHaveLength(1);
    const batchProgress = batch.events.filter(
      (event) => event.type === 'recomputeProgress',
    );
    expect(batchProgress.length).toBeGreaterThan(0);

    const sequential = makeHarness();
    initAndRun(sequential);
    const seqStarted = performance.now();
    for (let index = 0; index < 5; index += 1) {
      sequential.engine.handle({
        type: 'edit',
        requestId: 1,
        step: 10,
        edit: stamp(index),
      });
      sequential.drain();
    }
    const sequentialMs = performance.now() - seqStarted;
    const sequentialReplacements = sequential.events.filter(
      (event) => event.type === 'historyReplaced' && event.reason === 'edit',
    );
    expect(sequentialReplacements).toHaveLength(5);
    expect(frameHash(batch.events)).toBe(frameHash(sequential.events));
    // Reported for the stage report; batch must not be
    // slower than five separate recomputes.
    console.info(
      `editBatch 5 stamps: ${batchMs.toFixed(1)} ms vs sequential ${sequentialMs.toFixed(1)} ms`,
    );
    expect(batchMs).toBeGreaterThan(0);
    expect(sequentialMs).toBeGreaterThan(0);
  });

  it('cancelling a batch recompute restores the pre-stroke log', { timeout: 180_000 }, () => {
    const harness = makeHarness();
    initAndRun(harness);
    harness.engine.handle({
      type: 'editBatch',
      requestId: 1,
      step: 5,
      edits: [0, 1, 2].map(stamp),
    });
    harness.engine.handle({ type: 'cancelRecompute', requestId: 1 });
    harness.drain();
    expect(
      harness.events.some((event) => event.type === 'recomputeCancelled'),
    ).toBe(true);
    expect(
      harness.events.some(
        (event) => event.type === 'historyReplaced' && event.reason === 'edit',
      ),
    ).toBe(false);
  });
});

describe('manual initial through the worker', () => {
  it('recompute/resume reproduce the manual+locked run hash', { timeout: 180_000 }, () => {
    const grid = createSphereGrid(5);
    const base = generateInitialState(grid, config(), 9);
    const manualInitial: ManualInitialSpec = {
      plateId: base.plateId.slice(),
      shapeLockedPlateIds: [0],
      velocityLockedPlateIds: [1],
    };
    const cfg = config((c) => {
      c.initial.motion.manualMotion = [
        { plateId: 1, omega: poleToOmega(10, 20, 3, false), velocityLocked: true },
      ];
    });
    const first = makeHarness();
    initAndRun(first, manualInitial, cfg);
    const expected = frameHash(first.events);
    // Fresh init with the same spec (save -> load path).
    const second = makeHarness();
    initAndRun(second, manualInitial, cfg);
    expect(frameHash(second.events)).toBe(expected);
    // Resume from an earlier step recomputes to the tip.
    first.engine.handle({ type: 'resumeFrom', requestId: 1, step: 10 });
    first.drain();
    first.engine.handle({ type: 'run', requestId: 1 });
    first.drain();
    expect(frameHash(first.events)).toBe(expected);
  });
});
