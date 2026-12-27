// M7 stage A project files (spec 9.2/9.3, 9.7a-d):
// save -> load -> run reproduces the original run's final
// hash including mid-run edits; unknown fields survive;
// a schema-version-1 file opens through migration; broken
// values warn with JSON paths and degrade to clamped /
// default values without mutating the input.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PLAYBACK_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../src/config/defaults.ts';
import { PROJECT_JSON_SCHEMA } from '../src/config/project-schema.ts';
import { CURRENT_SCHEMA_VERSION } from '../src/config/validate.ts';
import { DEFAULT_INITIAL_GENERATION_CONFIG } from '../src/core/init/index.ts';
import { hashSimState } from '../src/core/sim.ts';
import {
  ProjectFileError,
  buildProject,
  decodeLayer,
  encodeLayer,
  parseProject,
  serializeProject,
  type BuildProjectInput,
} from '../src/io/project.ts';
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

function buildInput(
  overrides: Partial<BuildProjectInput> = {},
): BuildProjectInput {
  return {
    name: 'test-world',
    seed: 7,
    subdivision: 6,
    initialConfig: structuredClone(DEFAULT_INITIAL_GENERATION_CONFIG),
    initialProcess: defaultProcess(),
    durationMyr: 30,
    dtMyr: 1,
    radiusKm: 6371,
    seaLevelM: 0,
    frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    checkpointMemoryBudgetBytes: PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
    editLog: [],
    positionMyr: 0,
    completedSteps: 0,
    view: { mode: '3d', layer: 'elevation' },
    now: '2026-12-26T00:00:00.000Z',
    ...overrides,
  };
}

describe('project file round trip', () => {
  it('preserves unknown fields through build -> serialize -> parse', () => {
    const preserved = parseProject(
      JSON.stringify({
        format: 'tectosim',
        schemaVersion: 2,
        meta: { name: 'old', customMeta: { kept: 1 } },
        seed: 3,
        planet: { radiusKm: 6371, seaLevelM: 0, customPlanet: 'kept' },
        grid: { subdivision: 6 },
        initial: {},
        simulation: { dtMyr: 1, durationMyr: 100, customSim: true },
        editLog: [],
        layers: {
          futureLayer: {
            type: 'uint8',
            length: 3,
            encoding: 'deflate+base64',
            data: encodeLayer(new Uint8Array([1, 2, 3])).data,
            customLayerField: 'kept',
          },
        },
        futureTopLevel: { nested: [1, 2, 3] },
      }),
    ).project;
    const rebuilt = buildProject(
      buildInput({ preserveFrom: preserved, name: 'renamed' }),
    );
    const reparsed = parseProject(serializeProject(rebuilt));
    expect(reparsed.project.futureTopLevel).toEqual({ nested: [1, 2, 3] });
    expect(reparsed.project.meta.customMeta).toEqual({ kept: 1 });
    expect(reparsed.project.meta.name).toBe('renamed');
    expect(
      (reparsed.project.planet as Record<string, unknown>).customPlanet,
    ).toBe('kept');
    expect(
      (reparsed.project.simulation as Record<string, unknown>).customSim,
    ).toBe(true);
    expect(reparsed.project.layers?.futureLayer?.customLayerField).toBe('kept');
    expect(reparsed.runtime.seed).toBe(7);
    expect(reparsed.warnings).toEqual([]);
  });

  it('opens a schema version 1 file through migration (9.7c)', () => {
    const text = readFileSync(
      new URL('./fixtures/project-v1.tectosim.json', import.meta.url),
      'utf8',
    );
    const parsed = parseProject(text);
    expect(parsed.project.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(parsed.runtime.name).toBe('v1-world');
    expect(parsed.runtime.seed).toBe(12345);
    expect(parsed.runtime.subdivision).toBe(6);
    expect(parsed.runtime.initialConfig.initial.crust.landFraction).toBe(0.3);
    expect(parsed.runtime.initialConfig.initial.crust.continentCount).toBe(5);
    expect(parsed.runtime.initialConfig.initial.plates.plateCountMin).toBe(8);
    expect(parsed.runtime.initialConfig.initial.plates.plateCountMax).toBe(14);
    expect(parsed.runtime.initialConfig.initial.plates.sizeVariation).toBe(0.8);
    expect(parsed.runtime.initialConfig.initial.motion.minSpeedCmYr).toBe(1);
    expect(parsed.runtime.initialConfig.initial.motion.maxSpeedCmYr).toBe(10);
    expect(parsed.runtime.initialProcess.motionAlpha).toBe(1);
    expect(parsed.project.futureField).toEqual({ kept: true });
    // And it can be written back as a current file.
    const rewritten = parseProject(serializeProject(parsed.project));
    expect(rewritten.runtime.seed).toBe(12345);
  });

  it('warns with paths and clamps/defaults broken values (9.7d)', () => {
    const input = {
      format: 'tectosim',
      schemaVersion: 2,
      meta: { name: 42 },
      seed: 'not-a-number',
      planet: { radiusKm: 50, seaLevelM: 'high' },
      grid: { subdivision: 99 },
      initial: {
        crust: { mode: 'sideways', params: { landFraction: 5 } },
        plates: { params: { plateCountMin: 15, plateCountMax: 8 } },
        motion: { params: { minSpeedCmYr: 9, maxSpeedCmYr: 2 } },
      },
      simulation: {
        dtMyr: 100,
        durationMyr: -5,
        alpha: 7,
        process: { volcanoEnabled: 'yes', seaLevelMode: 'wobbly' },
      },
      climate: { type: 'monsoon' },
      editLog: [
        { step: 3, edit: { kind: 'futureEdit', payload: 1 } },
        { step: 'x', edit: { kind: 'frameInterval', intervalSteps: 0 } },
        'garbage',
        { step: 1, edit: { kind: 'plateOmega', plateId: 0, omega: [0, 0] } },
      ],
      layers: {
        broken: { type: 'int8', length: -1, encoding: 'zip', data: 5 },
      },
    };
    const snapshot = structuredClone(input);
    const parsed = parseProject(JSON.stringify(input));
    const paths = parsed.warnings.map((warning) => warning.path);
    for (const expected of [
      '$.meta.name',
      '$.seed',
      '$.planet.radiusKm',
      '$.planet.seaLevelM',
      '$.grid.subdivision',
      '$.initial.crust.mode',
      '$.initial.crust.params.landFraction',
      '$.initial.plates.params.plateCountMin',
      '$.initial.motion.params.minSpeedCmYr',
      '$.simulation.dtMyr',
      '$.simulation.durationMyr',
      '$.simulation.alpha',
      '$.simulation.process.volcanoEnabled',
      '$.simulation.process.seaLevelMode',
      '$.climate.type',
      '$.editLog[0].edit.kind',
      '$.layers.broken.type',
    ]) {
      expect(paths).toContain(expected);
    }
    // Runnable values after repair.
    expect(parsed.runtime.seed).toBe(1);
    expect(parsed.runtime.subdivision).toBe(8);
    expect(parsed.runtime.initialConfig.initial.crust.landFraction).toBe(0.7);
    expect(parsed.runtime.initialConfig.initial.plates.plateCountMin).toBe(8);
    expect(parsed.runtime.initialConfig.initial.plates.plateCountMax).toBe(15);
    expect(parsed.runtime.initialProcess.motionAlpha).toBe(1);
    expect(parsed.runtime.initialProcess.volcanoEnabled).toBe(true);
    // Unknown edit kind preserved in the file and carried
    // through the runtime as a no-op (stage B: load -> save
    // must not lose it); malformed entries dropped.
    expect(parsed.project.editLog).toHaveLength(2);
    expect(parsed.runtime.editLog).toHaveLength(2);
    expect(parsed.runtime.editLog.map((entry) => entry.edit.kind)).toEqual([
      'frameInterval',
      'unknown',
    ]);
    // Input object untouched.
    expect(input).toEqual(snapshot);
  });

  it('rejects unparseable, wrong-format and future-version files', () => {
    expect(() => parseProject('{nope')).toThrow(ProjectFileError);
    expect(() =>
      parseProject(JSON.stringify({ format: 'other', schemaVersion: 2 })),
    ).toThrow(/format/);
    expect(() =>
      parseProject(JSON.stringify({ format: 'tectosim', schemaVersion: 99 })),
    ).toThrow(/newer/);
  });

  it('ships a JSON Schema describing the current version', () => {
    expect(PROJECT_JSON_SCHEMA.$schema).toContain('2020-12');
    expect(PROJECT_JSON_SCHEMA.required).toContain('editLog');
    expect(PROJECT_JSON_SCHEMA.properties.schemaVersion.maximum).toBe(
      CURRENT_SCHEMA_VERSION,
    );
    expect(PROJECT_JSON_SCHEMA.additionalProperties).toBe(true);
  });
});

describe('layers encoding', () => {
  it('round-trips every layer type through deflate + base64', () => {
    const cases = [
      new Int16Array([-3000, 0, 4500]),
      new Uint8Array([0, 1, 255]),
      new Uint16Array([0, 1000, 65535]),
      new Float32Array([0.5, -1.25, 100]),
    ];
    for (const array of cases) {
      const layer = encodeLayer(array);
      expect(layer.encoding).toBe('deflate+base64');
      expect(layer.length).toBe(array.length);
      expect(decodeLayer(layer)).toEqual(array);
    }
  });

  it('rejects corrupt layer data', () => {
    const layer = encodeLayer(new Uint8Array([1, 2, 3]));
    expect(() => decodeLayer({ ...layer, length: 4 })).toThrow(/長さ/);
    expect(() => decodeLayer({ ...layer, data: '!!!' })).toThrow(
      ProjectFileError,
    );
  });
});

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

describe('save -> load -> run reproduction (9.7a)', () => {
  it('final hash matches the original edited run', () => {
    const process = defaultProcess();
    const original = makeHarness();
    original.engine.handle({
      type: 'init',
      requestId: 1,
      seed: 7,
      subdivision: 6,
      initialConfig: structuredClone(DEFAULT_INITIAL_GENERATION_CONFIG),
      process,
      durationMyr: 30,
      frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
      checkpointMemoryBudgetBytes:
        PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
    });
    original.engine.handle({ type: 'run', requestId: 1 });
    original.drainUntilStep(10);
    const editedProcess = {
      ...process,
      motionAlpha: 0.5,
      erosionCoefficientK: 100,
    };
    original.engine.handle({
      type: 'edit',
      requestId: 1,
      edit: { kind: 'process', settings: editedProcess },
    });
    original.drainUntilStep(15);
    const state = original.engine.stateForDiagnostics!;
    const activePlate = state.plates.active.indexOf(1);
    original.engine.handle({
      type: 'edit',
      requestId: 1,
      edit: {
        kind: 'plateOmega',
        plateId: activePlate,
        omega: [
          state.plates.omega[activePlate * 3]! * 0.5,
          state.plates.omega[activePlate * 3 + 1]! * 0.5,
          state.plates.omega[activePlate * 3 + 2]! * 0.5,
        ],
      },
    });
    original.drain();
    expect(original.engine.stateForDiagnostics?.step).toBe(30);
    const originalHash = hashSimState(original.engine.stateForDiagnostics!);
    const editLog = original.engine.editLogForDiagnostics;
    expect(editLog).toHaveLength(2);

    const project = buildProject(
      buildInput({ initialProcess: process, editLog, completedSteps: 30 }),
    );
    const parsed = parseProject(serializeProject(project));
    expect(parsed.warnings).toEqual([]);
    expect(parsed.runtime.editLog).toEqual(editLog);

    const replay = makeHarness();
    replay.engine.handle({
      type: 'init',
      requestId: 1,
      seed: parsed.runtime.seed,
      subdivision: parsed.runtime.subdivision,
      initialConfig: parsed.runtime.initialConfig,
      process: parsed.runtime.initialProcess,
      durationMyr: parsed.runtime.durationMyr,
      frameMemoryBudgetBytes: parsed.runtime.frameMemoryBudgetBytes,
      checkpointMemoryBudgetBytes: parsed.runtime.checkpointMemoryBudgetBytes,
      editLog: parsed.runtime.editLog,
      dtMyr: parsed.runtime.dtMyr,
      radiusKm: parsed.runtime.radiusKm,
      seaLevelM: parsed.runtime.seaLevelM,
    });
    replay.engine.handle({ type: 'run', requestId: 1 });
    replay.drain();
    expect(replay.engine.stateForDiagnostics?.step).toBe(30);
    expect(hashSimState(replay.engine.stateForDiagnostics!)).toBe(originalHash);
    const errors = replay.events.filter((event) => event.type === 'error');
    expect(errors).toEqual([]);
  }, 120_000);
});
