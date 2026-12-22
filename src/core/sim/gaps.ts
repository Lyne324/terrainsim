// Gap cells (spec 6.2/6.3): classification into density holes
// and boundary gaps versus true divergence, filling by
// interpolation or new crust, and rift-margin thinning.

import { finalizeBoundarySegments, recordBoundaryEdge } from './boundary.ts';
import { densityTargetAliveCount, thinCrowdedCells } from './resample.ts';
import {
  BOUNDARY_DIVERGENT,
  CELL_ASSIGNED,
  CELL_GAP,
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  GAP_CLASS_BOUNDARY_INTERPOLATION,
  GAP_CLASS_HOLE,
  GAP_CLASS_TRUE_DIVERGENCE_OCEANIC,
  GAP_CLASS_TRUE_DIVERGENCE_RIFT,
  type SimState,
  addSample,
} from './state.ts';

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
export function classifyGapCells(state: SimState): void {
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
          work.facingNearestDistSq[f]! < work.facingNearestDistSq[first]!);
      if (better) {
        second = first;
        first = f;
      } else if (
        second < 0 ||
        work.facingCellCount[f]! > work.facingCellCount[second]! ||
        (work.facingCellCount[f]! === work.facingCellCount[second]! &&
          work.facingNearestDistSq[f]! < work.facingNearestDistSq[second]!)
      ) {
        second = f;
      }
    }
    // Order so A is the nearer plate (interpolation / new-crust
    // owner), B the other facing plate.
    let facingA = first;
    let facingB = second;
    if (
      work.facingNearestDistSq[facingB]! < work.facingNearestDistSq[facingA]!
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
        if (!(
          (plateI === plateA && plateJ === plateB) ||
          (plateI === plateB && plateJ === plateA)
        )) {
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
        vnCmYr = (dvx * nx + dvy * ny + dvz * nz) / config.kmPerMyrPerCmYr;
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
// over oceanic samples, volcanic/sediment IDW over samples of
// the created crust type only (M4 final fix: mixing sea-floor
// sediment from oceanic samples into recreated continental
// crust was a measured source of thick continental sediment).
// Falls back to the nearest plate sample in range regardless of
// radius, then to the nearest determined cell's field values.
// Results are written into work.resampleSums as
// [crustType, thickness, age, volcanic, sediment, originTime,
//  nearestSample] (scratch reuse; resample refills it later).
export function interpolateGapCrust(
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
    config.idwEpsilonSpacingSquaredFactor * grid.meanSpacing * grid.meanSpacing;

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
  let continentalVolcanicSum = 0;
  let continentalSedimentSum = 0;
  let oceanicVolcanicSum = 0;
  let oceanicSedimentSum = 0;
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
      if (samples.alive[sample] === 0 || samples.plate[sample] !== plate) {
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
      if (samples.crustType[sample] === CRUST_CONTINENTAL) {
        continentalWeightSum += weight;
        continentalThicknessSum += weight * samples.thickness[sample]!;
        continentalVolcanicSum += weight * samples.volcanic[sample]!;
        continentalSedimentSum += weight * samples.sediment[sample]!;
      } else {
        oceanicWeightSum += weight;
        oceanicThicknessSum += weight * samples.thickness[sample]!;
        oceanicAgeSum += weight * samples.age[sample]!;
        oceanicVolcanicSum += weight * samples.volcanic[sample]!;
        oceanicSedimentSum += weight * samples.sediment[sample]!;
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
      crustType === CRUST_CONTINENTAL ? 0 : oceanicAgeSum / oceanicWeightSum;
    sums[3] =
      crustType === CRUST_CONTINENTAL
        ? continentalVolcanicSum / continentalWeightSum
        : oceanicVolcanicSum / oceanicWeightSum;
    sums[4] =
      crustType === CRUST_CONTINENTAL
        ? continentalSedimentSum / continentalWeightSum
        : oceanicSedimentSum / oceanicWeightSum;
    sums[5] = samples.originTimeMyr[nearestSample]!;
    sums[6] = nearestSample;
  } else if (fallbackSample >= 0) {
    sums[0] = samples.crustType[fallbackSample]!;
    sums[1] = samples.thickness[fallbackSample]!;
    sums[2] = sums[0] === CRUST_CONTINENTAL ? 0 : samples.age[fallbackSample]!;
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
export function thinRiftMargins(state: SimState): void {
  const { grid, fields, samples, work, config, diagnostics } = state;
  const spacingKm = grid.meanSpacing * config.radiusKm;
  // Reuse the diffusion delta buffer as per-cell rift opening
  // scratch (diffusion refills it later in the step).
  const openingByCell = work.diffusionDeltaKm;
  openingByCell.fill(0);
  let anyRift = false;
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    if (work.segmentType[segment] !== BOUNDARY_DIVERGENT) {
      continue;
    }
    // Length gate, bypassed for boundaries created by a
    // continental-rift split (M5 stage (4)).
    const segmentPlateI = work.segmentPlateI[segment]!;
    const segmentPlateJ = work.segmentPlateJ[segment]!;
    const riftQualified =
      state.riftQualifiedPairs[
        segmentPlateI * state.plates.capacity + segmentPlateJ
      ] === 1;
    if (
      !riftQualified &&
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

export function fillGaps(state: SimState): void {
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
      // assign a nominal oceanic cell on the first active plate
      // (plate 0 may have merged away, M5 stage (3)) and count
      // the skip.
      let fallbackPlate = 0;
      while (
        fallbackPlate < state.plates.count &&
        state.plates.active[fallbackPlate] !== 1
      ) {
        fallbackPlate += 1;
      }
      fields.plateId[gapCell] = fallbackPlate;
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
          config.riftMinDivergentBoundaryLengthKm ||
        (work.gapPlateA[g]! >= 0 &&
          work.gapPlateB[g]! >= 0 &&
          state.riftQualifiedPairs[
            work.gapPlateA[g]! * state.plates.capacity + work.gapPlateB[g]!
          ] === 1);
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
          diagnostics.gapClassContinentalThicknessKm[gapClass]! + thickness;
      }
      if (gapClass === GAP_CLASS_TRUE_DIVERGENCE_OCEANIC || riftOceanized) {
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
        const pairIndex = plate * state.plates.count + work.gapPlateB[g]!;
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
