// Project files (spec 9.1-9.3, M7 stage A): the small,
// human-readable .tectosim.json that reproduces a run from
// settings + edit log alone.
//
// Reuse vs M6 stage C (no duplicated mechanism): the edit
// log stored here is the worker's step-numbered log
// verbatim (protocol EditLogEntry), replayed by the same
// worker path that seek/resume/loadHistory use; history
// snapshots (playback/history.ts) remain the in-memory /
// IndexedDB unit for frames + checkpoints, and a project
// is derived from the same metadata a snapshot carries
// (seed, subdivision, initial config/process, duration,
// budgets) minus the computed history. Loading a project
// re-initialises the worker with the settings and the edit
// log; computation then reproduces the original run
// (spec 9.7a, same-browser floating point caveat 9.3).
//
// Unknown fields: parseProject returns the validated
// project object itself, and buildProject starts from a
// previously loaded project when one is given, overwriting
// only the known fields it owns. Unknown top-level/nested
// fields and unusable layers therefore survive a
// load -> save round trip (spec 9.7b).

import { deflateSync, inflateSync } from 'fflate';
import {
  CLIMATE_DEFAULTS,
  IO_DEFAULTS,
  PLANET_DEFAULTS,
  PLAYBACK_DEFAULTS,
} from '../config/defaults.ts';
import type { JsonRecord, LayerData, ProjectFile } from '../config/types.ts';
import {
  CURRENT_SCHEMA_VERSION,
  validateProject,
  type ValidationIssue,
} from '../config/validate.ts';
import type { InitialGenerationConfig } from '../core/init/types.ts';
import type {
  EditLogEntry,
  SimulationProcessSettings,
  WorkerEdit,
} from '../worker/protocol.ts';

export class ProjectFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectFileError';
  }
}

/** Runtime settings extracted from a validated project. */
export interface ProjectRuntime {
  name: string;
  seed: number;
  subdivision: number;
  initialConfig: InitialGenerationConfig;
  initialProcess: SimulationProcessSettings;
  durationMyr: number;
  dtMyr: number;
  radiusKm: number;
  seaLevelM: number;
  frameMemoryBudgetBytes: number;
  checkpointMemoryBudgetBytes: number;
  /** Applicable edit-log entries, ascending by step. */
  editLog: EditLogEntry[];
  positionMyr: number;
  completedSteps: number;
  view: JsonRecord;
}

export interface ParsedProject {
  project: ProjectFile;
  warnings: ValidationIssue[];
  runtime: ProjectRuntime;
}

export interface BuildProjectInput {
  name: string;
  seed: number;
  subdivision: number;
  initialConfig: InitialGenerationConfig;
  initialProcess: SimulationProcessSettings;
  durationMyr: number;
  dtMyr: number;
  radiusKm: number;
  seaLevelM: number;
  frameMemoryBudgetBytes: number;
  checkpointMemoryBudgetBytes: number;
  editLog: EditLogEntry[];
  positionMyr: number;
  completedSteps: number;
  view: JsonRecord;
  /** Large arrays to store in layers (spec 9.2). */
  layers?: Record<string, LayerData>;
  /**
   * Previously loaded project whose unknown fields (and
   * layers, when `layers` is not given) are preserved.
   */
  preserveFrom?: ProjectFile | null;
  /** ISO timestamp for meta.updatedAt; injectable for tests. */
  now?: string;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Builds a schema-version-2 project object. The result is
 * run through validateProject so what is written is always
 * exactly what loading would produce (clamped, defaults
 * filled, alpha/tau mirrored).
 */
export function buildProject(input: BuildProjectInput): ProjectFile {
  const now = input.now ?? new Date().toISOString();
  const base: JsonRecord = input.preserveFrom
    ? (structuredClone(input.preserveFrom) as unknown as JsonRecord)
    : {};
  const preservedMeta = isRecord(base.meta) ? base.meta : {};
  const project: JsonRecord = {
    ...base,
    format: 'tectosim',
    schemaVersion: CURRENT_SCHEMA_VERSION,
    appVersion: IO_DEFAULTS.appVersion,
    meta: {
      ...preservedMeta,
      name: input.name,
      createdAt:
        typeof preservedMeta.createdAt === 'string'
          ? preservedMeta.createdAt
          : now,
      updatedAt: now,
    },
    seed: input.seed,
    planet: {
      ...(isRecord(base.planet) ? base.planet : {}),
      radiusKm: input.radiusKm,
      seaLevelM: input.seaLevelM,
      axialTiltDeg:
        isRecord(base.planet) && typeof base.planet.axialTiltDeg === 'number'
          ? base.planet.axialTiltDeg
          : PLANET_DEFAULTS.axialTiltDeg,
      rotationPeriodHours:
        isRecord(base.planet) &&
        typeof base.planet.rotationPeriodHours === 'number'
          ? base.planet.rotationPeriodHours
          : PLANET_DEFAULTS.rotationPeriodHours,
      densitiesKgM3:
        isRecord(base.planet) && isRecord(base.planet.densitiesKgM3)
          ? base.planet.densitiesKgM3
          : { ...PLANET_DEFAULTS.densitiesKgM3 },
      crustThicknessKm: { ...input.initialConfig.planet.crustThicknessKm },
    },
    grid: {
      ...(isRecord(base.grid) ? base.grid : {}),
      subdivision: input.subdivision,
    },
    initial: {
      ...(isRecord(base.initial) ? base.initial : {}),
      crust: {
        ...(isRecord(base.initial) && isRecord(base.initial.crust)
          ? base.initial.crust
          : {}),
        mode: 'auto',
        params: { ...input.initialConfig.initial.crust },
      },
      plates: {
        ...(isRecord(base.initial) && isRecord(base.initial.plates)
          ? base.initial.plates
          : {}),
        mode: 'auto',
        params: { ...input.initialConfig.initial.plates },
      },
      motion: {
        ...(isRecord(base.initial) && isRecord(base.initial.motion)
          ? base.initial.motion
          : {}),
        mode: 'auto',
        params: { ...input.initialConfig.initial.motion },
      },
    },
    simulation: {
      ...(isRecord(base.simulation) ? base.simulation : {}),
      dtMyr: input.dtMyr,
      durationMyr: input.durationMyr,
      alpha: input.initialProcess.motionAlpha,
      tau: input.initialProcess.motionRelaxationTauMyr,
      process: { ...input.initialProcess },
    },
    climate: isRecord(base.climate)
      ? base.climate
      : {
          type: CLIMATE_DEFAULTS.type,
          uniformPrecipitation: CLIMATE_DEFAULTS.uniformPrecipitation,
          uniformTemperatureC: CLIMATE_DEFAULTS.uniformTemperatureC,
        },
    playback: {
      ...(isRecord(base.playback) ? base.playback : {}),
      frameMemoryBudgetBytes: input.frameMemoryBudgetBytes,
      checkpointMemoryBudgetBytes: input.checkpointMemoryBudgetBytes,
      historyMemoryBudgetBytes: PLAYBACK_DEFAULTS.historyMemoryBudgetBytes,
      positionMyr: input.positionMyr,
      completedSteps: input.completedSteps,
    },
    editLog: structuredClone(input.editLog),
    layers: input.layers ?? (isRecord(base.layers) ? base.layers : {}),
    view: { ...(isRecord(base.view) ? base.view : {}), ...input.view },
  };
  const result = validateProject(project);
  if (result.project === undefined) {
    throw new ProjectFileError(
      `プロジェクトを構築できません: ${result.errors
        .map((error) => `${error.path} ${error.message}`)
        .join('; ')}`,
    );
  }
  return result.project;
}

export function serializeProject(project: ProjectFile): string {
  return `${JSON.stringify(project, null, 2)}\n`;
}

function processFromRecord(record: JsonRecord): SimulationProcessSettings {
  return {
    motionAlpha: record.motionAlpha as number,
    motionRelaxationTauMyr: record.motionRelaxationTauMyr as number,
    seaLevelMode: record.seaLevelMode as 'fixed' | 'keepLandFraction',
    eventCollisionLockEnabled: record.eventCollisionLockEnabled as boolean,
    eventSlabBreakoffEnabled: record.eventSlabBreakoffEnabled as boolean,
    eventSmallPlateMergeEnabled: record.eventSmallPlateMergeEnabled as boolean,
    eventSubductionInitiationEnabled:
      record.eventSubductionInitiationEnabled as boolean,
    eventContinentalRiftEnabled: record.eventContinentalRiftEnabled as boolean,
    volcanoEnabled: record.volcanoEnabled as boolean,
    erosionEnabled: record.erosionEnabled as boolean,
    erosionCoefficientK: record.erosionCoefficientK as number,
    hotspotCount: record.hotspotCount as number,
    hotspotSeed: record.hotspotSeed as number,
  };
}

function editFromRecord(record: JsonRecord): WorkerEdit | null {
  if (record.kind === 'process' && isRecord(record.settings)) {
    return { kind: 'process', settings: processFromRecord(record.settings) };
  }
  if (record.kind === 'frameInterval') {
    return {
      kind: 'frameInterval',
      intervalSteps: record.intervalSteps as number,
    };
  }
  if (record.kind === 'plateOmega' && Array.isArray(record.omega)) {
    const [x, y, z] = record.omega as number[];
    return {
      kind: 'plateOmega',
      plateId: record.plateId as number,
      omega: [x!, y!, z!],
    };
  }
  return null;
}

/** Extracts runtime settings from a validated project. */
export function projectToRuntime(project: ProjectFile): ProjectRuntime {
  const record = project as unknown as JsonRecord;
  const planet = record.planet as JsonRecord;
  const thickness = planet.crustThicknessKm as JsonRecord;
  const initial = record.initial as JsonRecord;
  const paramsOf = (layer: string): JsonRecord =>
    (initial[layer] as JsonRecord).params as JsonRecord;
  const simulation = record.simulation as JsonRecord;
  const playback = record.playback as JsonRecord;
  const editLog: EditLogEntry[] = [];
  for (const entry of project.editLog) {
    const edit = editFromRecord(entry.edit);
    if (edit !== null) editLog.push({ step: entry.step, edit });
  }
  return {
    name:
      typeof project.meta.name === 'string'
        ? project.meta.name
        : IO_DEFAULTS.defaultProjectName,
    seed: project.seed,
    subdivision: project.grid.subdivision,
    initialConfig: {
      planet: {
        radiusKm: planet.radiusKm as number,
        crustThicknessKm: {
          continental: thickness.continental as number,
          oceanic: thickness.oceanic as number,
          continentalMin: thickness.continentalMin as number,
          continentalMax: thickness.continentalMax as number,
        },
      },
      initial: {
        crust: paramsOf(
          'crust',
        ) as unknown as InitialGenerationConfig['initial']['crust'],
        plates: paramsOf(
          'plates',
        ) as unknown as InitialGenerationConfig['initial']['plates'],
        motion: paramsOf(
          'motion',
        ) as unknown as InitialGenerationConfig['initial']['motion'],
      },
    },
    initialProcess: processFromRecord(
      simulation.process as unknown as JsonRecord,
    ),
    durationMyr: simulation.durationMyr as number,
    dtMyr: simulation.dtMyr as number,
    radiusKm: planet.radiusKm as number,
    seaLevelM: planet.seaLevelM as number,
    frameMemoryBudgetBytes: playback.frameMemoryBudgetBytes as number,
    checkpointMemoryBudgetBytes: playback.checkpointMemoryBudgetBytes as number,
    editLog,
    positionMyr: playback.positionMyr as number,
    completedSteps: playback.completedSteps as number,
    view: isRecord(record.view) ? record.view : {},
  };
}

/**
 * Parses and validates project JSON text. Throws
 * ProjectFileError only for unparseable JSON or a fatal
 * validation error (wrong format / schema version); broken
 * values come back as warnings with clamped/defaulted
 * values, and nothing is applied by this function, so the
 * running state cannot be disturbed by a bad file.
 */
export function parseProject(text: string): ParsedProject {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch (caught) {
    throw new ProjectFileError(
      `JSONとして読めません: ${caught instanceof Error ? caught.message : String(caught)}`,
    );
  }
  return parseProjectValue(input);
}

export function parseProjectValue(input: unknown): ParsedProject {
  const result = validateProject(input);
  if (result.project === undefined) {
    throw new ProjectFileError(
      result.errors
        .map((error) => `${error.path}: ${error.message}`)
        .join('\n'),
    );
  }
  return {
    project: result.project,
    warnings: result.warnings,
    runtime: projectToRuntime(result.project),
  };
}

// ---- layers: typed arrays as deflate + base64 (9.2) ----

export type LayerArray = Int16Array | Uint8Array | Uint16Array | Float32Array;

const LAYER_TYPES = {
  int16: { bytes: 2, create: (n: number) => new Int16Array(n) },
  uint8: { bytes: 1, create: (n: number) => new Uint8Array(n) },
  uint16: { bytes: 2, create: (n: number) => new Uint16Array(n) },
  float32: { bytes: 4, create: (n: number) => new Float32Array(n) },
} as const;

export function layerTypeOf(array: LayerArray): LayerData['type'] {
  if (array instanceof Int16Array) return 'int16';
  if (array instanceof Uint8Array) return 'uint8';
  if (array instanceof Uint16Array) return 'uint16';
  return 'float32';
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Encodes a typed array for `layers`. Element bytes are
 * little-endian on every supported platform in practice;
 * the encoding name records the deflate+base64 wrapping
 * (spec 9.2), and decode verifies the inflated length.
 */
export function encodeLayer(array: LayerArray): LayerData {
  const bytes = new Uint8Array(
    array.buffer,
    array.byteOffset,
    array.byteLength,
  );
  return {
    type: layerTypeOf(array),
    length: array.length,
    encoding: 'deflate+base64',
    data: bytesToBase64(deflateSync(bytes, { level: 6 })),
  };
}

export function decodeLayer(layer: LayerData): LayerArray {
  const spec = LAYER_TYPES[layer.type];
  if (spec === undefined || layer.encoding !== 'deflate+base64') {
    throw new ProjectFileError(
      `未対応のレイヤー形式です: type=${String(layer.type)} encoding=${String(layer.encoding)}`,
    );
  }
  let inflated: Uint8Array;
  try {
    inflated = inflateSync(base64ToBytes(layer.data));
  } catch (caught) {
    throw new ProjectFileError(
      `レイヤーを展開できません: ${caught instanceof Error ? caught.message : String(caught)}`,
    );
  }
  const expected = layer.length * spec.bytes;
  if (inflated.byteLength !== expected) {
    throw new ProjectFileError(
      `レイヤーの長さが一致しません: 期待 ${expected} バイト、実際 ${inflated.byteLength} バイト`,
    );
  }
  const copy = new Uint8Array(inflated);
  const array = spec.create(layer.length);
  new Uint8Array(array.buffer).set(copy);
  return array;
}
