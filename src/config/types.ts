// Project-file types (spec 9.2, M7 stage A).
//
// Every interface extends JsonRecord: unknown fields are
// part of the format contract. They are preserved verbatim
// through load -> save (spec 9.2 compatibility, 9.7b), so
// the types describe the known fields without forbidding
// others. Validation and clamping live in validate.ts;
// schemaVersion migrations in migrations/index.ts; the JSON
// Schema (draft 2020-12) in project-schema.ts.
//
// Schema version 2 is the first version the app writes.
// Version 1 is the shape sketched in spec 9.2 (initial
// params named landFraction/continents, countRange/sigma,
// speedRangeCmYr; editLog entries {timeMyr, type, content});
// the 1 -> 2 migration rewrites those into the exact
// runtime setting names below so a loaded file reproduces
// the run bit for bit. See tests/fixtures/
// project-v1.tectosim.json for a version 1 file.

export type JsonRecord = Record<string, unknown>;

export interface ProjectMeta extends JsonRecord {
  name?: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface InitialLayer extends JsonRecord {
  mode: 'auto' | 'manual';
  params?: JsonRecord;
  locks?: JsonRecord;
}

export interface InitialState extends JsonRecord {
  crust?: InitialLayer;
  plates?: InitialLayer;
  motion?: InitialLayer;
  hotspots?: unknown[];
}

export interface PlanetConfig extends JsonRecord {
  radiusKm: number;
  axialTiltDeg?: number;
  rotationPeriodHours?: number;
  seaLevelM: number;
  densitiesKgM3?: {
    continentalCrust: number;
    oceanicCrust: number;
    mantle: number;
    seawater: number;
    [key: string]: unknown;
  };
  crustThicknessKm?: {
    continental: number;
    oceanic: number;
    continentalMin: number;
    continentalMax: number;
    [key: string]: unknown;
  };
}

export interface GridConfig extends JsonRecord {
  subdivision: number;
}

/**
 * Process settings in force at the start of the run: the
 * exact SimulationProcessSettings shape the worker takes
 * (src/worker/protocol.ts). Later changes are editLog
 * entries, not edits to this block.
 */
export interface ProcessSettingsRecord extends JsonRecord {
  motionAlpha: number;
  motionRelaxationTauMyr: number;
  seaLevelMode: 'fixed' | 'keepLandFraction';
  eventCollisionLockEnabled: boolean;
  eventSlabBreakoffEnabled: boolean;
  eventSmallPlateMergeEnabled: boolean;
  eventSubductionInitiationEnabled: boolean;
  eventContinentalRiftEnabled: boolean;
  volcanoEnabled: boolean;
  erosionEnabled: boolean;
  erosionCoefficientK: number;
  hotspotCount: number;
  hotspotSeed: number;
}

export interface SimulationConfig extends JsonRecord {
  dtMyr: number;
  durationMyr: number;
  /** Mirrors process.motionAlpha for spec 9.2 readers. */
  alpha?: number;
  /** Mirrors process.motionRelaxationTauMyr. */
  tau?: number;
  process?: ProcessSettingsRecord;
}

/**
 * One recorded edit (spec 7.7): the worker edit-log entry
 * verbatim, so replaying the log reproduces the run.
 * `step` is the computation step at which the edit was
 * applied (it affects the transition to step + 1).
 */
export interface ProjectEditLogEntry extends JsonRecord {
  step: number;
  edit: JsonRecord;
}

/**
 * A large typed array in `layers` (spec 9.2): deflate +
 * base64 of the little-endian element bytes. `length` is
 * the element count, so a decoder can check the inflated
 * size before trusting the data.
 */
export interface LayerData extends JsonRecord {
  type: 'int16' | 'uint8' | 'uint16' | 'float32';
  length: number;
  encoding: string;
  data: string;
}

export interface PlaybackConfig extends JsonRecord {
  frameIntervalSteps?: number;
  checkpointIntervalSteps?: number;
  frameMemoryBudgetBytes?: number;
  checkpointMemoryBudgetBytes?: number;
  historyMemoryBudgetBytes?: number;
  /** Playback position when saved, Myr (view state). */
  positionMyr?: number;
  /** Steps computation had reached when saved. */
  completedSteps?: number;
}

export interface ProjectFile extends JsonRecord {
  format: 'tectosim';
  schemaVersion: number;
  appVersion?: string;
  meta: ProjectMeta;
  seed: number;
  planet: PlanetConfig;
  grid: GridConfig;
  initial: InitialState;
  simulation: SimulationConfig;
  climate?: JsonRecord;
  playback?: PlaybackConfig;
  editLog: ProjectEditLogEntry[];
  layers?: Record<string, LayerData>;
  view?: JsonRecord;
}
