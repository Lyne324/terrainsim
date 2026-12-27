// Simulation state: constants, process config, the plate table,
// crust samples (SoA), world fields and preallocated work buffers
// (spec 3.2-3.4, 10.3), plus state creation and the sample-table
// primitives (add/delete, continental thickness transfer) shared
// by the process modules. Lowest layer: imports no process module.
// createSimState here allocates and fills the state; index.ts
// completes initialisation (rotation matrices, boundary
// classification, convergence distance, elevation) so this
// module stays below rotate/boundary/converge/fields.

import {
  PARAMETER_RANGES,
  PLANET_DEFAULTS,
  SIMULATION_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../../config/defaults.ts';
import {
  type ClimateProvider,
  type ClimateType,
  createClimateProvider,
} from '../climate.ts';
import { type SphereGrid } from '../grid.ts';
import { type Profiler, createProfiler } from '../perf.ts';
import { type Rng, createRng, deriveSeed } from '../rng.ts';
import { type SimDiagnostics, createDiagnostics } from './diagnostics.ts';

export const CRUST_OCEANIC = 0;

export const CRUST_CONTINENTAL = 1;

export const BOUNDARY_INTERIOR = 0;

export const BOUNDARY_CONVERGENT = 1;

export const BOUNDARY_DIVERGENT = 2;

export const BOUNDARY_TRANSFORM = 3;

// Convergence sub-kind stored per boundary segment (work buffer only).
export const CONVERGENCE_NONE = 0;

export const CONVERGENCE_OCEANIC_CONTINENTAL = 1;

export const CONVERGENCE_OCEANIC_OCEANIC = 2;

export const CONVERGENCE_CONTINENTAL_CONTINENTAL = 3;

// Per-cell assignment outcome of the latest assign phase.
export const CELL_ASSIGNED = 0;

export const CELL_GAP = 1;

export const CELL_OVERLAP = 2;

// Gap-cell classification (M3 final fix, spec 6.2/6.3), judged
// from the owner plates of determined cells within
// gapClassificationRingDepth rings of the gap cell:
// (a) one plate only: a sample-density hole inside that plate,
//     filled by interpolation (not new crust);
// (b) two or more plates and the facing pair diverges, oceanic
//     facing crust: true divergence, new young oceanic crust;
// (c) two or more plates, the facing pair diverges and both
//     sides are continental: true divergence, continental rift;
// (d) two or more plates but the facing pair converges or is
//     transform: filled by interpolation from the nearer plate
//     (not new crust).
export const GAP_CLASS_HOLE = 0;

export const GAP_CLASS_TRUE_DIVERGENCE_OCEANIC = 1;

export const GAP_CLASS_TRUE_DIVERGENCE_RIFT = 2;

export const GAP_CLASS_BOUNDARY_INTERPOLATION = 3;

export interface SimulationProcessConfig {
  dtMyr: number;
  radiusKm: number;
  /** Sea level, m; land is elevation above this (spec 6.6, 6.8). */
  seaLevelM: number;
  profilerEnabled: boolean;
  kmPerMyrPerCmYr: number;
  metersPerKilometer: number;
  sampleCapacityFactor: number;
  searchRadiusFactor: number;
  boundaryEpsilonCmYr: number;
  boundaryNormalSmoothingDepth: number;
  oceanicThicknessKm: number;
  riftOceanicThresholdKm: number;
  riftZoneWidthKm: number;
  gapClassificationRingDepth: number;
  gapHoleSearchRadiusFactor: number;
  riftOpeningFallbackSpacingFactor: number;
  collisionWidthKm: number;
  arcInnerKm: number;
  arcOuterKm: number;
  arcThickeningKmPerMyrPerCmYr: number;
  islandArcContinentalThresholdKm: number;
  maxThicknessKm: number;
  sedimentAccretionFraction: number;
  trenchWidthKm: number;
  trenchDepthKm: number;
  resampleIntervalSteps: number;
  resampleCrowdedThreshold: number;
  sampleDensityTarget: number;
  capacityForcedThinUsageRatio: number;
  capacityForcedThinThreshold: number;
  idwEpsilonSpacingSquaredFactor: number;
  riftMinDivergentBoundaryLengthKm: number;
  isolatedFragmentMaxAreaFraction: number;
  majorityFilterSameNeighborMax: number;
  majorityFilterEnabled: boolean;
  gapContinentalNeighborFraction: number;
  continentalOwnershipWeightFactor: number;
  continentalThicknessTransferFraction: number;
  crustDiffusionKm2PerMyr: number;
  crustDiffusionStabilityLimit: number;
  crustDiffusionWritebackRelaxation: number;
  convergenceKernelMode: number;
  arcKernelHalfWidthKm: number;
  fieldConvergenceThickeningEnabled: boolean;
  // M4: climate provider (spec 6.6), volcano/erosion switches and
  // hotspot/volcano coefficients (spec 6.7). Defaults in
  // src/config/defaults.ts.
  climateType: ClimateType;
  uniformPrecipitation: number;
  uniformTemperatureC: number;
  precipitationReference: number;
  volcanoEnabled: boolean;
  erosionEnabled: boolean;
  hotspotCount: number;
  /** Manual hotspots; when non-null, overrides hotspotCount. */
  hotspots: readonly HotspotInput[] | null;
  hotspotStrengthMin: number;
  hotspotStrengthMax: number;
  hotspotRadiusKm: number;
  hotspotGaussianSigmaKm: number;
  hotspotVolcanicRateKmPerMyr: number;
  hotspotVolcanicMaxKm: number;
  arcVolcanicRateKmPerMyr: number;
  arcVolcanicReferenceVnCmYr: number;
  arcVolcanicMaxKm: number;
  /** Total volcanic-body cap on continental crust, km (M5). */
  volcanicMaxKmContinental: number;
  volcanicDecayTauMyr: number;
  erosionFloodEpsilonM: number;
  /** Stream-power coefficient K (spec 6.6); K_eff = K * P / P0. */
  erosionCoefficientK: number;
  /** Continental thickness floor under erosion, km. */
  erosionContinentalMinThicknessKm: number;
  /** Deposition spread radius from a river mouth, km. */
  depositionRadiusKm: number;
  /** Deposition weight decay length, km: exp(-d / decay). */
  depositionDecayKm: number;
  /** Search radius for the sediment-accretion recipient, km. */
  sedimentAccretionSearchRadiusKm: number;
  /** Sediment elevation contribution, m per km (spec 6.8). */
  sedimentElevationMPerKm: number;
  /** Sediment thickness cap, km (spec 6.6). */
  sedimentMaxKm: number;
  /** Bypass reach from a river mouth, km (spec 6.6). */
  sedimentBypassRadiusKm: number;
  // M5 stage (1): plate-motion automatic change (spec 5.2-5.3).
  // Defaults and calibration notes in src/config/defaults.ts.
  /** Automatic-change strength alpha, 0..1 (0 = omega frozen). */
  motionAlpha: number;
  motionSpinFactor: number;
  seaLevelMode: 'fixed' | 'keepLandFraction';
  seaLevelMaxStepM: number;
  seaLevelLimitM: number;
  seaLevelHistogramBinM: number;
  seaLevelHistogramMinM: number;
  seaLevelHistogramBins: number;
  /** Relaxation time tau toward the target omega, Myr. */
  motionRelaxationTauMyr: number;
  /** Per-step cap on maximum-surface-speed change, cm/yr. */
  motionMaxSurfaceSpeedChangeCmYr: number;
  /** Physical cap on omega_target surface speed, cm/yr. */
  velocityMaxCmYr: number;
  /**
   * Explicit initial subduction pairs [subducting, upper], or
   * null to flag the oceanic side of every initial convergent
   * boundary. When set, only these pairs are flagged.
   */
  initialSubductionPairs: readonly (readonly [number, number])[] | null;
  slabPullCoefficient: number;
  ridgePushCoefficient: number;
  collisionResistanceCoefficient: number;
  slabPullAgeReferenceMyr: number;
  collisionReferenceThicknessKm: number;
  resistanceMuOceanic: number;
  resistanceMuContinentalBase: number;
  resistanceMuContinentalThicknessCoefficient: number;
  resistanceMuContinentalThicknessOffsetKm: number;
  resistanceMuContinentalThicknessScaleKm: number;
  /** Calibration factor kappa in omega_eq = kappa * M^-1 * tau. */
  forceBalanceKappa: number;
  forceSingularRelativeEpsilon: number;
  /** Fixed plate-table capacity; ids are never reused (M5). */
  plateCapacity: number;
  // M5 stage (3): discrete events (spec 5.4).
  /** Merges are skipped at or below this active plate count. */
  minPlateCount: number;
  eventCollisionLockEnabled: boolean;
  collisionLockVnMaxCmYr: number;
  collisionLockDurationMyr: number;
  collisionLockMinContactKm: number;
  eventSlabBreakoffEnabled: boolean;
  slabBreakoffDelayMyr: number;
  eventSmallPlateMergeEnabled: boolean;
  smallPlateAreaFraction: number;
  thinSliverMinCells: number;
  thinSliverBorderFraction: number;
  thinSliverMaxDistanceCells: number;
  eventSubductionInitiationEnabled: boolean;
  subductionInitiationAgeMyr: number;
  subductionInitiationProbabilityPerMyr: number;
  eventLogCapacity: number;
  // M5 stage (4): continental rifting (spec 5.4).
  eventContinentalRiftEnabled: boolean;
  riftContinentalAreaFractionMin: number;
  riftMaxSpeedCmYr: number;
  riftStagnationDurationMyr: number;
  riftProbabilityPerMyr: number;
  riftSeparationSpeedCmYr: number;
  riftMinSplitLengthKm: number;
  riftSplitNoiseAmplitude: number;
  riftMinSideAreaFraction: number;
}

/** Manual hotspot definition: mantle-frame position and strength. */
export interface HotspotInput {
  /** Unit vector (normalised on use); does not follow any plate. */
  position: readonly [number, number, number];
  /** Strength, within [hotspotStrengthMin, hotspotStrengthMax]. */
  strength: number;
}

/** Hotspots in use (SoA, capacity = PARAMETER_RANGES.hotspotCount.max). */
export interface HotspotTable {
  count: number;
  /** Mantle-frame unit vectors, 3 per hotspot. */
  position: Float64Array;
  strength: Float64Array;
}

export const DEFAULT_SIMULATION_CONFIG: SimulationProcessConfig = {
  dtMyr: SIMULATION_DEFAULTS.dtMyr,
  radiusKm: PLANET_DEFAULTS.radiusKm,
  seaLevelM: PLANET_DEFAULTS.seaLevelM,
  profilerEnabled: true,
  ...SIMULATION_PROCESS_DEFAULTS,
};

/** Subset of GeneratedInitialState that createSimState consumes. */
export interface SimInitInput {
  crustType: Uint8Array;
  thickness: Float32Array;
  age: Float32Array;
  plateId: Uint16Array;
  plateCount: number;
  omega0: Float64Array;
  elevationM: Float32Array;
  boundaryType: Uint8Array;
  /** Motion locks (spec 4.7, M7-C2); absent = none locked. */
  velocityLocked?: Uint8Array;
}

export interface PlateTable {
  /** Number of plate slots allocated (ids 0..count-1 so far). */
  count: number;
  /** Currently active plates (merges deactivate slots, M5). */
  activeCount: number;
  /** Fixed capacity the arrays are allocated at (M5). */
  capacity: number;
  id: Uint16Array;
  /** 1 = active plate; merged-away slots are 0 (M5 stage (3)). */
  active: Uint8Array;
  /** Cumulative rotation, local -> world, [x,y,z,w] per plate. */
  quaternion: Float64Array;
  /**
   * Current angular velocity, world frame, rad/Myr. Updated by
   * the force balance each step unless motionAlpha is 0 or the
   * plate is velocityLocked (M5 stage (1), spec 5.2).
   */
  omega: Float64Array;
  omega0: Float64Array;
  /** 1 = velocity locked: omega stays at omega0 (spec 4.7). */
  velocityLocked: Uint8Array;
  /** Row-major rotation matrix per plate (work buffer). */
  rotationMatrix: Float64Array;
}

export interface CrustSamples {
  capacity: number;
  aliveCount: number;
  /** Plate-local unit vectors, 3 per sample. */
  local: Float32Array;
  /** World unit vectors, 3 per sample. */
  world: Float32Array;
  plate: Uint16Array;
  crustType: Uint8Array;
  thickness: Float32Array;
  age: Float32Array;
  volcanic: Float32Array;
  sediment: Float32Array;
  originTimeMyr: Float32Array;
  /** Owning world-grid cell; also the hint for the next nearest search. */
  cell: Int32Array;
  alive: Uint8Array;
  /** Compact list of alive sample indices (swap-remove on delete). */
  aliveList: Int32Array;
  aliveIndex: Int32Array;
  freeList: Int32Array;
  freeCount: number;
}

export interface WorldFields {
  elevation: Float32Array;
  plateId: Uint16Array;
  crustType: Uint8Array;
  thickness: Float32Array;
  age: Float32Array;
  volcanic: Float32Array;
  sediment: Float32Array;
  boundaryType: Uint8Array;
}

export interface SimWorkBuffers {
  bucketCounts: Uint32Array;
  bucketOffsets: Uint32Array;
  bucketCursor: Uint32Array;
  bucketEntries: Int32Array;
  cellKind: Uint8Array;
  cellSample: Int32Array;
  gapCells: Int32Array;
  gapCellCount: number;
  overlapCells: Int32Array;
  overlapCellCount: number;
  cellConvergentPlateA1: Int32Array;
  cellConvergentPlateB1: Int32Array;
  cellConvergentPlateA2: Int32Array;
  cellConvergentPlateB2: Int32Array;
  candidateIndices: Int32Array;
  candidateDistSq: Float32Array;
  /** IDW weight 1 / (distSq + epsilon) per assign candidate. */
  candidateWeights: Float64Array;
  candidatePlates: Int32Array;
  candidateBestSample: Int32Array;
  candidateBestDistSq: Float64Array;
  candidateWeightSum: Float64Array;
  plateCandidateStamp: Int32Array;
  plateCandidateSlot: Int32Array;
  assignGeneration: number;
  // Gap classification scratch (M3 final fix): per-gap-ordinal
  // class, facing plates (A = nearer determined cell), facing
  // pair v_n (cm/yr, convergent positive as in segmentVnCmYr),
  // largest same-pair divergent component (segments) and nearest
  // determined cell. Sized by cellCount (gap count <= cellCount).
  gapClass: Uint8Array;
  gapPlateA: Int32Array;
  gapPlateB: Int32Array;
  gapVnCmYr: Float32Array;
  gapRiftComponentSegments: Int32Array;
  gapNearestCell: Int32Array;
  // Per-plate scratch while classifying one gap cell.
  facingPlates: Int32Array;
  facingCellCount: Int32Array;
  facingContinentalCellCount: Int32Array;
  facingNearestCell: Int32Array;
  facingNearestDistSq: Float64Array;
  segmentCellI: Int32Array;
  segmentCellJ: Int32Array;
  segmentPlateI: Int32Array;
  segmentPlateJ: Int32Array;
  segmentType: Uint8Array;
  segmentKind: Uint8Array;
  segmentRawVnCmYr: Float32Array;
  segmentVnCmYr: Float32Array;
  segmentVelocityDiff: Float32Array;
  segmentBucketCounts: Uint32Array;
  segmentBucketOffsets: Uint32Array;
  segmentBucketCursor: Uint32Array;
  segmentBucketEntries: Int32Array;
  segmentVisitedStamp: Int32Array;
  segmentQueue: Int32Array;
  segmentDistance: Int32Array;
  segmentBfsGeneration: number;
  segmentAdjacency: Int32Array;
  segmentAdjacencyCount: Uint8Array;
  segmentMidpoint: Float32Array;
  segmentNormal: Float32Array;
  /**
   * PCA-smoothed segment normal (same orientation as
   * segmentNormal), written by finalizeSegmentRange; the
   * force calculation uses this (stage (2): raw normals
   * changed reference torques by 23-44%).
   */
  segmentSmoothedNormal: Float32Array;
  segmentSubductingPlate: Int32Array;
  segmentUpperPlate: Int32Array;
  /** Same-plate-pair divergent component size (segments), 0 if none. */
  segmentComponentSize: Int32Array;
  segmentCount: number;
  boundaryDistanceKm: Float32Array;
  nearestConvergentSegment: Int32Array;
  convergenceStamp: Int32Array;
  convergenceGeneration: number;
  bfsQueue: Int32Array;
  bfsVisitedStamp: Int32Array;
  bfsDistance: Int32Array;
  bfsGeneration: number;
  elevationBase: Float32Array;
  elevationSmooth: Float32Array;
  componentId: Int32Array;
  componentSizes: Int32Array;
  componentPlates: Int32Array;
  plateLargestComponent: Int32Array;
  plateMainComponent: Int32Array;
  flipCells: Int32Array;
  flipTargetPlate: Int32Array;
  flipSourceCell: Int32Array;
  resampleSums: Float64Array;
  resampleNearestSample: number;
  resampleNearestDistSq: number;
  resampleNearestContinentalSample: number;
  resampleNearestContinentalDistSq: number;
  resampleFoundCount: number;
  /** Per-cell thickness delta from lateral diffusion (work). */
  diffusionDeltaKm: Float32Array;
  /** Top convergent-segment candidates per cell, stride 4 (work). */
  convergenceCandidates: Int32Array;
  convergenceParent: Int32Array;
  convergenceCandidateDistSq: Float32Array;
  /** Precomputed arc thickening delta per cell, km (work). */
  convergenceDeltaKm: Float32Array;
  convergenceDeltaKind: Uint8Array;
  convergenceDeltaUpperPlate: Int32Array;
  // Erosion flow routing (M4, spec 6.6): receiver tree from
  // Priority-Flood, land cells in downstream-first pop order,
  // receiver chord distance, filled elevation, drainage area,
  // and the binary-heap / visited-stamp scratch. Filled by
  // buildErosionFlowTree in erosion.ts.
  flowReceiver: Int32Array;
  flowOrder: Int32Array;
  flowOrderCount: number;
  flowDistanceKm: Float32Array;
  filledElevationM: Float64Array;
  drainageAreaKm2: Float64Array;
  flowHeapCells: Int32Array;
  flowVisitedStamp: Int32Array;
  flowGeneration: number;
  // Implicit erosion / deposition (M4 step 3, spec 6.6): solved
  // elevation h* and applied erosion depth per land cell, the
  // sediment volume flux accumulated downstream (km^3), the
  // deposition thickness delta per sea cell, river-mouth source
  // aggregation, and the deposition BFS scratch. Filled by
  // applyErosion in erosion.ts; cleared at the start of each
  // erosion step.
  erosionElevationStarM: Float64Array;
  erosionDepthM: Float64Array;
  erosionSedimentFluxKm3: Float64Array;
  depositionDeltaKm: Float64Array;
  depositionSourceVolumeKm3: Float64Array;
  depositionSources: Int32Array;
  depositionQueue: Int32Array;
  depositionDistanceKm: Float64Array;
  depositionWeight: Float64Array;
  /** Per-cell deposition capacity cache within one distribution pass. */
  depositionCapacityKm: Float64Array;
  /** areas[cell] * radiusKm^2, precomputed (identical product). */
  cellAreaKm2: Float64Array;
  depositionVisitedStamp: Int32Array;
  depositionGeneration: number;
  // Write-back accounting scratch (diagnostic only): per-cell
  // sums of owning-sample erosion/deposition deltas and owner
  // counts, for the mean-per-cell write-back volumes.
  writebackErodedDeltaSumKm: Float64Array;
  /** Cells with any erosion/deposition/consolidation delta. */
  writebackNeeded: Uint8Array;
  /** Composed-elevation cache for the consolidation pass. */
  composedElevationCache: Float64Array;
  composedElevationStamp: Int32Array;
  composedElevationGeneration: number;
  writebackDepositedDeltaSumKm: Float64Array;
  writebackOwnerCount: Int32Array;
  // Sediment consolidation scratch (M4 final fix): per-cell
  // sediment removed by consolidation, crust thickness added,
  // and sediment transferred in from an adjacent oceanic land
  // cell, all km this step. Filled by applyErosion and consumed
  // by its sample write-back.
  consolidationRemovedKm: Float64Array;
  consolidationThicknessKm: Float64Array;
  consolidationTransferKm: Float64Array;
  // River-mouth sources whose deposition overflowed the local
  // accommodation this step (bypass seeds), km^3 in the volume
  // array indexed by cell.
  depositionOverflowSources: Int32Array;
  depositionOverflowVolumeKm3: Float64Array;
  // Arc-volcano delta per cell, km this step, and its upper plate
  // (M4, spec 6.7). Precomputed once per volcano step from the
  // convergence distance field so sample/field loops are lookups.
  arcVolcanicDeltaKm: Float32Array;
  arcVolcanicUpperPlate: Int32Array;
  /** Hotspot addition per cell, precomputed in initializeHotspots. */
  hotspotFieldAdditionKm: Float64Array;
  /** Cells close enough to a hotspot that a sample in them may be in reach. */
  hotspotNearCell: Uint8Array;
  /** Cells stamped by the latest buildConvergenceDistance. */
  convergenceStampedCount: number;
  /** Unique stamped cells, first-occurrence order (the BFS queue has duplicates). */
  convergenceCells: Int32Array;
  // Force balance (M5 stage (1), spec 5.3), per plate slot
  // (capacity-sized): driving torque tau_drive (3), resistance
  // matrix M row-major (9), equilibrium omega_eq (3), and the
  // summed force vectors F * segmentLength by kind (9: slab
  // pull, ridge push, collision resistance; for the stage (5)
  // force arrows and sign tests).
  plateTorqueDrive: Float64Array;
  plateResistance: Float64Array;
  plateOmegaEq: Float64Array;
  plateForceByType: Float64Array;
  /** Driving torque by kind, same layout as plateForceByType. */
  plateTorqueByType: Float64Array;
  /** Capped omega_target of the latest motion update (3/plate). */
  plateOmegaTarget: Float64Array;
  // Discrete-event work buffers (M5 stage (3)).
  eventPairVnSum: Float64Array;
  eventPairSegmentCount: Int32Array;
  eventPlateArea: Float64Array;
  eventPlateCellCount: Int32Array;
  eventPlateBorderCount: Int32Array;
  eventContactCount: Int32Array;
  /** Cells within thinSliverMaxDistanceCells of a border, per plate. */
  eventPlateReachedCount: Int32Array;
  /** Continental area per plate for the rifting judgement. */
  eventPlateContinentalArea: Float64Array;
  seaLevelHistogram: Float64Array;
}

/** Discrete-event log (M5 stage (3)), fixed capacity SoA. */
export interface EventLog {
  capacity: number;
  count: number;
  /** Entries dropped because the log was full. */
  overflowCount: number;
  timeMyr: Float64Array;
  /** EVENT_* type per entry. */
  type: Uint8Array;
  /** Unit-vector position, 3 per entry. */
  position: Float32Array;
  plateA: Int32Array;
  plateB: Int32Array;
  /** Resulting plate id (merge target / new plate), or -1. */
  plateNew: Int32Array;
}

export interface SimState {
  grid: SphereGrid;
  config: SimulationProcessConfig;
  timeMyr: number;
  step: number;
  rng: Rng;
  profiler: Profiler;
  /**
   * Optional observer called after each step section
   * (bench volume-balance accounting, M5 stage (5)).
   * Null in normal runs; never affects the simulation.
   */
  sectionObserver: ((state: SimState, section: string) => void) | null;
  /** Current sea level, m (stage (7)); see sea.ts. */
  seaLevelM: number;
  /** Step-0 land area fraction (keepLandFraction target). */
  targetLandFraction: number;
  fields: WorldFields;
  plates: PlateTable;
  samples: CrustSamples;
  /** Climate provider selected by config.climateType (spec 6.6). */
  climate: ClimateProvider;
  /** Hotspots in use; filled by initializeHotspots (volcano.ts). */
  hotspots: HotspotTable;
  /**
   * Subduction flags per ordered plate pair (M5 stage (1)):
   * subductionFlags[a * capacity + b] = 1 means plate a's
   * oceanic side subducts under plate b, so slab pull acts on
   * a at their convergent boundary. Initialised from the
   * initial boundary classification (oceanic side of every
   * convergent boundary, regardless of age); stage (3) events
   * add flags (subduction initiation) and clear slab pull
   * (slab breakoff).
   */
  subductionFlags: Uint8Array;
  /**
   * Per unordered pair (index min*capacity+max) continuous
   * continental-collision timers, Myr (M5 stage (3)):
   * collisionAgeMyr counts while continental-continental
   * convergent segments exist (slab breakoff), and
   * collisionLockDurationMyr counts while their mean v_n is
   * below the locking threshold. slabBreakoffDone marks a
   * pair whose breakoff already fired for this collision.
   */
  collisionAgeMyr: Float32Array;
  collisionLockDurationMyr: Float32Array;
  slabBreakoffDone: Uint8Array;
  eventLog: EventLog;
  /** Per-plate continental-rift stagnation timer, Myr. */
  riftStagnationMyr: Float32Array;
  /**
   * Plate pairs created by a rift split (index a*capacity+b,
   * both directions): their boundary qualifies as a rift
   * regardless of the 3000 km length gate (stage (4)).
   */
  riftQualifiedPairs: Uint8Array;
  /** Dedicated RNG stream for stochastic events (seeded). */
  eventRng: Rng;
  work: SimWorkBuffers;
  diagnostics: SimDiagnostics;
}

function resolveConfig(
  partial: Partial<SimulationProcessConfig>,
): SimulationProcessConfig {
  const config: SimulationProcessConfig = {
    ...DEFAULT_SIMULATION_CONFIG,
    ...partial,
  };
  const positive: (keyof SimulationProcessConfig)[] = [
    'dtMyr',
    'radiusKm',
    'kmPerMyrPerCmYr',
    'metersPerKilometer',
    'searchRadiusFactor',
    'oceanicThicknessKm',
    'riftOceanicThresholdKm',
    'riftZoneWidthKm',
    'collisionWidthKm',
    'arcOuterKm',
    'islandArcContinentalThresholdKm',
    'maxThicknessKm',
    'trenchWidthKm',
  ];
  for (const key of positive) {
    const value = config[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new RangeError(`Simulation config ${key} must be positive`);
    }
  }
  if (
    !Number.isFinite(config.sampleCapacityFactor) ||
    config.sampleCapacityFactor < 1
  ) {
    throw new RangeError('sampleCapacityFactor must be at least 1');
  }
  if (
    !Number.isFinite(config.boundaryEpsilonCmYr) ||
    config.boundaryEpsilonCmYr < 0 ||
    !Number.isFinite(config.arcInnerKm) ||
    config.arcInnerKm < 0 ||
    config.arcInnerKm >= config.arcOuterKm ||
    !Number.isFinite(config.arcThickeningKmPerMyrPerCmYr) ||
    config.arcThickeningKmPerMyrPerCmYr < 0 ||
    !Number.isFinite(config.trenchDepthKm) ||
    config.trenchDepthKm < 0 ||
    !Number.isFinite(config.riftOpeningFallbackSpacingFactor) ||
    config.riftOpeningFallbackSpacingFactor < 0 ||
    !Number.isFinite(config.idwEpsilonSpacingSquaredFactor) ||
    config.idwEpsilonSpacingSquaredFactor < 0 ||
    !Number.isFinite(config.riftMinDivergentBoundaryLengthKm) ||
    config.riftMinDivergentBoundaryLengthKm < 0 ||
    !Number.isFinite(config.isolatedFragmentMaxAreaFraction) ||
    config.isolatedFragmentMaxAreaFraction < 0 ||
    config.isolatedFragmentMaxAreaFraction > 1 ||
    !Number.isInteger(config.majorityFilterSameNeighborMax) ||
    config.majorityFilterSameNeighborMax < 0 ||
    !Number.isFinite(config.gapContinentalNeighborFraction) ||
    config.gapContinentalNeighborFraction < 0 ||
    config.gapContinentalNeighborFraction > 1 ||
    !Number.isFinite(config.continentalOwnershipWeightFactor) ||
    config.continentalOwnershipWeightFactor <= 0 ||
    !Number.isFinite(config.continentalThicknessTransferFraction) ||
    config.continentalThicknessTransferFraction < 0 ||
    config.continentalThicknessTransferFraction > 1 ||
    !Number.isFinite(config.crustDiffusionKm2PerMyr) ||
    config.crustDiffusionKm2PerMyr < 0 ||
    !Number.isFinite(config.crustDiffusionStabilityLimit) ||
    config.crustDiffusionStabilityLimit <= 0 ||
    config.crustDiffusionStabilityLimit >= 1 ||
    !Number.isInteger(config.convergenceKernelMode) ||
    config.convergenceKernelMode < 0 ||
    config.convergenceKernelMode > 2 ||
    !Number.isFinite(config.arcKernelHalfWidthKm) ||
    config.arcKernelHalfWidthKm <= 0 ||
    !Number.isInteger(config.gapClassificationRingDepth) ||
    config.gapClassificationRingDepth < 1 ||
    !Number.isFinite(config.gapHoleSearchRadiusFactor) ||
    config.gapHoleSearchRadiusFactor <= 0
  ) {
    throw new RangeError('Invalid simulation process config value');
  }
  if (typeof config.majorityFilterEnabled !== 'boolean') {
    throw new RangeError('majorityFilterEnabled must be a boolean');
  }
  if (typeof config.fieldConvergenceThickeningEnabled !== 'boolean') {
    throw new RangeError('fieldConvergenceThickeningEnabled must be a boolean');
  }
  if (
    !Number.isFinite(config.capacityForcedThinUsageRatio) ||
    config.capacityForcedThinUsageRatio <= 0 ||
    config.capacityForcedThinUsageRatio > 1 ||
    !Number.isInteger(config.capacityForcedThinThreshold) ||
    config.capacityForcedThinThreshold < 2
  ) {
    throw new RangeError(
      'capacityForcedThinUsageRatio must be in (0, 1] and ' +
        'capacityForcedThinThreshold an integer >= 2',
    );
  }
  if (
    !Number.isInteger(config.boundaryNormalSmoothingDepth) ||
    config.boundaryNormalSmoothingDepth < 0 ||
    !Number.isInteger(config.resampleIntervalSteps) ||
    config.resampleIntervalSteps < 0 ||
    !Number.isInteger(config.resampleCrowdedThreshold) ||
    config.resampleCrowdedThreshold < 2 ||
    !Number.isFinite(config.sampleDensityTarget) ||
    config.sampleDensityTarget <= 0
  ) {
    throw new RangeError(
      'resampleIntervalSteps must be an integer >= 0 and ' +
        'resampleCrowdedThreshold an integer >= 2',
    );
  }
  if (config.climateType !== 'uniform') {
    throw new RangeError(`Unknown climate type: ${String(config.climateType)}`);
  }
  if (
    !Number.isFinite(config.uniformPrecipitation) ||
    config.uniformPrecipitation < 0 ||
    !Number.isFinite(config.uniformTemperatureC) ||
    !Number.isFinite(config.precipitationReference) ||
    config.precipitationReference <= 0
  ) {
    throw new RangeError('Invalid climate config value');
  }
  if (typeof config.volcanoEnabled !== 'boolean') {
    throw new RangeError('volcanoEnabled must be a boolean');
  }
  if (typeof config.erosionEnabled !== 'boolean') {
    throw new RangeError('erosionEnabled must be a boolean');
  }
  if (
    !Number.isInteger(config.hotspotCount) ||
    config.hotspotCount < PARAMETER_RANGES.hotspotCount.min ||
    config.hotspotCount > PARAMETER_RANGES.hotspotCount.max ||
    !Number.isFinite(config.hotspotStrengthMin) ||
    config.hotspotStrengthMin <= 0 ||
    !Number.isFinite(config.hotspotStrengthMax) ||
    config.hotspotStrengthMax < config.hotspotStrengthMin ||
    !Number.isFinite(config.hotspotRadiusKm) ||
    config.hotspotRadiusKm <= 0 ||
    !Number.isFinite(config.hotspotGaussianSigmaKm) ||
    config.hotspotGaussianSigmaKm <= 0 ||
    !Number.isFinite(config.hotspotVolcanicRateKmPerMyr) ||
    config.hotspotVolcanicRateKmPerMyr < 0 ||
    !Number.isFinite(config.hotspotVolcanicMaxKm) ||
    config.hotspotVolcanicMaxKm <= 0 ||
    !Number.isFinite(config.arcVolcanicRateKmPerMyr) ||
    config.arcVolcanicRateKmPerMyr < 0 ||
    !Number.isFinite(config.arcVolcanicReferenceVnCmYr) ||
    config.arcVolcanicReferenceVnCmYr <= 0 ||
    !Number.isFinite(config.arcVolcanicMaxKm) ||
    config.arcVolcanicMaxKm <= 0 ||
    !Number.isFinite(config.volcanicMaxKmContinental) ||
    config.volcanicMaxKmContinental <= 0 ||
    !Number.isFinite(config.volcanicDecayTauMyr) ||
    config.volcanicDecayTauMyr <= 0 ||
    !Number.isFinite(config.erosionFloodEpsilonM) ||
    config.erosionFloodEpsilonM <= 0 ||
    !Number.isFinite(config.erosionCoefficientK) ||
    config.erosionCoefficientK < 0 ||
    !Number.isFinite(config.erosionContinentalMinThicknessKm) ||
    config.erosionContinentalMinThicknessKm <= 0 ||
    !Number.isFinite(config.depositionRadiusKm) ||
    config.depositionRadiusKm <= 0 ||
    !Number.isFinite(config.depositionDecayKm) ||
    config.depositionDecayKm <= 0 ||
    !Number.isFinite(config.sedimentAccretionSearchRadiusKm) ||
    config.sedimentAccretionSearchRadiusKm <= 0 ||
    !Number.isFinite(config.sedimentAccretionFraction) ||
    config.sedimentAccretionFraction < 0 ||
    config.sedimentAccretionFraction > 1 ||
    !Number.isFinite(config.sedimentElevationMPerKm) ||
    config.sedimentElevationMPerKm <= 0 ||
    !Number.isFinite(config.sedimentMaxKm) ||
    config.sedimentMaxKm <= 0 ||
    !Number.isFinite(config.sedimentBypassRadiusKm) ||
    config.sedimentBypassRadiusKm <= 0 ||
    !Number.isFinite(config.seaLevelM)
  ) {
    throw new RangeError('Invalid volcano/hotspot config value');
  }
  if (
    !Number.isFinite(config.motionAlpha) ||
    config.motionAlpha < 0 ||
    config.motionAlpha > 1 ||
    !Number.isFinite(config.motionSpinFactor) ||
    config.motionSpinFactor < 0 ||
    config.motionSpinFactor > 1 ||
    (config.seaLevelMode !== 'fixed' &&
      config.seaLevelMode !== 'keepLandFraction') ||
    !Number.isFinite(config.seaLevelMaxStepM) ||
    config.seaLevelMaxStepM <= 0 ||
    !Number.isFinite(config.seaLevelLimitM) ||
    config.seaLevelLimitM < 0 ||
    !Number.isFinite(config.seaLevelHistogramBinM) ||
    config.seaLevelHistogramBinM <= 0 ||
    !Number.isFinite(config.seaLevelHistogramMinM) ||
    !Number.isInteger(config.seaLevelHistogramBins) ||
    config.seaLevelHistogramBins < 1 ||
    !Number.isFinite(config.motionRelaxationTauMyr) ||
    config.motionRelaxationTauMyr <= 0 ||
    !Number.isFinite(config.motionMaxSurfaceSpeedChangeCmYr) ||
    config.motionMaxSurfaceSpeedChangeCmYr <= 0 ||
    !Number.isFinite(config.velocityMaxCmYr) ||
    config.velocityMaxCmYr <= 0 ||
    !Number.isFinite(config.slabPullCoefficient) ||
    config.slabPullCoefficient < 0 ||
    !Number.isFinite(config.ridgePushCoefficient) ||
    config.ridgePushCoefficient < 0 ||
    !Number.isFinite(config.collisionResistanceCoefficient) ||
    config.collisionResistanceCoefficient < 0 ||
    !Number.isFinite(config.slabPullAgeReferenceMyr) ||
    config.slabPullAgeReferenceMyr <= 0 ||
    !Number.isFinite(config.collisionReferenceThicknessKm) ||
    config.collisionReferenceThicknessKm <= 0 ||
    !Number.isFinite(config.resistanceMuOceanic) ||
    config.resistanceMuOceanic < 0 ||
    !Number.isFinite(config.resistanceMuContinentalBase) ||
    config.resistanceMuContinentalBase < 0 ||
    !Number.isFinite(config.resistanceMuContinentalThicknessCoefficient) ||
    !Number.isFinite(config.resistanceMuContinentalThicknessOffsetKm) ||
    !Number.isFinite(config.resistanceMuContinentalThicknessScaleKm) ||
    config.resistanceMuContinentalThicknessScaleKm === 0 ||
    !Number.isFinite(config.forceBalanceKappa) ||
    config.forceBalanceKappa < 0 ||
    !Number.isFinite(config.forceSingularRelativeEpsilon) ||
    config.forceSingularRelativeEpsilon < 0 ||
    !Number.isInteger(config.plateCapacity) ||
    config.plateCapacity < 1 ||
    config.plateCapacity > 0xffff ||
    !Number.isInteger(config.minPlateCount) ||
    config.minPlateCount < 1 ||
    !Number.isFinite(config.collisionLockVnMaxCmYr) ||
    config.collisionLockVnMaxCmYr < 0 ||
    !Number.isFinite(config.collisionLockDurationMyr) ||
    config.collisionLockDurationMyr <= 0 ||
    !Number.isFinite(config.collisionLockMinContactKm) ||
    config.collisionLockMinContactKm < 0 ||
    !Number.isFinite(config.slabBreakoffDelayMyr) ||
    config.slabBreakoffDelayMyr <= 0 ||
    !Number.isFinite(config.smallPlateAreaFraction) ||
    config.smallPlateAreaFraction < 0 ||
    config.smallPlateAreaFraction >= 1 ||
    !Number.isInteger(config.thinSliverMinCells) ||
    config.thinSliverMinCells < 1 ||
    !Number.isFinite(config.thinSliverBorderFraction) ||
    config.thinSliverBorderFraction < 0 ||
    config.thinSliverBorderFraction > 1 ||
    !Number.isInteger(config.thinSliverMaxDistanceCells) ||
    config.thinSliverMaxDistanceCells < 0 ||
    !Number.isFinite(config.subductionInitiationAgeMyr) ||
    config.subductionInitiationAgeMyr < 0 ||
    !Number.isFinite(config.subductionInitiationProbabilityPerMyr) ||
    config.subductionInitiationProbabilityPerMyr < 0 ||
    !Number.isInteger(config.eventLogCapacity) ||
    config.eventLogCapacity < 1 ||
    !Number.isFinite(config.riftContinentalAreaFractionMin) ||
    config.riftContinentalAreaFractionMin < 0 ||
    config.riftContinentalAreaFractionMin >= 1 ||
    !Number.isFinite(config.riftMaxSpeedCmYr) ||
    config.riftMaxSpeedCmYr < 0 ||
    !Number.isFinite(config.riftStagnationDurationMyr) ||
    config.riftStagnationDurationMyr <= 0 ||
    !Number.isFinite(config.riftProbabilityPerMyr) ||
    config.riftProbabilityPerMyr < 0 ||
    !Number.isFinite(config.riftSeparationSpeedCmYr) ||
    config.riftSeparationSpeedCmYr < 0 ||
    !Number.isFinite(config.riftMinSplitLengthKm) ||
    config.riftMinSplitLengthKm < 0 ||
    !Number.isFinite(config.riftSplitNoiseAmplitude) ||
    config.riftSplitNoiseAmplitude < 0 ||
    !Number.isFinite(config.riftMinSideAreaFraction) ||
    config.riftMinSideAreaFraction < 0 ||
    config.riftMinSideAreaFraction >= 0.5
  ) {
    throw new RangeError('Invalid plate-motion config value');
  }
  for (const key of [
    'eventCollisionLockEnabled',
    'eventSlabBreakoffEnabled',
    'eventSmallPlateMergeEnabled',
    'eventSubductionInitiationEnabled',
    'eventContinentalRiftEnabled',
  ] as const) {
    if (typeof config[key] !== 'boolean') {
      throw new RangeError(`${key} must be a boolean`);
    }
  }
  if (config.initialSubductionPairs !== null) {
    if (!Array.isArray(config.initialSubductionPairs)) {
      throw new RangeError('initialSubductionPairs must be an array or null');
    }
    for (const pair of config.initialSubductionPairs) {
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        !Number.isInteger(pair[0]) ||
        !Number.isInteger(pair[1]) ||
        pair[0] < 0 ||
        pair[1] < 0 ||
        pair[0] === pair[1]
      ) {
        throw new RangeError(
          'initialSubductionPairs entries must be [subducting, upper] ' +
            'distinct non-negative plate ids',
        );
      }
    }
  }
  if (config.hotspots !== null) {
    if (
      !Array.isArray(config.hotspots) ||
      config.hotspots.length > PARAMETER_RANGES.hotspotCount.max
    ) {
      throw new RangeError(
        `hotspots must be an array of at most ${PARAMETER_RANGES.hotspotCount.max} entries`,
      );
    }
    for (const hotspot of config.hotspots) {
      const [x, y, z] = hotspot.position;
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(z) ||
        x * x + y * y + z * z <= 0 ||
        !Number.isFinite(hotspot.strength) ||
        hotspot.strength < config.hotspotStrengthMin ||
        hotspot.strength > config.hotspotStrengthMax
      ) {
        throw new RangeError(
          'Each hotspot needs a finite non-zero position and a ' +
            'strength within [hotspotStrengthMin, hotspotStrengthMax]',
        );
      }
    }
  }
  return config;
}

function validateInit(init: SimInitInput, grid: SphereGrid): void {
  const cellCount = grid.cellCount;
  if (
    init.crustType.length !== cellCount ||
    init.thickness.length !== cellCount ||
    init.age.length !== cellCount ||
    init.plateId.length !== cellCount ||
    init.elevationM.length !== cellCount ||
    init.boundaryType.length !== cellCount
  ) {
    throw new RangeError('Initial state arrays must match the grid');
  }
  if (
    !Number.isInteger(init.plateCount) ||
    init.plateCount < 1 ||
    init.plateCount > 0xffff
  ) {
    throw new RangeError('plateCount must be between 1 and 65535');
  }
  if (init.omega0.length !== init.plateCount * 3) {
    throw new RangeError('omega0 must hold 3 components per plate');
  }
  for (let index = 0; index < init.omega0.length; index += 1) {
    if (!Number.isFinite(init.omega0[index])) {
      throw new RangeError('omega0 must contain finite values');
    }
  }
  for (let cell = 0; cell < cellCount; cell += 1) {
    if (init.plateId[cell]! >= init.plateCount) {
      throw new RangeError(`plateId out of range at cell ${cell}`);
    }
    const crust = init.crustType[cell]!;
    if (crust !== CRUST_OCEANIC && crust !== CRUST_CONTINENTAL) {
      throw new RangeError(`Unknown crust type at cell ${cell}`);
    }
    if (!Number.isFinite(init.thickness[cell]) || init.thickness[cell]! <= 0) {
      throw new RangeError(`Invalid thickness at cell ${cell}`);
    }
    if (!Number.isFinite(init.age[cell]) || init.age[cell]! < 0) {
      throw new RangeError(`Invalid age at cell ${cell}`);
    }
  }
}

export function createSimState(
  init: SimInitInput,
  grid: SphereGrid,
  config: Partial<SimulationProcessConfig>,
  seed: number,
): SimState {
  const resolved = resolveConfig(config);
  validateInit(init, grid);
  const cellCount = grid.cellCount;
  const plateCount = init.plateCount;
  const capacity = Math.floor(cellCount * resolved.sampleCapacityFactor);
  const edgeCount = grid.neighborIndices.length / 2;

  const plateCapacity = resolved.plateCapacity;
  const cellAreaKm2 = new Float64Array(cellCount);
  {
    const radiusSq = resolved.radiusKm * resolved.radiusKm;
    for (let cell = 0; cell < cellCount; cell += 1) {
      cellAreaKm2[cell] = grid.areas[cell]! * radiusSq;
    }
  }
  if (plateCapacity < plateCount) {
    throw new RangeError(
      'plateCapacity must be at least the initial plate count',
    );
  }
  const plates: PlateTable = {
    count: plateCount,
    activeCount: plateCount,
    capacity: plateCapacity,
    id: new Uint16Array(plateCapacity),
    active: new Uint8Array(plateCapacity),
    quaternion: new Float64Array(plateCapacity * 4),
    omega: new Float64Array(plateCapacity * 3),
    omega0: new Float64Array(plateCapacity * 3),
    velocityLocked: new Uint8Array(plateCapacity),
    rotationMatrix: new Float64Array(plateCapacity * 9),
  };
  plates.omega.set(init.omega0);
  plates.omega0.set(init.omega0);
  if (init.velocityLocked !== undefined) {
    plates.velocityLocked.set(
      init.velocityLocked.subarray(0, plateCount),
    );
  }
  for (let plate = 0; plate < plateCount; plate += 1) {
    plates.id[plate] = plate;
    plates.active[plate] = 1;
    plates.quaternion[plate * 4 + 3] = 1;
  }

  const samples: CrustSamples = {
    capacity,
    aliveCount: cellCount,
    local: new Float32Array(capacity * 3),
    world: new Float32Array(capacity * 3),
    plate: new Uint16Array(capacity),
    crustType: new Uint8Array(capacity),
    thickness: new Float32Array(capacity),
    age: new Float32Array(capacity),
    volcanic: new Float32Array(capacity),
    sediment: new Float32Array(capacity),
    originTimeMyr: new Float32Array(capacity),
    cell: new Int32Array(capacity),
    alive: new Uint8Array(capacity),
    aliveList: new Int32Array(capacity),
    aliveIndex: new Int32Array(capacity),
    freeList: new Int32Array(capacity),
    freeCount: 0,
  };
  for (let cell = 0; cell < cellCount; cell += 1) {
    const offset = cell * 3;
    samples.local[offset] = grid.positions[offset]!;
    samples.local[offset + 1] = grid.positions[offset + 1]!;
    samples.local[offset + 2] = grid.positions[offset + 2]!;
    samples.world[offset] = grid.positions[offset]!;
    samples.world[offset + 1] = grid.positions[offset + 1]!;
    samples.world[offset + 2] = grid.positions[offset + 2]!;
    samples.plate[cell] = init.plateId[cell]!;
    samples.crustType[cell] = init.crustType[cell]!;
    samples.thickness[cell] = init.thickness[cell]!;
    // Continental age stays 0 (spec 3.2: unused for continental).
    samples.age[cell] =
      init.crustType[cell] === CRUST_CONTINENTAL ? 0 : init.age[cell]!;
    samples.cell[cell] = cell;
    samples.alive[cell] = 1;
    samples.aliveList[cell] = cell;
    samples.aliveIndex[cell] = cell;
  }
  // Free list as a stack; popping yields cellCount, cellCount+1, ...
  for (let index = capacity - 1; index >= cellCount; index -= 1) {
    samples.freeList[samples.freeCount] = index;
    samples.freeCount += 1;
  }

  const state: SimState = {
    grid,
    config: resolved,
    timeMyr: 0,
    step: 0,
    rng: createRng(deriveSeed(seed, 'simulation')),
    profiler: createProfiler(resolved.profilerEnabled),
    sectionObserver: null,
    seaLevelM: resolved.seaLevelM,
    targetLandFraction: (() => {
      let land = 0;
      let total = 0;
      for (let cell = 0; cell < cellCount; cell += 1) {
        const area = grid.areas[cell]!;
        total += area;
        if (init.elevationM[cell]! > resolved.seaLevelM) land += area;
      }
      return total > 0 ? land / total : 0;
    })(),
    fields: {
      elevation: new Float32Array(init.elevationM),
      plateId: new Uint16Array(init.plateId),
      crustType: new Uint8Array(init.crustType),
      thickness: new Float32Array(init.thickness),
      age: new Float32Array(init.age),
      volcanic: new Float32Array(cellCount),
      sediment: new Float32Array(cellCount),
      boundaryType: new Uint8Array(cellCount),
    },
    plates,
    samples,
    climate: createClimateProvider(
      resolved.climateType,
      resolved.uniformPrecipitation,
      resolved.uniformTemperatureC,
    ),
    hotspots: {
      count: 0,
      position: new Float64Array(PARAMETER_RANGES.hotspotCount.max * 3),
      strength: new Float64Array(PARAMETER_RANGES.hotspotCount.max),
    },
    work: {
      bucketCounts: new Uint32Array(cellCount),
      bucketOffsets: new Uint32Array(cellCount + 1),
      bucketCursor: new Uint32Array(cellCount),
      bucketEntries: new Int32Array(capacity),
      cellKind: new Uint8Array(cellCount),
      cellSample: new Int32Array(cellCount),
      gapCells: new Int32Array(cellCount),
      gapCellCount: 0,
      overlapCells: new Int32Array(cellCount),
      overlapCellCount: 0,
      cellConvergentPlateA1: new Int32Array(cellCount),
      cellConvergentPlateB1: new Int32Array(cellCount),
      cellConvergentPlateA2: new Int32Array(cellCount),
      cellConvergentPlateB2: new Int32Array(cellCount),
      candidateIndices: new Int32Array(capacity),
      candidateDistSq: new Float32Array(capacity),
      candidateWeights: new Float64Array(capacity),
      candidatePlates: new Int32Array(plateCapacity),
      candidateBestSample: new Int32Array(plateCapacity),
      candidateBestDistSq: new Float64Array(plateCapacity),
      candidateWeightSum: new Float64Array(plateCapacity),
      plateCandidateStamp: new Int32Array(plateCapacity),
      plateCandidateSlot: new Int32Array(plateCapacity),
      assignGeneration: 0,
      gapClass: new Uint8Array(cellCount),
      gapPlateA: new Int32Array(cellCount),
      gapPlateB: new Int32Array(cellCount),
      gapVnCmYr: new Float32Array(cellCount),
      gapRiftComponentSegments: new Int32Array(cellCount),
      gapNearestCell: new Int32Array(cellCount),
      facingPlates: new Int32Array(plateCapacity),
      facingCellCount: new Int32Array(plateCapacity),
      facingContinentalCellCount: new Int32Array(plateCapacity),
      facingNearestCell: new Int32Array(plateCapacity),
      facingNearestDistSq: new Float64Array(plateCapacity),
      segmentCellI: new Int32Array(edgeCount),
      segmentCellJ: new Int32Array(edgeCount),
      segmentPlateI: new Int32Array(edgeCount),
      segmentPlateJ: new Int32Array(edgeCount),
      segmentType: new Uint8Array(edgeCount),
      segmentKind: new Uint8Array(edgeCount),
      segmentRawVnCmYr: new Float32Array(edgeCount),
      segmentVnCmYr: new Float32Array(edgeCount),
      segmentVelocityDiff: new Float32Array(edgeCount * 3),
      segmentBucketCounts: new Uint32Array(cellCount),
      segmentBucketOffsets: new Uint32Array(cellCount + 1),
      segmentBucketCursor: new Uint32Array(cellCount),
      segmentBucketEntries: new Int32Array(edgeCount * 2),
      segmentVisitedStamp: new Int32Array(edgeCount),
      segmentQueue: new Int32Array(edgeCount),
      segmentDistance: new Int32Array(edgeCount),
      segmentBfsGeneration: 0,
      // Fixed stride 10: a segment shares an endpoint with at most
      // 10 other segments (5 + 5 around its two endpoint cells).
      segmentAdjacency: new Int32Array(edgeCount * 10),
      segmentAdjacencyCount: new Uint8Array(edgeCount),
      segmentMidpoint: new Float32Array(edgeCount * 3),
      segmentNormal: new Float32Array(edgeCount * 3),
      segmentSmoothedNormal: new Float32Array(edgeCount * 3),
      segmentSubductingPlate: new Int32Array(edgeCount),
      segmentUpperPlate: new Int32Array(edgeCount),
      segmentComponentSize: new Int32Array(edgeCount),
      segmentCount: 0,
      boundaryDistanceKm: new Float32Array(cellCount),
      nearestConvergentSegment: new Int32Array(cellCount),
      convergenceStamp: new Int32Array(cellCount),
      convergenceGeneration: 0,
      bfsQueue: new Int32Array(cellCount),
      bfsVisitedStamp: new Int32Array(cellCount),
      bfsDistance: new Int32Array(cellCount),
      bfsGeneration: 0,
      elevationBase: new Float32Array(cellCount),
      elevationSmooth: new Float32Array(cellCount),
      componentId: new Int32Array(cellCount),
      componentSizes: new Int32Array(cellCount),
      componentPlates: new Int32Array(cellCount),
      plateLargestComponent: new Int32Array(plateCapacity),
      plateMainComponent: new Int32Array(plateCapacity),
      flipCells: new Int32Array(cellCount),
      flipTargetPlate: new Int32Array(cellCount),
      flipSourceCell: new Int32Array(cellCount),
      resampleSums: new Float64Array(13),
      resampleNearestSample: -1,
      resampleNearestDistSq: Infinity,
      resampleNearestContinentalSample: -1,
      resampleNearestContinentalDistSq: Infinity,
      resampleFoundCount: 0,
      diffusionDeltaKm: new Float32Array(cellCount),
      convergenceCandidates: new Int32Array(cellCount * 4),
      convergenceParent: new Int32Array(cellCount),
      convergenceCandidateDistSq: new Float32Array(cellCount * 4),
      convergenceDeltaKm: new Float32Array(cellCount),
      convergenceDeltaKind: new Uint8Array(cellCount),
      convergenceDeltaUpperPlate: new Int32Array(cellCount),
      flowReceiver: new Int32Array(cellCount),
      flowOrder: new Int32Array(cellCount),
      flowOrderCount: 0,
      flowDistanceKm: new Float32Array(cellCount),
      filledElevationM: new Float64Array(cellCount),
      drainageAreaKm2: new Float64Array(cellCount),
      flowHeapCells: new Int32Array(cellCount),
      flowVisitedStamp: new Int32Array(cellCount),
      flowGeneration: 0,
      erosionElevationStarM: new Float64Array(cellCount),
      erosionDepthM: new Float64Array(cellCount),
      erosionSedimentFluxKm3: new Float64Array(cellCount),
      depositionDeltaKm: new Float64Array(cellCount),
      depositionSourceVolumeKm3: new Float64Array(cellCount),
      depositionSources: new Int32Array(cellCount),
      depositionQueue: new Int32Array(cellCount),
      depositionDistanceKm: new Float64Array(cellCount),
      depositionWeight: new Float64Array(cellCount),
      depositionCapacityKm: new Float64Array(cellCount),
      cellAreaKm2,
      depositionVisitedStamp: new Int32Array(cellCount),
      depositionGeneration: 0,
      writebackErodedDeltaSumKm: new Float64Array(cellCount),
      writebackNeeded: new Uint8Array(cellCount),
      composedElevationCache: new Float64Array(cellCount),
      composedElevationStamp: new Int32Array(cellCount),
      composedElevationGeneration: 0,
      writebackDepositedDeltaSumKm: new Float64Array(cellCount),
      writebackOwnerCount: new Int32Array(cellCount),
      consolidationRemovedKm: new Float64Array(cellCount),
      consolidationThicknessKm: new Float64Array(cellCount),
      consolidationTransferKm: new Float64Array(cellCount),
      depositionOverflowSources: new Int32Array(cellCount),
      depositionOverflowVolumeKm3: new Float64Array(cellCount),
      arcVolcanicDeltaKm: new Float32Array(cellCount),
      arcVolcanicUpperPlate: new Int32Array(cellCount),
      hotspotFieldAdditionKm: new Float64Array(cellCount),
      hotspotNearCell: new Uint8Array(cellCount),
      convergenceStampedCount: 0,
      convergenceCells: new Int32Array(cellCount),
      plateTorqueDrive: new Float64Array(plateCapacity * 3),
      plateResistance: new Float64Array(plateCapacity * 9),
      plateOmegaEq: new Float64Array(plateCapacity * 3),
      plateForceByType: new Float64Array(plateCapacity * 9),
      plateTorqueByType: new Float64Array(plateCapacity * 9),
      plateOmegaTarget: new Float64Array(plateCapacity * 3),
      eventPairVnSum: new Float64Array(plateCapacity * plateCapacity),
      eventPairSegmentCount: new Int32Array(plateCapacity * plateCapacity),
      eventPlateArea: new Float64Array(plateCapacity),
      eventPlateCellCount: new Int32Array(plateCapacity),
      eventPlateBorderCount: new Int32Array(plateCapacity),
      eventContactCount: new Int32Array(plateCapacity * plateCapacity),
      eventPlateReachedCount: new Int32Array(plateCapacity),
      eventPlateContinentalArea: new Float64Array(plateCapacity),
      seaLevelHistogram: new Float64Array(resolved.seaLevelHistogramBins),
    },
    subductionFlags: new Uint8Array(plateCapacity * plateCapacity),
    collisionAgeMyr: new Float32Array(plateCapacity * plateCapacity),
    collisionLockDurationMyr: new Float32Array(plateCapacity * plateCapacity),
    slabBreakoffDone: new Uint8Array(plateCapacity * plateCapacity),
    eventLog: {
      capacity: resolved.eventLogCapacity,
      count: 0,
      overflowCount: 0,
      timeMyr: new Float64Array(resolved.eventLogCapacity),
      type: new Uint8Array(resolved.eventLogCapacity),
      position: new Float32Array(resolved.eventLogCapacity * 3),
      plateA: new Int32Array(resolved.eventLogCapacity),
      plateB: new Int32Array(resolved.eventLogCapacity),
      plateNew: new Int32Array(resolved.eventLogCapacity),
    },
    riftStagnationMyr: new Float32Array(plateCapacity),
    riftQualifiedPairs: new Uint8Array(plateCapacity * plateCapacity),
    eventRng: createRng(deriveSeed(seed, 'events')),
    diagnostics: createDiagnostics(plateCapacity),
  };
  for (let cell = 0; cell < cellCount; cell += 1) {
    if (state.fields.crustType[cell] === CRUST_CONTINENTAL) {
      state.fields.age[cell] = 0;
    }
  }
  state.work.cellSample.fill(-1);
  state.work.nearestConvergentSegment.fill(-1);
  state.work.boundaryDistanceKm.fill(Infinity);

  return state;
}

export function deleteSample(state: SimState, sample: number): void {
  const { samples } = state;
  if (samples.alive[sample] === 0) {
    return;
  }
  samples.alive[sample] = 0;
  samples.aliveCount -= 1;
  const removedIndex = samples.aliveIndex[sample]!;
  const lastSample = samples.aliveList[samples.aliveCount]!;
  samples.aliveList[removedIndex] = lastSample;
  samples.aliveIndex[lastSample] = removedIndex;
  samples.freeList[samples.freeCount] = sample;
  samples.freeCount += 1;
}

// Adds a sample at a world position; local = M^T * world. Returns the
// sample index, or -1 when the preallocated capacity is exhausted.
export function addSample(
  state: SimState,
  plate: number,
  worldX: number,
  worldY: number,
  worldZ: number,
  crustType: number,
  thickness: number,
  age: number,
  volcanic: number,
  sediment: number,
  cell: number,
): number {
  const { samples, plates } = state;
  if (samples.freeCount === 0) {
    return -1;
  }
  samples.freeCount -= 1;
  const sample = samples.freeList[samples.freeCount]!;
  const m = plate * 9;
  const matrix = plates.rotationMatrix;
  const lx =
    matrix[m]! * worldX + matrix[m + 3]! * worldY + matrix[m + 6]! * worldZ;
  const ly =
    matrix[m + 1]! * worldX + matrix[m + 4]! * worldY + matrix[m + 7]! * worldZ;
  const lz =
    matrix[m + 2]! * worldX + matrix[m + 5]! * worldY + matrix[m + 8]! * worldZ;
  const inverseLocal = 1 / Math.sqrt(lx * lx + ly * ly + lz * lz);
  const inverseWorld =
    1 / Math.sqrt(worldX * worldX + worldY * worldY + worldZ * worldZ);
  const offset = sample * 3;
  samples.local[offset] = lx * inverseLocal;
  samples.local[offset + 1] = ly * inverseLocal;
  samples.local[offset + 2] = lz * inverseLocal;
  samples.world[offset] = worldX * inverseWorld;
  samples.world[offset + 1] = worldY * inverseWorld;
  samples.world[offset + 2] = worldZ * inverseWorld;
  samples.plate[sample] = plate;
  samples.crustType[sample] = crustType;
  samples.thickness[sample] = thickness;
  samples.age[sample] = crustType === CRUST_CONTINENTAL ? 0 : age;
  samples.volcanic[sample] = volcanic;
  samples.sediment[sample] = sediment;
  samples.originTimeMyr[sample] = state.timeMyr;
  samples.cell[sample] = cell;
  samples.alive[sample] = 1;
  samples.aliveList[samples.aliveCount] = sample;
  samples.aliveIndex[sample] = samples.aliveCount;
  samples.aliveCount += 1;
  return sample;
}

// Transfers a deleted continental sample's thickness to surviving
// continental samples of the owner plate in the same cell, split
// equally and capped at maxThicknessKm, so
// continental volume (thickness x cell area, one sample ~ one cell)
// is preserved when continental crust is removed by overlap merge
// or thinning. Excess over the cap is lost (gravity-collapse
// simplification, 6.4) and counted in the diagnostics.
export function transferContinentalThickness(
  state: SimState,
  cell: number,
  ownerPlate: number,
  thicknessKm: number,
  excludeSample = -1,
  source: 'merge' | 'thinning' = 'merge',
): void {
  const { samples, work, config, diagnostics } = state;
  // Recipients are the owner plate's continental samples in the
  // same cell only: spreading the transfer over neighbouring cells
  // thickened a wide zone toward the cap and grew continental
  // volume +17 to +65% over 300 steps at n=6 in diagnosis, while
  // same-cell transfer concentrates shortening where the overlap
  // was consumed (excess over the cap is the gravity-collapse loss).
  let recipientCount = 0;
  const start = work.bucketOffsets[cell]!;
  const end = work.bucketOffsets[cell + 1]!;
  for (let slot = start; slot < end; slot += 1) {
    const sample = work.bucketEntries[slot]!;
    if (
      sample !== excludeSample &&
      samples.alive[sample] === 1 &&
      samples.plate[sample] === ownerPlate &&
      samples.crustType[sample] === CRUST_CONTINENTAL
    ) {
      work.candidateIndices[recipientCount] = sample;
      recipientCount += 1;
    }
  }
  if (recipientCount === 0) {
    diagnostics.continentalThicknessCapLostKm += thicknessKm;
    diagnostics.continentalThicknessTransferLossKm += thicknessKm;
    return;
  }
  const share =
    (thicknessKm * config.continentalThicknessTransferFraction) /
    recipientCount;
  const fractionLoss =
    thicknessKm * (1 - config.continentalThicknessTransferFraction);
  diagnostics.continentalThicknessCapLostKm += fractionLoss;
  diagnostics.continentalThicknessTransferLossKm += fractionLoss;
  for (let index = 0; index < recipientCount; index += 1) {
    const sample = work.candidateIndices[index]!;
    const room = config.maxThicknessKm - samples.thickness[sample]!;
    const added = Math.min(share, Math.max(0, room));
    samples.thickness[sample] = samples.thickness[sample]! + added;
    diagnostics.continentalThicknessTransferredKm += added;
    if (source === 'merge') {
      diagnostics.continentalThicknessTransferredMergeKm += added;
    } else {
      diagnostics.continentalThicknessTransferredThinningKm += added;
    }
    diagnostics.continentalThicknessCapLostKm += share - added;
    diagnostics.continentalThicknessCapTruncationKm += share - added;
  }
}
