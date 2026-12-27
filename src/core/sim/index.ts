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
//
// M4: climate provider (src/core/climate.ts, uniform only),
// volcanoes/hotspots (volcano.ts, spec 6.7) wired after
// converge, and erosion/deposition (erosion.ts, spec 6.6
// Priority-Flood routing + implicit stream-power solver +
// river-mouth deposition) wired after isostasy, followed by a
// second elevation computation. Sediment accretion on
// subduction (spec 6.4) lives in converge.ts. With volcano and
// erosion off the M3 golden hashes are reproduced exactly; the
// M4-on behaviour is pinned by its own golden test.
//
// Split into src/core/sim/ modules (see docs/ARCHITECTURE.md):
// state/diagnostics are the lowest layer, the process modules
// (rotate, assign, boundary, gaps, converge, resample, fields)
// sit above them, and this index orchestrates one step and
// re-exports the public API. src/core/sim.ts forwards here.

import { type SphereGrid } from '../grid.ts';
import { assignCells, buildBuckets, updateSampleCells } from './assign.ts';
import { classifyBoundary, majorityFilter } from './boundary.ts';
import {
  buildConvergenceDistance,
  converge,
  deleteOverlapLosers,
} from './converge.ts';
import { resetDiagnostics } from './diagnostics.ts';
import {
  ageCrust,
  computeElevation,
  diffuseContinentalCrust,
} from './fields.ts';
import { fillGaps, thinRiftMargins } from './gaps.ts';
import { resample } from './resample.ts';
import { rotatePlates, updateRotationMatrices } from './rotate.ts';
import { applyErosion } from './erosion.ts';
import { updateSeaLevel } from './sea.ts';
import { initializeSubductionFlags } from './forces.ts';
import { updatePlateMotion } from './motion.ts';
import { anyEventEnabled, applyDiscreteEvents } from './events.ts';
import { applyVolcano, initializeHotspots } from './volcano.ts';
import {
  type SimInitInput,
  type SimState,
  type SimulationProcessConfig,
} from './state.ts';
import { createSimState as createSimStateBase } from './state.ts';

export {
  CRUST_OCEANIC,
  CRUST_CONTINENTAL,
  BOUNDARY_INTERIOR,
  BOUNDARY_CONVERGENT,
  BOUNDARY_DIVERGENT,
  BOUNDARY_TRANSFORM,
  CONVERGENCE_NONE,
  CONVERGENCE_OCEANIC_CONTINENTAL,
  CONVERGENCE_OCEANIC_OCEANIC,
  CONVERGENCE_CONTINENTAL_CONTINENTAL,
  CELL_ASSIGNED,
  CELL_GAP,
  CELL_OVERLAP,
  GAP_CLASS_HOLE,
  GAP_CLASS_TRUE_DIVERGENCE_OCEANIC,
  GAP_CLASS_TRUE_DIVERGENCE_RIFT,
  GAP_CLASS_BOUNDARY_INTERPOLATION,
  DEFAULT_SIMULATION_CONFIG,
} from './state.ts';
export type {
  EventLog,
  SimulationProcessConfig,
  SimInitInput,
  PlateTable,
  CrustSamples,
  WorldFields,
  SimWorkBuffers,
  SimState,
  HotspotInput,
  HotspotTable,
} from './state.ts';
export type { SimDiagnostics } from './diagnostics.ts';
export { crustDiffusionAlpha, diffuseContinentalCrust } from './fields.ts';
export { applyVolcano, initializeHotspots } from './volcano.ts';
export {
  FORCE_COLLISION_RESISTANCE,
  FORCE_RIDGE_PUSH,
  FORCE_SLAB_PULL,
  computeForces,
  initializeSubductionFlags,
  solveSymmetric3x3,
} from './forces.ts';
export { updatePlateMotion } from './motion.ts';
export {
  EVENT_COLLISION_LOCK,
  EVENT_CONTINENTAL_RIFT,
  EVENT_SLAB_BREAKOFF,
  EVENT_SMALL_PLATE_MERGE,
  EVENT_SUBDUCTION_INITIATION,
  anyEventEnabled,
  applyDiscreteEvents,
  effectivePlateCount,
  mergePlatesCollision,
  mergeSmallPlate,
  splitPlateContinentalRift,
  type RiftSplitResult,
} from './events.ts';
export { smoothedSegmentNormal } from './boundary.ts';
export { applyErosion, buildErosionFlowTree } from './erosion.ts';
export {
  CHECKPOINT_FORMAT_VERSION,
  captureCheckpoint,
  checkpointSerializedByteLength,
  deserializeCheckpoint,
  hashCheckpoint,
  hashSimState,
  restoreCheckpoint,
  serializeCheckpoint,
  type CheckpointData,
} from './checkpoint.ts';
export {
  applyBrushCrustEdit,
  applyEraserCrustEdit,
  applyFillCrustEdit,
  applyImageCrustEdit,
  applySmoothCrustEdit,
  deriveCrustFromElevation,
  refreshFieldsAfterCrustEdit,
  sampleBaseElevationM,
  type BrushCrustEdit,
  type CrustEditPayload,
  type DerivedCrust,
  type EraserCrustEdit,
  type FillCrustEdit,
  type ImageCrustEdit,
  type SmoothCrustEdit,
} from './edit.ts';
export {
  heightAboveSeaLevel,
  isLand,
  landAreaFraction,
  updateSeaLevel,
  type SeaLevelMode,
} from './sea.ts';
export {
  UniformClimate,
  createClimateProvider,
  type ClimateProvider,
  type ClimateType,
} from '../climate.ts';

export function createSimState(
  init: SimInitInput,
  grid: SphereGrid,
  config: Partial<SimulationProcessConfig>,
  seed: number,
): SimState {
  const state = createSimStateBase(init, grid, config, seed);
  initializeHotspots(state, seed);
  updateRotationMatrices(state);
  classifyBoundary(state);
  initializeSubductionFlags(state);
  // The initial classification is display state, not a simulated
  // step, so it must not count toward cumulative opening.
  buildConvergenceDistance(state);
  computeElevation(state);
  return state;
}

/**
 * Advances the simulation by one step (config.dtMyr), mutating state
 * in place. The force balance updates omega first (M5 stage (1),
 * spec 5.2-5.3; alpha = 0 freezes omega). Sections are
 * profiled as forces / rotate / assign / filter / boundary / diverge /
 * converge / volcano / age / resample / diffuse / isostasy /
 * erosion / elevationAfterErosion (the last two only when
 * erosion is enabled).
 */
export function stepSimulation(state: SimState): void {
  const { profiler, config, diagnostics } = state;
  const endSection = (section: string): void => {
    profiler.end(section);
    state.sectionObserver?.(state, section);
  };
  resetDiagnostics(diagnostics);
  state.step += 1;
  state.timeMyr += config.dtMyr;

  profiler.begin('forces');
  updatePlateMotion(state);
  endSection('forces');

  profiler.begin('rotate');
  rotatePlates(state);
  endSection('rotate');

  profiler.begin('assign');
  updateSampleCells(state);
  buildBuckets(state);
  assignCells(state);
  endSection('assign');

  profiler.begin('filter');
  if (config.majorityFilterEnabled) {
    majorityFilter(state);
  }
  endSection('filter');

  profiler.begin('boundary');
  classifyBoundary(state);
  deleteOverlapLosers(state);
  endSection('boundary');

  profiler.begin('diverge');
  thinRiftMargins(state);
  fillGaps(state);
  endSection('diverge');

  profiler.begin('converge');
  converge(state);
  endSection('converge');

  profiler.begin('volcano');
  applyVolcano(state);
  endSection('volcano');

  profiler.begin('age');
  ageCrust(state);
  endSection('age');

  profiler.begin('resample');
  if (
    config.resampleIntervalSteps > 0 &&
    state.step % config.resampleIntervalSteps === 0
  ) {
    resample(state);
  }
  endSection('resample');

  profiler.begin('diffuse');
  diffuseContinentalCrust(state);
  endSection('diffuse');

  profiler.begin('isostasy');
  computeElevation(state);
  endSection('isostasy');

  // Sea level (stage (7)): adjusted before erosion so erosion,
  // deposition and lithification use this step's sea level.
  updateSeaLevel(state);

  if (config.erosionEnabled) {
    profiler.begin('erosion');
    applyErosion(state);
    endSection('erosion');

    // Erosion changed thickness/volcanic/sediment fields, so
    // elevation is recomputed in full. The cost is profiled
    // separately (elevationAfterErosion) so bench can judge
    // whether a changed-cells-only recomputation is needed.
    profiler.begin('elevationAfterErosion');
    computeElevation(state);
    endSection('elevationAfterErosion');
  }

  // Discrete events (M5 stage (3), spec 5.4): judged at the
  // end of the step, after boundary reclassification. When
  // every event is off this section is skipped entirely, so
  // alpha = 0 + events off reproduces the M4 golden hashes.
  if (anyEventEnabled(state)) {
    profiler.begin('events');
    classifyBoundary(state);
    const slotsBefore = state.plates.count;
    const activeBefore = state.plates.activeCount;
    applyDiscreteEvents(state);
    if (
      state.plates.count !== slotsBefore ||
      state.plates.activeCount !== activeBefore
    ) {
      // Plate ids changed: refresh segments so the next
      // step's force balance sees the merged plates.
      classifyBoundary(state);
    }
    endSection('events');
  }
}
