// Project-file validation (spec 9.2, 9.7b/d; M7 stage A).
//
// Contract: unknown fields are preserved verbatim; known
// fields that are out of range are clamped, and known
// fields of the wrong type are replaced with defaults,
// each with a warning naming the JSON path. Missing known
// fields are filled with defaults silently (a preset file
// legitimately carries only part of the schema, spec 9.1).
// Only a non-object, a wrong `format`, or an unusable
// `schemaVersion` is an error; everything else degrades to
// a runnable project so a broken value never stops the app
// or disturbs the running state (callers apply nothing
// until validation returns a project).
//
// The JSON Schema in project-schema.ts describes the same
// shape for external tools; this validator is hand-written
// because clamping/preservation semantics are not JSON
// Schema semantics (AGENTS.md allows either).

import {
  CLIMATE_DEFAULTS,
  EDIT_DEFAULTS,
  INITIAL_GENERATION_DEFAULTS,
  PARAMETER_RANGES,
  PLANET_DEFAULTS,
  PLAYBACK_DEFAULTS,
  RENDER_DEFAULTS,
  SIMULATION_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from './defaults.ts';
import { migrateProject } from './migrations/index.ts';
import type { JsonRecord, ProjectFile } from './types.ts';

export const CURRENT_SCHEMA_VERSION = 2;

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ValidationResult {
  project?: ProjectFile;
  warnings: ValidationIssue[];
  errors: ValidationIssue[];
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface NumberSpec {
  min: number;
  max: number;
  fallback: number;
  integer?: boolean;
}

function numberField(
  record: JsonRecord,
  key: string,
  path: string,
  spec: NumberSpec,
  warnings: ValidationIssue[],
): number {
  const value = record[key];
  if (value === undefined) {
    record[key] = spec.fallback;
    return spec.fallback;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    warnings.push({
      path,
      message: `Expected a number, got ${typeof value}; using default ${spec.fallback}`,
    });
    record[key] = spec.fallback;
    return spec.fallback;
  }
  let result = value;
  if (spec.integer === true && !Number.isInteger(result)) {
    result = Math.round(result);
    warnings.push({
      path,
      message: `Value ${value} was rounded to integer ${result}`,
    });
  }
  const clamped = Math.min(spec.max, Math.max(spec.min, result));
  if (clamped !== result) {
    warnings.push({
      path,
      message: `Value ${value} was clamped to ${clamped}`,
    });
    result = clamped;
  }
  record[key] = result;
  return result;
}

function booleanField(
  record: JsonRecord,
  key: string,
  path: string,
  fallback: boolean,
  warnings: ValidationIssue[],
): boolean {
  const value = record[key];
  if (value === undefined) {
    record[key] = fallback;
    return fallback;
  }
  if (typeof value !== 'boolean') {
    warnings.push({
      path,
      message: `Expected a boolean, got ${typeof value}; using default ${fallback}`,
    });
    record[key] = fallback;
    return fallback;
  }
  return value;
}

function stringField(
  record: JsonRecord,
  key: string,
  path: string,
  fallback: string | undefined,
  warnings: ValidationIssue[],
): void {
  const value = record[key];
  if (value === undefined) {
    if (fallback !== undefined) record[key] = fallback;
    return;
  }
  if (typeof value !== 'string') {
    warnings.push({
      path,
      message:
        fallback === undefined
          ? `Expected a string, got ${typeof value}; removing the field`
          : `Expected a string, got ${typeof value}; using default "${fallback}"`,
    });
    if (fallback === undefined) delete record[key];
    else record[key] = fallback;
  }
}

function ensureRecord(
  parent: JsonRecord,
  key: string,
  path: string,
  warnings: ValidationIssue[],
): JsonRecord {
  const value = parent[key];
  if (value === undefined) {
    const created: JsonRecord = {};
    parent[key] = created;
    return created;
  }
  if (!isRecord(value)) {
    warnings.push({
      path,
      message: `Expected an object, got ${Array.isArray(value) ? 'array' : typeof value}; using defaults`,
    });
    const created: JsonRecord = {};
    parent[key] = created;
    return created;
  }
  return value;
}

/** Process settings block, shared by simulation.process and
 * process edit-log entries. */
function validateProcessSettings(
  process: JsonRecord,
  path: string,
  warnings: ValidationIssue[],
  alphaSeed: number | undefined,
  tauSeed: number | undefined,
): void {
  numberField(
    process,
    'motionAlpha',
    `${path}.motionAlpha`,
    {
      ...PARAMETER_RANGES.motionAlpha,
      fallback: alphaSeed ?? SIMULATION_PROCESS_DEFAULTS.motionAlpha,
    },
    warnings,
  );
  numberField(
    process,
    'motionRelaxationTauMyr',
    `${path}.motionRelaxationTauMyr`,
    {
      ...PARAMETER_RANGES.motionTauMyr,
      fallback: tauSeed ?? SIMULATION_PROCESS_DEFAULTS.motionRelaxationTauMyr,
    },
    warnings,
  );
  const seaLevelMode = process.seaLevelMode;
  if (seaLevelMode === undefined) {
    process.seaLevelMode = SIMULATION_PROCESS_DEFAULTS.seaLevelMode;
  } else if (seaLevelMode !== 'fixed' && seaLevelMode !== 'keepLandFraction') {
    warnings.push({
      path: `${path}.seaLevelMode`,
      message: `Unknown sea level mode ${JSON.stringify(seaLevelMode)}; using "${SIMULATION_PROCESS_DEFAULTS.seaLevelMode}"`,
    });
    process.seaLevelMode = SIMULATION_PROCESS_DEFAULTS.seaLevelMode;
  }
  const toggles = [
    'eventCollisionLockEnabled',
    'eventSlabBreakoffEnabled',
    'eventSmallPlateMergeEnabled',
    'eventSubductionInitiationEnabled',
    'eventContinentalRiftEnabled',
    'volcanoEnabled',
    'erosionEnabled',
  ] as const;
  for (const key of toggles) {
    booleanField(
      process,
      key,
      `${path}.${key}`,
      SIMULATION_PROCESS_DEFAULTS[key],
      warnings,
    );
  }
  numberField(
    process,
    'erosionCoefficientK',
    `${path}.erosionCoefficientK`,
    {
      ...PARAMETER_RANGES.erosionCoefficientK,
      fallback: SIMULATION_PROCESS_DEFAULTS.erosionCoefficientK,
    },
    warnings,
  );
  numberField(
    process,
    'hotspotCount',
    `${path}.hotspotCount`,
    {
      ...PARAMETER_RANGES.hotspotCount,
      fallback: SIMULATION_PROCESS_DEFAULTS.hotspotCount,
      integer: true,
    },
    warnings,
  );
  numberField(
    process,
    'hotspotSeed',
    `${path}.hotspotSeed`,
    { min: 0, max: 0xffff_ffff, fallback: 1, integer: true },
    warnings,
  );
}

function validateManualCenters(
  params: JsonRecord,
  key: string,
  path: string,
  warnings: ValidationIssue[],
): void {
  const value = params[key];
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    warnings.push({
      path,
      message: 'Expected an array; removing the field',
    });
    delete params[key];
    return;
  }
  const kept: JsonRecord[] = [];
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push({
        path: `${path}[${index}]`,
        message: 'Expected an object; dropping the entry',
      });
      return;
    }
    const copy = { ...entry };
    numberField(
      copy,
      'latDeg',
      `${path}[${index}].latDeg`,
      { min: -90, max: 90, fallback: 0 },
      warnings,
    );
    numberField(
      copy,
      'lonDeg',
      `${path}[${index}].lonDeg`,
      { min: -180, max: 180, fallback: 0 },
      warnings,
    );
    const weightKey = key === 'manualCenters' ? 'size' : 'weight';
    numberField(
      copy,
      weightKey,
      `${path}[${index}].${weightKey}`,
      { min: 0.001, max: 1000, fallback: 1 },
      warnings,
    );
    kept.push(copy);
  });
  params[key] = kept;
}

function validateInitialLayer(
  initial: JsonRecord,
  layer: 'crust' | 'plates' | 'motion',
  warnings: ValidationIssue[],
): JsonRecord {
  const path = `$.initial.${layer}`;
  const entry = ensureRecord(initial, layer, path, warnings);
  const mode = entry.mode;
  if (mode === undefined) {
    entry.mode = 'auto';
  } else if (mode !== 'auto' && mode !== 'manual') {
    warnings.push({
      path: `${path}.mode`,
      message: `Unknown mode ${JSON.stringify(mode)}; using "auto"`,
    });
    entry.mode = 'auto';
  }
  // Manual crust (stage B) applies from layers; manual
  // plate shape (ID layer / seed points) and manual motion
  // (manualMotion entries) apply from stage C2. Locks for
  // every layer are validated below.
  return ensureRecord(entry, 'params', `${path}.params`, warnings);
}

function validateIdList(
  record: JsonRecord,
  key: string,
  path: string,
  warnings: ValidationIssue[],
): void {
  const value = record[key];
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    warnings.push({ path, message: 'Expected an array; removing the field' });
    delete record[key];
    return;
  }
  const kept: number[] = [];
  value.forEach((entry, index) => {
    if (
      typeof entry !== 'number' ||
      !Number.isInteger(entry) ||
      entry < 0 ||
      entry > 100_000
    ) {
      warnings.push({
        path: `${path}[${index}]`,
        message: 'Expected a non-negative integer plate id; dropping it',
      });
      return;
    }
    if (!kept.includes(entry)) kept.push(entry);
  });
  record[key] = kept;
}

function validateLocks(
  initial: JsonRecord,
  layer: 'crust' | 'plates' | 'motion',
  warnings: ValidationIssue[],
): void {
  const entry = initial[layer] as JsonRecord;
  if (entry.locks === undefined) return;
  const locks = ensureRecord(entry, 'locks', `$.initial.${layer}.locks`, warnings);
  if (layer === 'plates') {
    validateIdList(locks, 'shapeLockedPlateIds', '$.initial.plates.locks.shapeLockedPlateIds', warnings);
  }
  if (layer === 'motion') {
    validateIdList(locks, 'velocityLockedPlateIds', '$.initial.motion.locks.velocityLockedPlateIds', warnings);
  }
  if (layer === 'crust' && locks.crustLockApplied !== undefined && typeof locks.crustLockApplied !== 'boolean') {
    warnings.push({
      path: '$.initial.crust.locks.crustLockApplied',
      message: 'Expected a boolean; removing the field (lock counts as applied)',
    });
    delete locks.crustLockApplied;
  }
}

function validateManualMotion(
  params: JsonRecord,
  warnings: ValidationIssue[],
): void {
  const value = params.manualMotion;
  if (value === undefined) return;
  const path = '$.initial.motion.params.manualMotion';
  if (!Array.isArray(value)) {
    warnings.push({ path, message: 'Expected an array; removing the field' });
    delete params.manualMotion;
    return;
  }
  const kept: JsonRecord[] = [];
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push({ path: `${path}[${index}]`, message: 'Expected an object; dropping the entry' });
      return;
    }
    const copy = { ...entry };
    numberField(copy, 'plateId', `${path}[${index}].plateId`, { min: 0, max: 100_000, fallback: 0, integer: true }, warnings);
    const omega = copy.omega;
    if (
      !Array.isArray(omega) ||
      omega.length !== 3 ||
      !omega.every((c) => typeof c === 'number' && Number.isFinite(c))
    ) {
      warnings.push({ path: `${path}[${index}].omega`, message: 'Expected [x, y, z] finite numbers; dropping the entry' });
      return;
    }
    if (copy.velocityLocked !== undefined && typeof copy.velocityLocked !== 'boolean') {
      warnings.push({ path: `${path}[${index}].velocityLocked`, message: 'Expected a boolean; removing the field' });
      delete copy.velocityLocked;
    }
    kept.push(copy);
  });
  params.manualMotion = kept;
}

function validateEditLog(
  project: JsonRecord,
  warnings: ValidationIssue[],
): void {
  const value = project.editLog;
  if (value === undefined) {
    project.editLog = [];
    return;
  }
  if (!Array.isArray(value)) {
    warnings.push({
      path: '$.editLog',
      message: 'Expected an array; using an empty edit log',
    });
    project.editLog = [];
    return;
  }
  const kept: JsonRecord[] = [];
  value.forEach((entry, index) => {
    const path = `$.editLog[${index}]`;
    if (!isRecord(entry) || !isRecord(entry.edit)) {
      warnings.push({
        path,
        message: 'Malformed edit-log entry; dropping it',
      });
      return;
    }
    numberField(
      entry,
      'step',
      `${path}.step`,
      { min: 0, max: 1_000_000, fallback: 0, integer: true },
      warnings,
    );
    const edit = entry.edit;
    if (edit.kind === 'process') {
      const settings = ensureRecord(
        edit,
        'settings',
        `${path}.edit.settings`,
        warnings,
      );
      validateProcessSettings(
        settings,
        `${path}.edit.settings`,
        warnings,
        undefined,
        undefined,
      );
    } else if (edit.kind === 'frameInterval') {
      numberField(
        edit,
        'intervalSteps',
        `${path}.edit.intervalSteps`,
        {
          ...PARAMETER_RANGES.frameIntervalSteps,
          fallback: 1,
          integer: true,
        },
        warnings,
      );
    } else if (edit.kind === 'velocityLock') {
      numberField(
        edit,
        'plateId',
        `${path}.edit.plateId`,
        { min: 0, max: 100_000, fallback: 0, integer: true },
        warnings,
      );
      if (typeof edit.locked !== 'boolean') {
        warnings.push({
          path: `${path}.edit.locked`,
          message: 'Expected a boolean; using false',
        });
        edit.locked = false;
      }
    } else if (edit.kind === 'plateOmega') {
      numberField(
        edit,
        'plateId',
        `${path}.edit.plateId`,
        { min: 0, max: 100_000, fallback: 0, integer: true },
        warnings,
      );
      const omega = edit.omega;
      if (
        !Array.isArray(omega) ||
        omega.length !== 3 ||
        !omega.every(
          (component) =>
            typeof component === 'number' && Number.isFinite(component),
        )
      ) {
        warnings.push({
          path: `${path}.edit.omega`,
          message: 'Expected [x, y, z] finite numbers; dropping the entry',
        });
        return;
      }
    } else if (edit.kind === 'crust') {
      if (edit.strokeId !== undefined && typeof edit.strokeId !== 'string') {
        warnings.push({
          path: `${path}.edit.strokeId`,
          message: 'Expected a string; removing the field',
        });
        delete edit.strokeId;
      }
      const crust = edit.crust;
      if (!isRecord(crust)) {
        warnings.push({
          path: `${path}.edit.crust`,
          message: 'Expected a crust edit object; dropping the entry',
        });
        return;
      }
      if (
        crust.type === 'brush' ||
        crust.type === 'eraser' ||
        crust.type === 'fill' ||
        crust.type === 'smooth'
      ) {
        const hasAttribute = crust.type === 'brush' || crust.type === 'fill';
        if (
          hasAttribute &&
          crust.attribute !== 'elevation' &&
          crust.attribute !== 'crustType'
        ) {
          warnings.push({
            path: `${path}.edit.crust.attribute`,
            message: `Unknown ${crust.type} attribute ${JSON.stringify(crust.attribute)}; using "elevation"`,
          });
          crust.attribute = 'elevation';
        }
        const center = crust.center;
        if (
          !Array.isArray(center) ||
          center.length !== 3 ||
          !center.every(
            (component) =>
              typeof component === 'number' && Number.isFinite(component),
          ) ||
          Math.hypot(center[0] as number, center[1] as number, center[2] as number) === 0
        ) {
          warnings.push({
            path: `${path}.edit.crust.center`,
            message: 'Expected a non-zero [x, y, z] vector; dropping the entry',
          });
          return;
        }
        if (crust.type !== 'fill') {
          numberField(
            crust,
            'radiusKm',
            `${path}.edit.crust.radiusKm`,
            { ...PARAMETER_RANGES.brushRadiusKm, fallback: EDIT_DEFAULTS.brushRadiusKm },
            warnings,
          );
        }
        numberField(
          crust,
          'strength',
          `${path}.edit.crust.strength`,
          { ...PARAMETER_RANGES.brushStrength, fallback: EDIT_DEFAULTS.brushStrength },
          warnings,
        );
        if (hasAttribute && crust.attribute === 'elevation') {
          numberField(
            crust,
            'elevationM',
            `${path}.edit.crust.elevationM`,
            { ...PARAMETER_RANGES.brushElevationM, fallback: EDIT_DEFAULTS.brushElevationM },
            warnings,
          );
        } else if (hasAttribute) {
          numberField(
            crust,
            'crustType',
            `${path}.edit.crust.crustType`,
            { min: 0, max: 1, fallback: 1, integer: true },
            warnings,
          );
        }
      } else if (crust.type === 'image') {
        if (crust.attribute !== 'elevation' && crust.attribute !== 'landSeaMask') {
          warnings.push({
            path: `${path}.edit.crust.attribute`,
            message: `Unknown image attribute ${JSON.stringify(crust.attribute)}; dropping the entry`,
          });
          return;
        }
        const layer = crust.layer;
        if (
          !isRecord(layer) ||
          (layer.type !== 'int16' && layer.type !== 'uint8') ||
          typeof layer.length !== 'number' ||
          !Number.isInteger(layer.length) ||
          layer.length < 0 ||
          layer.encoding !== 'deflate+base64' ||
          typeof layer.data !== 'string'
        ) {
          warnings.push({
            path: `${path}.edit.crust.layer`,
            message: 'Malformed image layer; dropping the entry',
          });
          return;
        }
      } else {
        warnings.push({
          path: `${path}.edit.crust.type`,
          message: `Unknown crust edit type ${JSON.stringify(crust.type)}; the entry is preserved but not applied`,
        });
      }
    } else {
      warnings.push({
        path: `${path}.edit.kind`,
        message: `Unknown edit kind ${JSON.stringify(edit.kind)}; the entry is preserved but not applied`,
      });
    }
    kept.push(entry);
  });
  // Replay assumes ascending steps (stable within a step).
  const sorted = [...kept].sort(
    (a, b) => (a.step as number) - (b.step as number),
  );
  if (sorted.some((entry, index) => entry !== kept[index])) {
    warnings.push({
      path: '$.editLog',
      message: 'Edit-log entries were reordered into ascending step order',
    });
  }
  project.editLog = sorted;
}

function validateLayers(
  project: JsonRecord,
  warnings: ValidationIssue[],
): void {
  const value = project.layers;
  if (value === undefined) {
    project.layers = {};
    return;
  }
  if (!isRecord(value)) {
    warnings.push({
      path: '$.layers',
      message: 'Expected an object; using no layers',
    });
    project.layers = {};
    return;
  }
  for (const [name, layer] of Object.entries(value)) {
    const path = `$.layers.${name}`;
    if (!isRecord(layer)) {
      warnings.push({
        path,
        message: 'Expected a layer object; it is preserved but not usable',
      });
      continue;
    }
    if (
      layer.type !== 'int16' &&
      layer.type !== 'uint8' &&
      layer.type !== 'uint16' &&
      layer.type !== 'float32'
    ) {
      warnings.push({
        path: `${path}.type`,
        message: `Unknown layer type ${JSON.stringify(layer.type)}; the layer is preserved but not usable`,
      });
    }
    if (
      typeof layer.length !== 'number' ||
      !Number.isInteger(layer.length) ||
      layer.length < 0
    ) {
      warnings.push({
        path: `${path}.length`,
        message: 'Expected a non-negative integer length',
      });
    }
    if (layer.encoding !== 'deflate+base64') {
      warnings.push({
        path: `${path}.encoding`,
        message: `Unknown layer encoding ${JSON.stringify(layer.encoding)}; the layer is preserved but not usable`,
      });
    }
    if (typeof layer.data !== 'string') {
      warnings.push({
        path: `${path}.data`,
        message: 'Expected base64 string data',
      });
    }
  }
}

export function validateProject(input: unknown): ValidationResult {
  const warnings: ValidationIssue[] = [];
  const errors: ValidationIssue[] = [];
  if (!isRecord(input)) {
    return {
      warnings,
      errors: [{ path: '$', message: 'Project must be a JSON object' }],
    };
  }

  let project: JsonRecord;
  try {
    project = structuredClone(input);
  } catch {
    return {
      warnings,
      errors: [{ path: '$', message: 'Project is not JSON-compatible data' }],
    };
  }
  if (project.format !== 'tectosim') {
    errors.push({ path: '$.format', message: 'Expected format "tectosim"' });
  }
  if (
    typeof project.schemaVersion !== 'number' ||
    !Number.isInteger(project.schemaVersion) ||
    project.schemaVersion < 1
  ) {
    errors.push({
      path: '$.schemaVersion',
      message: 'Expected a positive integer schema version',
    });
  } else if (project.schemaVersion > CURRENT_SCHEMA_VERSION) {
    errors.push({
      path: '$.schemaVersion',
      message: `Schema version ${project.schemaVersion} is newer than this app supports (${CURRENT_SCHEMA_VERSION})`,
    });
  }
  if (errors.length > 0) {
    return { warnings, errors };
  }

  const version = project.schemaVersion as number;
  if (version < CURRENT_SCHEMA_VERSION) {
    try {
      project = migrateProject(
        project as unknown as ProjectFile,
        CURRENT_SCHEMA_VERSION,
      ) as unknown as JsonRecord;
    } catch (error) {
      errors.push({
        path: '$.schemaVersion',
        message: error instanceof Error ? error.message : 'Migration failed',
      });
      return { warnings, errors };
    }
  }

  stringField(project, 'appVersion', '$.appVersion', undefined, warnings);
  const meta = ensureRecord(project, 'meta', '$.meta', warnings);
  stringField(meta, 'name', '$.meta.name', 'my-world', warnings);
  stringField(meta, 'description', '$.meta.description', undefined, warnings);
  stringField(meta, 'createdAt', '$.meta.createdAt', undefined, warnings);
  stringField(meta, 'updatedAt', '$.meta.updatedAt', undefined, warnings);

  numberField(
    project,
    'seed',
    '$.seed',
    { min: 0, max: 0xffff_ffff, fallback: 1, integer: true },
    warnings,
  );

  const planet = ensureRecord(project, 'planet', '$.planet', warnings);
  numberField(
    planet,
    'radiusKm',
    '$.planet.radiusKm',
    { ...PARAMETER_RANGES.radiusKm, fallback: PLANET_DEFAULTS.radiusKm },
    warnings,
  );
  numberField(
    planet,
    'seaLevelM',
    '$.planet.seaLevelM',
    { ...PARAMETER_RANGES.seaLevelM, fallback: PLANET_DEFAULTS.seaLevelM },
    warnings,
  );
  numberField(
    planet,
    'axialTiltDeg',
    '$.planet.axialTiltDeg',
    {
      ...PARAMETER_RANGES.axialTiltDeg,
      fallback: PLANET_DEFAULTS.axialTiltDeg,
    },
    warnings,
  );
  numberField(
    planet,
    'rotationPeriodHours',
    '$.planet.rotationPeriodHours',
    {
      ...PARAMETER_RANGES.rotationPeriodHours,
      fallback: PLANET_DEFAULTS.rotationPeriodHours,
    },
    warnings,
  );
  const densities = ensureRecord(
    planet,
    'densitiesKgM3',
    '$.planet.densitiesKgM3',
    warnings,
  );
  for (const key of [
    'continentalCrust',
    'oceanicCrust',
    'mantle',
    'seawater',
  ] as const) {
    const applied = numberField(
      densities,
      key,
      `$.planet.densitiesKgM3.${key}`,
      { min: 100, max: 20_000, fallback: PLANET_DEFAULTS.densitiesKgM3[key] },
      warnings,
    );
    if (applied !== PLANET_DEFAULTS.densitiesKgM3[key]) {
      warnings.push({
        path: `$.planet.densitiesKgM3.${key}`,
        message:
          'Density overrides are preserved but not applied in this version',
      });
    }
  }
  const thickness = ensureRecord(
    planet,
    'crustThicknessKm',
    '$.planet.crustThicknessKm',
    warnings,
  );
  for (const key of [
    'continental',
    'oceanic',
    'continentalMin',
    'continentalMax',
  ] as const) {
    numberField(
      thickness,
      key,
      `$.planet.crustThicknessKm.${key}`,
      { min: 1, max: 200, fallback: PLANET_DEFAULTS.crustThicknessKm[key] },
      warnings,
    );
  }

  const grid = ensureRecord(project, 'grid', '$.grid', warnings);
  numberField(
    grid,
    'subdivision',
    '$.grid.subdivision',
    {
      ...PARAMETER_RANGES.subdivision,
      fallback: SIMULATION_DEFAULTS.subdivision,
      integer: true,
    },
    warnings,
  );

  const initial = ensureRecord(project, 'initial', '$.initial', warnings);
  const crustParams = validateInitialLayer(initial, 'crust', warnings);
  numberField(
    crustParams,
    'landFraction',
    '$.initial.crust.params.landFraction',
    {
      ...PARAMETER_RANGES.landFraction,
      fallback: INITIAL_GENERATION_DEFAULTS.crust.landFraction,
    },
    warnings,
  );
  numberField(
    crustParams,
    'continentCount',
    '$.initial.crust.params.continentCount',
    {
      ...PARAMETER_RANGES.continentCount,
      fallback: INITIAL_GENERATION_DEFAULTS.crust.continentCount,
      integer: true,
    },
    warnings,
  );
  numberField(
    crustParams,
    'sizeVariation',
    '$.initial.crust.params.sizeVariation',
    {
      ...PARAMETER_RANGES.crustVariation,
      fallback: INITIAL_GENERATION_DEFAULTS.crust.sizeVariation,
    },
    warnings,
  );
  numberField(
    crustParams,
    'coastRoughness',
    '$.initial.crust.params.coastRoughness',
    {
      ...PARAMETER_RANGES.crustVariation,
      fallback: INITIAL_GENERATION_DEFAULTS.crust.coastRoughness,
    },
    warnings,
  );
  validateManualCenters(
    crustParams,
    'manualCenters',
    '$.initial.crust.params.manualCenters',
    warnings,
  );

  const plateParams = validateInitialLayer(initial, 'plates', warnings);
  const plateCountMin = numberField(
    plateParams,
    'plateCountMin',
    '$.initial.plates.params.plateCountMin',
    {
      ...PARAMETER_RANGES.plateCount,
      fallback: INITIAL_GENERATION_DEFAULTS.plates.plateCountMin,
      integer: true,
    },
    warnings,
  );
  const plateCountMax = numberField(
    plateParams,
    'plateCountMax',
    '$.initial.plates.params.plateCountMax',
    {
      ...PARAMETER_RANGES.plateCount,
      fallback: INITIAL_GENERATION_DEFAULTS.plates.plateCountMax,
      integer: true,
    },
    warnings,
  );
  if (plateCountMin > plateCountMax) {
    plateParams.plateCountMin = plateCountMax;
    plateParams.plateCountMax = plateCountMin;
    warnings.push({
      path: '$.initial.plates.params.plateCountMin',
      message: 'plateCountMin exceeded plateCountMax; the values were swapped',
    });
  }
  numberField(
    plateParams,
    'sizeVariation',
    '$.initial.plates.params.sizeVariation',
    {
      ...PARAMETER_RANGES.plateSizeVariation,
      fallback: INITIAL_GENERATION_DEFAULTS.plates.sizeVariation,
    },
    warnings,
  );
  numberField(
    plateParams,
    'minFraction',
    '$.initial.plates.params.minFraction',
    {
      ...PARAMETER_RANGES.plateMinFraction,
      fallback: INITIAL_GENERATION_DEFAULTS.plates.minFraction,
    },
    warnings,
  );
  numberField(
    plateParams,
    'maxFraction',
    '$.initial.plates.params.maxFraction',
    {
      ...PARAMETER_RANGES.plateMaxFraction,
      fallback: INITIAL_GENERATION_DEFAULTS.plates.maxFraction,
    },
    warnings,
  );
  numberField(
    plateParams,
    'continentIntegrity',
    '$.initial.plates.params.continentIntegrity',
    {
      ...PARAMETER_RANGES.continentIntegrity,
      fallback: INITIAL_GENERATION_DEFAULTS.plates.continentIntegrity,
    },
    warnings,
  );
  validateLocks(initial, 'crust', warnings);
  validateLocks(initial, 'plates', warnings);
  validateManualCenters(
    plateParams,
    'manualSeeds',
    '$.initial.plates.params.manualSeeds',
    warnings,
  );

  const motionParams = validateInitialLayer(initial, 'motion', warnings);
  const minSpeed = numberField(
    motionParams,
    'minSpeedCmYr',
    '$.initial.motion.params.minSpeedCmYr',
    {
      ...PARAMETER_RANGES.plateSpeed,
      fallback: INITIAL_GENERATION_DEFAULTS.motion.minSpeedCmYr,
    },
    warnings,
  );
  const maxSpeed = numberField(
    motionParams,
    'maxSpeedCmYr',
    '$.initial.motion.params.maxSpeedCmYr',
    {
      ...PARAMETER_RANGES.plateSpeed,
      fallback: INITIAL_GENERATION_DEFAULTS.motion.maxSpeedCmYr,
    },
    warnings,
  );
  if (minSpeed > maxSpeed) {
    motionParams.minSpeedCmYr = maxSpeed;
    motionParams.maxSpeedCmYr = minSpeed;
    warnings.push({
      path: '$.initial.motion.params.minSpeedCmYr',
      message: 'minSpeedCmYr exceeded maxSpeedCmYr; the values were swapped',
    });
  }
  validateLocks(initial, 'motion', warnings);
  validateManualMotion(motionParams, warnings);
  if (initial.hotspots !== undefined && !Array.isArray(initial.hotspots)) {
    warnings.push({
      path: '$.initial.hotspots',
      message: 'Expected an array; removing the field',
    });
    delete initial.hotspots;
  }

  const simulation = ensureRecord(
    project,
    'simulation',
    '$.simulation',
    warnings,
  );
  numberField(
    simulation,
    'dtMyr',
    '$.simulation.dtMyr',
    { ...PARAMETER_RANGES.dtMyr, fallback: SIMULATION_DEFAULTS.dtMyr },
    warnings,
  );
  numberField(
    simulation,
    'durationMyr',
    '$.simulation.durationMyr',
    {
      ...PARAMETER_RANGES.durationMyr,
      fallback: SIMULATION_DEFAULTS.durationMyr,
    },
    warnings,
  );
  const alpha = numberField(
    simulation,
    'alpha',
    '$.simulation.alpha',
    {
      ...PARAMETER_RANGES.motionAlpha,
      fallback: SIMULATION_PROCESS_DEFAULTS.motionAlpha,
    },
    warnings,
  );
  const tau = numberField(
    simulation,
    'tau',
    '$.simulation.tau',
    {
      ...PARAMETER_RANGES.motionTauMyr,
      fallback: SIMULATION_PROCESS_DEFAULTS.motionRelaxationTauMyr,
    },
    warnings,
  );
  const process = ensureRecord(
    simulation,
    'process',
    '$.simulation.process',
    warnings,
  );
  validateProcessSettings(
    process,
    '$.simulation.process',
    warnings,
    alpha,
    tau,
  );
  // alpha/tau mirror the process block (spec 9.2 example);
  // the process block is authoritative when both are given.
  simulation.alpha = process.motionAlpha;
  simulation.tau = process.motionRelaxationTauMyr;

  const climate = ensureRecord(project, 'climate', '$.climate', warnings);
  if (climate.type === undefined) {
    climate.type = CLIMATE_DEFAULTS.type;
  } else if (climate.type !== 'uniform') {
    warnings.push({
      path: '$.climate.type',
      message: `Climate provider ${JSON.stringify(climate.type)} is preserved but not applied; uniform climate is used`,
    });
  }
  numberField(
    climate,
    'uniformPrecipitation',
    '$.climate.uniformPrecipitation',
    { min: 0, max: 10, fallback: CLIMATE_DEFAULTS.uniformPrecipitation },
    warnings,
  );
  numberField(
    climate,
    'uniformTemperatureC',
    '$.climate.uniformTemperatureC',
    { min: -100, max: 100, fallback: CLIMATE_DEFAULTS.uniformTemperatureC },
    warnings,
  );

  const playback = ensureRecord(project, 'playback', '$.playback', warnings);
  numberField(
    playback,
    'frameIntervalSteps',
    '$.playback.frameIntervalSteps',
    { ...PARAMETER_RANGES.frameIntervalSteps, fallback: 1, integer: true },
    warnings,
  );
  numberField(
    playback,
    'checkpointIntervalSteps',
    '$.playback.checkpointIntervalSteps',
    {
      ...PARAMETER_RANGES.checkpointIntervalSteps,
      fallback: PLAYBACK_DEFAULTS.checkpointIntervalSteps,
      integer: true,
    },
    warnings,
  );
  numberField(
    playback,
    'frameMemoryBudgetBytes',
    '$.playback.frameMemoryBudgetBytes',
    {
      ...PARAMETER_RANGES.memoryBudgetBytes,
      fallback: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
      integer: true,
    },
    warnings,
  );
  numberField(
    playback,
    'checkpointMemoryBudgetBytes',
    '$.playback.checkpointMemoryBudgetBytes',
    {
      ...PARAMETER_RANGES.memoryBudgetBytes,
      fallback: PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
      integer: true,
    },
    warnings,
  );
  numberField(
    playback,
    'historyMemoryBudgetBytes',
    '$.playback.historyMemoryBudgetBytes',
    {
      ...PARAMETER_RANGES.memoryBudgetBytes,
      fallback: PLAYBACK_DEFAULTS.historyMemoryBudgetBytes,
      integer: true,
    },
    warnings,
  );
  numberField(
    playback,
    'positionMyr',
    '$.playback.positionMyr',
    { min: 0, max: PARAMETER_RANGES.durationMyr.max, fallback: 0 },
    warnings,
  );
  numberField(
    playback,
    'completedSteps',
    '$.playback.completedSteps',
    { min: 0, max: 1_000_000, fallback: 0, integer: true },
    warnings,
  );

  validateEditLog(project, warnings);
  validateLayers(project, warnings);

  const view = ensureRecord(project, 'view', '$.view', warnings);
  const viewEnums: Record<string, readonly string[]> = {
    mode: ['3d', '2d'],
    layer: [
      'elevation',
      'plateId',
      'crustType',
      'thickness',
      'age',
      'boundaryType',
      'volcanic',
      'sediment',
    ],
    projection: ['equirectangular', 'robinson', 'mollweide', 'orthographic'],
  };
  for (const [key, allowed] of Object.entries(viewEnums)) {
    const value = view[key];
    if (value !== undefined && !allowed.includes(value as string)) {
      warnings.push({
        path: `$.view.${key}`,
        message: `Unknown value ${JSON.stringify(value)}; removing the field`,
      });
      delete view[key];
    }
  }
  if (view.exaggeration !== undefined) {
    numberField(
      view,
      'exaggeration',
      '$.view.exaggeration',
      {
        ...PARAMETER_RANGES.elevationExaggeration,
        fallback: RENDER_DEFAULTS.elevationExaggeration,
      },
      warnings,
    );
  }
  if (view.centerLatitudeDeg !== undefined) {
    numberField(
      view,
      'centerLatitudeDeg',
      '$.view.centerLatitudeDeg',
      { min: -90, max: 90, fallback: 0 },
      warnings,
    );
  }
  if (view.centerLongitudeDeg !== undefined) {
    numberField(
      view,
      'centerLongitudeDeg',
      '$.view.centerLongitudeDeg',
      { min: -180, max: 180, fallback: 0 },
      warnings,
    );
  }

  return { project: project as unknown as ProjectFile, warnings, errors };
}

/**
 * Pre-run validation (spec 8.4, M7-C2): contradictions in
 * the generation form are reported before anything runs.
 * Pure and UI-independent; returns human-readable warnings
 * (empty = ready). Out-of-range single values are already
 * clamped by the form sliders, so this checks relations
 * between values and manual data.
 */
export interface GenerationSettingsCheck {
  crust: {
    landFraction: number;
    continentCount: number;
    sizeVariation: number;
    coastRoughness: number;
  };
  plates: {
    plateCountMin: number;
    plateCountMax: number;
    sizeVariation: number;
    minFraction: number;
    maxFraction: number;
    continentIntegrity: number;
    manualSeeds?: readonly { latDeg: number; lonDeg: number; weight: number }[];
  };
  motion: {
    minSpeedCmYr: number;
    maxSpeedCmYr: number;
    manualMotion?: readonly {
      plateId: number;
      omega: readonly [number, number, number];
    }[];
  };
  /** Plate count of the authoritative ID layer, if any. */
  manualPlateCount?: number;
  shapeLockedPlateIds?: readonly number[];
  velocityLockedPlateIds?: readonly number[];
  crustLockCellCount?: number;
}

export function validateGenerationSettings(
  settings: GenerationSettingsCheck,
): string[] {
  const warnings: string[] = [];
  const { crust, plates, motion } = settings;
  if (plates.plateCountMin > plates.plateCountMax) {
    warnings.push(
      `プレート数の下限（${plates.plateCountMin}）が上限（${plates.plateCountMax}）を超えています`,
    );
  }
  if (plates.minFraction > plates.maxFraction) {
    warnings.push('プレート面積率の下限が上限を超えています');
  }
  if (plates.plateCountMax * plates.minFraction > 1) {
    warnings.push(
      'プレート数上限 × 面積率下限が100%を超えるため、全プレートに下限面積を配れません',
    );
  }
  if (plates.plateCountMin * plates.maxFraction < 1) {
    warnings.push(
      'プレート数下限 × 面積率上限が100%未満のため、全球を覆えません',
    );
  }
  if (motion.minSpeedCmYr > motion.maxSpeedCmYr) {
    warnings.push('プレート速度の下限が上限を超えています');
  }
  if (crust.continentCount === 1 && crust.landFraction > 0.6) {
    warnings.push('大陸1つで陸地率60%超は、ほぼ全球が陸地になります');
  }
  const seeds = plates.manualSeeds ?? [];
  if (seeds.length > 0 && seeds.length < 2) {
    warnings.push('シード点は2つ以上必要です');
  }
  for (let i = 0; i < seeds.length; i += 1) {
    const seed = seeds[i]!;
    if (!(seed.weight > 0) || !Number.isFinite(seed.weight)) {
      warnings.push(`シード点${i + 1}の重みが正ではありません`);
    }
    for (let j = i + 1; j < seeds.length; j += 1) {
      const other = seeds[j]!;
      const dot =
        Math.sin((seed.latDeg * Math.PI) / 180) *
          Math.sin((other.latDeg * Math.PI) / 180) +
        Math.cos((seed.latDeg * Math.PI) / 180) *
          Math.cos((other.latDeg * Math.PI) / 180) *
          Math.cos(((seed.lonDeg - other.lonDeg) * Math.PI) / 180);
      if (dot > Math.cos((2 * Math.PI) / 180)) {
        warnings.push(`シード点${i + 1}と${j + 1}が近すぎます（2°以内）`);
      }
    }
  }
  const plateCount = settings.manualPlateCount ?? plates.plateCountMax;
  for (const entry of motion.manualMotion ?? []) {
    if (entry.plateId < 0 || entry.plateId >= plateCount) {
      warnings.push(
        `手動運動のプレート${entry.plateId}が存在しません（プレート数 ${plateCount}）`,
      );
    }
    if (!entry.omega.every((value) => Number.isFinite(value))) {
      warnings.push(`プレート${entry.plateId}の角速度が有限ではありません`);
    }
  }
  for (const id of settings.shapeLockedPlateIds ?? []) {
    if (id < 0 || id >= plateCount) {
      warnings.push(`形状ロックのプレート${id}が存在しません`);
    }
  }
  for (const id of settings.velocityLockedPlateIds ?? []) {
    if (id < 0 || id >= plateCount) {
      warnings.push(`運動ロックのプレート${id}が存在しません`);
    }
  }
  if (settings.crustLockCellCount !== undefined && settings.crustLockCellCount === 0) {
    warnings.push('地殻ロック領域が空です');
  }
  return warnings;
}
