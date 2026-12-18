// M3: plate motion (fixed omega, no automatic change) and the basic
// crust processes. Implements spec 3.2-3.4, 5.1, 5.3(a) (boundary
// classification only), 6.1 steps 1-5/7/8 as ordered by the M3 prompt
// (rotate, assign, boundary, diverge, converge, age, resample,
// isostasy), 6.2-6.5 and the performance rules of 10.3. The M3 repair
// (long-run balance diagnosis, bench/diagnose.ts) changed the search
// radius, cell ownership, resample additions and capacity handling.
// The second repair (continental area/volume and boundary fragments,
// bench/diagnose.ts) made ownership and overlap deletion crust-aware
// (continental crust is not subducted; ownership stays the
// kernel-weighted majority), preserved continental volume
// by thickness transfer on continental-continental overlap instead
// of the delta-T thickening, gated rift oceanization to long
// continuous divergent boundaries, and added a majority filter for
// isolated plateId fragments; see assignCells, majorityFilter,
// deleteOverlapLosers, fillGaps and converge. The M3 final fix
// classified gap cells into sample-density holes (one owner plate
// within two rings: interpolated, not new crust) and boundary
// gaps (new crust only on true divergence of the facing pair),
// so recreation of existing crust at density holes no longer
// counts as crust generation; see classifyGapCells/fillGaps.
//
// Conventions (AGENTS.md): lengths km (elevation m), time Myr, internal
// velocity km/Myr, angular velocity rad/Myr; UI-facing speeds cm/yr
// (1 cm/yr = 10 km/Myr). Unit vectors x=cos(lat)cos(lon),
// y=cos(lat)sin(lon), z=sin(lat); z is north. Quaternions are stored
// [x, y, z, w]. src/core is DOM-independent. All provisional values come
// from src/config/defaults.ts. No allocation happens inside
// stepSimulation: every work buffer is created in createSimState and
// reused (the profiler only touches pre-existing Map entries after the
// first step).

import {
  PLANET_DEFAULTS,
  SIMULATION_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../config/defaults.ts';
import type { SphereGrid } from './grid.ts';
import { computeBaseElevation } from './isostasy.ts';
import { createProfiler, type Profiler } from './perf.ts';
import { createRng, deriveSeed, type Rng } from './rng.ts';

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
}

export const DEFAULT_SIMULATION_CONFIG: SimulationProcessConfig = {
  dtMyr: SIMULATION_DEFAULTS.dtMyr,
  radiusKm: PLANET_DEFAULTS.radiusKm,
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
}

export interface PlateTable {
  count: number;
  id: Uint16Array;
  /** Cumulative rotation, local -> world, [x,y,z,w] per plate. */
  quaternion: Float64Array;
  /** Current angular velocity, world frame, rad/Myr. Fixed in M3. */
  omega: Float64Array;
  omega0: Float64Array;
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
}

export interface SimDiagnostics {
  gapCells: number;
  overlapCells: number;
  /** Samples deleted by subduction (overlap-loser deletion), per step. */
  deletedOverlapSamples: number;
  /** Samples added by gap filling, per step. */
  addedGapSamples: number;
  /**
   * Subset of addedGapSamples created as young oceanic crust
   * (age in [0, dt) at creation, i.e. age < 2*dt at step end).
   */
  addedYoungGapSamples: number;
  /** Samples added by divergent-band generation (fix B), per step. */
  addedDivergentBandSamples: number;
  /** Gap/divergent additions skipped for lack of capacity, per step. */
  skippedCapacitySamples: number;
  thinnedSamples: number;
  resampleAddedSamples: number;
  resampleSkippedCells: number;
  // Continental-crust balance counters (M3 repair 2 diagnosis), per
  // step. Loss causes: (a) continental-continental overlap deletion,
  // (b) continental sample deleted at a continental-oceanic
  // convergence (owner cell oceanic), (c) rift oceanization of a gap
  // cell facing continental crust, (d) resample thinning / capacity
  // thinning of continental samples, (e) other overlap deletion of a
  // continental sample. Gains are counted alongside so the balance
  // can be read: gap-fill continental additions, resample continental
  // additions and island-arc continentalization.
  deletedContinentalContContSamples: number;
  deletedContinentalContOceanSamples: number;
  deletedContinentalOtherSamples: number;
  deletedOceanicOverlapSamples: number;
  riftOceanizedGapSamples: number;
  /** Continental margin samples oceanized by rift thinning (6.3). */
  riftMarginOceanizedSamples: number;
  /** Rift oceanizations with an adjacent divergent segment opening. */
  riftOceanizedDivergentSamples: number;
  /** Rift oceanizations using the fallback opening width. */
  riftOceanizedFallbackSamples: number;
  addedContinentalGapSamples: number;
  thinnedContinentalSamples: number;
  thinnedOceanicSamples: number;
  resampleAddedContinentalSamples: number;
  resampleAddedOceanicSamples: number;
  /** Resample additions whose crustType differs from the cell field. */
  resampleAddedCrustMismatchSamples: number;
  islandArcContinentalizedSamples: number;
  /** Continental samples protected from overlap deletion (owner oceanic). */
  protectedContinentalSamples: number;
  /** Cells reassigned by the majority filter. */
  majorityFilteredCells: number;
  /**
   * Continental thickness transferred to surviving continental
   * samples on continental-continental overlap merge / thinning,
   * in km summed over samples (one sample ~ one cell area).
   */
  continentalThicknessTransferredKm: number;
  /** Transferred thickness lost to the 70 km cap, same units. */
  continentalThicknessCapLostKm: number;
  // Volume-breakdown counters (M3 final repair diagnosis), per step,
  // in km summed over samples (one sample ~ one mean cell area, so
  // multiply by 4*pi*radiusKm^2/cellCount for km^3). The transfer
  // counters are split by source (continental-continental merge vs
  // thinning) and the cap loss is split into true 70 km cap
  // truncation versus the non-transferred fraction / no-recipient
  // loss, so "volume plus cap truncation added back" can be read.
  deletedContinentalContContThicknessKm: number;
  thinnedContinentalThicknessKm: number;
  addedContinentalGapThicknessKm: number;
  resampleAddedContinentalThicknessKm: number;
  islandArcContinentalizedThicknessKm: number;
  /** Arc thickening actually applied to continental samples. */
  arcThickeningContinentalKm: number;
  continentalThicknessTransferredMergeKm: number;
  continentalThicknessTransferredThinningKm: number;
  /** Thickness lost purely to the 70 km cap (transfer + arc). */
  continentalThicknessCapTruncationKm: number;
  /** Non-cap transfer loss: (1 - transferFraction) + no recipient. */
  continentalThicknessTransferLossKm: number;
  /** Stretched thickness of rift-oceanized gap crust (memo flow). */
  riftOceanizedThicknessKm: number;
  /**
   * Resample additions created oceanic on a continental field cell
   * (crustType rewrite in effect; existing samples are never
   * rewritten continental -> oceanic).
   */
  resampleAddedOceanicOnContinentalFieldSamples: number;
  // Continental gap-fill source breakdown (M3 finishing diagnosis),
  // per step. Boundary categories, judged only from segments of
  // the facing plate pair (chosen/other) incident to assigned
  // neighbours of the gap cell: 0 interior/single facing plate,
  // 1 qualifying rift (long divergent boundary), 2 divergent but
  // not qualifying, 3 convergent, 4 other multi-plate boundary
  // (transform same-pair segments, or no same-pair segment at
  // all). Before the M3 final finishing the category used segments
  // of ANY plate pair incident to the neighbours, so a convergent
  // segment on the far side of a neighbour cell labelled the gap
  // "convergent" even when the facing pair was diverging or
  // transform; continentalGapCategoryDetail records that
  // distinction: 0 interior, 1 qualifying rift, 2 divergent
  // same-pair, 3 convergent same-pair, 4 transform same-pair,
  // 5 no same-pair segment but another pair divergent/convergent
  // segment incident to a neighbour (the old mislabelling),
  // 6 no segment incident to any neighbour, 7 both divergent and
  // convergent same-pair segments (curved boundary; counted as
  // divergent in continentalGapByBoundaryType).
  // Thickness histogram: 5 km bins at creation, bin k = [5k, 5k+5)
  // km for k < 14, bin 14 = >= 70 km.
  // Plate pairs are chosenPlate * plateCount + otherFacingPlate
  // (other = the facing plate with most assigned neighbours besides
  // the chosen one, or the chosen plate itself when single).
  continentalGapByBoundaryType: Uint32Array;
  continentalGapCategoryDetail: Uint32Array;
  continentalGapThicknessHistogram: Uint32Array;
  continentalGapPlatePairs: Uint32Array;
  /**
   * Gap classification counters (M3 final fix), per step, indexed
   * by GAP_CLASS_*: gap cells by class, samples actually added
   * by class, the continental subset of those samples and their
   * thickness sum (km over samples). True-divergence continental
   * generation is index GAP_CLASS_TRUE_DIVERGENCE_RIFT; hole and
   * boundary interpolation (indices 0 and 3) recreate existing
   * crust and are not new-crust generation.
   */
  gapClassCells: Uint32Array;
  gapClassSamples: Uint32Array;
  gapClassContinentalSamples: Uint32Array;
  gapClassContinentalThicknessKm: Float64Array;
  /** Field continental volume change from diffusion, km^3, per step. */
  diffusionVolumeDeltaKm3: number;
}

export interface SimState {
  grid: SphereGrid;
  config: SimulationProcessConfig;
  timeMyr: number;
  step: number;
  rng: Rng;
  profiler: Profiler;
  fields: WorldFields;
  plates: PlateTable;
  samples: CrustSamples;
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
    throw new RangeError(
      'fieldConvergenceThickeningEnabled must be a boolean',
    );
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

  const plates: PlateTable = {
    count: plateCount,
    id: new Uint16Array(plateCount),
    quaternion: new Float64Array(plateCount * 4),
    omega: new Float64Array(init.omega0),
    omega0: new Float64Array(init.omega0),
    rotationMatrix: new Float64Array(plateCount * 9),
  };
  for (let plate = 0; plate < plateCount; plate += 1) {
    plates.id[plate] = plate;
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
      candidatePlates: new Int32Array(plateCount),
      candidateBestSample: new Int32Array(plateCount),
      candidateBestDistSq: new Float64Array(plateCount),
      candidateWeightSum: new Float64Array(plateCount),
      plateCandidateStamp: new Int32Array(plateCount),
      plateCandidateSlot: new Int32Array(plateCount),
      assignGeneration: 0,
      gapClass: new Uint8Array(cellCount),
      gapPlateA: new Int32Array(cellCount),
      gapPlateB: new Int32Array(cellCount),
      gapVnCmYr: new Float32Array(cellCount),
      gapRiftComponentSegments: new Int32Array(cellCount),
      gapNearestCell: new Int32Array(cellCount),
      facingPlates: new Int32Array(plateCount),
      facingCellCount: new Int32Array(plateCount),
      facingContinentalCellCount: new Int32Array(plateCount),
      facingNearestCell: new Int32Array(plateCount),
      facingNearestDistSq: new Float64Array(plateCount),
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
      plateLargestComponent: new Int32Array(plateCount),
      plateMainComponent: new Int32Array(plateCount),
      flipCells: new Int32Array(cellCount),
      flipTargetPlate: new Int32Array(cellCount),
      flipSourceCell: new Int32Array(cellCount),
      resampleSums: new Float64Array(9),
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
    },
    diagnostics: {
      gapCells: 0,
      overlapCells: 0,
      deletedOverlapSamples: 0,
      addedGapSamples: 0,
      addedYoungGapSamples: 0,
      addedDivergentBandSamples: 0,
      skippedCapacitySamples: 0,
      thinnedSamples: 0,
      resampleAddedSamples: 0,
      resampleSkippedCells: 0,
      deletedContinentalContContSamples: 0,
      deletedContinentalContOceanSamples: 0,
      deletedContinentalOtherSamples: 0,
      deletedOceanicOverlapSamples: 0,
      riftOceanizedGapSamples: 0,
      riftMarginOceanizedSamples: 0,
      riftOceanizedDivergentSamples: 0,
      riftOceanizedFallbackSamples: 0,
      addedContinentalGapSamples: 0,
      thinnedContinentalSamples: 0,
      thinnedOceanicSamples: 0,
      resampleAddedContinentalSamples: 0,
      resampleAddedOceanicSamples: 0,
      resampleAddedCrustMismatchSamples: 0,
      islandArcContinentalizedSamples: 0,
      protectedContinentalSamples: 0,
      majorityFilteredCells: 0,
      continentalThicknessTransferredKm: 0,
      continentalThicknessCapLostKm: 0,
      deletedContinentalContContThicknessKm: 0,
      thinnedContinentalThicknessKm: 0,
      addedContinentalGapThicknessKm: 0,
      resampleAddedContinentalThicknessKm: 0,
      islandArcContinentalizedThicknessKm: 0,
      arcThickeningContinentalKm: 0,
      continentalThicknessTransferredMergeKm: 0,
      continentalThicknessTransferredThinningKm: 0,
      continentalThicknessCapTruncationKm: 0,
      continentalThicknessTransferLossKm: 0,
      riftOceanizedThicknessKm: 0,
      resampleAddedOceanicOnContinentalFieldSamples: 0,
      continentalGapByBoundaryType: new Uint32Array(5),
      continentalGapCategoryDetail: new Uint32Array(8),
      continentalGapThicknessHistogram: new Uint32Array(15),
      continentalGapPlatePairs: new Uint32Array(plateCount * plateCount),
      gapClassCells: new Uint32Array(4),
      gapClassSamples: new Uint32Array(4),
      gapClassContinentalSamples: new Uint32Array(4),
      gapClassContinentalThicknessKm: new Float64Array(4),
      diffusionVolumeDeltaKm3: 0,
    },
  };
  for (let cell = 0; cell < cellCount; cell += 1) {
    if (state.fields.crustType[cell] === CRUST_CONTINENTAL) {
      state.fields.age[cell] = 0;
    }
  }
  state.work.cellSample.fill(-1);
  state.work.nearestConvergentSegment.fill(-1);
  state.work.boundaryDistanceKm.fill(Infinity);

  updateRotationMatrices(state);
  classifyBoundary(state);
  // The initial classification is display state, not a simulated
  // step, so it must not count toward cumulative opening.
  buildConvergenceDistance(state);
  computeElevation(state);
  return state;
}

function updateRotationMatrices(state: SimState): void {
  const { quaternion, rotationMatrix, count } = state.plates;
  for (let plate = 0; plate < count; plate += 1) {
    const q = plate * 4;
    const x = quaternion[q]!;
    const y = quaternion[q + 1]!;
    const z = quaternion[q + 2]!;
    const w = quaternion[q + 3]!;
    const m = plate * 9;
    rotationMatrix[m] = 1 - 2 * (y * y + z * z);
    rotationMatrix[m + 1] = 2 * (x * y - z * w);
    rotationMatrix[m + 2] = 2 * (x * z + y * w);
    rotationMatrix[m + 3] = 2 * (x * y + z * w);
    rotationMatrix[m + 4] = 1 - 2 * (x * x + z * z);
    rotationMatrix[m + 5] = 2 * (y * z - x * w);
    rotationMatrix[m + 6] = 2 * (x * z - y * w);
    rotationMatrix[m + 7] = 2 * (y * z + x * w);
    rotationMatrix[m + 8] = 1 - 2 * (x * x + y * y);
  }
}

// (a) Q <- dq (x) Q per plate (sin/cos once per plate), then every
// sample's world position from the rotation matrix, renormalized.
function rotatePlates(state: SimState): void {
  const { plates, samples, config } = state;
  const dt = config.dtMyr;
  for (let plate = 0; plate < plates.count; plate += 1) {
    const o = plate * 3;
    const ox = plates.omega[o]!;
    const oy = plates.omega[o + 1]!;
    const oz = plates.omega[o + 2]!;
    const magnitude = Math.sqrt(ox * ox + oy * oy + oz * oz);
    if (magnitude === 0) {
      continue;
    }
    const halfAngle = (magnitude * dt) / 2;
    const scale = Math.sin(halfAngle) / magnitude;
    const dx = ox * scale;
    const dy = oy * scale;
    const dz = oz * scale;
    const dw = Math.cos(halfAngle);
    const q = plate * 4;
    const qx = plates.quaternion[q]!;
    const qy = plates.quaternion[q + 1]!;
    const qz = plates.quaternion[q + 2]!;
    const qw = plates.quaternion[q + 3]!;
    let nx = dw * qx + dx * qw + dy * qz - dz * qy;
    let ny = dw * qy - dx * qz + dy * qw + dz * qx;
    let nz = dw * qz + dx * qy - dy * qx + dz * qw;
    let nw = dw * qw - dx * qx - dy * qy - dz * qz;
    const inverse = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw);
    nx *= inverse;
    ny *= inverse;
    nz *= inverse;
    nw *= inverse;
    plates.quaternion[q] = nx;
    plates.quaternion[q + 1] = ny;
    plates.quaternion[q + 2] = nz;
    plates.quaternion[q + 3] = nw;
  }
  updateRotationMatrices(state);

  const matrix = plates.rotationMatrix;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    const m = samples.plate[sample]! * 9;
    const offset = sample * 3;
    const lx = samples.local[offset]!;
    const ly = samples.local[offset + 1]!;
    const lz = samples.local[offset + 2]!;
    const wx = matrix[m]! * lx + matrix[m + 1]! * ly + matrix[m + 2]! * lz;
    const wy = matrix[m + 3]! * lx + matrix[m + 4]! * ly + matrix[m + 5]! * lz;
    const wz = matrix[m + 6]! * lx + matrix[m + 7]! * ly + matrix[m + 8]! * lz;
    const inverse = 1 / Math.sqrt(wx * wx + wy * wy + wz * wz);
    samples.world[offset] = wx * inverse;
    samples.world[offset + 1] = wy * inverse;
    samples.world[offset + 2] = wz * inverse;
  }
}

// (b) Owning cell per sample, hill-climbing the neighbour graph
// from the previous cell (same algorithm as grid.findNearestCell,
// inlined without validation for the hot path).
function updateSampleCells(state: SimState): void {
  const { grid, samples } = state;
  const positions = grid.positions;
  const neighborOffsets = grid.neighborOffsets;
  const neighborIndices = grid.neighborIndices;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    const offset = sample * 3;
    const x = samples.world[offset]!;
    const y = samples.world[offset + 1]!;
    const z = samples.world[offset + 2]!;
    let cell = samples.cell[sample]!;
    for (;;) {
      const cellOffset = cell * 3;
      let bestCell = cell;
      let bestDot =
        positions[cellOffset]! * x +
        positions[cellOffset + 1]! * y +
        positions[cellOffset + 2]! * z;
      const start = neighborOffsets[cell]!;
      const end = neighborOffsets[cell + 1]!;
      for (let edge = start; edge < end; edge += 1) {
        const neighbor = neighborIndices[edge]!;
        const neighborOffset = neighbor * 3;
        const dot =
          positions[neighborOffset]! * x +
          positions[neighborOffset + 1]! * y +
          positions[neighborOffset + 2]! * z;
        if (dot > bestDot) {
          bestDot = dot;
          bestCell = neighbor;
        }
      }
      if (bestCell === cell) {
        break;
      }
      cell = bestCell;
    }
    samples.cell[sample] = cell;
  }
}

// (c) Cell -> samples CSR by counting sort, buffers reused.
function buildBuckets(state: SimState): void {
  const { grid, samples, work } = state;
  work.bucketCounts.fill(0);
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const cell = samples.cell[samples.aliveList[index]!]!;
    work.bucketCounts[cell] = work.bucketCounts[cell]! + 1;
  }
  let running = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    work.bucketOffsets[cell] = running;
    work.bucketCursor[cell] = running;
    running += work.bucketCounts[cell]!;
  }
  work.bucketOffsets[grid.cellCount] = running;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    const cell = samples.cell[sample]!;
    const slot = work.bucketCursor[cell]!;
    work.bucketEntries[slot] = sample;
    work.bucketCursor[cell] = slot + 1;
  }
}

function deleteSample(state: SimState, sample: number): void {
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
function addSample(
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

// (d) Per-cell judgement from self + neighbour buckets within r_s.
function assignCells(state: SimState): void {
  const { grid, samples, fields, work, config, diagnostics } = state;
  const searchRadius = config.searchRadiusFactor * grid.meanSpacing;
  const searchRadiusSq = searchRadius * searchRadius;
  const idwEpsilon =
    config.idwEpsilonSpacingSquaredFactor * grid.meanSpacing * grid.meanSpacing;
  work.gapCellCount = 0;
  work.overlapCellCount = 0;
  work.assignGeneration += 1;
  if (work.assignGeneration > 10000) {
    work.plateCandidateStamp.fill(0);
    work.assignGeneration = 1;
  }
  const generationBase = work.assignGeneration * (grid.cellCount + 1);
  const positions = grid.positions;
  const neighborOffsets = grid.neighborOffsets;
  const neighborIndices = grid.neighborIndices;
  const bucketOffsets = work.bucketOffsets;
  const bucketEntries = work.bucketEntries;
  const sampleWorld = samples.world;
  const sampleAlive = samples.alive;
  const samplePlate = samples.plate;
  const plateCandidateStamp = work.plateCandidateStamp;
  const plateCandidateSlot = work.plateCandidateSlot;
  const candidatePlates = work.candidatePlates;
  const candidateBestSample = work.candidateBestSample;
  const candidateBestDistSq = work.candidateBestDistSq;
  const candidateIndices = work.candidateIndices;
  const candidateDistSq = work.candidateDistSq;

  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const cellOffset = cell * 3;
    const cx = positions[cellOffset]!;
    const cy = positions[cellOffset + 1]!;
    const cz = positions[cellOffset + 2]!;
    const stamp = generationBase + cell + 1;
    let candidateCount = 0;
    let distinctCount = 0;
    // A continental sample belonging to this cell makes the field
    // crust continental (6.4 winner for crust type, not for plate
    // ownership; see ownership comment below).
    let hasContinentalInCell = false;
    const neighborStart = neighborOffsets[cell]!;
    const neighborEnd = neighborOffsets[cell + 1]!;
    // k = -1 scans the cell's own bucket, then each neighbour bucket.
    for (let k = -1; k < neighborEnd - neighborStart; k += 1) {
      const bucketCell = k < 0 ? cell : neighborIndices[neighborStart + k]!;
      const start = bucketOffsets[bucketCell]!;
      const end = bucketOffsets[bucketCell + 1]!;
      for (let slot = start; slot < end; slot += 1) {
        const sample = bucketEntries[slot]!;
        if (sampleAlive[sample] === 0) {
          continue;
        }
        const offset = sample * 3;
        const dx = sampleWorld[offset]! - cx;
        const dy = sampleWorld[offset + 1]! - cy;
        const dz = sampleWorld[offset + 2]! - cz;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq > searchRadiusSq) {
          continue;
        }
        candidateIndices[candidateCount] = sample;
        candidateDistSq[candidateCount] = distSq;
        candidateCount += 1;
        if (
          bucketCell === cell &&
          samples.crustType[sample] === CRUST_CONTINENTAL
        ) {
          hasContinentalInCell = true;
        }
        const plate = samplePlate[sample]!;
        let found: number;
        if (plateCandidateStamp[plate] === stamp) {
          found = plateCandidateSlot[plate]!;
        } else {
          found = distinctCount;
          distinctCount += 1;
          plateCandidateStamp[plate] = stamp;
          plateCandidateSlot[plate] = found;
          candidatePlates[found] = plate;
          candidateBestSample[found] = sample;
          candidateBestDistSq[found] = distSq;
        }
        if (
          distSq < candidateBestDistSq[found]! ||
          (distSq === candidateBestDistSq[found]! &&
            sample < candidateBestSample[found]!)
        ) {
          candidateBestSample[found] = sample;
          candidateBestDistSq[found] = distSq;
        }
      }
    }

    if (distinctCount === 0) {
      work.cellKind[cell] = CELL_GAP;
      work.cellSample[cell] = -1;
      work.gapCells[work.gapCellCount] = cell;
      work.gapCellCount += 1;
      diagnostics.gapCells += 1;
      continue;
    }

    // Ownership: kernel-weighted majority (largest inverse-distance
    // weight sum within r_s, ties to the smaller plateId). M3
    // repair 2 diagnosis (n=6, 300 steps) showed continental loss
    // was dominated by deletion at continental-oceanic convergence
    // (7.0-11.7k samples per run, continental area -64 to -95%),
    // which deleteOverlapLosers now prevents by protecting
    // continental samples; ownership itself stays crust-blind
    // because letting any continental sample in the cell claim it
    // (6.4 winner rule) made continents grow +84 to +135% in area
    // over 300 steps through gap-fill/resample feedback and severed
    // oceanic plates into isolated components (3-20%). Protected
    // continental samples accumulate density at a convergent front
    // until the majority flips the cell, which is the lag that
    // keeps the front sharp without speckling. Continental samples
    // carry continentalOwnershipWeightFactor times the ownership
    // weight of oceanic ones (buoyancy, 6.4), calibrated so the
    // front advances over subducting oceanic crust without the
    // runaway growth of the absolute winner rule.
    for (let d = 0; d < distinctCount; d += 1) {
      work.candidateWeightSum[d] = 0;
    }
    for (let c = 0; c < candidateCount; c += 1) {
      const sample = candidateIndices[c]!;
      const slot = plateCandidateSlot[samplePlate[sample]!]!;
      const crustFactor =
        samples.crustType[sample] === CRUST_CONTINENTAL
          ? config.continentalOwnershipWeightFactor
          : 1;
      work.candidateWeightSum[slot] =
        work.candidateWeightSum[slot]! +
        crustFactor / (candidateDistSq[c]! + idwEpsilon);
    }
    let assigned = 0;
    for (let d = 1; d < distinctCount; d += 1) {
      if (
        work.candidateWeightSum[d]! > work.candidateWeightSum[assigned]! ||
        (work.candidateWeightSum[d]! === work.candidateWeightSum[assigned]! &&
          candidatePlates[d]! < candidatePlates[assigned]!)
      ) {
        assigned = d;
      }
    }
    const assignedPlate = candidatePlates[assigned]!;
    const assignedSample = candidateBestSample[assigned]!;

    if (distinctCount >= 2) {
      work.cellKind[cell] = CELL_OVERLAP;
      diagnostics.overlapCells += 1;
      // Loser deletion is deferred until after boundary
      // classification (see deleteOverlapLosers): deleting here
      // unconditionally would erode crust at divergent and transform
      // boundaries too, contradicting 6.4 (transform: no crust
      // gain/loss). Assumption in the report.
      work.overlapCells[work.overlapCellCount] = cell;
      work.overlapCellCount += 1;
    } else {
      work.cellKind[cell] = CELL_ASSIGNED;
    }

    // Continuous attributes: inverse-distance weighting over the
    // assigned plate's samples within r_s. plateId: kernel-weighted
    // majority. crustType: continental when a continental sample
    // belongs to the cell (thickness/age then from continental
    // candidates), else the nearest sample of the assigned plate.
    // Without this, protected continental samples advancing over
    // oceanic crust did not register as continental area until
    // ownership flipped, and continental area fell 25-47% over
    // 300 steps at n=6 in diagnosis.
    let weightSum = 0;
    let thicknessSum = 0;
    let ageSum = 0;
    let volcanicSum = 0;
    let sedimentSum = 0;
    let continentalWeightSum = 0;
    let continentalThicknessSum = 0;
    let oceanicWeightSum = 0;
    let oceanicAgeSum = 0;
    let oceanicThicknessSum = 0;
    for (let c = 0; c < candidateCount; c += 1) {
      const sample = candidateIndices[c]!;
      const weight = 1 / (candidateDistSq[c]! + idwEpsilon);
      if (samples.crustType[sample] === CRUST_CONTINENTAL) {
        continentalWeightSum += weight;
        continentalThicknessSum += weight * samples.thickness[sample]!;
      }
      if (samplePlate[sample] !== assignedPlate) {
        continue;
      }
      weightSum += weight;
      thicknessSum += weight * samples.thickness[sample]!;
      ageSum += weight * samples.age[sample]!;
      if (samples.crustType[sample] === CRUST_OCEANIC) {
        oceanicWeightSum += weight;
        oceanicAgeSum += weight * samples.age[sample]!;
        oceanicThicknessSum += weight * samples.thickness[sample]!;
      }
      volcanicSum += weight * samples.volcanic[sample]!;
      sedimentSum += weight * samples.sediment[sample]!;
    }
    fields.plateId[cell] = assignedPlate;
    if (hasContinentalInCell && continentalWeightSum > 0) {
      fields.crustType[cell] = CRUST_CONTINENTAL;
      fields.thickness[cell] = continentalThicknessSum / continentalWeightSum;
      // Continental age is always 0; oceanic age never mixes in.
      fields.age[cell] = 0;
    } else {
      fields.crustType[cell] = samples.crustType[assignedSample]!;
      // Oceanic field thickness comes from oceanic samples only:
      // mixing continental thickness into the IDW made oceanic
      // cells up to ~44 km thick in diagnosis (e.g. an age-163 Myr
      // cell at 8.0 km). Island-arc oceanic samples above 7 km are
      // the one legitimate exception and still contribute here.
      fields.thickness[cell] =
        fields.crustType[cell] === CRUST_OCEANIC
          ? oceanicWeightSum > 0
            ? oceanicThicknessSum / oceanicWeightSum
            : config.oceanicThicknessKm
          : thicknessSum / weightSum;
      fields.age[cell] =
        fields.crustType[cell] === CRUST_CONTINENTAL
          ? 0
          : oceanicWeightSum > 0
            ? oceanicAgeSum / oceanicWeightSum
            : ageSum / weightSum;
    }
    fields.volcanic[cell] = volcanicSum / weightSum;
    fields.sediment[cell] = sedimentSum / weightSum;
    work.cellSample[cell] = assignedSample;
  }
}

// Majority filter (M3 repair 2 insurance against boundary speckle):
// a cell in a small isolated plateId component (not its plate's
// largest component, and smaller than isolatedFragmentMaxAreaFraction
// of all cells - the 0.1% bound applied to the fragment component,
// so a large plate's main body and its protrusions are never
// touched) is reassigned to a neighbouring plate when at most
// majorityFilterSameNeighborMax neighbours share its plate and one
// other plate holds a majority of its assigned neighbours. Field
// attributes are copied from a majority neighbour cell. Only the
// fields change: the fragment's samples stay alive (continental
// samples are protected in deleteOverlapLosers) and may rejoin the
// main body as plates move; the filter simply keeps the boundary
// network, classification and deletion from chasing speckles.
// Gap cells are barriers and are never filtered. Cost is one
// component labelling pass over the neighbour graph.
function majorityFilter(state: SimState): void {
  const { grid, fields, work, config, diagnostics } = state;
  const cellCount = grid.cellCount;
  const maxFragmentCells = Math.max(
    1,
    Math.floor(config.isolatedFragmentMaxAreaFraction * cellCount),
  );
  const neighborOffsets = grid.neighborOffsets;
  const neighborIndices = grid.neighborIndices;
  const plateId = fields.plateId;
  const componentId = work.componentId;
  componentId.fill(-1);
  work.plateLargestComponent.fill(0);
  work.plateMainComponent.fill(-1);
  let componentCount = 0;
  for (let start = 0; start < cellCount; start += 1) {
    if (componentId[start] !== -1 || work.cellKind[start] === CELL_GAP) {
      continue;
    }
    const plate = plateId[start]!;
    let head = 0;
    let tail = 0;
    work.bfsQueue[tail] = start;
    tail += 1;
    componentId[start] = componentCount;
    while (head < tail) {
      const cell = work.bfsQueue[head]!;
      head += 1;
      const edgeStart = neighborOffsets[cell]!;
      const edgeEnd = neighborOffsets[cell + 1]!;
      for (let edge = edgeStart; edge < edgeEnd; edge += 1) {
        const neighbor = neighborIndices[edge]!;
        if (
          componentId[neighbor] === -1 &&
          work.cellKind[neighbor] !== CELL_GAP &&
          plateId[neighbor] === plate
        ) {
          componentId[neighbor] = componentCount;
          work.bfsQueue[tail] = neighbor;
          tail += 1;
        }
      }
    }
    work.componentSizes[componentCount] = tail;
    work.componentPlates[componentCount] = plate;
    if (tail > work.plateLargestComponent[plate]!) {
      work.plateLargestComponent[plate] = tail;
      work.plateMainComponent[plate] = componentCount;
    }
    componentCount += 1;
  }

  let flipCount = 0;
  for (let cell = 0; cell < cellCount; cell += 1) {
    if (work.cellKind[cell] === CELL_GAP) {
      continue;
    }
    const component = componentId[cell]!;
    const plate = plateId[cell]!;
    if (
      component === work.plateMainComponent[plate] ||
      work.componentSizes[component]! >= maxFragmentCells
    ) {
      continue;
    }
    const edgeStart = neighborOffsets[cell]!;
    const edgeEnd = neighborOffsets[cell + 1]!;
    let assignedNeighbors = 0;
    let sameNeighbors = 0;
    let majorityPlate = -1;
    let majorityCount = 0;
    let majoritySource = -1;
    for (let edge = edgeStart; edge < edgeEnd; edge += 1) {
      const neighbor = neighborIndices[edge]!;
      if (work.cellKind[neighbor] === CELL_GAP) {
        continue;
      }
      assignedNeighbors += 1;
      const neighborPlate = plateId[neighbor]!;
      if (neighborPlate === plate) {
        sameNeighbors += 1;
        continue;
      }
      // Count this plate among the neighbours (degree <= 6, so a
      // recount per distinct plate is cheaper than a table).
      let count = 0;
      for (let inner = edgeStart; inner < edgeEnd; inner += 1) {
        const other = neighborIndices[inner]!;
        if (
          work.cellKind[other] !== CELL_GAP &&
          plateId[other] === neighborPlate
        ) {
          count += 1;
        }
      }
      if (count > majorityCount) {
        majorityCount = count;
        majorityPlate = neighborPlate;
        majoritySource = neighbor;
      }
    }
    if (
      majorityPlate >= 0 &&
      sameNeighbors <= config.majorityFilterSameNeighborMax &&
      majorityCount * 2 > assignedNeighbors
    ) {
      work.flipCells[flipCount] = cell;
      work.flipTargetPlate[flipCount] = majorityPlate;
      work.flipSourceCell[flipCount] = majoritySource;
      flipCount += 1;
    }
  }

  for (let flip = 0; flip < flipCount; flip += 1) {
    const cell = work.flipCells[flip]!;
    const source = work.flipSourceCell[flip]!;
    fields.plateId[cell] = work.flipTargetPlate[flip]!;
    // Only plate ownership flips; the cell's crust is preserved
    // (M3 final repair). Copying the majority neighbour's crust
    // overwrote continental field cells with oceanic crust and
    // cost continental area/volume in long-run diagnosis (filter
    // on vs off at n=6/300 steps: volume+cap +2/-7/-26% on versus
    // +21/+7/-1% off), while the filter's purpose is only to keep
    // the plate-boundary network free of speckles. The next assign
    // re-derives crust from samples in any case. Oceanic cells
    // still adopt the source crust so a flipped oceanic speckle
    // does not leave a stale age/thickness behind.
    if (fields.crustType[cell] !== CRUST_CONTINENTAL) {
      fields.crustType[cell] = fields.crustType[source]!;
      fields.thickness[cell] = fields.thickness[source]!;
      fields.age[cell] =
        fields.crustType[cell] === CRUST_CONTINENTAL
          ? 0
          : fields.age[source]!;
      fields.volcanic[cell] = fields.volcanic[source]!;
      fields.sediment[cell] = fields.sediment[source]!;
    }
    work.cellSample[cell] = -1;
    diagnostics.majorityFilteredCells += 1;
  }
}

function boundaryPriority(type: number): number {
  return type === BOUNDARY_CONVERGENT
    ? 3
    : type === BOUNDARY_DIVERGENT
      ? 2
      : type === BOUNDARY_TRANSFORM
        ? 1
        : 0;
}

function mergeBoundaryType(state: SimState, cell: number, type: number): void {
  const current = state.fields.boundaryType[cell]!;
  if (boundaryPriority(type) > boundaryPriority(current)) {
    state.fields.boundaryType[cell] = type;
  }
}

function markConvergentPair(
  state: SimState,
  cell: number,
  plateA: number,
  plateB: number,
): void {
  const { work } = state;
  if (
    work.cellConvergentPlateA1[cell] === -1 ||
    (work.cellConvergentPlateA1[cell] === plateA &&
      work.cellConvergentPlateB1[cell] === plateB)
  ) {
    work.cellConvergentPlateA1[cell] = plateA;
    work.cellConvergentPlateB1[cell] = plateB;
    return;
  }
  if (
    work.cellConvergentPlateA2[cell] === -1 ||
    (work.cellConvergentPlateA2[cell] === plateA &&
      work.cellConvergentPlateB2[cell] === plateB)
  ) {
    work.cellConvergentPlateA2[cell] = plateA;
    work.cellConvergentPlateB2[cell] = plateB;
  }
  // A third distinct convergent pair at one cell (rare triple
  // junction) is not recorded; its loser deletion is skipped.
}

function isConvergentPair(
  state: SimState,
  cell: number,
  plateA: number,
  plateB: number,
): boolean {
  const { work } = state;
  return (
    (work.cellConvergentPlateA1[cell] === plateA &&
      work.cellConvergentPlateB1[cell] === plateB) ||
    (work.cellConvergentPlateA1[cell] === plateB &&
      work.cellConvergentPlateB1[cell] === plateA) ||
    (work.cellConvergentPlateA2[cell] === plateA &&
      work.cellConvergentPlateB2[cell] === plateB) ||
    (work.cellConvergentPlateA2[cell] === plateB &&
      work.cellConvergentPlateB2[cell] === plateA)
  );
}

// Transfers a deleted continental sample's thickness to surviving
// continental samples of the owner plate in the same cell, split
// equally and capped at maxThicknessKm, so
// continental volume (thickness x cell area, one sample ~ one cell)
// is preserved when continental crust is removed by overlap merge
// or thinning. Excess over the cap is lost (gravity-collapse
// simplification, 6.4) and counted in the diagnostics.
function transferContinentalThickness(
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

// Subduction deletion, run right after boundary classification.
// In an overlap cell, non-owner samples that actually belong to the
// cell are resolved when the owner/other pair is convergent at that
// cell; divergent and transform boundaries lose no crust (6.4).
// Resolution is crust-aware (M3 repair 2, spec 6.4):
// - oceanic non-owner samples subduct (deleted), including against
//   a continental owner (continental-oceanic convergence);
// - continental non-owner samples are never subducted: against an
//   oceanic owner (possible after majorityFilter reassigned the
//   cell) they are protected and stay alive;
// - continental against continental owner (collision) merges: the
//   sample is deleted but its thickness is transferred to the
//   owner's nearby continental samples, preserving continental
//   volume. This replaces the delta-T = T*d/W thickening in
//   converge (chosen over it because the transfer conserves volume
//   by construction at the overlap actually consumed, whereas
//   delta-T thickens a whole 800 km zone whether or not crust was
//   consumed there; running both would double-count shortening).
function deleteOverlapLosers(state: SimState): void {
  const { samples, fields, work, diagnostics } = state;
  for (let o = 0; o < work.overlapCellCount; o += 1) {
    const cell = work.overlapCells[o]!;
    const ownerPlate = fields.plateId[cell]!;
    const start = work.bucketOffsets[cell]!;
    const end = work.bucketOffsets[cell + 1]!;
    let ownerInCell = false;
    let ownerContinentalInCell = false;
    let continentalPlateCount = 0;
    for (let slot = start; slot < end; slot += 1) {
      const sample = work.bucketEntries[slot]!;
      if (samples.alive[sample] === 0) {
        continue;
      }
      if (samples.plate[sample] === ownerPlate) {
        ownerInCell = true;
        if (samples.crustType[sample] === CRUST_CONTINENTAL) {
          ownerContinentalInCell = true;
        }
      }
      if (samples.crustType[sample] === CRUST_CONTINENTAL) {
        const plate = samples.plate[sample]!;
        let seen = false;
        for (let k = 0; k < continentalPlateCount; k += 1) {
          if (work.candidatePlates[k] === plate) {
            seen = true;
            break;
          }
        }
        if (!seen) {
          work.candidatePlates[continentalPlateCount] = plate;
          continentalPlateCount += 1;
        }
      }
    }
    for (let slot = start; slot < end; slot += 1) {
      const sample = work.bucketEntries[slot]!;
      if (samples.alive[sample] === 0) {
        continue;
      }
      const otherPlate = samples.plate[sample]!;
      if (samples.crustType[sample] === CRUST_OCEANIC) {
        // Oceanic crust subducts under continental crust of another
        // plate even when the oceanic plate still owns the cell.
        let subductsUnderContinental = false;
        for (let k = 0; k < continentalPlateCount; k += 1) {
          const continentalPlate = work.candidatePlates[k]!;
          if (
            continentalPlate !== otherPlate &&
            isConvergentPair(state, cell, otherPlate, continentalPlate)
          ) {
            subductsUnderContinental = true;
            break;
          }
        }
        if (subductsUnderContinental) {
          diagnostics.deletedOceanicOverlapSamples += 1;
          deleteSample(state, sample);
          diagnostics.deletedOverlapSamples += 1;
          continue;
        }
      }
      if (
        !ownerInCell ||
        otherPlate === ownerPlate ||
        !isConvergentPair(state, cell, ownerPlate, otherPlate)
      ) {
        continue;
      }
      if (samples.crustType[sample] === CRUST_CONTINENTAL) {
        if (!ownerContinentalInCell) {
          // Continental crust does not subduct under oceanic crust.
          diagnostics.protectedContinentalSamples += 1;
          continue;
        }
        diagnostics.deletedContinentalContContSamples += 1;
        diagnostics.deletedContinentalContContThicknessKm +=
          samples.thickness[sample]!;
        transferContinentalThickness(
          state,
          cell,
          ownerPlate,
          samples.thickness[sample]!,
        );
      } else {
        diagnostics.deletedOceanicOverlapSamples += 1;
      }
      deleteSample(state, sample);
      diagnostics.deletedOverlapSamples += 1;
    }
  }
}

// Records one inter-plate edge (5.3a): midpoint, tangent-plane normal
// from cell i to j, and raw v_n = (v_i - v_j) . n in cm/yr. The
// segment type is decided later from the smoothed v_n (see
// finalizeBoundarySegments).
function recordBoundaryEdge(
  state: SimState,
  cellI: number,
  cellJ: number,
): void {
  const { grid, fields, plates, work, config } = state;
  const plateI = fields.plateId[cellI]!;
  const plateJ = fields.plateId[cellJ]!;
  const offsetI = cellI * 3;
  const offsetJ = cellJ * 3;
  let mx = grid.positions[offsetI]! + grid.positions[offsetJ]!;
  let my = grid.positions[offsetI + 1]! + grid.positions[offsetJ + 1]!;
  let mz = grid.positions[offsetI + 2]! + grid.positions[offsetJ + 2]!;
  const inverseMid = 1 / Math.sqrt(mx * mx + my * my + mz * mz);
  mx *= inverseMid;
  my *= inverseMid;
  mz *= inverseMid;
  const dotJ =
    grid.positions[offsetJ]! * mx +
    grid.positions[offsetJ + 1]! * my +
    grid.positions[offsetJ + 2]! * mz;
  let nx = grid.positions[offsetJ]! - dotJ * mx;
  let ny = grid.positions[offsetJ + 1]! - dotJ * my;
  let nz = grid.positions[offsetJ + 2]! - dotJ * mz;
  const inverseNormal = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
  nx *= inverseNormal;
  ny *= inverseNormal;
  nz *= inverseNormal;
  // v = omega x (R * x), km/Myr.
  const radius = config.radiusKm;
  const oi = plateI * 3;
  const oj = plateJ * 3;
  const vix =
    (plates.omega[oi + 1]! * mz - plates.omega[oi + 2]! * my) * radius;
  const viy = (plates.omega[oi + 2]! * mx - plates.omega[oi]! * mz) * radius;
  const viz = (plates.omega[oi]! * my - plates.omega[oi + 1]! * mx) * radius;
  const vjx =
    (plates.omega[oj + 1]! * mz - plates.omega[oj + 2]! * my) * radius;
  const vjy = (plates.omega[oj + 2]! * mx - plates.omega[oj]! * mz) * radius;
  const vjz = (plates.omega[oj]! * my - plates.omega[oj + 1]! * mx) * radius;
  const vnCmYr =
    ((vix - vjx) * nx + (viy - vjy) * ny + (viz - vjz) * nz) /
    config.kmPerMyrPerCmYr;

  const segment = work.segmentCount;
  work.segmentCellI[segment] = cellI;
  work.segmentCellJ[segment] = cellJ;
  work.segmentPlateI[segment] = plateI;
  work.segmentPlateJ[segment] = plateJ;
  work.segmentRawVnCmYr[segment] = vnCmYr;
  const segmentOffset = segment * 3;
  work.segmentMidpoint[segmentOffset] = mx;
  work.segmentMidpoint[segmentOffset + 1] = my;
  work.segmentMidpoint[segmentOffset + 2] = mz;
  work.segmentNormal[segmentOffset] = nx;
  work.segmentNormal[segmentOffset + 1] = ny;
  work.segmentNormal[segmentOffset + 2] = nz;
  work.segmentVelocityDiff[segmentOffset] = vix - vjx;
  work.segmentVelocityDiff[segmentOffset + 1] = viy - vjy;
  work.segmentVelocityDiff[segmentOffset + 2] = viz - vjz;
  work.segmentCount += 1;
}

// Smoothed v_n for one segment: the boundary direction is fitted by
// PCA over the midpoints of nearby segments of the same plate pair
// (segment-graph BFS to the configured depth), and the normal is the
// tangent-plane perpendicular, oriented like the raw normal.
//
// Assumption: raw per-edge v_n (5.3a) oscillates along a staircase
// boundary on the hex grid - a pure transform boundary yields
// alternating convergent/divergent raw segments with |v_n| up to
// ~0.87 x the relative speed, which would delete and thicken crust
// at transform boundaries, contradicting 6.4. The smoothed v_n
// (stored in segmentVnCmYr, raw kept in segmentRawVnCmYr) is
// therefore used for classification and for the
// divergence/convergence processes. Requires the segment CSR built
// in finalizeBoundarySegments.
function smoothedVnCmYr(state: SimState, segment: number): number {
  const { work, config } = state;
  const depthLimit = config.boundaryNormalSmoothingDepth;
  if (depthLimit === 0) {
    return work.segmentRawVnCmYr[segment]!;
  }
  const segmentOffset = segment * 3;
  const mx = work.segmentMidpoint[segmentOffset]!;
  const my = work.segmentMidpoint[segmentOffset + 1]!;
  const mz = work.segmentMidpoint[segmentOffset + 2]!;
  // Tangent-plane basis (u, v) at the segment midpoint.
  let ux: number;
  let uy: number;
  let uz: number;
  if (Math.abs(mz) < 0.9) {
    // u = normalize(zAxis x m)
    const inverse = 1 / Math.sqrt(mx * mx + my * my);
    ux = -my * inverse;
    uy = mx * inverse;
    uz = 0;
  } else {
    // u = normalize(xAxis x m)
    const inverse = 1 / Math.sqrt(my * my + mz * mz);
    ux = 0;
    uy = -mz * inverse;
    uz = my * inverse;
  }
  const vx = my * uz - mz * uy;
  const vy = mz * ux - mx * uz;
  const vz = mx * uy - my * ux;

  work.segmentBfsGeneration += 1;
  if (work.segmentBfsGeneration >= 0x7fff_ffff) {
    work.segmentVisitedStamp.fill(0);
    work.segmentBfsGeneration = 1;
  }
  const generation = work.segmentBfsGeneration;
  let head = 0;
  let tail = 0;
  work.segmentQueue[tail] = segment;
  tail += 1;
  work.segmentVisitedStamp[segment] = generation;
  work.segmentDistance[segment] = 0;
  while (head < tail) {
    const current = work.segmentQueue[head]!;
    head += 1;
    const depth = work.segmentDistance[current]!;
    if (depth >= depthLimit) {
      continue;
    }
    const adjacencyOffset = current * 10;
    const adjacencyCount = work.segmentAdjacencyCount[current]!;
    for (let a = 0; a < adjacencyCount; a += 1) {
      const other = work.segmentAdjacency[adjacencyOffset + a]!;
      if (work.segmentVisitedStamp[other] === generation) {
        continue;
      }
      work.segmentVisitedStamp[other] = generation;
      work.segmentDistance[other] = depth + 1;
      work.segmentQueue[tail] = other;
      tail += 1;
    }
  }
  let weightSum = 0;
  let meanA = 0;
  let meanB = 0;
  let covAA = 0;
  let covAB = 0;
  let covBB = 0;
  for (let index = 0; index < tail; index += 1) {
    const current = work.segmentQueue[index]!;
    const depth = work.segmentDistance[current]!;
    const weight = 1 / (1 + depth);
    const offset = current * 3;
    const px = work.segmentMidpoint[offset]!;
    const py = work.segmentMidpoint[offset + 1]!;
    const pz = work.segmentMidpoint[offset + 2]!;
    const radial = px * mx + py * my + pz * mz;
    const qx = px - radial * mx;
    const qy = py - radial * my;
    const qz = pz - radial * mz;
    const a = qx * ux + qy * uy + qz * uz;
    const b = qx * vx + qy * vy + qz * vz;
    weightSum += weight;
    meanA += weight * a;
    meanB += weight * b;
    covAA += weight * a * a;
    covAB += weight * a * b;
    covBB += weight * b * b;
  }
  if (weightSum === 0) {
    return work.segmentRawVnCmYr[segment]!;
  }
  meanA /= weightSum;
  meanB /= weightSum;
  covAA = covAA / weightSum - meanA * meanA;
  covAB = covAB / weightSum - meanA * meanB;
  covBB = covBB / weightSum - meanB * meanB;
  if (covAA + covBB === 0) {
    return work.segmentRawVnCmYr[segment]!;
  }
  // Principal eigenvector of the 2x2 covariance, without trig.
  const traceHalf = (covAA + covBB) / 2;
  const discriminant = Math.sqrt(
    ((covAA - covBB) / 2) * ((covAA - covBB) / 2) + covAB * covAB,
  );
  const lambda = traceHalf + discriminant;
  let directionA = lambda - covBB;
  let directionB = covAB;
  if (Math.abs(directionA) + Math.abs(directionB) < 1e-18) {
    directionA = covAB;
    directionB = lambda - covAA;
  }
  const directionLength = Math.sqrt(
    directionA * directionA + directionB * directionB,
  );
  if (directionLength === 0) {
    return work.segmentRawVnCmYr[segment]!;
  }
  directionA /= directionLength;
  directionB /= directionLength;
  // Boundary direction t in world coordinates; normal n = m x t.
  const tx = directionA * ux + directionB * vx;
  const ty = directionA * uy + directionB * vy;
  const tz = directionA * uz + directionB * vz;
  let nx = my * tz - mz * ty;
  let ny = mz * tx - mx * tz;
  let nz = mx * ty - my * tx;
  const rawDot =
    nx * work.segmentNormal[segmentOffset]! +
    ny * work.segmentNormal[segmentOffset + 1]! +
    nz * work.segmentNormal[segmentOffset + 2]!;
  if (rawDot < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
  }
  return (
    (work.segmentVelocityDiff[segmentOffset]! * nx +
      work.segmentVelocityDiff[segmentOffset + 1]! * ny +
      work.segmentVelocityDiff[segmentOffset + 2]! * nz) /
    config.kmPerMyrPerCmYr
  );
}

// Decides segment types from the smoothed v_n and writes
// boundaryType / convergence kinds / convergent-pair marks.
function finalizeBoundarySegments(state: SimState, fromSegment = 0): void {
  const { grid, fields, work } = state;
  if (fromSegment === 0) {
    fields.boundaryType.fill(BOUNDARY_INTERIOR);
    work.cellConvergentPlateA1.fill(-1);
    work.cellConvergentPlateB1.fill(-1);
    work.cellConvergentPlateA2.fill(-1);
    work.cellConvergentPlateB2.fill(-1);
  }

  // Segment CSR by endpoint cell (counting sort, buffers reused).
  // Skipped for partial finalizes (gap edges): those segments then
  // have no adjacency and fall back to their raw v_n, which is
  // sufficient for display of the newly filled gap boundary.
  if (fromSegment > 0) {
    // Gap-edge segments are display-only this step; they enter
    // the main classification next step.
    finalizeSegmentRange(state, fromSegment);
    return;
  }
  work.segmentBucketCounts.fill(0);
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    const cellI = work.segmentCellI[segment]!;
    const cellJ = work.segmentCellJ[segment]!;
    work.segmentBucketCounts[cellI] = work.segmentBucketCounts[cellI]! + 1;
    work.segmentBucketCounts[cellJ] = work.segmentBucketCounts[cellJ]! + 1;
  }
  let running = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    work.segmentBucketOffsets[cell] = running;
    work.segmentBucketCursor[cell] = running;
    running += work.segmentBucketCounts[cell]!;
  }
  work.segmentBucketOffsets[grid.cellCount] = running;
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    for (let side = 0; side < 2; side += 1) {
      const cell =
        side === 0 ? work.segmentCellI[segment]! : work.segmentCellJ[segment]!;
      const slot = work.segmentBucketCursor[cell]!;
      work.segmentBucketEntries[slot] = segment;
      work.segmentBucketCursor[cell] = slot + 1;
    }
  }

  // Same-pair segment adjacency (sharing an endpoint cell), fixed
  // stride 10, for the smoothed-normal BFS.
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    const plateI = work.segmentPlateI[segment]!;
    const plateJ = work.segmentPlateJ[segment]!;
    const adjacencyOffset = segment * 10;
    let count = 0;
    for (let side = 0; side < 2; side += 1) {
      const cell =
        side === 0 ? work.segmentCellI[segment]! : work.segmentCellJ[segment]!;
      const start = work.segmentBucketOffsets[cell]!;
      const end = work.segmentBucketOffsets[cell + 1]!;
      for (let slot = start; slot < end; slot += 1) {
        const other = work.segmentBucketEntries[slot]!;
        if (other === segment) {
          continue;
        }
        const otherPlateI = work.segmentPlateI[other]!;
        const otherPlateJ = work.segmentPlateJ[other]!;
        if (!(
          (otherPlateI === plateI && otherPlateJ === plateJ) ||
          (otherPlateI === plateJ && otherPlateJ === plateI)
        )) {
          continue;
        }
        let duplicate = false;
        for (let a = 0; a < count; a += 1) {
          if (work.segmentAdjacency[adjacencyOffset + a] === other) {
            duplicate = true;
            break;
          }
        }
        if (!duplicate && count < 10) {
          work.segmentAdjacency[adjacencyOffset + count] = other;
          count += 1;
        }
      }
    }
    work.segmentAdjacencyCount[segment] = count;
  }

  finalizeSegmentRange(state, fromSegment);
  labelDivergentComponents(state);
}

// Labels connected components of divergent segments (same plate pair,
// via segmentAdjacency) and records each component's segment count
// in segmentComponentSize. Rift thinning/oceanization in fillGaps
// requires a component at least riftMinDivergentBoundaryLengthKm
// long, so isolated-fragment boundary rings cannot rift a continent.
function labelDivergentComponents(state: SimState): void {
  const { work } = state;
  work.segmentComponentSize.fill(0);
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    if (
      work.segmentType[segment] !== BOUNDARY_DIVERGENT ||
      work.segmentComponentSize[segment] !== 0
    ) {
      continue;
    }
    let head = 0;
    let tail = 0;
    work.segmentQueue[tail] = segment;
    tail += 1;
    work.segmentComponentSize[segment] = -1;
    while (head < tail) {
      const current = work.segmentQueue[head]!;
      head += 1;
      const adjacencyOffset = current * 10;
      const adjacencyCount = work.segmentAdjacencyCount[current]!;
      for (let a = 0; a < adjacencyCount; a += 1) {
        const other = work.segmentAdjacency[adjacencyOffset + a]!;
        if (
          work.segmentType[other] === BOUNDARY_DIVERGENT &&
          work.segmentComponentSize[other] === 0
        ) {
          work.segmentComponentSize[other] = -1;
          work.segmentQueue[tail] = other;
          tail += 1;
        }
      }
    }
    for (let index = 0; index < tail; index += 1) {
      work.segmentComponentSize[work.segmentQueue[index]!] = tail;
    }
  }
}

function finalizeSegmentRange(state: SimState, fromSegment: number): void {
  const { fields, work, config } = state;
  const epsilon = config.boundaryEpsilonCmYr;
  for (let segment = fromSegment; segment < work.segmentCount; segment += 1) {
    const plateI = work.segmentPlateI[segment]!;
    const plateJ = work.segmentPlateJ[segment]!;
    const vnCmYr = smoothedVnCmYr(state, segment);
    work.segmentVnCmYr[segment] = vnCmYr;
    const type =
      vnCmYr > epsilon
        ? BOUNDARY_CONVERGENT
        : vnCmYr < -epsilon
          ? BOUNDARY_DIVERGENT
          : BOUNDARY_TRANSFORM;
    work.segmentType[segment] = type;

    const cellI = work.segmentCellI[segment]!;
    const cellJ = work.segmentCellJ[segment]!;
    let kind = CONVERGENCE_NONE;
    let subductingPlate = -1;
    let upperPlate = -1;
    if (type === BOUNDARY_CONVERGENT) {
      const crustI = fields.crustType[cellI]!;
      const crustJ = fields.crustType[cellJ]!;
      if (crustI === CRUST_CONTINENTAL && crustJ === CRUST_CONTINENTAL) {
        kind = CONVERGENCE_CONTINENTAL_CONTINENTAL;
      } else if (crustI === CRUST_OCEANIC && crustJ === CRUST_OCEANIC) {
        kind = CONVERGENCE_OCEANIC_OCEANIC;
        // Older side subducts; age tie -> larger plateId (the overlap
        // winner rule keeps the younger / smaller-plateId side on top).
        const ageI = fields.age[cellI]!;
        const ageJ = fields.age[cellJ]!;
        if (ageI > ageJ || (ageI === ageJ && plateI > plateJ)) {
          subductingPlate = plateI;
          upperPlate = plateJ;
        } else {
          subductingPlate = plateJ;
          upperPlate = plateI;
        }
      } else {
        kind = CONVERGENCE_OCEANIC_CONTINENTAL;
        if (crustI === CRUST_OCEANIC) {
          subductingPlate = plateI;
          upperPlate = plateJ;
        } else {
          subductingPlate = plateJ;
          upperPlate = plateI;
        }
      }
    }
    work.segmentKind[segment] = kind;
    work.segmentSubductingPlate[segment] = subductingPlate;
    work.segmentUpperPlate[segment] = upperPlate;

    mergeBoundaryType(state, cellI, type);
    mergeBoundaryType(state, cellJ, type);
    if (type === BOUNDARY_CONVERGENT) {
      markConvergentPair(state, cellI, plateI, plateJ);
      markConvergentPair(state, cellJ, plateI, plateJ);
    }
  }
}

// (e) Boundary classification over all inter-plate edges. Edges touching
// gap cells are skipped here (their plate is not decided yet) and are
// recorded after gap filling, followed by a re-finalize.
function classifyBoundary(state: SimState): void {
  const { grid, fields, work } = state;
  work.segmentCount = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (work.cellKind[cell] === CELL_GAP) {
      continue;
    }
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      const neighbor = grid.neighborIndices[edge]!;
      if (neighbor <= cell || work.cellKind[neighbor] === CELL_GAP) {
        continue;
      }
      if (fields.plateId[neighbor] === fields.plateId[cell]) {
        continue;
      }
      recordBoundaryEdge(state, cell, neighbor);
    }
  }
  finalizeBoundarySegments(state);
}

// Thins cells holding at least the crowding threshold of alive samples,
// keeping the nearest sample of each plate present (assumption: the
// literal "keep only the nearest" would erase a second plate's
// presence in an overlap cell). Assumes buckets are current.
function thinCrowdedCells(
  state: SimState,
  threshold = state.config.resampleCrowdedThreshold,
  // Stop thinning once aliveCount drops to this target (capacity
  // guard: free only as many slots as needed, avoid churn).
  targetAliveCount = 0,
): number {
  const { grid, samples, work, diagnostics } = state;
  let deleted = 0;
  // Rotate the scan start by step so early-exit thinning (density
  // target reached) does not repeatedly thin the same scan-order
  // region of the sphere.
  const startCell =
    grid.cellCount === 0
      ? 0
      : (state.step * 2654435761) % grid.cellCount;
  for (let scan = 0; scan < grid.cellCount; scan += 1) {
    const cell = (startCell + scan) % grid.cellCount;
    const start = work.bucketOffsets[cell]!;
    const end = work.bucketOffsets[cell + 1]!;
    let aliveInCell = 0;
    for (let slot = start; slot < end; slot += 1) {
      if (samples.alive[work.bucketEntries[slot]!] === 1) {
        aliveInCell += 1;
      }
    }
    if (aliveInCell < threshold) {
      continue;
    }
    const cellOffset = cell * 3;
    const cx = grid.positions[cellOffset]!;
    const cy = grid.positions[cellOffset + 1]!;
    const cz = grid.positions[cellOffset + 2]!;
    let keepCount = 0;
    for (let slot = start; slot < end; slot += 1) {
      const sample = work.bucketEntries[slot]!;
      if (samples.alive[sample] === 0) {
        continue;
      }
      const offset = sample * 3;
      const dx = samples.world[offset]! - cx;
      const dy = samples.world[offset + 1]! - cy;
      const dz = samples.world[offset + 2]! - cz;
      const distSq = dx * dx + dy * dy + dz * dz;
      const plate = samples.plate[sample]!;
      let found = -1;
      for (let k = 0; k < keepCount; k += 1) {
        if (work.candidatePlates[k] === plate) {
          found = k;
          break;
        }
      }
      if (found < 0) {
        work.candidatePlates[keepCount] = plate;
        work.candidateBestSample[keepCount] = sample;
        work.candidateBestDistSq[keepCount] = distSq;
        keepCount += 1;
      } else if (
        distSq < work.candidateBestDistSq[found]! ||
        (distSq === work.candidateBestDistSq[found]! &&
          sample < work.candidateBestSample[found]!)
      ) {
        work.candidateBestSample[found] = sample;
        work.candidateBestDistSq[found] = distSq;
      }
    }
    for (let slot = start; slot < end; slot += 1) {
      const sample = work.bucketEntries[slot]!;
      if (samples.alive[sample] === 0) {
        continue;
      }
      let keep = false;
      for (let k = 0; k < keepCount; k += 1) {
        if (work.candidateBestSample[k] === sample) {
          keep = true;
          break;
        }
      }
      if (!keep) {
        if (samples.crustType[sample] === CRUST_CONTINENTAL) {
          diagnostics.thinnedContinentalSamples += 1;
          diagnostics.thinnedContinentalThicknessKm +=
            samples.thickness[sample]!;
          // Preserve continental volume: hand the thinned sample's
          // thickness to the same plate's nearby continental samples
          // (the kept sample of this plate in this cell is among
          // them when it is continental).
          transferContinentalThickness(
            state,
            cell,
            samples.plate[sample]!,
            samples.thickness[sample]!,
            sample,
            'thinning',
          );
        } else {
          diagnostics.thinnedOceanicSamples += 1;
        }
        deleteSample(state, sample);
        deleted += 1;
        if (samples.aliveCount <= targetAliveCount) {
          diagnostics.thinnedSamples += deleted;
          return deleted;
        }
      }
    }
  }
  diagnostics.thinnedSamples += deleted;
  return deleted;
}

// Alive-sample ceiling from the density target (samples per cell).
function densityTargetAliveCount(state: SimState): number {
  return Math.min(
    state.samples.capacity,
    Math.floor(state.config.sampleDensityTarget * state.grid.cellCount),
  );
}

// Capacity guard (M3 repair): at or above the configured usage ratio,
// force-thin crowded cells (lower threshold) to free sample slots.
// Returns true when forced thinning ran.
function forceThinIfCapacityHigh(state: SimState): boolean {
  const { samples, config } = state;
  if (
    samples.aliveCount <
    config.capacityForcedThinUsageRatio * samples.capacity
  ) {
    return false;
  }
  thinCrowdedCells(
    state,
    config.capacityForcedThinThreshold,
    Math.floor(config.capacityForcedThinUsageRatio * samples.capacity),
  );
  return true;
}

// Gap classification (M3 final fix, spec 6.2/6.3). Every gap cell
// is classified before any of them is filled, from the owner
// plates of determined cells (cellKind != CELL_GAP at assign time)
// within gapClassificationRingDepth rings:
// - one plate only: a sample-density hole inside that plate;
// - two or more: a boundary gap. The facing pair is the two
//   plates with the most determined cells in range (ties to the
//   nearer determined cell), ordered so A is the nearer plate.
//   Its v_n at the gap is the mean smoothed v_n of same-pair
//   boundary segments incident to the determined cells in range
//   (the staircase-oscillation-free value used for boundary
//   classification); when no same-pair segment exists (the
//   boundary passes through the gap strip itself), v_n is
//   computed directly from the two plates' angular velocities
//   with the normal from A's nearest determined cell to B's.
//   Sign convention as segmentVnCmYr: convergent positive, so
//   true divergence is v_n < -boundaryEpsilonCmYr.
// - true divergence with continental crust on both facing sides
//   (each side at least gapContinentalNeighborFraction
//   continental among its determined cells in range) is a
//   continental rift; other true divergence is new oceanic
//   crust; convergence/transform boundary gaps are interpolated.
// Results are stored per gap ordinal in the gap* work buffers and
// counted in diagnostics.gapClassCells.
function classifyGapCells(state: SimState): void {
  const { grid, fields, plates, work, config, diagnostics } = state;
  const ringDepth = config.gapClassificationRingDepth;
  for (let g = 0; g < work.gapCellCount; g += 1) {
    const gapCell = work.gapCells[g]!;
    const gapOffset = gapCell * 3;
    const gx = grid.positions[gapOffset]!;
    const gy = grid.positions[gapOffset + 1]!;
    const gz = grid.positions[gapOffset + 2]!;

    // BFS to ringDepth, collecting determined cells. bfsQueue
    // holds every visited cell; determined cells are compacted
    // into flipCells (scratch, unused during diverge).
    work.bfsGeneration += 1;
    if (work.bfsGeneration >= 0x7fff_ffff) {
      work.bfsVisitedStamp.fill(0);
      work.bfsGeneration = 1;
    }
    const generation = work.bfsGeneration;
    let head = 0;
    let tail = 0;
    let determinedCount = 0;
    work.bfsQueue[tail] = gapCell;
    tail += 1;
    work.bfsVisitedStamp[gapCell] = generation;
    work.bfsDistance[gapCell] = 0;
    let facingCount = 0;
    let nearestCell = -1;
    let nearestDistSq = Infinity;
    while (head < tail) {
      const cell = work.bfsQueue[head]!;
      head += 1;
      const distance = work.bfsDistance[cell]!;
      if (cell !== gapCell && work.cellKind[cell] !== CELL_GAP) {
        work.flipCells[determinedCount] = cell;
        determinedCount += 1;
        const offset = cell * 3;
        const dx = grid.positions[offset]! - gx;
        const dy = grid.positions[offset + 1]! - gy;
        const dz = grid.positions[offset + 2]! - gz;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq < nearestDistSq) {
          nearestDistSq = distSq;
          nearestCell = cell;
        }
        const plate = fields.plateId[cell]!;
        let facing = -1;
        for (let f = 0; f < facingCount; f += 1) {
          if (work.facingPlates[f] === plate) {
            facing = f;
            break;
          }
        }
        if (facing < 0) {
          facing = facingCount;
          facingCount += 1;
          work.facingPlates[facing] = plate;
          work.facingCellCount[facing] = 0;
          work.facingContinentalCellCount[facing] = 0;
          work.facingNearestCell[facing] = cell;
          work.facingNearestDistSq[facing] = distSq;
        }
        work.facingCellCount[facing] = work.facingCellCount[facing]! + 1;
        if (fields.crustType[cell] === CRUST_CONTINENTAL) {
          work.facingContinentalCellCount[facing] =
            work.facingContinentalCellCount[facing]! + 1;
        }
        if (distSq < work.facingNearestDistSq[facing]!) {
          work.facingNearestDistSq[facing] = distSq;
          work.facingNearestCell[facing] = cell;
        }
      }
      if (distance >= ringDepth) {
        continue;
      }
      const start = grid.neighborOffsets[cell]!;
      const end = grid.neighborOffsets[cell + 1]!;
      for (let edge = start; edge < end; edge += 1) {
        const neighbor = grid.neighborIndices[edge]!;
        if (work.bfsVisitedStamp[neighbor] === generation) {
          continue;
        }
        work.bfsVisitedStamp[neighbor] = generation;
        work.bfsDistance[neighbor] = distance + 1;
        work.bfsQueue[tail] = neighbor;
        tail += 1;
      }
    }

    work.gapNearestCell[g] = nearestCell;
    work.gapVnCmYr[g] = 0;
    work.gapRiftComponentSegments[g] = 0;
    if (facingCount <= 1) {
      work.gapClass[g] = GAP_CLASS_HOLE;
      work.gapPlateA[g] = facingCount === 1 ? work.facingPlates[0]! : -1;
      work.gapPlateB[g] = -1;
      diagnostics.gapClassCells[GAP_CLASS_HOLE] =
        diagnostics.gapClassCells[GAP_CLASS_HOLE]! + 1;
      continue;
    }

    // Facing pair: most determined cells, ties to nearer cell.
    let first = 0;
    let second = -1;
    for (let f = 1; f < facingCount; f += 1) {
      const better =
        work.facingCellCount[f]! > work.facingCellCount[first]! ||
        (work.facingCellCount[f]! === work.facingCellCount[first]! &&
          work.facingNearestDistSq[f]! <
            work.facingNearestDistSq[first]!);
      if (better) {
        second = first;
        first = f;
      } else if (
        second < 0 ||
        work.facingCellCount[f]! > work.facingCellCount[second]! ||
        (work.facingCellCount[f]! === work.facingCellCount[second]! &&
          work.facingNearestDistSq[f]! <
            work.facingNearestDistSq[second]!)
      ) {
        second = f;
      }
    }
    // Order so A is the nearer plate (interpolation / new-crust
    // owner), B the other facing plate.
    let facingA = first;
    let facingB = second;
    if (
      work.facingNearestDistSq[facingB]! <
      work.facingNearestDistSq[facingA]!
    ) {
      facingA = second;
      facingB = first;
    }
    const plateA = work.facingPlates[facingA]!;
    const plateB = work.facingPlates[facingB]!;
    work.gapPlateA[g] = plateA;
    work.gapPlateB[g] = plateB;

    // Facing-pair v_n from same-pair segments incident to the
    // determined cells in range (mean smoothed v_n; a segment
    // incident to two of them is counted twice, which only
    // weights the mean toward the gap). Also record the largest
    // same-pair divergent component for the rift-length gate.
    let vnSum = 0;
    let vnCount = 0;
    let maxComponent = 0;
    for (let index = 0; index < determinedCount; index += 1) {
      const cell = work.flipCells[index]!;
      const segStart = work.segmentBucketOffsets[cell]!;
      const segEnd = work.segmentBucketOffsets[cell + 1]!;
      for (let slot = segStart; slot < segEnd; slot += 1) {
        const segment = work.segmentBucketEntries[slot]!;
        const plateI = work.segmentPlateI[segment]!;
        const plateJ = work.segmentPlateJ[segment]!;
        if (
          !(
            (plateI === plateA && plateJ === plateB) ||
            (plateI === plateB && plateJ === plateA)
          )
        ) {
          continue;
        }
        vnSum += work.segmentVnCmYr[segment]!;
        vnCount += 1;
        if (
          work.segmentType[segment] === BOUNDARY_DIVERGENT &&
          work.segmentComponentSize[segment]! > maxComponent
        ) {
          maxComponent = work.segmentComponentSize[segment]!;
        }
      }
    }
    let vnCmYr: number;
    if (vnCount > 0) {
      vnCmYr = vnSum / vnCount;
    } else {
      // No same-pair segment in range: the boundary runs through
      // the gap strip. Direct v_n at the gap position with the
      // normal from A's nearest determined cell to B's, projected
      // onto the tangent plane at the gap cell (same formula as
      // recordBoundaryEdge).
      const cellA = work.facingNearestCell[facingA]!;
      const cellB = work.facingNearestCell[facingB]!;
      const offsetA = cellA * 3;
      const offsetB = cellB * 3;
      let nx = grid.positions[offsetB]! - grid.positions[offsetA]!;
      let ny = grid.positions[offsetB + 1]! - grid.positions[offsetA + 1]!;
      let nz = grid.positions[offsetB + 2]! - grid.positions[offsetA + 2]!;
      const radial = nx * gx + ny * gy + nz * gz;
      nx -= radial * gx;
      ny -= radial * gy;
      nz -= radial * gz;
      const normalLength = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (normalLength === 0) {
        vnCmYr = 0;
      } else {
        nx /= normalLength;
        ny /= normalLength;
        nz /= normalLength;
        const radius = config.radiusKm;
        const oa = plateA * 3;
        const ob = plateB * 3;
        const dvx =
          ((plates.omega[oa + 1]! - plates.omega[ob + 1]!) * gz -
            (plates.omega[oa + 2]! - plates.omega[ob + 2]!) * gy) *
          radius;
        const dvy =
          ((plates.omega[oa + 2]! - plates.omega[ob + 2]!) * gx -
            (plates.omega[oa]! - plates.omega[ob]!) * gz) *
          radius;
        const dvz =
          ((plates.omega[oa]! - plates.omega[ob]!) * gy -
            (plates.omega[oa + 1]! - plates.omega[ob + 1]!) * gx) *
          radius;
        vnCmYr =
          (dvx * nx + dvy * ny + dvz * nz) / config.kmPerMyrPerCmYr;
      }
    }
    work.gapVnCmYr[g] = vnCmYr;
    work.gapRiftComponentSegments[g] = maxComponent;

    let gapClass: number;
    if (vnCmYr < -config.boundaryEpsilonCmYr) {
      const continentalA =
        work.facingContinentalCellCount[facingA]! /
          work.facingCellCount[facingA]! >=
        config.gapContinentalNeighborFraction;
      const continentalB =
        work.facingContinentalCellCount[facingB]! /
          work.facingCellCount[facingB]! >=
        config.gapContinentalNeighborFraction;
      gapClass =
        continentalA && continentalB
          ? GAP_CLASS_TRUE_DIVERGENCE_RIFT
          : GAP_CLASS_TRUE_DIVERGENCE_OCEANIC;
    } else {
      gapClass = GAP_CLASS_BOUNDARY_INTERPOLATION;
    }
    work.gapClass[g] = gapClass;
    diagnostics.gapClassCells[gapClass] =
      diagnostics.gapClassCells[gapClass]! + 1;
  }
}

// Interpolated crust attributes for a hole / boundary-interpolation
// gap fill (M3 final fix): IDW over the given plate's samples
// within gapHoleSearchRadiusFactor * r_s of the gap cell
// (buckets within 3 rings, deduplicated by cell stamp).
// crustType and originTime come from the nearest such sample;
// thickness is IDW over samples of that crust type (no cap: this
// recreates existing crust, it is not new generation), age IDW
// over oceanic samples, volcanic/sediment IDW over all of them.
// Falls back to the nearest plate sample in range regardless of
// radius, then to the nearest determined cell's field values.
// Results are written into work.resampleSums as
// [crustType, thickness, age, volcanic, sediment, originTime,
//  nearestSample] (scratch reuse; resample refills it later).
function interpolateGapCrust(
  state: SimState,
  gapCell: number,
  plate: number,
  nearestCell: number,
): void {
  const { grid, samples, fields, work, config } = state;
  const gapOffset = gapCell * 3;
  const gx = grid.positions[gapOffset]!;
  const gy = grid.positions[gapOffset + 1]!;
  const gz = grid.positions[gapOffset + 2]!;
  const searchRadius =
    config.gapHoleSearchRadiusFactor *
    config.searchRadiusFactor *
    grid.meanSpacing;
  const searchRadiusSq = searchRadius * searchRadius;
  const idwEpsilon =
    config.idwEpsilonSpacingSquaredFactor *
    grid.meanSpacing *
    grid.meanSpacing;

  work.bfsGeneration += 1;
  if (work.bfsGeneration >= 0x7fff_ffff) {
    work.bfsVisitedStamp.fill(0);
    work.bfsGeneration = 1;
  }
  const generation = work.bfsGeneration;
  let head = 0;
  let tail = 0;
  work.bfsQueue[tail] = gapCell;
  tail += 1;
  work.bfsVisitedStamp[gapCell] = generation;
  work.bfsDistance[gapCell] = 0;
  // Rings needed to cover the search radius plus a sample's
  // offset from its owning cell centre (~0.6 spacing).
  const ringDepth = Math.ceil(searchRadius / grid.meanSpacing) + 1;
  while (head < tail) {
    const cell = work.bfsQueue[head]!;
    head += 1;
    if (work.bfsDistance[cell]! >= ringDepth) {
      continue;
    }
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      const neighbor = grid.neighborIndices[edge]!;
      if (work.bfsVisitedStamp[neighbor] === generation) {
        continue;
      }
      work.bfsVisitedStamp[neighbor] = generation;
      work.bfsDistance[neighbor] = work.bfsDistance[cell]! + 1;
      work.bfsQueue[tail] = neighbor;
      tail += 1;
    }
  }

  let nearestSample = -1;
  let nearestDistSq = Infinity;
  let fallbackSample = -1;
  let fallbackDistSq = Infinity;
  let weightSum = 0;
  let volcanicSum = 0;
  let sedimentSum = 0;
  let continentalWeightSum = 0;
  let continentalThicknessSum = 0;
  let oceanicWeightSum = 0;
  let oceanicThicknessSum = 0;
  let oceanicAgeSum = 0;
  for (let index = 0; index < tail; index += 1) {
    const bucketCell = work.bfsQueue[index]!;
    const start = work.bucketOffsets[bucketCell]!;
    const end = work.bucketOffsets[bucketCell + 1]!;
    for (let slot = start; slot < end; slot += 1) {
      const sample = work.bucketEntries[slot]!;
      if (
        samples.alive[sample] === 0 ||
        samples.plate[sample] !== plate
      ) {
        continue;
      }
      const offset = sample * 3;
      const dx = samples.world[offset]! - gx;
      const dy = samples.world[offset + 1]! - gy;
      const dz = samples.world[offset + 2]! - gz;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq < fallbackDistSq) {
        fallbackDistSq = distSq;
        fallbackSample = sample;
      }
      if (distSq > searchRadiusSq) {
        continue;
      }
      if (
        distSq < nearestDistSq ||
        (distSq === nearestDistSq && sample < nearestSample)
      ) {
        nearestDistSq = distSq;
        nearestSample = sample;
      }
      const weight = 1 / (distSq + idwEpsilon);
      weightSum += weight;
      volcanicSum += weight * samples.volcanic[sample]!;
      sedimentSum += weight * samples.sediment[sample]!;
      if (samples.crustType[sample] === CRUST_CONTINENTAL) {
        continentalWeightSum += weight;
        continentalThicknessSum += weight * samples.thickness[sample]!;
      } else {
        oceanicWeightSum += weight;
        oceanicThicknessSum += weight * samples.thickness[sample]!;
        oceanicAgeSum += weight * samples.age[sample]!;
      }
    }
  }

  const sums = work.resampleSums;
  if (nearestSample >= 0 && weightSum > 0) {
    const crustType = samples.crustType[nearestSample]!;
    sums[0] = crustType;
    sums[1] =
      crustType === CRUST_CONTINENTAL
        ? continentalThicknessSum / continentalWeightSum
        : oceanicThicknessSum / oceanicWeightSum;
    sums[2] =
      crustType === CRUST_CONTINENTAL
        ? 0
        : oceanicAgeSum / oceanicWeightSum;
    sums[3] = volcanicSum / weightSum;
    sums[4] = sedimentSum / weightSum;
    sums[5] = samples.originTimeMyr[nearestSample]!;
    sums[6] = nearestSample;
  } else if (fallbackSample >= 0) {
    sums[0] = samples.crustType[fallbackSample]!;
    sums[1] = samples.thickness[fallbackSample]!;
    sums[2] =
      sums[0] === CRUST_CONTINENTAL ? 0 : samples.age[fallbackSample]!;
    sums[3] = samples.volcanic[fallbackSample]!;
    sums[4] = samples.sediment[fallbackSample]!;
    sums[5] = samples.originTimeMyr[fallbackSample]!;
    sums[6] = fallbackSample;
  } else if (nearestCell >= 0) {
    sums[0] = fields.crustType[nearestCell]!;
    sums[1] = fields.thickness[nearestCell]!;
    sums[2] = sums[0] === CRUST_CONTINENTAL ? 0 : fields.age[nearestCell]!;
    sums[3] = fields.volcanic[nearestCell]!;
    sums[4] = fields.sediment[nearestCell]!;
    sums[5] = state.timeMyr;
    sums[6] = -1;
  } else {
    sums[0] = CRUST_OCEANIC;
    sums[1] = config.oceanicThicknessKm;
    sums[2] = 0;
    sums[3] = 0;
    sums[4] = 0;
    sums[5] = state.timeMyr;
    sums[6] = -1;
  }
}

// (f) Divergence: fill every gap cell with a new sample on the nearer
// facing plate. Continental facing crust is stretched/thinned and
// becomes oceanic below the rift threshold (assumptions in the report).
// Rift margin thinning (spec 6.3, M3 finishing): continental crust
// next to a long continuous divergent boundary between two
// continental margins stretches by spacing / (spacing + opening)
// each step and oceanizes below riftOceanicThresholdKm. Thinning
// only the gap fill (the previous behaviour) never oceanized a
// rift: the nearest margin sample stayed at full thickness, so
// every gap fill restarted from ~38 km and stretched only to
// ~31 km at n=5. The rift-length gate and the both-sides-
// continental requirement keep fragment rings and oceanic
// margins from eroding continents.
function thinRiftMargins(state: SimState): void {
  const { grid, fields, samples, work, config, diagnostics } = state;
  const spacingKm = grid.meanSpacing * config.radiusKm;
  // Reuse the diffusion delta buffer as per-cell rift opening
  // scratch (diffusion refills it later in the step).
  const openingByCell = work.diffusionDeltaKm;
  openingByCell.fill(0);
  let anyRift = false;
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    if (
      work.segmentType[segment] !== BOUNDARY_DIVERGENT ||
      work.segmentComponentSize[segment]! * spacingKm <
        config.riftMinDivergentBoundaryLengthKm
    ) {
      continue;
    }
    const cellI = work.segmentCellI[segment]!;
    const cellJ = work.segmentCellJ[segment]!;
    if (
      fields.crustType[cellI] !== CRUST_CONTINENTAL ||
      fields.crustType[cellJ] !== CRUST_CONTINENTAL
    ) {
      continue;
    }
    const openingKm =
      -work.segmentVnCmYr[segment]! * config.kmPerMyrPerCmYr * config.dtMyr;
    if (openingKm <= 0) continue;
    anyRift = true;
    if (openingKm > openingByCell[cellI]!) openingByCell[cellI] = openingKm;
    if (openingKm > openingByCell[cellJ]!) openingByCell[cellJ] = openingKm;
  }
  if (!anyRift) {
    return;
  }
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const openingKm = openingByCell[cell]!;
    if (openingKm <= 0 || fields.crustType[cell] !== CRUST_CONTINENTAL) {
      continue;
    }
    const stretched =
      (fields.thickness[cell]! * config.riftZoneWidthKm) /
      (config.riftZoneWidthKm + openingKm);
    if (stretched >= config.riftOceanicThresholdKm) {
      fields.thickness[cell] = stretched;
    } else {
      fields.crustType[cell] = CRUST_OCEANIC;
      fields.thickness[cell] = config.oceanicThicknessKm;
      fields.age[cell] = 0;
    }
  }
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    if (samples.crustType[sample] !== CRUST_CONTINENTAL) continue;
    const openingKm = openingByCell[samples.cell[sample]!]!;
    if (openingKm <= 0) continue;
    const stretched =
      (samples.thickness[sample]! * config.riftZoneWidthKm) /
      (config.riftZoneWidthKm + openingKm);
    if (stretched >= config.riftOceanicThresholdKm) {
      samples.thickness[sample] = stretched;
    } else {
      samples.crustType[sample] = CRUST_OCEANIC;
      samples.thickness[sample] = config.oceanicThicknessKm;
      samples.age[sample] = 0;
      diagnostics.riftMarginOceanizedSamples += 1;
      diagnostics.riftOceanizedThicknessKm += stretched;
    }
  }
}

function fillGaps(state: SimState): void {
  const { grid, samples, fields, work, config, diagnostics } = state;
  if (work.gapCellCount === 0) {
    return;
  }
  // Classify first, against the assign-time snapshot: filling a
  // gap must not change the classification of its neighbours.
  classifyGapCells(state);
  // Capacity guard: force-thin when usage is high or slots are short.
  // If capacity still runs out, remaining gap additions are skipped
  // (counted in diagnostics.skippedCapacitySamples) and the cell
  // fields are still assigned from the facing plate, so every cell
  // stays determined and no exception is thrown.
  // Density guard (M3 final repair): keep alive samples per cell
  // at or below sampleDensityTarget even after this step's gap
  // additions, thinning crowded cells (nearest per plate kept;
  // continental thickness is transferred, crustType never changes).
  const densityCeiling = densityTargetAliveCount(state);
  if (samples.aliveCount + work.gapCellCount > densityCeiling) {
    thinCrowdedCells(
      state,
      config.capacityForcedThinThreshold,
      Math.max(0, densityCeiling - work.gapCellCount),
    );
  }
  if (samples.freeCount < work.gapCellCount) {
    thinCrowdedCells(
      state,
      config.capacityForcedThinThreshold,
      samples.capacity - work.gapCellCount,
    );
  }
  const spacingKm = grid.meanSpacing * config.radiusKm;

  for (let g = 0; g < work.gapCellCount; g += 1) {
    const gapCell = work.gapCells[g]!;
    const gapClass = work.gapClass[g]!;
    const plate = work.gapPlateA[g]!;
    if (plate < 0) {
      // No determined cell within range (degenerate empty world):
      // assign a nominal oceanic cell on plate 0 and count the skip.
      fields.plateId[gapCell] = 0;
      fields.crustType[gapCell] = CRUST_OCEANIC;
      fields.thickness[gapCell] = config.oceanicThicknessKm;
      fields.age[gapCell] = 0;
      fields.volcanic[gapCell] = 0;
      fields.sediment[gapCell] = 0;
      work.cellKind[gapCell] = CELL_ASSIGNED;
      work.cellSample[gapCell] = -1;
      diagnostics.skippedCapacitySamples += 1;
      continue;
    }
    const gapOffset = gapCell * 3;
    const gx = grid.positions[gapOffset]!;
    const gy = grid.positions[gapOffset + 1]!;
    const gz = grid.positions[gapOffset + 2]!;

    let crustType: number;
    let thickness: number;
    let age: number;
    let volcanic = 0;
    let sediment = 0;
    let originTimeMyr = state.timeMyr;
    let qualifyingRift = false;
    let riftOceanized = false;
    let riftOceanizedThicknessKm = 0;
    let riftUsedFallbackOpening = false;

    if (
      gapClass === GAP_CLASS_HOLE ||
      gapClass === GAP_CLASS_BOUNDARY_INTERPOLATION
    ) {
      // Recreation of existing crust by interpolation (M3 final
      // fix): no thickness cap and not counted as new-crust
      // generation. This is where most continental gap fills
      // used to come from (density holes inside continents and
      // convergent/transform boundary gaps), created at full
      // interpolated thickness as if they were new rift crust.
      interpolateGapCrust(state, gapCell, plate, work.gapNearestCell[g]!);
      crustType = work.resampleSums[0]!;
      thickness = work.resampleSums[1]!;
      age = work.resampleSums[2]!;
      volcanic = work.resampleSums[3]!;
      sediment = work.resampleSums[4]!;
      originTimeMyr = work.resampleSums[5]!;
    } else if (gapClass === GAP_CLASS_TRUE_DIVERGENCE_OCEANIC) {
      // True divergence, oceanic facing crust (6.3): new young
      // oceanic crust on the nearer facing plate.
      crustType = CRUST_OCEANIC;
      thickness = config.oceanicThicknessKm;
      age = state.rng.nextFloat() * config.dtMyr;
    } else {
      // True divergence, continental on both sides (6.3 rift):
      // margin crust stretched by the opening width; below the
      // oceanic threshold it oceanizes (no length exception:
      // removed in the M3 final-fix workaround review, see
      // defaults). The base thickness is the nearer plate's
      // interpolated continental thickness, uncapped (the
      // cumulative-opening thickness cap was likewise removed;
      // only true-divergence fills reach this branch now).
      // qualifyingRift is kept for the source-category
      // diagnostics; the length gate itself still applies to
      // thinRiftMargins.
      interpolateGapCrust(state, gapCell, plate, work.gapNearestCell[g]!);
      const baseThickness =
        work.resampleSums[0] === CRUST_CONTINENTAL
          ? work.resampleSums[1]!
          : fields.thickness[work.gapNearestCell[g]!]!;
      let openingKm =
        -work.gapVnCmYr[g]! * config.kmPerMyrPerCmYr * config.dtMyr;
      qualifyingRift =
        work.gapRiftComponentSegments[g]! * spacingKm >=
        config.riftMinDivergentBoundaryLengthKm;
      if (openingKm <= 0) {
        openingKm = spacingKm * config.riftOpeningFallbackSpacingFactor;
        riftUsedFallbackOpening = true;
      }
      const stretched =
        (baseThickness * config.riftZoneWidthKm) /
        (config.riftZoneWidthKm + openingKm);
      if (stretched >= config.riftOceanicThresholdKm) {
        crustType = CRUST_CONTINENTAL;
        thickness = stretched;
        age = 0; // continental age stays 0
      } else {
        crustType = CRUST_OCEANIC;
        thickness = config.oceanicThicknessKm;
        age = state.rng.nextFloat() * config.dtMyr;
        riftOceanized = true;
        riftOceanizedThicknessKm = stretched;
      }
    }

    const sample = addSample(
      state,
      plate,
      gx,
      gy,
      gz,
      crustType,
      thickness,
      age,
      volcanic,
      sediment,
      gapCell,
    );
    if (sample >= 0) {
      // Interpolated fills inherit the source sample's origin
      // time; new crust keeps the current time (addSample).
      samples.originTimeMyr[sample] = originTimeMyr;
    }
    fields.plateId[gapCell] = plate;
    fields.crustType[gapCell] = crustType;
    fields.thickness[gapCell] = thickness;
    fields.age[gapCell] = crustType === CRUST_CONTINENTAL ? 0 : age;
    fields.volcanic[gapCell] = volcanic;
    fields.sediment[gapCell] = sediment;
    work.cellKind[gapCell] = CELL_ASSIGNED;
    work.cellSample[gapCell] = sample;
    if (sample < 0) {
      diagnostics.skippedCapacitySamples += 1;
    } else {
      diagnostics.addedGapSamples += 1;
      diagnostics.gapClassSamples[gapClass] =
        diagnostics.gapClassSamples[gapClass]! + 1;
      if (crustType === CRUST_CONTINENTAL) {
        diagnostics.gapClassContinentalSamples[gapClass] =
          diagnostics.gapClassContinentalSamples[gapClass]! + 1;
        diagnostics.gapClassContinentalThicknessKm[gapClass] =
          diagnostics.gapClassContinentalThicknessKm[gapClass]! +
          thickness;
      }
      if (
        gapClass === GAP_CLASS_TRUE_DIVERGENCE_OCEANIC ||
        riftOceanized
      ) {
        // Young new oceanic crust: true divergence only. Hole /
        // boundary interpolation recreates crust at its existing
        // age and is not young generation.
        diagnostics.addedYoungGapSamples += 1;
      }
      if (
        gapClass === GAP_CLASS_TRUE_DIVERGENCE_RIFT &&
        crustType === CRUST_CONTINENTAL
      ) {
        // New continental crust generation (true divergence
        // only; interpolated continental fills are counted in
        // gapClassContinentalSamples[hole/boundary] instead).
        diagnostics.addedContinentalGapSamples += 1;
        diagnostics.addedContinentalGapThicknessKm += thickness;
        const category = qualifyingRift ? 1 : 2;
        diagnostics.continentalGapByBoundaryType[category] =
          diagnostics.continentalGapByBoundaryType[category]! + 1;
        diagnostics.continentalGapCategoryDetail[category] =
          diagnostics.continentalGapCategoryDetail[category]! + 1;
        const bin = Math.min(14, Math.floor(thickness / 5));
        diagnostics.continentalGapThicknessHistogram[bin] =
          diagnostics.continentalGapThicknessHistogram[bin]! + 1;
        const pairIndex =
          plate * state.plates.count + work.gapPlateB[g]!;
        diagnostics.continentalGapPlatePairs[pairIndex] =
          diagnostics.continentalGapPlatePairs[pairIndex]! + 1;
      }
      diagnostics.riftOceanizedThicknessKm += riftOceanizedThicknessKm;
      if (riftOceanized) {
        diagnostics.riftOceanizedGapSamples += 1;
        if (riftUsedFallbackOpening) {
          diagnostics.riftOceanizedFallbackSamples += 1;
        } else {
          diagnostics.riftOceanizedDivergentSamples += 1;
        }
      }
    }
  }

  // Classify edges incident to filled gap cells for display and for
  // completeness of the segment list (they were skipped in (e)).
  // Stamp the original gap set so each incident edge is done once.
  const segmentCountBeforeGapEdges = work.segmentCount;
  work.bfsGeneration += 1;
  if (work.bfsGeneration >= 0x7fff_ffff) {
    work.bfsVisitedStamp.fill(0);
    work.bfsGeneration = 1;
  }
  const generation = work.bfsGeneration;
  for (let g = 0; g < work.gapCellCount; g += 1) {
    work.bfsVisitedStamp[work.gapCells[g]!] = generation;
    work.bfsDistance[work.gapCells[g]!] = g;
  }
  for (let g = 0; g < work.gapCellCount; g += 1) {
    const gapCell = work.gapCells[g]!;
    const start = grid.neighborOffsets[gapCell]!;
    const end = grid.neighborOffsets[gapCell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      const neighbor = grid.neighborIndices[edge]!;
      if (
        work.bfsVisitedStamp[neighbor] === generation &&
        work.bfsDistance[neighbor]! < g
      ) {
        continue;
      }
      if (fields.plateId[neighbor] === fields.plateId[gapCell]) {
        continue;
      }
      recordBoundaryEdge(state, gapCell, neighbor);
    }
  }
  // Only the new gap-edge segments are finalized; existing segments
  // keep their classification (their smoothed v_n would change only
  // marginally from the added neighbours).
  finalizeBoundarySegments(state, segmentCountBeforeGapEdges);
}

// Smooth arc kernel (M3 finishing): raised-cosine-shaped polynomial
// (1 - x^2)^2 on |x| < 1, x = (distance - centre) / halfWidth, so
// no trig is needed in the hot path. Peak 1 at the band centre,
// zero at centre +/- halfWidth (100-350 km with the defaults).
function arcKernel(config: SimulationProcessConfig, distanceKm: number): number {
  const centre = (config.arcInnerKm + config.arcOuterKm) / 2;
  const x = (distanceKm - centre) / config.arcKernelHalfWidthKm;
  if (x <= -1 || x >= 1) return 0;
  const t = 1 - x * x;
  return t * t;
}

function segmentChordDistanceKm(
  state: SimState,
  cell: number,
  segment: number,
): number {
  const { grid, work, config } = state;
  const cellOffset = cell * 3;
  const segmentOffset = segment * 3;
  const dx = grid.positions[cellOffset]! - work.segmentMidpoint[segmentOffset]!;
  const dy =
    grid.positions[cellOffset + 1]! - work.segmentMidpoint[segmentOffset + 1]!;
  const dz =
    grid.positions[cellOffset + 2]! - work.segmentMidpoint[segmentOffset + 2]!;
  // Chord length approximates great-circle distance to <0.1% below
  // 500 km and needs no trig (10.3 rule 5).
  return Math.sqrt(dx * dx + dy * dy + dz * dz) * config.radiusKm;
}

// Multi-source BFS from convergent segments, then per-cell arc
// thickening delta according to config.convergenceKernelMode:
// 0 = hop distance + hard 150-300 km band (pre-finishing),
// 1 = continuous chord distance to the nearest segment midpoint +
//     smooth kernel,
// 2 = inverse-distance weighted average of the contributions of
//     the nearest few (<= 4) convergent segments, grouped by
//     (kind, upper plate); the dominant group wins. Candidates are
//     propagated along the BFS order (each cell merges its
//     neighbours' candidates and its incident segments, keeping the
//     four smallest chord distances), so no O(N^2) search happens.
// Continental-continental collision thickening is NOT done here
// (M3 repair 2): shortening is represented by the thickness
// transfer when continental samples merge in deleteOverlapLosers,
// and applying delta-T = T*d/W over the collision zone as well
// would double-count it. Arc: +rate * v_n[cm/yr] km/Myr, kernel
// shaped in modes 1-2.
function buildConvergenceDistance(state: SimState): void {
  const { grid, work, config } = state;
  work.convergenceGeneration += 1;
  if (work.convergenceGeneration >= 0x7fff_ffff) {
    work.convergenceStamp.fill(0);
    work.convergenceGeneration = 1;
  }
  const generation = work.convergenceGeneration;
  const spacingKm = grid.meanSpacing * config.radiusKm;
  const arcReachKm =
    config.convergenceKernelMode === 0
      ? config.arcOuterKm
      : (config.arcInnerKm + config.arcOuterKm) / 2 +
        config.arcKernelHalfWidthKm +
        spacingKm;
  // Continental-continental thickening is transfer-based (no
  // collision-zone delta), so the BFS only needs arc/trench reach.
  const maxDistanceKm = Math.max(arcReachKm, config.trenchWidthKm);
  let head = 0;
  let tail = 0;
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    if (work.segmentKind[segment] === CONVERGENCE_NONE) {
      continue;
    }
    for (let side = 0; side < 2; side += 1) {
      const cell =
        side === 0 ? work.segmentCellI[segment]! : work.segmentCellJ[segment]!;
      if (work.convergenceStamp[cell] !== generation) {
        work.convergenceStamp[cell] = generation;
        work.boundaryDistanceKm[cell] = 0;
        work.convergenceParent[cell] = -1;
        work.nearestConvergentSegment[cell] = segment;
        work.bfsQueue[tail] = cell;
        tail += 1;
      } else if (
        work.boundaryDistanceKm[cell] === 0 &&
        segment < work.nearestConvergentSegment[cell]!
      ) {
        work.nearestConvergentSegment[cell] = segment;
      }
    }
  }
  while (head < tail) {
    const cell = work.bfsQueue[head]!;
    head += 1;
    const nextDistance = work.boundaryDistanceKm[cell]! + spacingKm;
    if (nextDistance > maxDistanceKm) {
      continue;
    }
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      const neighbor = grid.neighborIndices[edge]!;
      if (
        work.convergenceStamp[neighbor] !== generation ||
        nextDistance < work.boundaryDistanceKm[neighbor]!
      ) {
        work.convergenceStamp[neighbor] = generation;
        work.boundaryDistanceKm[neighbor] = nextDistance;
        work.convergenceParent[neighbor] = cell;
        work.nearestConvergentSegment[neighbor] =
          work.nearestConvergentSegment[cell]!;
        work.bfsQueue[tail] = neighbor;
        tail += 1;
      }
    }
  }

  // Per-cell arc delta. Unstamped cells keep stale values and are
  // never read (converge checks the stamp).
  if (config.convergenceKernelMode === 2) {
    buildMultiSegmentArcDelta(state, tail, spacingKm);
    return;
  }
  for (let index = 0; index < tail; index += 1) {
    const cell = work.bfsQueue[index]!;
    const segment = work.nearestConvergentSegment[cell]!;
    const kind = work.segmentKind[segment]!;
    work.convergenceDeltaKind[cell] = kind;
    work.convergenceDeltaUpperPlate[cell] =
      work.segmentUpperPlate[segment]!;
    if (config.convergenceKernelMode === 1) {
      work.boundaryDistanceKm[cell] = segmentChordDistanceKm(
        state,
        cell,
        segment,
      );
    }
    const distanceKm = work.boundaryDistanceKm[cell]!;
    let delta = 0;
    if (
      kind === CONVERGENCE_OCEANIC_CONTINENTAL ||
      kind === CONVERGENCE_OCEANIC_OCEANIC
    ) {
      const vn = work.segmentVnCmYr[segment]!;
      if (config.convergenceKernelMode === 0) {
        if (distanceKm >= config.arcInnerKm && distanceKm <= config.arcOuterKm) {
          delta =
            config.arcThickeningKmPerMyrPerCmYr * vn * config.dtMyr;
        }
      } else {
        delta =
          config.arcThickeningKmPerMyrPerCmYr *
          vn *
          config.dtMyr *
          arcKernel(config, distanceKm);
      }
    }
    work.convergenceDeltaKm[cell] = delta;
  }
}

function buildMultiSegmentArcDelta(
  state: SimState,
  stampedCount: number,
  spacingKm: number,
): void {
  const { grid, work, config } = state;
  const candidates = work.convergenceCandidates;
  const candidateDistSq = work.convergenceCandidateDistSq;
  candidates.fill(-1);
  const arcReachKm =
    (config.arcInnerKm + config.arcOuterKm) / 2 +
    config.arcKernelHalfWidthKm +
    spacingKm;
  const radiusSq = config.radiusKm * config.radiusKm;
  const positions = grid.positions;
  const midpoints = work.segmentMidpoint;
  // Candidate sets are inherited along the BFS parent chain and
  // topped up with segments incident to the cell, keeping the four
  // smallest chord distances. (Merging every neighbour's set cost
  // ~45 ms/step at n=7 in bench; the parent chain still carries
  // the nearest few segments along the shortest boundary path.)
  for (let index = 0; index < stampedCount; index += 1) {
    const cell = work.bfsQueue[index]!;
    if (work.boundaryDistanceKm[cell]! > arcReachKm) {
      continue;
    }
    const base = cell * 4;
    const cellOffset = cell * 3;
    const cx = positions[cellOffset]!;
    const cy = positions[cellOffset + 1]!;
    const cz = positions[cellOffset + 2]!;
    const parent = work.convergenceParent[cell]!;
    if (parent >= 0) {
      const parentBase = parent * 4;
      for (let slot = 0; slot < 4; slot += 1) {
        const segment = candidates[parentBase + slot]!;
        if (segment < 0) continue;
        const segmentOffset = segment * 3;
        const dx = cx - midpoints[segmentOffset]!;
        const dy = cy - midpoints[segmentOffset + 1]!;
        const dz = cz - midpoints[segmentOffset + 2]!;
        candidates[base + slot] = segment;
        candidateDistSq[base + slot] =
          (dx * dx + dy * dy + dz * dz) * radiusSq;
      }
    }
    const segStart = work.segmentBucketOffsets[cell]!;
    const segEnd = work.segmentBucketOffsets[cell + 1]!;
    for (let bucketSlot = segStart; bucketSlot < segEnd; bucketSlot += 1) {
      const segment = work.segmentBucketEntries[bucketSlot]!;
      if (work.segmentKind[segment] === CONVERGENCE_NONE) continue;
      let duplicate = false;
      let worstSlot = -1;
      let worstDistSq = -1;
      for (let slot = 0; slot < 4; slot += 1) {
        const existing = candidates[base + slot]!;
        if (existing === segment) {
          duplicate = true;
          break;
        }
        if (existing < 0) {
          worstSlot = slot;
          worstDistSq = Infinity;
          break;
        }
        if (candidateDistSq[base + slot]! > worstDistSq) {
          worstDistSq = candidateDistSq[base + slot]!;
          worstSlot = slot;
        }
      }
      if (duplicate || worstSlot < 0) continue;
      const segmentOffset = segment * 3;
      const dx = cx - midpoints[segmentOffset]!;
      const dy = cy - midpoints[segmentOffset + 1]!;
      const dz = cz - midpoints[segmentOffset + 2]!;
      const distSq = (dx * dx + dy * dy + dz * dz) * radiusSq;
      if (distSq < worstDistSq) {
        candidates[base + worstSlot] = segment;
        candidateDistSq[base + worstSlot] = distSq;
      }
    }
  }
  const softeningSq = spacingKm * spacingKm;
  const rate = config.arcThickeningKmPerMyrPerCmYr * config.dtMyr;
  for (let index = 0; index < stampedCount; index += 1) {
    const cell = work.bfsQueue[index]!;
    const base = cell * 4;
    // Weighted average over the candidate group of the nearest
    // arc segment (same kind and upper plate); candidates of other
    // groups are ignored, as with the old nearest-segment rule.
    let nearestDistSq = Infinity;
    let nearestSegment = -1;
    let groupKind = CONVERGENCE_NONE;
    let groupUpper = -1;
    for (let slot = 0; slot < 4; slot += 1) {
      const segment = candidates[base + slot]!;
      if (segment < 0) continue;
      const distSq = candidateDistSq[base + slot]!;
      if (distSq < nearestDistSq) {
        nearestDistSq = distSq;
        nearestSegment = segment;
      }
      const kind = work.segmentKind[segment]!;
      if (
        groupKind === CONVERGENCE_NONE &&
        (kind === CONVERGENCE_OCEANIC_CONTINENTAL ||
          kind === CONVERGENCE_OCEANIC_OCEANIC)
      ) {
        groupKind = kind;
        groupUpper = work.segmentUpperPlate[segment]!;
      }
    }
    if (nearestSegment >= 0) {
      work.nearestConvergentSegment[cell] = nearestSegment;
      work.boundaryDistanceKm[cell] = Math.sqrt(nearestDistSq);
    } else {
      work.boundaryDistanceKm[cell] = segmentChordDistanceKm(
        state,
        cell,
        work.nearestConvergentSegment[cell]!,
      );
    }
    let delta = 0;
    if (groupKind !== CONVERGENCE_NONE) {
      // Re-pick the group from the nearest arc candidate so a
      // closer segment of another group wins over a farther one.
      let nearestArcDistSq = Infinity;
      for (let slot = 0; slot < 4; slot += 1) {
        const segment = candidates[base + slot]!;
        if (segment < 0) continue;
        const kind = work.segmentKind[segment]!;
        if (
          kind !== CONVERGENCE_OCEANIC_CONTINENTAL &&
          kind !== CONVERGENCE_OCEANIC_OCEANIC
        ) {
          continue;
        }
        if (candidateDistSq[base + slot]! < nearestArcDistSq) {
          nearestArcDistSq = candidateDistSq[base + slot]!;
          groupKind = kind;
          groupUpper = work.segmentUpperPlate[segment]!;
        }
      }
      let weightSum = 0;
      let deltaSum = 0;
      for (let slot = 0; slot < 4; slot += 1) {
        const segment = candidates[base + slot]!;
        if (
          segment < 0 ||
          work.segmentKind[segment] !== groupKind ||
          work.segmentUpperPlate[segment] !== groupUpper
        ) {
          continue;
        }
        const distSq = candidateDistSq[base + slot]!;
        const weight = 1 / (distSq + softeningSq);
        const contribution =
          rate *
          work.segmentVnCmYr[segment]! *
          arcKernel(config, Math.sqrt(distSq));
        weightSum += weight;
        deltaSum += weight * contribution;
      }
      delta = weightSum > 0 ? deltaSum / weightSum : 0;
    }
    work.convergenceDeltaKm[cell] = delta;
    work.convergenceDeltaKind[cell] = groupKind;
    work.convergenceDeltaUpperPlate[cell] = groupUpper;
  }
}

// (g) Convergence thickening. Samples are authoritative; world fields
// are updated in parallel with the same rule so this step's elevation
// and display reflect the thickening (fields are re-derived from
// samples at the next assign phase, so nothing double-counts).
// Sediment accretion (30%) stays 0 until sediment arrives in M4.
// Oceanic samples only thicken in the island-arc case
// (oceanic-oceanic, upper plate); oceanic crust on the upper plate
// of an oceanic-continental boundary stays 7 km (M3 finishing).
function converge(state: SimState): void {
  const { grid, samples, fields, work, config } = state;
  buildConvergenceDistance(state);

  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    const cell = samples.cell[sample]!;
    if (work.convergenceStamp[cell] !== work.convergenceGeneration) {
      continue;
    }
    const delta = work.convergenceDeltaKm[cell]!;
    if (delta <= 0) {
      continue;
    }
    const kind = work.convergenceDeltaKind[cell]!;
    if (samples.plate[sample] !== work.convergenceDeltaUpperPlate[cell]!) {
      continue;
    }
    if (
      samples.crustType[sample] === CRUST_OCEANIC &&
      kind !== CONVERGENCE_OCEANIC_OCEANIC
    ) {
      continue;
    }
    const thicknessBefore = samples.thickness[sample]!;
    samples.thickness[sample] = Math.min(
      config.maxThicknessKm,
      thicknessBefore + delta,
    );
    if (samples.crustType[sample] === CRUST_CONTINENTAL) {
      const applied = samples.thickness[sample]! - thicknessBefore;
      state.diagnostics.arcThickeningContinentalKm += applied;
      state.diagnostics.continentalThicknessCapTruncationKm +=
        delta - applied;
    }
    if (
      kind === CONVERGENCE_OCEANIC_OCEANIC &&
      samples.crustType[sample] === CRUST_OCEANIC &&
      samples.thickness[sample]! > config.islandArcContinentalThresholdKm
    ) {
      samples.crustType[sample] = CRUST_CONTINENTAL;
      samples.age[sample] = 0;
      state.diagnostics.islandArcContinentalizedSamples += 1;
      state.diagnostics.islandArcContinentalizedThicknessKm +=
        samples.thickness[sample]!;
    }
  }

  if (!config.fieldConvergenceThickeningEnabled) {
    return;
  }
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (work.convergenceStamp[cell] !== work.convergenceGeneration) {
      continue;
    }
    const delta = work.convergenceDeltaKm[cell]!;
    if (delta <= 0) {
      continue;
    }
    const kind = work.convergenceDeltaKind[cell]!;
    if (fields.plateId[cell] !== work.convergenceDeltaUpperPlate[cell]!) {
      continue;
    }
    if (
      fields.crustType[cell] === CRUST_OCEANIC &&
      kind !== CONVERGENCE_OCEANIC_OCEANIC
    ) {
      continue;
    }
    fields.thickness[cell] = Math.min(
      config.maxThicknessKm,
      fields.thickness[cell]! + delta,
    );
    if (
      kind === CONVERGENCE_OCEANIC_OCEANIC &&
      fields.crustType[cell] === CRUST_OCEANIC &&
      fields.thickness[cell]! > config.islandArcContinentalThresholdKm
    ) {
      fields.crustType[cell] = CRUST_CONTINENTAL;
      fields.age[cell] = 0;
    }
  }
}

// (h) Oceanic ageing, samples and fields in parallel.
function ageCrust(state: SimState): void {
  const { grid, samples, fields, config } = state;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    if (samples.crustType[sample] === CRUST_OCEANIC) {
      samples.age[sample] = samples.age[sample]! + config.dtMyr;
    }
  }
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.crustType[cell] === CRUST_OCEANIC) {
      fields.age[cell] = fields.age[cell]! + config.dtMyr;
    }
  }
}

// Accumulates same-plate samples from one bucket into the resample
// scratch sums (weight, thickness, age, volcanic, sediment).
function considerResampleBucket(
  state: SimState,
  bucketCell: number,
  owner: number,
  cx: number,
  cy: number,
  cz: number,
  deduplicate: boolean,
): void {
  const { samples, work, grid, config } = state;
  const searchRadius = config.searchRadiusFactor * grid.meanSpacing;
  const searchRadiusSq = searchRadius * searchRadius;
  const idwEpsilon =
    config.idwEpsilonSpacingSquaredFactor * grid.meanSpacing * grid.meanSpacing;
  const start = work.bucketOffsets[bucketCell]!;
  const end = work.bucketOffsets[bucketCell + 1]!;
  for (let slot = start; slot < end; slot += 1) {
    const sample = work.bucketEntries[slot]!;
    if (samples.alive[sample] === 0 || samples.plate[sample] !== owner) {
      continue;
    }
    if (deduplicate) {
      let seen = false;
      for (let f = 0; f < work.resampleFoundCount; f += 1) {
        if (work.candidateIndices[f] === sample) {
          seen = true;
          break;
        }
      }
      if (seen) {
        continue;
      }
    }
    const offset = sample * 3;
    const dx = samples.world[offset]! - cx;
    const dy = samples.world[offset + 1]! - cy;
    const dz = samples.world[offset + 2]! - cz;
    const distSq = dx * dx + dy * dy + dz * dz;
    if (!deduplicate && distSq > searchRadiusSq) {
      continue;
    }
    work.candidateIndices[work.resampleFoundCount] = sample;
    work.resampleFoundCount += 1;
    const weight = 1 / (distSq + idwEpsilon);
    work.resampleSums[0] = work.resampleSums[0]! + weight;
    work.resampleSums[1] =
      work.resampleSums[1]! + weight * samples.thickness[sample]!;
    work.resampleSums[2] =
      work.resampleSums[2]! + weight * samples.age[sample]!;
    work.resampleSums[3] =
      work.resampleSums[3]! + weight * samples.volcanic[sample]!;
    work.resampleSums[4] =
      work.resampleSums[4]! + weight * samples.sediment[sample]!;
    if (samples.crustType[sample] === CRUST_OCEANIC) {
      work.resampleSums[5] = work.resampleSums[5]! + weight;
      work.resampleSums[6] =
        work.resampleSums[6]! + weight * samples.age[sample]!;
      work.resampleSums[7] =
        work.resampleSums[7]! + weight * samples.thickness[sample]!;
    } else {
      work.resampleSums[8] =
        work.resampleSums[8]! + weight * samples.thickness[sample]!;
    }
    if (
      distSq < work.resampleNearestDistSq ||
      (distSq === work.resampleNearestDistSq &&
        sample < work.resampleNearestSample)
    ) {
      work.resampleNearestDistSq = distSq;
      work.resampleNearestSample = sample;
    }
    if (
      samples.crustType[sample] === CRUST_CONTINENTAL &&
      (distSq < work.resampleNearestContinentalDistSq ||
        (distSq === work.resampleNearestContinentalDistSq &&
          sample < work.resampleNearestContinentalSample))
    ) {
      work.resampleNearestContinentalDistSq = distSq;
      work.resampleNearestContinentalSample = sample;
    }
  }
}

// (i) Sample redistribution: thin crowded cells, then add an
// interpolated sample to cells holding no sample of the owning plate.
function resample(state: SimState): void {
  const { grid, samples, fields, work, diagnostics, config } = state;
  buildBuckets(state);
  // Density control (M3 final repair): thin crowded cells down to
  // the density target first (threshold from config, then the
  // forced-thin threshold if still above), so interpolated
  // additions below distribute into interior holes instead of
  // pushing density to ~1.40 as before.
  const densityCeiling = densityTargetAliveCount(state);
  if (!forceThinIfCapacityHigh(state)) {
    thinCrowdedCells(state);
  }
  if (samples.aliveCount > densityCeiling) {
    thinCrowdedCells(state, config.capacityForcedThinThreshold, densityCeiling);
  }

  const startCell =
    grid.cellCount === 0
      ? 0
      : (state.step * 2246822519) % grid.cellCount;
  for (let scan = 0; scan < grid.cellCount; scan += 1) {
    const cell = (startCell + scan) % grid.cellCount;
    const owner = fields.plateId[cell]!;
    let hasOwnerSample = false;
    const ownStart = work.bucketOffsets[cell]!;
    const ownEnd = work.bucketOffsets[cell + 1]!;
    for (let slot = ownStart; slot < ownEnd; slot += 1) {
      const sample = work.bucketEntries[slot]!;
      if (samples.alive[sample] === 1 && samples.plate[sample] === owner) {
        hasOwnerSample = true;
        break;
      }
    }
    if (hasOwnerSample) {
      continue;
    }
    // Interpolated additions are only for interior holes. At boundary
    // cells (a neighbour belongs to another plate) an interpolated
    // sample resurrects crust that subduction just removed, steals
    // divergent area from young gap crust, and perpetuates detached
    // islands; long-run diagnosis showed resample additions roughly
    // matching subduction deletions. Boundary density is left to gap
    // filling and subduction deletion.
    let boundaryCell = false;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      if (fields.plateId[grid.neighborIndices[edge]!] !== owner) {
        boundaryCell = true;
        break;
      }
    }
    if (boundaryCell) {
      continue;
    }
    if (
      samples.freeCount === 0 ||
      samples.aliveCount >= densityCeiling
    ) {
      diagnostics.resampleSkippedCells += 1;
      continue;
    }
    const cellOffset = cell * 3;
    const cx = grid.positions[cellOffset]!;
    const cy = grid.positions[cellOffset + 1]!;
    const cz = grid.positions[cellOffset + 2]!;

    work.resampleSums.fill(0);
    work.resampleNearestSample = -1;
    work.resampleNearestDistSq = Infinity;
    work.resampleNearestContinentalSample = -1;
    work.resampleNearestContinentalDistSq = Infinity;
    work.resampleFoundCount = 0;
    considerResampleBucket(state, cell, owner, cx, cy, cz, false);
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      considerResampleBucket(
        state,
        grid.neighborIndices[edge]!,
        owner,
        cx,
        cy,
        cz,
        false,
      );
    }
    if (work.resampleFoundCount === 0) {
      // Widen to two rings without the radius limit.
      for (let edge = start; edge < end; edge += 1) {
        const neighbor = grid.neighborIndices[edge]!;
        const innerStart = grid.neighborOffsets[neighbor]!;
        const innerEnd = grid.neighborOffsets[neighbor + 1]!;
        for (let inner = innerStart; inner < innerEnd; inner += 1) {
          considerResampleBucket(
            state,
            grid.neighborIndices[inner]!,
            owner,
            cx,
            cy,
            cz,
            true,
          );
        }
      }
    }

    const weightSum = work.resampleSums[0]!;
    const nearestSample = work.resampleNearestSample;
    let crustType =
      nearestSample >= 0
        ? samples.crustType[nearestSample]!
        : fields.crustType[cell]!;
    // Crust-specific IDW thickness: interpolation must not mix
    // continental thickness into oceanic additions (or vice versa).
    // Oceanic additions therefore stay at 7 km unless nearby
    // island-arc oceanic samples are genuinely thicker.
    const continentalWeightSum = weightSum - work.resampleSums[5]!;
    // Oceanic additions are exactly oceanicThicknessKm: inheriting
    // island-arc thickness by interpolation would spread >7 km
    // oceanic crust far outside the arc band.
    let thickness =
      crustType === CRUST_OCEANIC
        ? config.oceanicThicknessKm
        : continentalWeightSum > 0
          ? work.resampleSums[8]! / continentalWeightSum
          : weightSum > 0
            ? work.resampleSums[1]! / weightSum
            : fields.thickness[cell]!;
    // Interpolation never turns continental crust oceanic (M3
    // repair 2): a continental field cell keeps continental crust
    // when the owner plate has a continental sample in the search
    // neighbourhood, even if its nearest sample is oceanic.
    if (
      fields.crustType[cell] === CRUST_CONTINENTAL &&
      crustType === CRUST_OCEANIC &&
      work.resampleNearestContinentalSample >= 0
    ) {
      crustType = CRUST_CONTINENTAL;
      thickness = Math.max(thickness, fields.thickness[cell]!);
    }
    // Continental additions get age 0; oceanic additions take the
    // IDW age of oceanic samples only, so continental age (0) does
    // not dilute oceanic age and oceanic age never mixes into
    // continental crust.
    if (
      fields.crustType[cell] === CRUST_CONTINENTAL &&
      crustType === CRUST_OCEANIC
    ) {
      // No continental sample of the owner plate nearby: adding an
      // oceanic sample here would rewrite continental field crust
      // to oceanic in later assigns. Skip instead (counted).
      diagnostics.resampleAddedOceanicOnContinentalFieldSamples += 1;
      diagnostics.resampleSkippedCells += 1;
      continue;
    }
    const age =
      crustType === CRUST_CONTINENTAL
        ? 0
        : work.resampleSums[5]! > 0
          ? work.resampleSums[6]! / work.resampleSums[5]!
          : weightSum > 0
            ? work.resampleSums[2]! / weightSum
            : fields.age[cell]!;
    const volcanic =
      weightSum > 0
        ? work.resampleSums[3]! / weightSum
        : fields.volcanic[cell]!;
    const sediment =
      weightSum > 0
        ? work.resampleSums[4]! / weightSum
        : fields.sediment[cell]!;
    const added = addSample(
      state,
      owner,
      cx,
      cy,
      cz,
      crustType,
      thickness,
      age,
      volcanic,
      sediment,
      cell,
    );
    if (added < 0) {
      diagnostics.resampleSkippedCells += 1;
    } else {
      diagnostics.resampleAddedSamples += 1;
      if (crustType === CRUST_CONTINENTAL) {
        diagnostics.resampleAddedContinentalSamples += 1;
        diagnostics.resampleAddedContinentalThicknessKm += thickness;
      } else {
        diagnostics.resampleAddedOceanicSamples += 1;
        if (fields.crustType[cell] === CRUST_CONTINENTAL) {
          diagnostics.resampleAddedOceanicOnContinentalFieldSamples += 1;
        }
      }
      if (crustType !== fields.crustType[cell]) {
        diagnostics.resampleAddedCrustMismatchSamples += 1;
      }
    }
  }
}

// Effective explicit-diffusion coefficient alpha = D_eff * dt / h^2
// with D_eff capped so alpha <= crustDiffusionStabilityLimit
// (h = mean cell spacing in km). Exported for tests/diagnosis.
export function crustDiffusionAlpha(state: SimState): number {
  const { grid, config } = state;
  const spacingKm = grid.meanSpacing * config.radiusKm;
  const alpha =
    (config.crustDiffusionKm2PerMyr * config.dtMyr) /
    (spacingKm * spacingKm);
  return Math.min(alpha, config.crustDiffusionStabilityLimit);
}

// Gravity-driven lateral diffusion of continental thickness within
// a plate (M3 finishing). Pairwise exchange over each undirected
// edge between continental cells of the same plate: the volume
// transferred is alpha * sqrt(Ai * Aj) * (Tj - Ti) (A in sr), so
// sum(thickness * area) over continental field cells is conserved
// exactly (up to float rounding), whatever the cell areas. With
// equal areas this is Ti += alpha * (Tj - Ti) per neighbour; alpha
// <= 0.15 and degree <= 6 keeps the update a convex combination,
// so thickness stays inside the neighbours' range and the 70 km
// cap is never crossed by diffusion. The diffusion delta is added
// to same-plate continental samples in the cell (adding, not
// setting to the field value, so this step's transfer thickening
// survives); protected continental samples of other plates in the
// cell are untouched. Exported for tests.
export function diffuseContinentalCrust(state: SimState): void {
  const { grid, fields, samples, work, config, diagnostics } = state;
  const alpha = crustDiffusionAlpha(state);
  if (alpha <= 0) {
    return;
  }
  const delta = work.diffusionDeltaKm;
  delta.fill(0);
  const radiusSq = config.radiusKm * config.radiusKm;
  let volumeBeforeKm3 = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.crustType[cell] !== CRUST_CONTINENTAL) continue;
    volumeBeforeKm3 += fields.thickness[cell]! * grid.areas[cell]! * radiusSq;
    const plate = fields.plateId[cell]!;
    const thickness = fields.thickness[cell]!;
    const area = grid.areas[cell]!;
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      const neighbor = grid.neighborIndices[edge]!;
      if (neighbor <= cell) continue;
      if (
        fields.crustType[neighbor] !== CRUST_CONTINENTAL ||
        fields.plateId[neighbor] !== plate
      ) {
        continue;
      }
      const neighborArea = grid.areas[neighbor]!;
      const transfer =
        alpha *
        Math.sqrt(area * neighborArea) *
        (fields.thickness[neighbor]! - thickness);
      delta[cell] = delta[cell]! + transfer / area;
      delta[neighbor] = delta[neighbor]! - transfer / neighborArea;
    }
  }
  let volumeAfterKm3 = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.crustType[cell] !== CRUST_CONTINENTAL) continue;
    fields.thickness[cell] = fields.thickness[cell]! + delta[cell]!;
    volumeAfterKm3 += fields.thickness[cell]! * grid.areas[cell]! * radiusSq;
  }
  diagnostics.diffusionVolumeDeltaKm3 += volumeAfterKm3 - volumeBeforeKm3;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    if (samples.crustType[sample] !== CRUST_CONTINENTAL) continue;
    const cell = samples.cell[sample]!;
    if (
      fields.crustType[cell] === CRUST_CONTINENTAL &&
      fields.plateId[cell] === samples.plate[sample]
    ) {
      // Add the diffusion delta and relax toward the diffused
      // field value. Pure setting would erase this step's
      // overlap-transfer thickening (the field was derived at
      // assign time, before the transfer); delta-only write-back
      // lets sample outliers persist. See defaults for the
      // calibrated relaxation fraction.
      const relaxed =
        samples.thickness[sample]! +
        delta[cell]! +
        config.crustDiffusionWritebackRelaxation *
          (fields.thickness[cell]! -
            (samples.thickness[sample]! + delta[cell]!));
      samples.thickness[sample] = relaxed;
    }
  }
}

// (j) Elevation from e_base (6.5) with trench deepening and one
// smoothing pass over crust-transition cells. Volcanic/sediment are 0
// until M4 but the 6.8 composition is already applied.
function computeElevation(state: SimState): void {
  const { grid, fields, work, config } = state;
  computeBaseElevation(
    fields.crustType,
    fields.thickness,
    fields.age,
    work.elevationBase,
  );
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    let elevation =
      work.elevationBase[cell]! +
      config.metersPerKilometer * fields.volcanic[cell]! +
      (config.metersPerKilometer / 2) * fields.sediment[cell]!;
    const segment =
      work.convergenceStamp[cell] === work.convergenceGeneration
        ? work.nearestConvergentSegment[cell]!
        : -1;
    if (
      segment >= 0 &&
      (work.segmentKind[segment] === CONVERGENCE_OCEANIC_CONTINENTAL ||
        work.segmentKind[segment] === CONVERGENCE_OCEANIC_OCEANIC) &&
      fields.plateId[cell] === work.segmentSubductingPlate[segment]! &&
      fields.crustType[cell] === CRUST_OCEANIC &&
      work.boundaryDistanceKm[cell]! < config.trenchWidthKm
    ) {
      elevation -=
        config.trenchDepthKm *
        config.metersPerKilometer *
        (1 - work.boundaryDistanceKm[cell]! / config.trenchWidthKm);
    }
    fields.elevation[cell] = elevation;
  }
  work.elevationSmooth.set(fields.elevation);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    let transition = false;
    for (let edge = start; edge < end; edge += 1) {
      if (
        fields.crustType[grid.neighborIndices[edge]!] !== fields.crustType[cell]
      ) {
        transition = true;
        break;
      }
    }
    if (!transition) {
      continue;
    }
    let sum = work.elevationSmooth[cell]!;
    for (let edge = start; edge < end; edge += 1) {
      sum += work.elevationSmooth[grid.neighborIndices[edge]!]!;
    }
    fields.elevation[cell] = sum / (1 + (end - start));
  }
}

/**
 * Advances the simulation by one step (config.dtMyr), mutating state
 * in place. Omega is fixed (no automatic change in M3). Sections are
 * profiled as rotate / assign / filter / boundary / diverge /
 * converge / age / resample / diffuse / isostasy.
 */
export function stepSimulation(state: SimState): void {
  const { profiler, config, diagnostics } = state;
  diagnostics.gapCells = 0;
  diagnostics.overlapCells = 0;
  diagnostics.deletedOverlapSamples = 0;
  diagnostics.addedGapSamples = 0;
  diagnostics.addedYoungGapSamples = 0;
  diagnostics.addedDivergentBandSamples = 0;
  diagnostics.skippedCapacitySamples = 0;
  diagnostics.thinnedSamples = 0;
  diagnostics.resampleAddedSamples = 0;
  diagnostics.resampleSkippedCells = 0;
  diagnostics.deletedContinentalContContSamples = 0;
  diagnostics.deletedContinentalContOceanSamples = 0;
  diagnostics.deletedContinentalOtherSamples = 0;
  diagnostics.deletedOceanicOverlapSamples = 0;
  diagnostics.riftOceanizedGapSamples = 0;
  diagnostics.riftMarginOceanizedSamples = 0;
  diagnostics.riftOceanizedDivergentSamples = 0;
  diagnostics.riftOceanizedFallbackSamples = 0;
  diagnostics.addedContinentalGapSamples = 0;
  diagnostics.thinnedContinentalSamples = 0;
  diagnostics.thinnedOceanicSamples = 0;
  diagnostics.resampleAddedContinentalSamples = 0;
  diagnostics.resampleAddedOceanicSamples = 0;
  diagnostics.resampleAddedCrustMismatchSamples = 0;
  diagnostics.islandArcContinentalizedSamples = 0;
  diagnostics.protectedContinentalSamples = 0;
  diagnostics.majorityFilteredCells = 0;
  diagnostics.continentalThicknessTransferredKm = 0;
  diagnostics.continentalThicknessCapLostKm = 0;
  diagnostics.deletedContinentalContContThicknessKm = 0;
  diagnostics.thinnedContinentalThicknessKm = 0;
  diagnostics.addedContinentalGapThicknessKm = 0;
  diagnostics.resampleAddedContinentalThicknessKm = 0;
  diagnostics.islandArcContinentalizedThicknessKm = 0;
  diagnostics.arcThickeningContinentalKm = 0;
  diagnostics.continentalThicknessTransferredMergeKm = 0;
  diagnostics.continentalThicknessTransferredThinningKm = 0;
  diagnostics.continentalThicknessCapTruncationKm = 0;
  diagnostics.continentalThicknessTransferLossKm = 0;
  diagnostics.riftOceanizedThicknessKm = 0;
  diagnostics.resampleAddedOceanicOnContinentalFieldSamples = 0;
  diagnostics.continentalGapByBoundaryType.fill(0);
  diagnostics.continentalGapCategoryDetail.fill(0);
  diagnostics.continentalGapThicknessHistogram.fill(0);
  diagnostics.continentalGapPlatePairs.fill(0);
  diagnostics.gapClassCells.fill(0);
  diagnostics.gapClassSamples.fill(0);
  diagnostics.gapClassContinentalSamples.fill(0);
  diagnostics.gapClassContinentalThicknessKm.fill(0);
  diagnostics.diffusionVolumeDeltaKm3 = 0;
  state.step += 1;
  state.timeMyr += config.dtMyr;

  profiler.begin('rotate');
  rotatePlates(state);
  profiler.end('rotate');

  profiler.begin('assign');
  updateSampleCells(state);
  buildBuckets(state);
  assignCells(state);
  profiler.end('assign');

  profiler.begin('filter');
  if (config.majorityFilterEnabled) {
    majorityFilter(state);
  }
  profiler.end('filter');

  profiler.begin('boundary');
  classifyBoundary(state);
  deleteOverlapLosers(state);
  profiler.end('boundary');

  profiler.begin('diverge');
  thinRiftMargins(state);
  fillGaps(state);
  profiler.end('diverge');

  profiler.begin('converge');
  converge(state);
  profiler.end('converge');

  profiler.begin('age');
  ageCrust(state);
  profiler.end('age');

  profiler.begin('resample');
  if (
    config.resampleIntervalSteps > 0 &&
    state.step % config.resampleIntervalSteps === 0
  ) {
    resample(state);
  }
  profiler.end('resample');

  profiler.begin('diffuse');
  diffuseContinentalCrust(state);
  profiler.end('diffuse');

  profiler.begin('isostasy');
  computeElevation(state);
  profiler.end('isostasy');
}
