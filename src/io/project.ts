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
import type {
  InitialGenerationConfig,
  ManualInitialSpec,
} from '../core/init/types.ts';
import type {
  EditLogEntry,
  ManualCrustLayer,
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
  /** Initial crust mode (spec 4.1): manual layers apply. */
  crustMode: 'auto' | 'manual';
  /**
   * Decoded manual crust layer, present only in manual
   * mode with a usable layer. Layers vs generation
   * parameters (stage B policy): in manual mode the layer
   * is authoritative for initial crust and parameters
   * supply plates/motion; in auto mode parameters are
   * authoritative and layers are a preserved snapshot.
   * Crust edits in the edit log apply on top either way.
   */
  manualCrustLayer?: ManualCrustLayer;
  /**
   * Manual plate shape / locks / crust lock region
   * (spec 4.5/4.7, M7-C2), decoded from layers + locks.
   * Manual motion entries ride in initialConfig params.
   */
  manualInitial?: ManualInitialSpec;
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
  /** Large arrays to store in layers (spec 9.2). Merged
   * over preserved layers so custom layers survive. */
  layers?: Record<string, LayerData>;
  /** Initial crust mode; defaults to the preserved mode. */
  crustMode?: 'auto' | 'manual';
  /**
   * Manual initial spec (M7-C2): locks are written to
   * initial.*.locks and its typed arrays encoded into
   * layers (initialPlateId / lockedPlateId /
   * crustLockMask / crustLockElevationM), merged over
   * `layers`. Modes derive from its presence.
   */
  manualInitial?: ManualInitialSpec;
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
        mode:
          input.crustMode ??
          (isRecord(base.initial) &&
          isRecord(base.initial.crust) &&
          base.initial.crust.mode === 'manual'
            ? 'manual'
            : 'auto'),
        ...(input.manualInitial?.crustLockMask !== undefined
          ? {
              locks: {
                crustLockApplied:
                  input.manualInitial.crustLockApplied ?? true,
              },
            }
          : {}),
        params: { ...input.initialConfig.initial.crust },
      },
      plates: {
        ...(isRecord(base.initial) && isRecord(base.initial.plates)
          ? base.initial.plates
          : {}),
        ...(input.manualInitial?.shapeLockedPlateIds !== undefined
          ? {
              locks: {
                shapeLockedPlateIds: [
                  ...input.manualInitial.shapeLockedPlateIds,
                ],
              },
            }
          : {}),
        mode:
          input.manualInitial?.plateId !== undefined ||
          input.manualInitial?.lockedPlateId !== undefined ||
          (input.initialConfig.initial.plates.manualSeeds?.length ?? 0) > 0
            ? 'manual'
            : isRecord(base.initial) &&
          isRecord(base.initial.plates) &&
          base.initial.plates.mode === 'manual'
            ? 'manual'
            : 'auto',
        params: { ...input.initialConfig.initial.plates },
      },
      motion: {
        ...(isRecord(base.initial) && isRecord(base.initial.motion)
          ? base.initial.motion
          : {}),
        ...(input.manualInitial?.velocityLockedPlateIds !== undefined
          ? {
              locks: {
                velocityLockedPlateIds: [
                  ...input.manualInitial.velocityLockedPlateIds,
                ],
              },
            }
          : {}),
        mode:
          (input.initialConfig.initial.motion.manualMotion?.length ?? 0) > 0
            ? 'manual'
            : isRecord(base.initial) &&
          isRecord(base.initial.motion) &&
          base.initial.motion.mode === 'manual'
            ? 'manual'
            : 'auto',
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
    editLog: input.editLog.map((entry) => ({
      step: entry.step,
      // Unknown edits unwrap to their preserved raw form so
      // a load -> save round trip is verbatim.
      edit:
        entry.edit.kind === 'unknown'
          ? structuredClone(entry.edit.raw)
          : structuredClone(entry.edit),
    })),
    layers: {
      ...(isRecord(base.layers) ? base.layers : {}),
      ...(input.layers ?? {}),
      ...(input.manualInitial?.plateId !== undefined
        ? { initialPlateId: encodeLayer(input.manualInitial.plateId) }
        : {}),
      ...(input.manualInitial?.lockedPlateId !== undefined
        ? { lockedPlateId: encodeLayer(input.manualInitial.lockedPlateId) }
        : {}),
      ...(input.manualInitial?.crustLockMask !== undefined
        ? { crustLockMask: encodeLayer(input.manualInitial.crustLockMask) }
        : {}),
      ...(input.manualInitial?.crustLockElevationM !== undefined
        ? {
            crustLockElevationM: encodeLayer(
              input.manualInitial.crustLockElevationM,
            ),
          }
        : {}),
    },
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
  if (record.kind === 'velocityLock') {
    return {
      kind: 'velocityLock',
      plateId: record.plateId as number,
      locked: record.locked === true,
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
  if (record.kind === 'crust' && isRecord(record.crust)) {
    const crust = record.crust;
    const strokeId =
      typeof record.strokeId === 'string' ? record.strokeId : undefined;
    if (
      crust.type === 'brush' &&
      (crust.attribute === 'elevation' || crust.attribute === 'crustType') &&
      Array.isArray(crust.center)
    ) {
      const [x, y, z] = crust.center as number[];
      return {
        kind: 'crust',
        strokeId,
        crust: {
          type: 'brush',
          attribute: crust.attribute,
          center: [x!, y!, z!],
          radiusKm: crust.radiusKm as number,
          strength: crust.strength as number,
          elevationM: crust.elevationM as number | undefined,
          crustType: crust.crustType as number | undefined,
        },
      };
    }
    if (
      (crust.type === 'eraser' || crust.type === 'smooth') &&
      Array.isArray(crust.center)
    ) {
      const [x, y, z] = crust.center as number[];
      return {
        kind: 'crust',
        strokeId,
        crust: {
          type: crust.type,
          center: [x!, y!, z!],
          radiusKm: crust.radiusKm as number,
          strength: crust.strength as number,
        },
      };
    }
    if (
      crust.type === 'fill' &&
      (crust.attribute === 'elevation' || crust.attribute === 'crustType') &&
      Array.isArray(crust.center)
    ) {
      const [x, y, z] = crust.center as number[];
      return {
        kind: 'crust',
        strokeId,
        crust: {
          type: 'fill',
          attribute: crust.attribute,
          center: [x!, y!, z!],
          strength: crust.strength as number,
          elevationM: crust.elevationM as number | undefined,
          crustType: crust.crustType as number | undefined,
        },
      };
    }
    if (
      crust.type === 'image' &&
      (crust.attribute === 'elevation' ||
        crust.attribute === 'landSeaMask') &&
      isRecord(crust.layer)
    ) {
      return {
        kind: 'crust',
        strokeId,
        crust: {
          type: 'image',
          attribute: crust.attribute,
          layer: {
            type: crust.layer.type as 'int16' | 'uint8',
            length: crust.layer.length as number,
            encoding: 'deflate+base64',
            data: crust.layer.data as string,
          },
        },
      };
    }
  }
  // Unknown kinds are preserved verbatim (no-op on replay)
  // so load -> save does not lose them.
  return { kind: 'unknown', raw: structuredClone(record) };
}

function idListFromLocks(
  initial: JsonRecord,
  layer: string,
  key: string,
): number[] | undefined {
  const entry = initial[layer];
  if (!isRecord(entry) || !isRecord(entry.locks)) return undefined;
  const value = entry.locks[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter(
    (id): id is number =>
      typeof id === 'number' && Number.isInteger(id) && id >= 0,
  );
}

/**
 * Decodes the M7-C2 manual initial spec: the plate ID
 * layer applies only in manual plates mode (in auto mode
 * initialPlateId is a preserved snapshot, mirroring the
 * crust policy); lock layers/ids apply whenever present.
 * Unusable layers warn and are preserved, never applied.
 */
function manualInitialFromProject(
  record: JsonRecord,
  initial: JsonRecord,
  subdivision: number,
  warnings: ValidationIssue[],
): ManualInitialSpec | undefined {
  const cellCount = 10 * 4 ** subdivision + 2;
  const layers = isRecord(record.layers) ? record.layers : {};
  const decode = <T extends LayerArray>(
    name: string,
    type: LayerData['type'],
  ): T | undefined => {
    const layer = layers[name];
    if (!isRecord(layer)) return undefined;
    if (layer.type !== type || layer.length !== cellCount) {
      warnings.push({
        path: `$.layers.${name}`,
        message: `Expected a ${type} layer of length ${cellCount}; preserved but not applied`,
      });
      return undefined;
    }
    try {
      return decodeLayer(layer as unknown as LayerData) as T;
    } catch (caught) {
      warnings.push({
        path: `$.layers.${name}`,
        message: `レイヤーを読めません: ${caught instanceof Error ? caught.message : String(caught)}`,
      });
      return undefined;
    }
  };
  const platesMode =
    isRecord(initial.plates) && initial.plates.mode === 'manual'
      ? 'manual'
      : 'auto';
  const spec: ManualInitialSpec = {};
  if (platesMode === 'manual') {
    spec.plateId = decode<Uint16Array>('initialPlateId', 'uint16');
    spec.lockedPlateId = decode<Uint16Array>('lockedPlateId', 'uint16');
    if (spec.plateId !== undefined) delete spec.lockedPlateId;
    const params = isRecord(initial.plates)
      ? (initial.plates.params as JsonRecord | undefined)
      : undefined;
    const hasSeeds =
      Array.isArray(params?.manualSeeds) && params.manualSeeds.length > 0;
    if (
      spec.plateId === undefined &&
      spec.lockedPlateId === undefined &&
      !hasSeeds
    ) {
      warnings.push({
        path: '$.initial.plates.mode',
        message:
          'Manual plates mode but no usable initialPlateId/lockedPlateId layer or manualSeeds; auto parameters are used and the layers are preserved',
      });
    }
  }
  spec.shapeLockedPlateIds = idListFromLocks(
    initial,
    'plates',
    'shapeLockedPlateIds',
  );
  spec.velocityLockedPlateIds = idListFromLocks(
    initial,
    'motion',
    'velocityLockedPlateIds',
  );
  spec.crustLockMask = decode<Uint8Array>('crustLockMask', 'uint8');
  spec.crustLockElevationM = decode<Int16Array>(
    'crustLockElevationM',
    'int16',
  );
  if (
    (spec.crustLockMask === undefined) !==
    (spec.crustLockElevationM === undefined)
  ) {
    warnings.push({
      path: '$.layers.crustLockMask',
      message:
        'Crust lock needs both crustLockMask and crustLockElevationM; preserved but not applied',
    });
    delete spec.crustLockMask;
    delete spec.crustLockElevationM;
  }
  const crustLocks =
    isRecord(initial.crust) && isRecord(initial.crust.locks)
      ? initial.crust.locks
      : undefined;
  if (typeof crustLocks?.crustLockApplied === 'boolean') {
    spec.crustLockApplied = crustLocks.crustLockApplied;
  }
  for (const key of Object.keys(spec) as (keyof ManualInitialSpec)[]) {
    if (spec[key] === undefined) delete spec[key];
  }
  return Object.keys(spec).length > 0 ? spec : undefined;
}

/** Extracts runtime settings from a validated project. */
export function projectToRuntime(
  project: ProjectFile,
  warnings: ValidationIssue[] = [],
): ProjectRuntime {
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
  const crustMode =
    isRecord(initial.crust) && initial.crust.mode === 'manual'
      ? 'manual'
      : 'auto';
  let manualCrustLayer: ManualCrustLayer | undefined;
  if (crustMode === 'manual') {
    const cellCount = 10 * 4 ** project.grid.subdivision + 2;
    const layers = isRecord(record.layers) ? record.layers : {};
    const elevationLayer = layers.initialElevationM;
    const crustTypeLayer = layers.initialCrustType;
    try {
      if (
        isRecord(elevationLayer) &&
        elevationLayer.type === 'int16' &&
        elevationLayer.length === cellCount
      ) {
        manualCrustLayer = {
          elevationM: decodeLayer(
            elevationLayer as unknown as LayerData,
          ) as Int16Array,
        };
      } else if (
        isRecord(crustTypeLayer) &&
        crustTypeLayer.type === 'uint8' &&
        crustTypeLayer.length === cellCount
      ) {
        manualCrustLayer = {
          crustType: decodeLayer(
            crustTypeLayer as unknown as LayerData,
          ) as Uint8Array,
        };
      }
    } catch (caught) {
      warnings.push({
        path: '$.layers',
        message: `手動地殻レイヤーを読めません: ${caught instanceof Error ? caught.message : String(caught)}`,
      });
      manualCrustLayer = undefined;
    }
    if (manualCrustLayer === undefined) {
      warnings.push({
        path: '$.initial.crust.mode',
        message:
          'Manual crust mode but no usable initialElevationM/initialCrustType layer for this grid; auto parameters are used and the layers are preserved',
      });
    }
  }
  const manualInitial = manualInitialFromProject(
    record,
    initial,
    project.grid.subdivision,
    warnings,
  );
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
    crustMode,
    manualCrustLayer,
    manualInitial,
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
  const warnings = [...result.warnings];
  const runtime = projectToRuntime(result.project, warnings);
  return {
    project: result.project,
    warnings,
    runtime,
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
