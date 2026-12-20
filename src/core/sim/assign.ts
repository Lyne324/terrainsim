// Cell assignment (spec 6.2): nearest-cell hints, spatial
// buckets, and per-cell ownership with gap/overlap detection.

import {
  CELL_ASSIGNED,
  CELL_GAP,
  CELL_OVERLAP,
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  type SimState,
} from './state.ts';

// (b) Owning cell per sample, hill-climbing the neighbour graph
// from the previous cell (same algorithm as grid.findNearestCell,
// inlined without validation for the hot path).
export function updateSampleCells(state: SimState): void {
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
export function buildBuckets(state: SimState): void {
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

// (d) Per-cell judgement from self + neighbour buckets within r_s.
export function assignCells(state: SimState): void {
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
    // Volcanic/sediment IDW is crust-matched (M4 final fix):
    // sums are kept per crust type and only the field crust
    // type's samples contribute. Diagnosis showed thick
    // sediment on continental field cells was dominated by
    // same-plate oceanic samples carrying sea-floor sediment
    // into the continental cell's IDW (and symmetrically
    // continental sediment could lift oceanic cells); thickness
    // and age were already crust-specific for the same reason.
    let continentalVolcanicSum = 0;
    let continentalSedimentSum = 0;
    let oceanicVolcanicSum = 0;
    let oceanicSedimentSum = 0;
    let assignedContinentalWeightSum = 0;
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
      if (samples.crustType[sample] === CRUST_CONTINENTAL) {
        assignedContinentalWeightSum += weight;
        continentalVolcanicSum += weight * samples.volcanic[sample]!;
        continentalSedimentSum += weight * samples.sediment[sample]!;
      } else {
        oceanicVolcanicSum += weight * samples.volcanic[sample]!;
        oceanicSedimentSum += weight * samples.sediment[sample]!;
      }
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
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      fields.volcanic[cell] =
        assignedContinentalWeightSum > 0
          ? continentalVolcanicSum / assignedContinentalWeightSum
          : 0;
      fields.sediment[cell] =
        assignedContinentalWeightSum > 0
          ? continentalSedimentSum / assignedContinentalWeightSum
          : 0;
    } else {
      fields.volcanic[cell] =
        oceanicWeightSum > 0 ? oceanicVolcanicSum / oceanicWeightSum : 0;
      fields.sediment[cell] =
        oceanicWeightSum > 0 ? oceanicSedimentSum / oceanicWeightSum : 0;
    }
    work.cellSample[cell] = assignedSample;
  }
}
