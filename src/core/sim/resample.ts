// Sample-density control (spec 6.2): thinning crowded cells
// and the periodic resample that keeps sample density near
// one per cell.

import { buildBuckets } from './assign.ts';
import {
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  type SimState,
  addSample,
  deleteSample,
  transferContinentalThickness,
} from './state.ts';

// Thins cells holding at least the crowding threshold of alive samples,
// keeping the nearest sample of each plate present (assumption: the
// literal "keep only the nearest" would erase a second plate's
// presence in an overlap cell). Assumes buckets are current.
export function thinCrowdedCells(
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
    grid.cellCount === 0 ? 0 : (state.step * 2654435761) % grid.cellCount;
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
export function densityTargetAliveCount(state: SimState): number {
  return Math.min(
    state.samples.capacity,
    Math.floor(state.config.sampleDensityTarget * state.grid.cellCount),
  );
}

// Capacity guard (M3 repair): at or above the configured usage ratio,
// force-thin crowded cells (lower threshold) to free sample slots.
// Returns true when forced thinning ran.
export function forceThinIfCapacityHigh(state: SimState): boolean {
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

// Accumulates same-plate samples from one bucket into the resample
// scratch sums (weight, thickness, age, volcanic, sediment, then
// oceanic weight/age/thickness, continental thickness, and the
// crust-specific volcanic/sediment sums at indices 9-12 used
// since the M4 final fix so interpolation does not mix
// sea-floor sediment into recreated continental crust).
export function considerResampleBucket(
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
      work.resampleSums[11] =
        work.resampleSums[11]! + weight * samples.volcanic[sample]!;
      work.resampleSums[12] =
        work.resampleSums[12]! + weight * samples.sediment[sample]!;
    } else {
      work.resampleSums[8] =
        work.resampleSums[8]! + weight * samples.thickness[sample]!;
      work.resampleSums[9] =
        work.resampleSums[9]! + weight * samples.volcanic[sample]!;
      work.resampleSums[10] =
        work.resampleSums[10]! + weight * samples.sediment[sample]!;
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
export function resample(state: SimState): void {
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
    grid.cellCount === 0 ? 0 : (state.step * 2246822519) % grid.cellCount;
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
    if (samples.freeCount === 0 || samples.aliveCount >= densityCeiling) {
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
    // Crust-matched volcanic/sediment (M4 final fix), falling
    // back to the field value only when no same-plate sample
    // was in range at all; with samples of the other crust type
    // only, the recreated crust starts with none of either.
    const volcanic =
      crustType === CRUST_CONTINENTAL
        ? continentalWeightSum > 0
          ? work.resampleSums[9]! / continentalWeightSum
          : weightSum > 0
            ? 0
            : fields.volcanic[cell]!
        : work.resampleSums[5]! > 0
          ? work.resampleSums[11]! / work.resampleSums[5]!
          : weightSum > 0
            ? 0
            : fields.volcanic[cell]!;
    const sediment =
      crustType === CRUST_CONTINENTAL
        ? continentalWeightSum > 0
          ? work.resampleSums[10]! / continentalWeightSum
          : weightSum > 0
            ? 0
            : fields.sediment[cell]!
        : work.resampleSums[5]! > 0
          ? work.resampleSums[12]! / work.resampleSums[5]!
          : weightSum > 0
            ? 0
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
