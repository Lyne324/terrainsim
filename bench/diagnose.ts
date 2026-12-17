// Long-run crust-balance diagnostics (M3 repairs 1 and 2).
// Usage:
//   npx tsx bench/diagnose.ts --n 6 --steps 300 --seed 1
// Defaults: --n 6 --steps 300 --seed 1.
// Records every step; prints a step-0 row, then one CSV row every 10
// steps (and a final row if steps is not a multiple of 10). Columns:
//   *_interval10   sum over the last 10 steps (the reported interval)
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
}

function readOptions(args: string[]): DiagnoseOptions {
  const options: DiagnoseOptions = { n: 6, steps: 300, seed: 1 };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (key !== '--n' && key !== '--steps' && key !== '--seed') {
      throw new Error(`Unknown diagnose argument: ${key}`);
    }
    const value = Number(args[index + 1]);
    if (!Number.isFinite(value)) {
      throw new Error(`Expected a numeric value after ${key}`);
    }
    if (key === '--n') options.n = value;
    if (key === '--steps') options.steps = value;
    if (key === '--seed') options.seed = value;
    index += 1;
  }
  if (
    !Number.isInteger(options.n) ||
    options.n < 5 ||
    options.n > 8 ||
    !Number.isInteger(options.steps) ||
    options.steps < 1 ||
    !Number.isInteger(options.seed) ||
    options.seed < 0 ||
    options.seed > 0xffff_ffff
  ) {
    throw new RangeError('n must be 5-8; steps and seed must be valid');
  }
  return options;
}

interface ComponentStats {
  fragmentedFraction: number;
  isolatedComponents: number;
  isolatedCells: number;
  isolatedLt10Components: number;
  isolatedLt10Cells: number;
}

function componentStats(
  state: SimState,
  visited: Uint8Array,
  queue: Int32Array,
  largest: Int32Array,
  componentSizes: Int32Array,
  componentPlates: Int32Array,
): ComponentStats {
  const { grid, fields, plates } = state;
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
    componentCount += 1;
    if (tail > largest[plate]!) largest[plate] = tail;
  }
  // A plate's largest component is not isolated; if two components
  // tie for largest, only the first (in scan order) is the main one.
  const mainSeen = new Uint8Array(plates.count);
  let isolatedComponents = 0;
  let isolatedCells = 0;
  let isolatedLt10Components = 0;
  let isolatedLt10Cells = 0;
  for (let index = 0; index < componentCount; index += 1) {
    const plate = componentPlates[index]!;
    const size = componentSizes[index]!;
    if (size === largest[plate] && mainSeen[plate] === 0) {
      mainSeen[plate] = 1;
      continue;
    }
    isolatedComponents += 1;
    isolatedCells += size;
    if (size < 10) {
      isolatedLt10Components += 1;
      isolatedLt10Cells += size;
    }
  }
  return {
    fragmentedFraction: isolatedCells / grid.cellCount,
    isolatedComponents,
    isolatedCells,
    isolatedLt10Components,
    isolatedLt10Cells,
  };
}

const options = readOptions(process.argv.slice(2));
const grid = createSphereGrid(options.n);
const initial = generateInitialState(
  grid,
  DEFAULT_INITIAL_GENERATION_CONFIG,
  options.seed,
);
const state = createSimState(initial, grid, {}, options.seed);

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
];
const intervalCounters = new Float64Array(counterColumns.length);
const cumulativeCounters = new Float64Array(counterColumns.length);
let intervalFieldContToOcean = 0;
let intervalFieldOceanToCont = 0;
let cumulativeFieldContToOcean = 0;
let cumulativeFieldOceanToCont = 0;

const header = [
  'seed',
  'n',
  'step',
  'time_myr',
  'deleted_subduction_interval10',
  'added_gap_interval10',
  'added_young_gap_interval10',
  'added_divergent_band_interval10',
  'added_resample_interval10',
  'thinned_interval10',
  'skipped_capacity_interval10',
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
    `${name}_interval10`,
    `${name}_cumulative`,
  ]),
  'field_cont_to_ocean_interval10',
  'field_cont_to_ocean_cumulative',
  'field_ocean_to_cont_interval10',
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
  'plate_id_flips_interval10',
  'plate_id_flips_cumulative',
  'continental_sample_density',
  'oceanic_sample_density',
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
  let continentalSamples = 0;
  let continentalThicknessSum = 0;
  densityCounts.fill(0);
  for (let index = 0; index < state.samples.aliveCount; index += 1) {
    const sample = state.samples.aliveList[index]!;
    const densityCell = state.samples.cell[sample]!;
    densityCounts[densityCell] = densityCounts[densityCell]! + 1;
    if (state.samples.crustType[sample] === CRUST_CONTINENTAL) {
      continentalSamples += 1;
      continentalThicknessSum += state.samples.thickness[sample]!;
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
}

try {
  printRow(0);
  for (let step = 1; step <= options.steps; step += 1) {
    stepSimulation(state);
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

    if (step % 10 !== 0 && step !== options.steps) {
      continue;
    }
    printRow(step);
  }
} catch (error) {
  console.error(
    `diagnose failed at step ${state.step} (seed=${options.seed}, n=${options.n}): ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exitCode = 1;
}
