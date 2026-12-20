// Long-run crust-balance diagnostics (M3 repairs 1, 2 and final).
// Usage:
//   npx tsx bench/diagnose.ts --n 6 --steps 300 --seed 1
//   npm run diagnose -- --n 7 --steps 300 --seed 1814398037 \
//     --interval 50 --track-fragments
//   npm run diagnose -- --n 6 --steps 300 --seed 1 --filter off
// Defaults: --n 6 --steps 300 --seed 1 --interval 10 --filter on.
// Records every step; prints a step-0 row, then one CSV row every
// --interval steps (and a final row if steps is not a multiple).
// --filter off disables the majority filter for that run only, to
// measure its contribution to <10-cell fragment counts.
// --track-fragments records plateId + main-component snapshots every
// step and fills the frag1..5_* columns on the final row (largest
// isolated fragments of >= 10 cells at the final step; see below).
// Columns:
//   *_interval<N>  sum over the last N steps (the reported interval)
//   *_cumulative   sum since step 1
//   alive_samples / capacity_usage_ratio / oceanic_age_frac_* /
//   fragmented_fraction / young_oceanic_cells_lt10myr and the repair-2
//   columns below: instantaneous values at the reported step
//   ratio_*_50step 50-step moving-average ratio (sums over the last
//                  min(50, step) steps): gap additions (and gap +
//                  divergent-band additions) over subduction deletions
// Oceanic age fractions are over oceanic world-grid cells.
// fragmented_fraction = cells outside the largest connected component
// of their plateId, over all cells (same definition as the tests).
//
// Repair-2 columns (appended after the repair-1 columns):
//   continental_cells / continental_area_fraction /
//   continental_volume_km3: world-grid continental cells; area
//   fraction is solid-angle weighted (grid.areas, steradians, over
//   4*pi); volume = sum over continental cells of thickness[km] *
//   areas[sr] * radiusKm^2, i.e. km^3. *_initial repeats the step-0
//   value on every row so relative change can be read directly.
//   continental_samples / continental_sample_thickness_sum_km:
//   alive continental crust samples and their thickness sum.
//   cont_loss_a_contcont_*: continental samples deleted in
//   continental-continental overlap (owner cell holds a continental
//   sample of the owning plate).
//   cont_loss_b_contocean_*: continental samples deleted at a
//   continental-oceanic convergence (owner cell oceanic).
//   cont_loss_c_rift_oceanized_*: gap cells facing continental crust
//   whose stretched crust fell below the rift threshold and was
//   created oceanic instead of continental.
//   cont_loss_d_thinned_*: continental samples removed by thinning
//   (resample crowding / capacity force-thin).
//   cont_loss_e_other_*: other overlap deletions of continental
//   samples. cont_gain_* are the matching gains (continental gap
//   additions, continental resample additions, island-arc
//   continentalization). deleted_oceanic_overlap_*,
//   thinned_oceanic_*, resample_added_oceanic_* and
//   resample_crust_mismatch_* (added sample crustType differs from
//   the cell field) complete the sample balance.
//   field_cont_to_ocean_* / field_ocean_to_cont_*: world-grid cells
//   whose field crustType flipped since the previous step.
//   isolated_components / isolated_cells / isolated_fraction /
//   isolated_lt10_components / isolated_lt10_cells: plateId connected
//   components other than each plate's largest component (count,
//   total cells, fraction of all cells, and the subset smaller than
//   10 cells).
//   boundary_cells / boundary_cell_fraction / boundary_segments and
//   boundary_segments_{convergent,divergent,transform}: cells with a
//   non-interior boundaryType, and the segment list of the last
//   classification (including gap-edge segments).
//   sample_density_mean/min/max: alive samples per owning cell
//   (distribution over cells; mean = alive_samples / cellCount).
//   protected_continental_*: continental samples protected from
//   overlap deletion against an oceanic owner (repair 2).
//   majority_filtered_cells_*: cells reassigned by the majority
//   filter. cont_thickness_transferred_km_* /
//   cont_thickness_cap_lost_km_*: continental thickness handed to
//   surviving continental samples on merge/thinning, and the part
//   lost to the 70 km cap (km summed over samples).
//
// Final-repair columns (appended):
//   land_area_fraction_elevation_positive: solid-angle fraction of
//   cells with elevation > 0 (step 0: land above sea level versus
//   the specified land fraction).
//   continental_mean_thickness_km: area-weighted mean thickness
//   V / A over continental cells (V = A * Tbar check).
//   continental_volume_change_fraction and
//   continental_volume_plus_cap_change_fraction: (V - V0) / V0 and
//   (V + capTruncationCumulativeKm3 - V0) / V0, where the cap
//   truncation is the true 70 km cap excess only (transfer + arc),
//   converted from km-over-samples with the mean cell area
//   4*pi*radiusKm^2/cellCount (one sample ~ one cell).
//   vol_*_km3_cumulative: signed continental-volume flow breakdown
//   (same conversion): gap continental gain, island-arc gain, arc
//   thickening gain, merge net (-deleted + transferred back),
//   resample net (+added - thinned + transferred back), cap
//   truncation (memo: already inside merge/resample net), transfer
//   fraction loss (memo, likewise), rift oceanization (memo:
//   stretched thickness not created, not a loss of existing
//   volume), and vol_other_residual_km3_cumulative =
//   (V - V0) - (gap + island-arc + arc + merge net + resample net),
//   which absorbs field re-derivation (assign IDW, crust winner
//   rule, majority filter field copies) and the mean-cell-area
//   approximation.
//   continental_sample_age_positive_fraction /
//   continental_field_age_positive_fraction: share of continental
//   samples / field cells with age > 0 (oceanic age contamination;
//   continental age is unused in spec 3.2 and should stay 0).
//   resample_rewrite_cont_to_ocean_*: before the final repair,
//   resample additions created oceanic on a continental field
//   cell; after it, the would-be rewrites that were skipped
//   instead (existing samples are never rewritten continental ->
//   oceanic; thinned continental samples are
//   cont_loss_d_thinned_*).
//   isolated_lt10_fraction: <10-cell isolated fragment cells / all.
//   frag{1..5}_*: largest isolated fragments (>= 10 cells) at the
//   final step, only with --track-fragments and only on the final
//   row: cells, plate, continental/oceanic cell counts, centroid
//   lat/lon, first_separated_step (last step at which at least half
//   of the fragment's final cells were still in their plate's main
//   component, plus one; 0 if separated from the start, empty if
//   never separated by that definition), and cause_plate /
//   cause_contact_cells: at the separation step, the other plate
//   with the most cells adjacent to the fragment that had changed
//   plate since the previous step (the plate that overlapped the
//   neck), falling back to the most-contacting neighbouring plate.
//   This is an approximation: fragment identity is defined by its
//   final cell set, so earlier merging/splitting of the same crust
//   is not tracked.
// M3 finishing columns (appended): continental roughness over
// adjacent continental-continental cell pairs (each undirected edge
// once): thickness/elevation absolute-difference mean and standard
// deviation, fraction of pairs with thickness difference > 10 km
// (elevation threshold 1515 m = 10 km * 0.1515 isostasy slope),
// fraction of continental cells at the 70 km cap, and the
// continental thickness histogram in 5 km bins (fractions of
// continental cells; last bin is >= 70 km). Oceanic thickness
// columns expose interpolation mixing (oceanic crust should be
// 7 km except island-arc thickening). Continental gap-fill source
// columns are cumulative counts by boundary category (see
// SimDiagnostics); the plate-pair / thickness-histogram breakdown
// is printed to stderr at the end so stdout stays CSV.
// M3 final-fix columns (appended): gap classification counts
// (a) hole interpolation, (b) true-divergence oceanic new crust,
// (c) true-divergence continental rift, (d) boundary-gap
// interpolation at convergence/transform, each as gap cells,
// added samples, continental samples and continental thickness
// sum (km over samples), interval and cumulative;
// gap_c_cont_generation_initial_volume_fraction_cumulative is
// the (c) continental thickness converted with the mean cell
// area over the initial continental volume (acceptance: <=30%
// over 300 steps at n=6 seeds 1-3). thin_sliver_components /
// thin_sliver_cells record thin elongated plate fragments for
// M5 (no treatment): non-largest plateId components of at
// least 20 cells whose cells are all within 2 neighbour steps
// of another plate and at least half of whose cells touch
// another plate (approximates width <= 3 cells; a 4-cell-wide
// strip also passes, compact blobs of this size do not).
// Experiment overrides (M3 finishing hypothesis tests, defaults are
// production behaviour): --diffusion <km2/Myr>, --kernel
// hop|continuous|multi, --field-thickening on|off, --idw-epsilon
// <factor>, --transfer-fraction <0..1>.
// M4 columns (appended): volcano/erosion counters as interval and
// cumulative sums (hotspot/arc volcanic added km, eroded and
// deposited volume km^3, sediment accreted/lost km, river-mouth
// cells), instantaneous max volcanic body (km, samples), max
// sediment (km, fields), max erosion depth (m), routed land
// cells, max drainage area (km^2), max elevation (m), and the
// profiler section averages for volcano / erosion /
// elevationAfterErosion (ms per step since start). Overrides:
// --volcano on|off, --erosion on|off, --erosion-k <K> (both on
// by default, matching production).
// On exception the CSV rows completed so far stay on stdout, the error
// goes to stderr and the exit code is 1.

import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  BOUNDARY_CONVERGENT,
  BOUNDARY_DIVERGENT,
  BOUNDARY_TRANSFORM,
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  createSimState,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';

interface DiagnoseOptions {
  n: number;
  steps: number;
  seed: number;
  interval: number;
  filterEnabled: boolean;
  trackFragments: boolean;
  diffusionKm2PerMyr: number | null;
  kernelMode: number | null;
  fieldThickeningEnabled: boolean | null;
  idwEpsilonFactor: number | null;
  transferFraction: number | null;
  riftMinLengthKm: number | null;
  riftZoneWidthKm: number | null;
  diffusionRelaxation: number | null;
  continentIntegrity: number | null;
  volcanoEnabled: boolean | null;
  erosionEnabled: boolean | null;
  erosionCoefficientK: number | null;
}

function readOptions(args: string[]): DiagnoseOptions {
  const options: DiagnoseOptions = {
    n: 6,
    steps: 300,
    seed: 1,
    interval: 10,
    filterEnabled: true,
    trackFragments: false,
    diffusionKm2PerMyr: null,
    kernelMode: null,
    fieldThickeningEnabled: null,
    idwEpsilonFactor: null,
    transferFraction: null,
    riftMinLengthKm: null,
    riftZoneWidthKm: null,
    diffusionRelaxation: null,
    continentIntegrity: null,
    volcanoEnabled: null,
    erosionEnabled: null,
    erosionCoefficientK: null,
  };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (key === '--track-fragments') {
      options.trackFragments = true;
      continue;
    }
    if (key === '--kernel') {
      const value = args[index + 1];
      if (value === 'hop') options.kernelMode = 0;
      else if (value === 'continuous') options.kernelMode = 1;
      else if (value === 'multi') options.kernelMode = 2;
      else throw new Error('Expected hop|continuous|multi after --kernel');
      index += 1;
      continue;
    }
    if (key === '--field-thickening') {
      const value = args[index + 1];
      if (value !== 'on' && value !== 'off') {
        throw new Error('Expected on or off after --field-thickening');
      }
      options.fieldThickeningEnabled = value === 'on';
      index += 1;
      continue;
    }
    if (key === '--volcano' || key === '--erosion') {
      const value = args[index + 1];
      if (value !== 'on' && value !== 'off') {
        throw new Error(`Expected on or off after ${key}`);
      }
      if (key === '--volcano') options.volcanoEnabled = value === 'on';
      else options.erosionEnabled = value === 'on';
      index += 1;
      continue;
    }
    if (key === '--filter') {
      const value = args[index + 1];
      if (value !== 'on' && value !== 'off') {
        throw new Error('Expected on or off after --filter');
      }
      options.filterEnabled = value === 'on';
      index += 1;
      continue;
    }
    if (
      key !== '--n' &&
      key !== '--steps' &&
      key !== '--seed' &&
      key !== '--interval' &&
      key !== '--diffusion' &&
      key !== '--idw-epsilon' &&
      key !== '--transfer-fraction' &&
      key !== '--rift-min-length' &&
      key !== '--rift-zone-width' &&
      key !== '--diffusion-relaxation' &&
      key !== '--continent-integrity' &&
      key !== '--erosion-k' &&
      key !== '--gap-opening-decay'
    ) {
      throw new Error(`Unknown diagnose argument: ${key}`);
    }
    const value = Number(args[index + 1]);
    if (!Number.isFinite(value)) {
      throw new Error(`Expected a numeric value after ${key}`);
    }
    if (key === '--n') options.n = value;
    if (key === '--steps') options.steps = value;
    if (key === '--seed') options.seed = value;
    if (key === '--interval') options.interval = value;
    if (key === '--diffusion') options.diffusionKm2PerMyr = value;
    if (key === '--idw-epsilon') options.idwEpsilonFactor = value;
    if (key === '--transfer-fraction') options.transferFraction = value;
    if (key === '--rift-min-length') options.riftMinLengthKm = value;
    if (key === '--rift-zone-width') options.riftZoneWidthKm = value;
    if (key === '--diffusion-relaxation') options.diffusionRelaxation = value;
    if (key === '--continent-integrity') options.continentIntegrity = value;
    if (key === '--erosion-k') options.erosionCoefficientK = value;
    index += 1;
  }
  if (
    !Number.isInteger(options.n) ||
    options.n < 5 ||
    options.n > 8 ||
    !Number.isInteger(options.steps) ||
    options.steps < 1 ||
    !Number.isInteger(options.interval) ||
    options.interval < 1 ||
    !Number.isInteger(options.seed) ||
    options.seed < 0 ||
    options.seed > 0xffff_ffff
  ) {
    throw new RangeError(
      'n must be 5-8; steps, interval and seed must be valid',
    );
  }
  return options;
}

interface ComponentStats {
  fragmentedFraction: number;
  isolatedComponents: number;
  isolatedCells: number;
  isolatedLt10Components: number;
  isolatedLt10Cells: number;
  componentCount: number;
  /** Component index per cell (valid until the next call). */
  componentOfCell: Int32Array;
  /** 1 when the cell is in its plate's largest component. */
  isMainComponent: Uint8Array;
}

const componentOfCellScratch = new WeakMap<SimState, Int32Array>();
const isMainScratch = new WeakMap<SimState, Uint8Array>();

function componentStats(
  state: SimState,
  visited: Uint8Array,
  queue: Int32Array,
  largest: Int32Array,
  componentSizes: Int32Array,
  componentPlates: Int32Array,
): ComponentStats {
  const { grid, fields, plates } = state;
  let componentOfCell = componentOfCellScratch.get(state);
  if (componentOfCell === undefined) {
    componentOfCell = new Int32Array(grid.cellCount);
    componentOfCellScratch.set(state, componentOfCell);
  }
  let isMainComponent = isMainScratch.get(state);
  if (isMainComponent === undefined) {
    isMainComponent = new Uint8Array(grid.cellCount);
    isMainScratch.set(state, isMainComponent);
  }
  visited.fill(0);
  largest.fill(0);
  let componentCount = 0;
  for (let start = 0; start < grid.cellCount; start += 1) {
    if (visited[start] === 1) continue;
    const plate = fields.plateId[start]!;
    let head = 0;
    let tail = 0;
    queue[tail] = start;
    tail += 1;
    visited[start] = 1;
    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbor = grid.neighborIndices[edge]!;
        if (visited[neighbor] === 0 && fields.plateId[neighbor] === plate) {
          visited[neighbor] = 1;
          queue[tail] = neighbor;
          tail += 1;
        }
      }
    }
    componentSizes[componentCount] = tail;
    componentPlates[componentCount] = plate;
    for (let index = 0; index < tail; index += 1) {
      componentOfCell[queue[index]!] = componentCount;
    }
    componentCount += 1;
    if (tail > largest[plate]!) largest[plate] = tail;
  }
  // A plate's largest component is not isolated; if two components
  // tie for largest, only the first (in scan order) is the main one.
  const mainSeen = new Uint8Array(plates.count);
  const isMain = new Uint8Array(componentCount);
  let isolatedComponents = 0;
  let isolatedCells = 0;
  let isolatedLt10Components = 0;
  let isolatedLt10Cells = 0;
  for (let index = 0; index < componentCount; index += 1) {
    const plate = componentPlates[index]!;
    const size = componentSizes[index]!;
    if (size === largest[plate] && mainSeen[plate] === 0) {
      mainSeen[plate] = 1;
      isMain[index] = 1;
      continue;
    }
    isolatedComponents += 1;
    isolatedCells += size;
    if (size < 10) {
      isolatedLt10Components += 1;
      isolatedLt10Cells += size;
    }
  }
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    isMainComponent[cell] = isMain[componentOfCell[cell]!]!;
  }
  return {
    fragmentedFraction: isolatedCells / grid.cellCount,
    isolatedComponents,
    isolatedCells,
    isolatedLt10Components,
    isolatedLt10Cells,
    componentCount,
    componentOfCell,
    isMainComponent,
  };
}

const options = readOptions(process.argv.slice(2));
const grid = createSphereGrid(options.n);
const initial = generateInitialState(
  grid,
  options.continentIntegrity === null
    ? DEFAULT_INITIAL_GENERATION_CONFIG
    : {
        ...DEFAULT_INITIAL_GENERATION_CONFIG,
        initial: {
          ...DEFAULT_INITIAL_GENERATION_CONFIG.initial,
          plates: {
            ...DEFAULT_INITIAL_GENERATION_CONFIG.initial.plates,
            continentIntegrity: options.continentIntegrity,
          },
        },
      },
  options.seed,
);
const state = createSimState(
  initial,
  grid,
  {
    majorityFilterEnabled: options.filterEnabled,
    ...(options.diffusionKm2PerMyr !== null
      ? { crustDiffusionKm2PerMyr: options.diffusionKm2PerMyr }
      : {}),
    ...(options.kernelMode !== null
      ? { convergenceKernelMode: options.kernelMode }
      : {}),
    ...(options.fieldThickeningEnabled !== null
      ? { fieldConvergenceThickeningEnabled: options.fieldThickeningEnabled }
      : {}),
    ...(options.idwEpsilonFactor !== null
      ? { idwEpsilonSpacingSquaredFactor: options.idwEpsilonFactor }
      : {}),
    ...(options.transferFraction !== null
      ? { continentalThicknessTransferFraction: options.transferFraction }
      : {}),
    ...(options.riftMinLengthKm !== null
      ? { riftMinDivergentBoundaryLengthKm: options.riftMinLengthKm }
      : {}),
    ...(options.riftZoneWidthKm !== null
      ? { riftZoneWidthKm: options.riftZoneWidthKm }
      : {}),
    ...(options.diffusionRelaxation !== null
      ? { crustDiffusionWritebackRelaxation: options.diffusionRelaxation }
      : {}),
    ...(options.volcanoEnabled !== null
      ? { volcanoEnabled: options.volcanoEnabled }
      : {}),
    ...(options.erosionEnabled !== null
      ? { erosionEnabled: options.erosionEnabled }
      : {}),
    ...(options.erosionCoefficientK !== null
      ? { erosionCoefficientK: options.erosionCoefficientK }
      : {}),
  },
  options.seed,
);

// Per-step records (diagnostics script, not the core hot path).
const deletedPerStep = new Float64Array(options.steps);
const gapPerStep = new Float64Array(options.steps);
const bandPerStep = new Float64Array(options.steps);
const youngPerStep = new Float64Array(options.steps);
const resamplePerStep = new Float64Array(options.steps);

const visited = new Uint8Array(grid.cellCount);
const queue = new Int32Array(grid.cellCount);
const largest = new Int32Array(state.plates.count);
const componentSizes = new Int32Array(grid.cellCount);
const componentPlates = new Int32Array(grid.cellCount);
const densityCounts = new Int32Array(grid.cellCount);
const previousCrustType = new Uint8Array(state.fields.crustType);
const previousPlateId = new Uint16Array(state.fields.plateId);
let intervalPlateFlips = 0;
let cumulativePlateFlips = 0;

// Repair-2 per-step counters read from state.diagnostics, in CSV order.
const counterColumns: readonly (readonly [string, string])[] = [
  ['cont_loss_a_contcont', 'deletedContinentalContContSamples'],
  ['cont_loss_b_contocean', 'deletedContinentalContOceanSamples'],
  ['cont_loss_c_rift_oceanized', 'riftOceanizedGapSamples'],
  ['cont_loss_c_rift_divergent', 'riftOceanizedDivergentSamples'],
  ['cont_loss_c_rift_fallback', 'riftOceanizedFallbackSamples'],
  ['cont_loss_d_thinned', 'thinnedContinentalSamples'],
  ['cont_loss_e_other', 'deletedContinentalOtherSamples'],
  ['cont_gain_gap_continental', 'addedContinentalGapSamples'],
  ['cont_gain_resample_continental', 'resampleAddedContinentalSamples'],
  ['cont_gain_island_arc', 'islandArcContinentalizedSamples'],
  ['deleted_oceanic_overlap', 'deletedOceanicOverlapSamples'],
  ['thinned_oceanic', 'thinnedOceanicSamples'],
  ['resample_added_oceanic', 'resampleAddedOceanicSamples'],
  ['resample_crust_mismatch', 'resampleAddedCrustMismatchSamples'],
  ['protected_continental', 'protectedContinentalSamples'],
  ['majority_filtered_cells', 'majorityFilteredCells'],
  ['cont_thickness_transferred_km', 'continentalThicknessTransferredKm'],
  ['cont_thickness_cap_lost_km', 'continentalThicknessCapLostKm'],
  // Final-repair volume-breakdown counters (km over samples).
  ['contcont_deleted_thickness_km', 'deletedContinentalContContThicknessKm'],
  ['thinned_continental_thickness_km', 'thinnedContinentalThicknessKm'],
  ['gap_continental_thickness_km', 'addedContinentalGapThicknessKm'],
  ['resample_continental_thickness_km', 'resampleAddedContinentalThicknessKm'],
  ['island_arc_thickness_km', 'islandArcContinentalizedThicknessKm'],
  ['arc_thickening_continental_km', 'arcThickeningContinentalKm'],
  [
    'cont_thickness_transferred_merge_km',
    'continentalThicknessTransferredMergeKm',
  ],
  [
    'cont_thickness_transferred_thinning_km',
    'continentalThicknessTransferredThinningKm',
  ],
  ['cont_thickness_cap_truncation_km', 'continentalThicknessCapTruncationKm'],
  ['cont_thickness_transfer_loss_km', 'continentalThicknessTransferLossKm'],
  ['rift_oceanized_thickness_km', 'riftOceanizedThicknessKm'],
  [
    'resample_rewrite_cont_to_ocean',
    'resampleAddedOceanicOnContinentalFieldSamples',
  ],
  // M4 volcano / erosion counters.
  ['volcano_hotspot_added_km', 'hotspotVolcanicAddedKm'],
  ['volcano_arc_added_km', 'arcVolcanicAddedKm'],
  ['erosion_eroded_km3', 'erosionErodedVolumeKm3'],
  ['erosion_deposited_km3', 'erosionDepositedVolumeKm3'],
  ['erosion_mouth_cells', 'erosionMouthCells'],
  ['sediment_accreted_km', 'sedimentAccretedKm'],
  ['sediment_accretion_lost_km', 'sedimentAccretionLostKm'],
];
const intervalCounters = new Float64Array(counterColumns.length);
const cumulativeCounters = new Float64Array(counterColumns.length);
const cumulativeGapByType = new Float64Array(5);
const cumulativeGapCategoryDetail = new Float64Array(8);
const cumulativeGapThicknessHist = new Float64Array(15);
const cumulativeGapPlatePairs = new Float64Array(
  state.plates.count * state.plates.count,
);
let cumulativeDiffusionVolumeDeltaKm3 = 0;
const intervalGapClassCells = new Float64Array(4);
const cumulativeGapClassCells = new Float64Array(4);
const intervalGapClassSamples = new Float64Array(4);
const cumulativeGapClassSamples = new Float64Array(4);
const intervalGapClassContSamples = new Float64Array(4);
const cumulativeGapClassContSamples = new Float64Array(4);
const intervalGapClassContThicknessKm = new Float64Array(4);
const cumulativeGapClassContThicknessKm = new Float64Array(4);
const gapClassNames = [
  'gap_a_hole',
  'gap_b_true_div_oceanic',
  'gap_c_true_div_rift',
  'gap_d_boundary_interp',
] as const;
let intervalFieldContToOcean = 0;
let intervalFieldOceanToCont = 0;
let cumulativeFieldContToOcean = 0;
let cumulativeFieldOceanToCont = 0;

const intervalSuffix = `interval${options.interval}`;
const fragmentColumns: string[] = [];
for (let rank = 1; rank <= 5; rank += 1) {
  fragmentColumns.push(
    `frag${rank}_cells`,
    `frag${rank}_plate`,
    `frag${rank}_continental_cells`,
    `frag${rank}_oceanic_cells`,
    `frag${rank}_centroid_lat_deg`,
    `frag${rank}_centroid_lon_deg`,
    `frag${rank}_first_separated_step`,
    `frag${rank}_cause_plate`,
    `frag${rank}_cause_contact_cells`,
  );
}
const header = [
  'seed',
  'n',
  'step',
  'time_myr',
  `deleted_subduction_${intervalSuffix}`,
  `added_gap_${intervalSuffix}`,
  `added_young_gap_${intervalSuffix}`,
  `added_divergent_band_${intervalSuffix}`,
  `added_resample_${intervalSuffix}`,
  `thinned_${intervalSuffix}`,
  `skipped_capacity_${intervalSuffix}`,
  'deleted_subduction_cumulative',
  'added_gap_cumulative',
  'added_young_gap_cumulative',
  'added_divergent_band_cumulative',
  'added_resample_cumulative',
  'alive_samples',
  'capacity',
  'capacity_usage_ratio',
  'oceanic_cells',
  'oceanic_age_frac_0_10',
  'oceanic_age_frac_10_50',
  'oceanic_age_frac_50_100',
  'oceanic_age_frac_100_200',
  'oceanic_age_frac_200_plus',
  'young_oceanic_cells_lt10myr',
  'fragmented_fraction',
  'ratio_gap_deleted_50step',
  'ratio_gap_plus_band_deleted_50step',
  // Repair-2 columns.
  'continental_cells',
  'continental_area_fraction',
  'continental_volume_km3',
  'continental_area_fraction_initial',
  'continental_volume_km3_initial',
  'continental_samples',
  'continental_sample_thickness_sum_km',
  ...counterColumns.flatMap(([name]) => [
    `${name}_${intervalSuffix}`,
    `${name}_cumulative`,
  ]),
  `field_cont_to_ocean_${intervalSuffix}`,
  'field_cont_to_ocean_cumulative',
  `field_ocean_to_cont_${intervalSuffix}`,
  'field_ocean_to_cont_cumulative',
  'isolated_components',
  'isolated_cells',
  'isolated_fraction',
  'isolated_lt10_components',
  'isolated_lt10_cells',
  'boundary_cells',
  'boundary_cell_fraction',
  'boundary_segments',
  'boundary_segments_convergent',
  'boundary_segments_divergent',
  'boundary_segments_transform',
  'sample_density_mean',
  'sample_density_min',
  'sample_density_max',
  `plate_id_flips_${intervalSuffix}`,
  'plate_id_flips_cumulative',
  'continental_sample_density',
  'oceanic_sample_density',
  // Final-repair columns.
  'filter_enabled',
  'land_area_fraction_elevation_positive',
  'continental_mean_thickness_km',
  'continental_volume_change_fraction',
  'continental_volume_plus_cap_km3',
  'continental_volume_plus_cap_change_fraction',
  'vol_gap_continental_gain_km3_cumulative',
  'vol_island_arc_gain_km3_cumulative',
  'vol_arc_thickening_gain_km3_cumulative',
  'vol_merge_net_km3_cumulative',
  'vol_resample_net_km3_cumulative',
  'vol_cap_truncation_km3_cumulative',
  'vol_transfer_loss_km3_cumulative',
  'vol_rift_oceanized_memo_km3_cumulative',
  'vol_other_residual_km3_cumulative',
  'continental_sample_age_positive_fraction',
  'continental_field_age_positive_fraction',
  'isolated_lt10_fraction',
  ...fragmentColumns,
  // M3 finishing roughness / oceanic-thickness / gap-source columns.
  'cont_adjacent_pairs',
  'cont_thickness_diff_mean_km',
  'cont_thickness_diff_sd_km',
  'cont_thickness_diff_gt10km_fraction',
  'cont_elevation_diff_mean_m',
  'cont_elevation_diff_sd_m',
  'cont_elevation_diff_gt1515m_fraction',
  'cont_cap70_cell_fraction',
  ...Array.from({ length: 15 }, (_, bin) =>
    bin < 14
      ? `cont_thickness_hist_${bin * 5}_${bin * 5 + 5}km_fraction`
      : 'cont_thickness_hist_ge70km_fraction',
  ),
  'oceanic_sample_thickness_max_km',
  'oceanic_sample_thickness_ne7_fraction',
  'oceanic_sample_thickness_mean_abs_dev7_km',
  'oceanic_sample_thickness_gt8km_fraction',
  'oceanic_field_thickness_max_km',
  'oceanic_field_thickness_mean_abs_dev7_km',
  'cont_gap_interior_cumulative',
  'cont_gap_rift_divergent_cumulative',
  'cont_gap_divergent_nonqualifying_cumulative',
  'cont_gap_convergent_cumulative',
  'cont_gap_other_boundary_cumulative',
  'diffusion_volume_delta_km3_cumulative',
  ...gapClassNames.flatMap((name) => [
    `${name}_cells_${intervalSuffix}`,
    `${name}_cells_cumulative`,
    `${name}_samples_${intervalSuffix}`,
    `${name}_samples_cumulative`,
    `${name}_cont_samples_${intervalSuffix}`,
    `${name}_cont_samples_cumulative`,
    `${name}_cont_thickness_km_${intervalSuffix}`,
    `${name}_cont_thickness_km_cumulative`,
  ]),
  'gap_c_cont_generation_initial_volume_fraction_cumulative',
  'thin_sliver_components',
  'thin_sliver_cells',
  // M4 instantaneous columns.
  'max_volcanic_km',
  'max_sediment_km',
  'erosion_max_depth_m',
  'erosion_land_cells',
  'erosion_max_drainage_area_km2',
  'max_elevation_m',
  'volcano_section_ms_avg',
  'erosion_section_ms_avg',
  'elevation_after_erosion_ms_avg',
].join(',');
console.log(header);

let intervalDeleted = 0;
let intervalGap = 0;
let intervalYoung = 0;
let intervalBand = 0;
let intervalResample = 0;
let intervalThinned = 0;
let intervalSkipped = 0;
let cumulativeDeleted = 0;
let cumulativeGap = 0;
let cumulativeYoung = 0;
let cumulativeBand = 0;
let cumulativeResample = 0;

function sumLast(values: Float64Array, step: number, window: number): number {
  let total = 0;
  const from = Math.max(0, step - window);
  for (let index = from; index < step; index += 1) {
    total += values[index]!;
  }
  return total;
}

function continentalStats(): {
  cells: number;
  areaFraction: number;
  volumeKm3: number;
} {
  const radiusKm = state.config.radiusKm;
  let cells = 0;
  let areaSr = 0;
  let volumeKm3 = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (state.fields.crustType[cell] !== CRUST_CONTINENTAL) continue;
    cells += 1;
    areaSr += grid.areas[cell]!;
    volumeKm3 +=
      state.fields.thickness[cell]! * grid.areas[cell]! * radiusKm * radiusKm;
  }
  return { cells, areaFraction: areaSr / (4 * Math.PI), volumeKm3 };
}

const initialContinental = continentalStats();

// Cumulative value of a diagnostics counter by CSV column name.
function cumulativeCounter(name: string): number {
  const index = counterColumns.findIndex(([column]) => column === name);
  return index < 0 ? 0 : cumulativeCounters[index]!;
}

// Fragment tracking snapshots (only with --track-fragments):
// plateId and main-component mask per step, step 0 included.
const plateSnapshots: Uint16Array[] = [];
const mainSnapshots: Uint8Array[] = [];
function recordSnapshot(): void {
  if (!options.trackFragments) return;
  const components = componentStats(
    state,
    visited,
    queue,
    largest,
    componentSizes,
    componentPlates,
  );
  plateSnapshots.push(new Uint16Array(state.fields.plateId));
  mainSnapshots.push(new Uint8Array(components.isMainComponent));
}

interface FragmentInfo {
  cells: number;
  plate: number;
  continentalCells: number;
  oceanicCells: number;
  centroidLatDeg: number;
  centroidLonDeg: number;
  firstSeparatedStep: number | null;
  causePlate: number | null;
  causeContactCells: number | null;
}

// Largest isolated fragments (>= 10 cells) at the current (final)
// step, with separation step / cause traced through the snapshots.
function topFragments(): FragmentInfo[] {
  if (!options.trackFragments) return [];
  const components = componentStats(
    state,
    visited,
    queue,
    largest,
    componentSizes,
    componentPlates,
  );
  const mainSeen = new Uint8Array(state.plates.count);
  const isolated: { component: number; size: number; plate: number }[] = [];
  // Recompute largest sizes from componentSizes.
  const largestSize = new Int32Array(state.plates.count);
  for (let index = 0; index < components.componentCount; index += 1) {
    const plate = componentPlates[index]!;
    if (componentSizes[index]! > largestSize[plate]!) {
      largestSize[plate] = componentSizes[index]!;
    }
  }
  for (let index = 0; index < components.componentCount; index += 1) {
    const plate = componentPlates[index]!;
    const size = componentSizes[index]!;
    if (size === largestSize[plate] && mainSeen[plate] === 0) {
      mainSeen[plate] = 1;
      continue;
    }
    if (size >= 10) isolated.push({ component: index, size, plate });
  }
  isolated.sort((a, b) => b.size - a.size || a.plate - b.plate);
  const result: FragmentInfo[] = [];
  for (const fragment of isolated.slice(0, 5)) {
    const cells: number[] = [];
    let continentalCells = 0;
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (components.componentOfCell[cell] !== fragment.component) continue;
      cells.push(cell);
      if (state.fields.crustType[cell] === CRUST_CONTINENTAL) {
        continentalCells += 1;
      }
      sumX += grid.positions[cell * 3]!;
      sumY += grid.positions[cell * 3 + 1]!;
      sumZ += grid.positions[cell * 3 + 2]!;
    }
    const norm = Math.sqrt(sumX * sumX + sumY * sumY + sumZ * sumZ) || 1;
    const centroidLatDeg =
      (Math.asin(Math.max(-1, Math.min(1, sumZ / norm))) * 180) / Math.PI;
    const centroidLonDeg = (Math.atan2(sumY, sumX) * 180) / Math.PI;
    // First separated step: scan snapshots backward; separated when
    // fewer than half of the final cells are in a main component.
    let firstSeparatedStep: number | null = null;
    for (let step = plateSnapshots.length - 1; step >= 0; step -= 1) {
      const main = mainSnapshots[step]!;
      let inMain = 0;
      for (const cell of cells) {
        if (main[cell] === 1) inMain += 1;
      }
      if (inMain * 2 >= cells.length) {
        firstSeparatedStep = step + 1;
        break;
      }
      if (step === 0) firstSeparatedStep = 0;
    }
    if (
      firstSeparatedStep !== null &&
      firstSeparatedStep > plateSnapshots.length - 1
    ) {
      firstSeparatedStep = null;
    }
    // Cause: at the separation step, neighbouring cells that changed
    // plate since the previous step, grouped by their new plate.
    let causePlate: number | null = null;
    let causeContactCells: number | null = null;
    if (firstSeparatedStep !== null && firstSeparatedStep >= 1) {
      const before = plateSnapshots[firstSeparatedStep - 1]!;
      const after = plateSnapshots[firstSeparatedStep]!;
      const inFragment = new Set(cells);
      const changedContact = new Map<number, number>();
      const contact = new Map<number, number>();
      for (const cell of cells) {
        for (
          let edge = grid.neighborOffsets[cell]!;
          edge < grid.neighborOffsets[cell + 1]!;
          edge += 1
        ) {
          const neighbor = grid.neighborIndices[edge]!;
          if (inFragment.has(neighbor)) continue;
          const plateAfter = after[neighbor]!;
          if (plateAfter === fragment.plate) continue;
          contact.set(plateAfter, (contact.get(plateAfter) ?? 0) + 1);
          if (before[neighbor] !== plateAfter) {
            changedContact.set(
              plateAfter,
              (changedContact.get(plateAfter) ?? 0) + 1,
            );
          }
        }
      }
      const source = changedContact.size > 0 ? changedContact : contact;
      let best = -1;
      for (const [plate, count] of source) {
        if (count > best) {
          best = count;
          causePlate = plate;
          causeContactCells = count;
        }
      }
    }
    result.push({
      cells: fragment.size,
      plate: fragment.plate,
      continentalCells,
      oceanicCells: fragment.size - continentalCells,
      centroidLatDeg,
      centroidLonDeg,
      firstSeparatedStep,
      causePlate,
      causeContactCells,
    });
  }
  return result;
}

function finalRepairColumns(
  step: number,
  continental: { cells: number; areaFraction: number; volumeKm3: number },
  extra: {
    landAreaSr: number;
    continentalSamples: number;
    continentalAgePositive: number;
    continentalFieldAgePositive: number;
    isolatedLt10Cells: number;
  },
): (string | number)[] {
  const radiusKm = state.config.radiusKm;
  const meanCellAreaKm2 = (4 * Math.PI * radiusKm * radiusKm) / grid.cellCount;
  const toKm3 = (kmOverSamples: number): number =>
    kmOverSamples * meanCellAreaKm2;
  const volume0 = initialContinental.volumeKm3;
  const capTruncationKm3 = toKm3(
    cumulativeCounter('cont_thickness_cap_truncation_km'),
  );
  const gapGain = toKm3(cumulativeCounter('gap_continental_thickness_km'));
  const islandArcGain = toKm3(cumulativeCounter('island_arc_thickness_km'));
  const arcGain = toKm3(cumulativeCounter('arc_thickening_continental_km'));
  const mergeNet =
    -toKm3(cumulativeCounter('contcont_deleted_thickness_km')) +
    toKm3(cumulativeCounter('cont_thickness_transferred_merge_km'));
  const resampleNet =
    toKm3(cumulativeCounter('resample_continental_thickness_km')) -
    toKm3(cumulativeCounter('thinned_continental_thickness_km')) +
    toKm3(cumulativeCounter('cont_thickness_transferred_thinning_km'));
  const otherResidual =
    continental.volumeKm3 -
    volume0 -
    (gapGain + islandArcGain + arcGain + mergeNet + resampleNet);
  const continentalAreaKm2 =
    continental.areaFraction * 4 * Math.PI * radiusKm * radiusKm;
  const fragments = step === options.steps ? topFragments() : [];
  const fragmentValues: (string | number)[] = [];
  for (let rank = 0; rank < 5; rank += 1) {
    const fragment = fragments[rank];
    if (fragment === undefined) {
      fragmentValues.push('', '', '', '', '', '', '', '', '');
    } else {
      fragmentValues.push(
        fragment.cells,
        fragment.plate,
        fragment.continentalCells,
        fragment.oceanicCells,
        fragment.centroidLatDeg.toFixed(2),
        fragment.centroidLonDeg.toFixed(2),
        fragment.firstSeparatedStep ?? '',
        fragment.causePlate ?? '',
        fragment.causeContactCells ?? '',
      );
    }
  }
  return [
    options.filterEnabled ? 1 : 0,
    (extra.landAreaSr / (4 * Math.PI)).toFixed(6),
    continentalAreaKm2 === 0
      ? ''
      : (continental.volumeKm3 / continentalAreaKm2).toFixed(3),
    volume0 === 0
      ? ''
      : ((continental.volumeKm3 - volume0) / volume0).toFixed(6),
    (continental.volumeKm3 + capTruncationKm3).toFixed(1),
    volume0 === 0
      ? ''
      : (
          (continental.volumeKm3 + capTruncationKm3 - volume0) /
          volume0
        ).toFixed(6),
    gapGain.toFixed(1),
    islandArcGain.toFixed(1),
    arcGain.toFixed(1),
    mergeNet.toFixed(1),
    resampleNet.toFixed(1),
    capTruncationKm3.toFixed(1),
    toKm3(cumulativeCounter('cont_thickness_transfer_loss_km')).toFixed(1),
    toKm3(cumulativeCounter('rift_oceanized_thickness_km')).toFixed(1),
    otherResidual.toFixed(1),
    extra.continentalSamples === 0
      ? ''
      : (extra.continentalAgePositive / extra.continentalSamples).toFixed(6),
    continental.cells === 0
      ? ''
      : (extra.continentalFieldAgePositive / continental.cells).toFixed(6),
    (extra.isolatedLt10Cells / grid.cellCount).toFixed(6),
    ...fragmentValues,
  ];
}

// Thin elongated plate fragments (M3 final fix item 5, recorded
// for M5, no treatment): non-largest plateId components of at
// least 20 cells, every cell within 2 neighbour steps of another
// plate, at least half the cells touching another plate.
function thinSliverStats(components: ComponentStats): {
  components: number;
  cells: number;
} {
  const { grid, fields } = state;
  const componentCount = components.componentCount;
  const sizes = new Int32Array(componentCount);
  const boundaryCells = new Int32Array(componentCount);
  const isMain = new Uint8Array(componentCount);
  const distance = new Int32Array(grid.cellCount).fill(-1);
  const bfs = new Int32Array(grid.cellCount);
  let head = 0;
  let tail = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const component = components.componentOfCell[cell]!;
    sizes[component] = sizes[component]! + 1;
    if (components.isMainComponent[cell] === 1) {
      isMain[component] = 1;
    }
    let boundary = false;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      if (
        fields.plateId[grid.neighborIndices[edge]!] !== fields.plateId[cell]
      ) {
        boundary = true;
        break;
      }
    }
    if (boundary) {
      boundaryCells[component] = boundaryCells[component]! + 1;
      distance[cell] = 1;
      bfs[tail] = cell;
      tail += 1;
    }
  }
  const maxDistance = new Int32Array(componentCount);
  while (head < tail) {
    const cell = bfs[head]!;
    head += 1;
    const component = components.componentOfCell[cell]!;
    if (distance[cell]! > maxDistance[component]!) {
      maxDistance[component] = distance[cell]!;
    }
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbor = grid.neighborIndices[edge]!;
      if (
        distance[neighbor] === -1 &&
        components.componentOfCell[neighbor] === component
      ) {
        distance[neighbor] = distance[cell]! + 1;
        bfs[tail] = neighbor;
        tail += 1;
      }
    }
  }
  let sliverComponents = 0;
  let sliverCells = 0;
  for (let component = 0; component < componentCount; component += 1) {
    if (
      isMain[component] === 0 &&
      sizes[component]! >= 20 &&
      maxDistance[component]! <= 2 &&
      boundaryCells[component]! * 2 >= sizes[component]!
    ) {
      sliverComponents += 1;
      sliverCells += sizes[component]!;
    }
  }
  return { components: sliverComponents, cells: sliverCells };
}

function printRow(step: number): void {
  let oceanicCells = 0;
  let age0to10 = 0;
  let age10to50 = 0;
  let age50to100 = 0;
  let age100to200 = 0;
  let age200plus = 0;
  let boundaryCells = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (state.fields.boundaryType[cell] !== 0) boundaryCells += 1;
    if (state.fields.crustType[cell] !== CRUST_OCEANIC) continue;
    oceanicCells += 1;
    const age = state.fields.age[cell]!;
    if (age < 10) age0to10 += 1;
    else if (age < 50) age10to50 += 1;
    else if (age < 100) age50to100 += 1;
    else if (age < 200) age100to200 += 1;
    else age200plus += 1;
  }
  const frac = (count: number): number =>
    oceanicCells === 0 ? 0 : count / oceanicCells;
  const deleted50 = sumLast(deletedPerStep, step, 50);
  const gap50 = sumLast(gapPerStep, step, 50);
  const band50 = sumLast(bandPerStep, step, 50);
  const continental = continentalStats();
  let landAreaSr = 0;
  let continentalFieldAgePositive = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (state.fields.elevation[cell]! > 0) landAreaSr += grid.areas[cell]!;
    if (
      state.fields.crustType[cell] === CRUST_CONTINENTAL &&
      state.fields.age[cell]! > 0
    ) {
      continentalFieldAgePositive += 1;
    }
  }
  let continentalSamples = 0;
  let continentalThicknessSum = 0;
  let continentalAgePositive = 0;
  densityCounts.fill(0);
  for (let index = 0; index < state.samples.aliveCount; index += 1) {
    const sample = state.samples.aliveList[index]!;
    const densityCell = state.samples.cell[sample]!;
    densityCounts[densityCell] = densityCounts[densityCell]! + 1;
    if (state.samples.crustType[sample] === CRUST_CONTINENTAL) {
      continentalSamples += 1;
      continentalThicknessSum += state.samples.thickness[sample]!;
      if (state.samples.age[sample]! > 0) continentalAgePositive += 1;
    }
  }
  let densityMin = Infinity;
  let densityMax = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const count = densityCounts[cell]!;
    if (count < densityMin) densityMin = count;
    if (count > densityMax) densityMax = count;
  }
  const components = componentStats(
    state,
    visited,
    queue,
    largest,
    componentSizes,
    componentPlates,
  );
  let segmentsConvergent = 0;
  let segmentsDivergent = 0;
  let segmentsTransform = 0;
  for (let segment = 0; segment < state.work.segmentCount; segment += 1) {
    const type = state.work.segmentType[segment]!;
    if (type === BOUNDARY_CONVERGENT) segmentsConvergent += 1;
    else if (type === BOUNDARY_DIVERGENT) segmentsDivergent += 1;
    else if (type === BOUNDARY_TRANSFORM) segmentsTransform += 1;
  }
  // Continental roughness over adjacent continental pairs.
  let contPairs = 0;
  let thickDiffSum = 0;
  let thickDiffSqSum = 0;
  let thickDiffGt10 = 0;
  let elevDiffSum = 0;
  let elevDiffSqSum = 0;
  let elevDiffGt1515 = 0;
  let cap70Cells = 0;
  const thicknessHist = new Float64Array(15);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (state.fields.crustType[cell] !== CRUST_CONTINENTAL) continue;
    const thickness = state.fields.thickness[cell]!;
    if (thickness >= 69.999) cap70Cells += 1;
    const bin = Math.min(14, Math.floor(thickness / 5));
    thicknessHist[bin] = thicknessHist[bin]! + 1;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbor = grid.neighborIndices[edge]!;
      if (neighbor <= cell) continue;
      if (state.fields.crustType[neighbor] !== CRUST_CONTINENTAL) continue;
      contPairs += 1;
      const thickDiff = Math.abs(thickness - state.fields.thickness[neighbor]!);
      thickDiffSum += thickDiff;
      thickDiffSqSum += thickDiff * thickDiff;
      if (thickDiff > 10) thickDiffGt10 += 1;
      const elevDiff = Math.abs(
        state.fields.elevation[cell]! - state.fields.elevation[neighbor]!,
      );
      elevDiffSum += elevDiff;
      elevDiffSqSum += elevDiff * elevDiff;
      if (elevDiff > 1515) elevDiffGt1515 += 1;
    }
  }
  const meanSd = (sum: number, sqSum: number, count: number) => {
    if (count === 0) return ['', ''];
    const mean = sum / count;
    const variance = Math.max(0, sqSum / count - mean * mean);
    return [mean.toFixed(4), Math.sqrt(variance).toFixed(4)];
  };
  const [thickDiffMean, thickDiffSd] = meanSd(
    thickDiffSum,
    thickDiffSqSum,
    contPairs,
  );
  const [elevDiffMean, elevDiffSd] = meanSd(
    elevDiffSum,
    elevDiffSqSum,
    contPairs,
  );
  let oceanicSampleMax = 0;
  let oceanicSamples = 0;
  let oceanicSampleNe7 = 0;
  let oceanicSampleDevSum = 0;
  let oceanicSampleGt8 = 0;
  for (let index = 0; index < state.samples.aliveCount; index += 1) {
    const sample = state.samples.aliveList[index]!;
    if (state.samples.crustType[sample] !== CRUST_OCEANIC) continue;
    oceanicSamples += 1;
    const thickness = state.samples.thickness[sample]!;
    if (thickness > oceanicSampleMax) oceanicSampleMax = thickness;
    if (Math.abs(thickness - 7) > 0.01) oceanicSampleNe7 += 1;
    oceanicSampleDevSum += Math.abs(thickness - 7);
    if (thickness > 8) oceanicSampleGt8 += 1;
  }
  let oceanicFieldMax = 0;
  let oceanicFieldAbsDevSum = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (state.fields.crustType[cell] !== CRUST_OCEANIC) continue;
    const thickness = state.fields.thickness[cell]!;
    if (thickness > oceanicFieldMax) oceanicFieldMax = thickness;
    oceanicFieldAbsDevSum += Math.abs(thickness - 7);
  }
  const slivers = thinSliverStats(components);
  let maxElevationM = -Infinity;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (state.fields.elevation[cell]! > maxElevationM) {
      maxElevationM = state.fields.elevation[cell]!;
    }
  }
  const sectionAverageMs = (name: string): string => {
    const entry = state.profiler
      .report()
      .find((section) => section.name === name);
    return entry === undefined ? '' : entry.averageMs.toFixed(3);
  };
  const row = [
    options.seed,
    options.n,
    step,
    state.timeMyr.toFixed(3),
    intervalDeleted,
    intervalGap,
    intervalYoung,
    intervalBand,
    intervalResample,
    intervalThinned,
    intervalSkipped,
    cumulativeDeleted,
    cumulativeGap,
    cumulativeYoung,
    cumulativeBand,
    cumulativeResample,
    state.samples.aliveCount,
    state.samples.capacity,
    (state.samples.aliveCount / state.samples.capacity).toFixed(6),
    oceanicCells,
    frac(age0to10).toFixed(6),
    frac(age10to50).toFixed(6),
    frac(age50to100).toFixed(6),
    frac(age100to200).toFixed(6),
    frac(age200plus).toFixed(6),
    age0to10,
    components.fragmentedFraction.toFixed(6),
    step === 0 || deleted50 === 0 ? '' : (gap50 / deleted50).toFixed(6),
    step === 0 || deleted50 === 0
      ? ''
      : ((gap50 + band50) / deleted50).toFixed(6),
    continental.cells,
    continental.areaFraction.toFixed(6),
    continental.volumeKm3.toFixed(1),
    initialContinental.areaFraction.toFixed(6),
    initialContinental.volumeKm3.toFixed(1),
    continentalSamples,
    continentalThicknessSum.toFixed(1),
    ...counterColumns.flatMap((_, index) => [
      intervalCounters[index]!,
      cumulativeCounters[index]!,
    ]),
    intervalFieldContToOcean,
    cumulativeFieldContToOcean,
    intervalFieldOceanToCont,
    cumulativeFieldOceanToCont,
    components.isolatedComponents,
    components.isolatedCells,
    (components.isolatedCells / grid.cellCount).toFixed(6),
    components.isolatedLt10Components,
    components.isolatedLt10Cells,
    boundaryCells,
    (boundaryCells / grid.cellCount).toFixed(6),
    state.work.segmentCount,
    segmentsConvergent,
    segmentsDivergent,
    segmentsTransform,
    (state.samples.aliveCount / grid.cellCount).toFixed(6),
    densityMin,
    densityMax,
    intervalPlateFlips,
    cumulativePlateFlips,
    continental.cells === 0
      ? ''
      : (continentalSamples / continental.cells).toFixed(6),
    oceanicCells === 0
      ? ''
      : (
          (state.samples.aliveCount - continentalSamples) /
          oceanicCells
        ).toFixed(6),
    ...finalRepairColumns(step, continental, {
      landAreaSr,
      continentalSamples,
      continentalAgePositive,
      continentalFieldAgePositive,
      isolatedLt10Cells: components.isolatedLt10Cells,
    }),
    contPairs,
    thickDiffMean,
    thickDiffSd,
    contPairs === 0 ? '' : (thickDiffGt10 / contPairs).toFixed(6),
    elevDiffMean,
    elevDiffSd,
    contPairs === 0 ? '' : (elevDiffGt1515 / contPairs).toFixed(6),
    continental.cells === 0 ? '' : (cap70Cells / continental.cells).toFixed(6),
    ...Array.from(thicknessHist, (count) =>
      continental.cells === 0 ? '' : (count / continental.cells).toFixed(6),
    ),
    oceanicSampleMax.toFixed(3),
    oceanicSamples === 0 ? '' : (oceanicSampleNe7 / oceanicSamples).toFixed(6),
    oceanicSamples === 0
      ? '0'
      : (oceanicSampleDevSum / oceanicSamples).toFixed(4),
    oceanicSamples === 0 ? '0' : (oceanicSampleGt8 / oceanicSamples).toFixed(6),
    oceanicFieldMax.toFixed(3),
    oceanicCells === 0 ? '' : (oceanicFieldAbsDevSum / oceanicCells).toFixed(4),
    cumulativeGapByType[0]!,
    cumulativeGapByType[1]!,
    cumulativeGapByType[2]!,
    cumulativeGapByType[3]!,
    cumulativeGapByType[4]!,
    cumulativeDiffusionVolumeDeltaKm3.toFixed(1),
    ...gapClassNames.flatMap((_, index) => [
      intervalGapClassCells[index]!,
      cumulativeGapClassCells[index]!,
      intervalGapClassSamples[index]!,
      cumulativeGapClassSamples[index]!,
      intervalGapClassContSamples[index]!,
      cumulativeGapClassContSamples[index]!,
      intervalGapClassContThicknessKm[index]!.toFixed(1),
      cumulativeGapClassContThicknessKm[index]!.toFixed(1),
    ]),
    initialContinental.volumeKm3 === 0
      ? ''
      : (
          (cumulativeGapClassContThicknessKm[2]! *
            ((4 * Math.PI * state.config.radiusKm ** 2) / grid.cellCount)) /
          initialContinental.volumeKm3
        ).toFixed(6),
    slivers.components,
    slivers.cells,
    state.diagnostics.maxVolcanicKm.toFixed(4),
    state.diagnostics.maxSedimentKm.toFixed(4),
    state.diagnostics.erosionMaxDepthM.toFixed(2),
    state.diagnostics.erosionLandCells,
    state.diagnostics.erosionMaxDrainageAreaKm2.toFixed(1),
    maxElevationM.toFixed(1),
    sectionAverageMs('volcano'),
    sectionAverageMs('erosion'),
    sectionAverageMs('elevationAfterErosion'),
  ].join(',');
  console.log(row);
  intervalDeleted = 0;
  intervalGap = 0;
  intervalYoung = 0;
  intervalBand = 0;
  intervalResample = 0;
  intervalThinned = 0;
  intervalSkipped = 0;
  intervalCounters.fill(0);
  intervalFieldContToOcean = 0;
  intervalFieldOceanToCont = 0;
  intervalPlateFlips = 0;
  intervalGapClassCells.fill(0);
  intervalGapClassSamples.fill(0);
  intervalGapClassContSamples.fill(0);
  intervalGapClassContThicknessKm.fill(0);
}

try {
  recordSnapshot();
  printRow(0);
  for (let step = 1; step <= options.steps; step += 1) {
    stepSimulation(state);
    recordSnapshot();
    const d = state.diagnostics;
    deletedPerStep[step - 1] = d.deletedOverlapSamples;
    gapPerStep[step - 1] = d.addedGapSamples;
    bandPerStep[step - 1] = d.addedDivergentBandSamples;
    youngPerStep[step - 1] = d.addedYoungGapSamples;
    resamplePerStep[step - 1] = d.resampleAddedSamples;
    intervalDeleted += d.deletedOverlapSamples;
    intervalGap += d.addedGapSamples;
    intervalYoung += d.addedYoungGapSamples;
    intervalBand += d.addedDivergentBandSamples;
    intervalResample += d.resampleAddedSamples;
    intervalThinned += d.thinnedSamples;
    intervalSkipped += d.skippedCapacitySamples;
    cumulativeDeleted += d.deletedOverlapSamples;
    cumulativeGap += d.addedGapSamples;
    cumulativeYoung += d.addedYoungGapSamples;
    cumulativeBand += d.addedDivergentBandSamples;
    cumulativeResample += d.resampleAddedSamples;
    for (let index = 0; index < 5; index += 1) {
      cumulativeGapByType[index] =
        cumulativeGapByType[index]! + d.continentalGapByBoundaryType[index]!;
    }
    for (let index = 0; index < 8; index += 1) {
      cumulativeGapCategoryDetail[index] =
        cumulativeGapCategoryDetail[index]! +
        d.continentalGapCategoryDetail[index]!;
    }
    for (let index = 0; index < 15; index += 1) {
      cumulativeGapThicknessHist[index] =
        cumulativeGapThicknessHist[index]! +
        d.continentalGapThicknessHistogram[index]!;
    }
    for (let index = 0; index < cumulativeGapPlatePairs.length; index += 1) {
      cumulativeGapPlatePairs[index] =
        cumulativeGapPlatePairs[index]! + d.continentalGapPlatePairs[index]!;
    }
    cumulativeDiffusionVolumeDeltaKm3 += d.diffusionVolumeDeltaKm3;
    for (let index = 0; index < 4; index += 1) {
      intervalGapClassCells[index] =
        intervalGapClassCells[index]! + d.gapClassCells[index]!;
      cumulativeGapClassCells[index] =
        cumulativeGapClassCells[index]! + d.gapClassCells[index]!;
      intervalGapClassSamples[index] =
        intervalGapClassSamples[index]! + d.gapClassSamples[index]!;
      cumulativeGapClassSamples[index] =
        cumulativeGapClassSamples[index]! + d.gapClassSamples[index]!;
      intervalGapClassContSamples[index] =
        intervalGapClassContSamples[index]! +
        d.gapClassContinentalSamples[index]!;
      cumulativeGapClassContSamples[index] =
        cumulativeGapClassContSamples[index]! +
        d.gapClassContinentalSamples[index]!;
      intervalGapClassContThicknessKm[index] =
        intervalGapClassContThicknessKm[index]! +
        d.gapClassContinentalThicknessKm[index]!;
      cumulativeGapClassContThicknessKm[index] =
        cumulativeGapClassContThicknessKm[index]! +
        d.gapClassContinentalThicknessKm[index]!;
    }
    const diagnosticsRecord = d as unknown as Record<string, number>;
    for (let index = 0; index < counterColumns.length; index += 1) {
      const value = diagnosticsRecord[counterColumns[index]![1]]!;
      intervalCounters[index] = intervalCounters[index]! + value;
      cumulativeCounters[index] = cumulativeCounters[index]! + value;
    }
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const before = previousCrustType[cell]!;
      const after = state.fields.crustType[cell]!;
      if (before === CRUST_CONTINENTAL && after === CRUST_OCEANIC) {
        intervalFieldContToOcean += 1;
        cumulativeFieldContToOcean += 1;
      } else if (before === CRUST_OCEANIC && after === CRUST_CONTINENTAL) {
        intervalFieldOceanToCont += 1;
        cumulativeFieldOceanToCont += 1;
      }
      previousCrustType[cell] = after;
      if (previousPlateId[cell] !== state.fields.plateId[cell]) {
        intervalPlateFlips += 1;
        cumulativePlateFlips += 1;
        previousPlateId[cell] = state.fields.plateId[cell]!;
      }
    }

    if (step % options.interval !== 0 && step !== options.steps) {
      continue;
    }
    printRow(step);
  }
  // Continental gap-fill source summary to stderr (stdout is CSV).
  const pairEntries: { chosen: number; other: number; count: number }[] = [];
  for (let chosen = 0; chosen < state.plates.count; chosen += 1) {
    for (let other = 0; other < state.plates.count; other += 1) {
      const count =
        cumulativeGapPlatePairs[chosen * state.plates.count + other]!;
      if (count > 0) pairEntries.push({ chosen, other, count });
    }
  }
  pairEntries.sort((a, b) => b.count - a.count);
  console.error(
    'gap_class cells/samples/cont_samples/cont_thickness_km ' +
      gapClassNames
        .map(
          (name, index) =>
            `${name}=${cumulativeGapClassCells[index]}/` +
            `${cumulativeGapClassSamples[index]}/` +
            `${cumulativeGapClassContSamples[index]}/` +
            `${cumulativeGapClassContThicknessKm[index]!.toFixed(1)}`,
        )
        .join(' '),
  );
  console.error(
    `cont_gap_source by_type interior=${cumulativeGapByType[0]} ` +
      `rift_divergent=${cumulativeGapByType[1]} ` +
      `divergent_nonqualifying=${cumulativeGapByType[2]} ` +
      `convergent=${cumulativeGapByType[3]} ` +
      `other_boundary=${cumulativeGapByType[4]}`,
  );
  console.error(
    'cont_gap_source category_detail interior/rift/divergent/' +
      'convergent/transform/other_pair_active/no_segment/mixed = ' +
      Array.from(cumulativeGapCategoryDetail).join('/'),
  );
  console.error(
    'cont_gap_source thickness_hist_5km 0-5/.../65-70/>=70 = ' +
      Array.from(cumulativeGapThicknessHist).join('/'),
  );
  console.error(
    'cont_gap_source top_plate_pairs chosen->other:count = ' +
      pairEntries
        .slice(0, 10)
        .map((entry) => `${entry.chosen}->${entry.other}:${entry.count}`)
        .join(' '),
  );
} catch (error) {
  console.error(
    `diagnose failed at step ${state.step} (seed=${options.seed}, n=${options.n}): ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exitCode = 1;
}
