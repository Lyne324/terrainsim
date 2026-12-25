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
  const aliveList = samples.aliveList;
  const world = samples.world;
  const sampleCell = samples.cell;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = aliveList[index]!;
    const offset = sample * 3;
    const x = world[offset]!;
    const y = world[offset + 1]!;
    const z = world[offset + 2]!;
    let cell = sampleCell[sample]!;
    const cellOffset = cell * 3;
    let bestDot =
      positions[cellOffset]! * x +
      positions[cellOffset + 1]! * y +
      positions[cellOffset + 2]! * z;
    for (;;) {
      let bestCell = cell;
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
    sampleCell[sample] = cell;
  }
}

// (c) Cell -> samples CSR by counting sort, buffers reused.
export function buildBuckets(state: SimState): void {
  const { grid, samples, work } = state;
  const bucketCounts = work.bucketCounts;
  const bucketOffsets = work.bucketOffsets;
  const bucketCursor = work.bucketCursor;
  const bucketEntries = work.bucketEntries;
  const aliveList = samples.aliveList;
  const sampleCell = samples.cell;
  bucketCounts.fill(0);
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const cell = sampleCell[aliveList[index]!]!;
    bucketCounts[cell] = bucketCounts[cell]! + 1;
  }
  let running = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    bucketOffsets[cell] = running;
    bucketCursor[cell] = running;
    running += bucketCounts[cell]!;
  }
  bucketOffsets[grid.cellCount] = running;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = aliveList[index]!;
    const cell = sampleCell[sample]!;
    const slot = bucketCursor[cell]!;
    bucketEntries[slot] = sample;
    bucketCursor[cell] = slot + 1;
  }
}

// (d) Per-cell judgement from self + neighbour buckets within r_s.
//
// M5.5 performance: the IDW weight is computed once per
// candidate during the bucket scan and reused by the
// ownership and attribute sums (the ownership term is the
// same division when the continental factor is 1 or the
// sample is oceanic). Only the attribute sums the cell's
// branch actually reads are accumulated; every kept sum adds
// the same terms in candidate order as before, so results
// are bit-identical. The branch is known before the sums:
// a continental sample in the cell implies a positive
// continental weight sum, and the assigned sample's crust
// decides the rest (its own candidate makes the matching
// assigned-crust weight sum positive, so the old zero-sum
// fallbacks were unreachable). Single-plate cells (the vast
// majority) accumulate ownership and attributes in one pass.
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
  const sampleCrustType = samples.crustType;
  const sampleThickness = samples.thickness;
  const sampleAge = samples.age;
  const sampleVolcanic = samples.volcanic;
  const sampleSediment = samples.sediment;
  const plateCandidateStamp = work.plateCandidateStamp;
  const plateCandidateSlot = work.plateCandidateSlot;
  const candidatePlates = work.candidatePlates;
  const candidateBestSample = work.candidateBestSample;
  const candidateBestDistSq = work.candidateBestDistSq;
  const candidateIndices = work.candidateIndices;
  const candidateDistSq = work.candidateDistSq;
  const candidateWeights = work.candidateWeights;
  const candidateWeightSum = work.candidateWeightSum;
  const cellKind = work.cellKind;
  const cellSample = work.cellSample;
  const gapCells = work.gapCells;
  const overlapCells = work.overlapCells;
  const fieldPlateId = fields.plateId;
  const fieldCrustType = fields.crustType;
  const fieldThickness = fields.thickness;
  const fieldAge = fields.age;
  const fieldVolcanic = fields.volcanic;
  const fieldSediment = fields.sediment;
  const continentalFactor = config.continentalOwnershipWeightFactor;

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
    let lastPlate = -1;
    let lastFound = -1;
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
        // Read back the Float32-rounded distance: the sums have
        // always divided by that stored value, not the Float64
        // distance computed here.
        candidateWeights[candidateCount] =
          1 / (candidateDistSq[candidateCount]! + idwEpsilon);
        candidateCount += 1;
        if (k < 0 && sampleCrustType[sample] === CRUST_CONTINENTAL) {
          hasContinentalInCell = true;
        }
        const plate = samplePlate[sample]!;
        let found: number;
        if (plate === lastPlate) {
          found = lastFound;
        } else if (plateCandidateStamp[plate] === stamp) {
          found = plateCandidateSlot[plate]!;
          lastPlate = plate;
          lastFound = found;
        } else {
          found = distinctCount;
          distinctCount += 1;
          plateCandidateStamp[plate] = stamp;
          plateCandidateSlot[plate] = found;
          candidatePlates[found] = plate;
          candidateBestSample[found] = sample;
          candidateBestDistSq[found] = distSq;
          lastPlate = plate;
          lastFound = found;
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
      cellKind[cell] = CELL_GAP;
      cellSample[cell] = -1;
      gapCells[work.gapCellCount] = cell;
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
    //
    // Continuous attributes: inverse-distance weighting over the
    // assigned plate's samples within r_s. plateId: kernel-weighted
    // majority. crustType: continental when a continental sample
    // belongs to the cell (thickness/age then from continental
    // candidates), else the nearest sample of the assigned plate.
    // Without this, protected continental samples advancing over
    // oceanic crust did not register as continental area until
    // ownership flipped, and continental area fell 25-47% over
    // 300 steps at n=6 in diagnosis. Volcanic/sediment IDW is
    // crust-matched (M4 final fix): only the field crust type's
    // samples contribute. Diagnosis showed thick sediment on
    // continental field cells was dominated by same-plate oceanic
    // samples carrying sea-floor sediment into the continental
    // cell's IDW (and symmetrically continental sediment could
    // lift oceanic cells); thickness and age were already
    // crust-specific for the same reason. Oceanic field thickness
    // comes from oceanic samples only: mixing continental
    // thickness into the IDW made oceanic cells up to ~44 km
    // thick in diagnosis (e.g. an age-163 Myr cell at 8.0 km).
    // Island-arc oceanic samples above 7 km are the one
    // legitimate exception and still contribute there.
    let assigned = 0;
    let weightSum = 0;
    let thicknessSum = 0;
    let assignedContinentalWeightSum = 0;
    let continentalVolcanicSum = 0;
    let continentalSedimentSum = 0;
    let continentalWeightSum = 0;
    let continentalThicknessSum = 0;
    let oceanicWeightSum = 0;
    let oceanicAgeSum = 0;
    let oceanicThicknessSum = 0;
    let oceanicVolcanicSum = 0;
    let oceanicSedimentSum = 0;

    if (distinctCount === 1) {
      const assignedPlate = candidatePlates[0]!;
      const mode = hasContinentalInCell
        ? 0
        : sampleCrustType[candidateBestSample[0]!] === CRUST_CONTINENTAL
          ? 2
          : 1;
      let ownershipSum = 0;
      for (let c = 0; c < candidateCount; c += 1) {
        const sample = candidateIndices[c]!;
        const weight = candidateWeights[c]!;
        const crust = sampleCrustType[sample]!;
        ownershipSum +=
          continentalFactor === 1 || crust !== CRUST_CONTINENTAL
            ? weight
            : continentalFactor / (candidateDistSq[c]! + idwEpsilon);
        if (mode === 0) {
          if (crust === CRUST_CONTINENTAL) {
            continentalWeightSum += weight;
            continentalThicknessSum += weight * sampleThickness[sample]!;
            if (samplePlate[sample] === assignedPlate) {
              assignedContinentalWeightSum += weight;
              continentalVolcanicSum += weight * sampleVolcanic[sample]!;
              continentalSedimentSum += weight * sampleSediment[sample]!;
            }
          }
        } else if (mode === 1) {
          if (
            samplePlate[sample] === assignedPlate &&
            crust === CRUST_OCEANIC
          ) {
            oceanicWeightSum += weight;
            oceanicAgeSum += weight * sampleAge[sample]!;
            oceanicThicknessSum += weight * sampleThickness[sample]!;
            oceanicVolcanicSum += weight * sampleVolcanic[sample]!;
            oceanicSedimentSum += weight * sampleSediment[sample]!;
          }
        } else if (samplePlate[sample] === assignedPlate) {
          weightSum += weight;
          thicknessSum += weight * sampleThickness[sample]!;
          if (crust === CRUST_CONTINENTAL) {
            assignedContinentalWeightSum += weight;
            continentalVolcanicSum += weight * sampleVolcanic[sample]!;
            continentalSedimentSum += weight * sampleSediment[sample]!;
          }
        }
      }
      candidateWeightSum[0] = ownershipSum;
    } else {
      for (let d = 0; d < distinctCount; d += 1) {
        candidateWeightSum[d] = 0;
      }
      for (let c = 0; c < candidateCount; c += 1) {
        const sample = candidateIndices[c]!;
        const slot = plateCandidateSlot[samplePlate[sample]!]!;
        const weight = candidateWeights[c]!;
        candidateWeightSum[slot] =
          candidateWeightSum[slot]! +
          (continentalFactor === 1 ||
          sampleCrustType[sample] !== CRUST_CONTINENTAL
            ? weight
            : continentalFactor / (candidateDistSq[c]! + idwEpsilon));
      }
      for (let d = 1; d < distinctCount; d += 1) {
        if (
          candidateWeightSum[d]! > candidateWeightSum[assigned]! ||
          (candidateWeightSum[d]! === candidateWeightSum[assigned]! &&
            candidatePlates[d]! < candidatePlates[assigned]!)
        ) {
          assigned = d;
        }
      }
      const assignedPlate = candidatePlates[assigned]!;
      const mode = hasContinentalInCell
        ? 0
        : sampleCrustType[candidateBestSample[assigned]!] ===
            CRUST_CONTINENTAL
          ? 2
          : 1;
      for (let c = 0; c < candidateCount; c += 1) {
        const sample = candidateIndices[c]!;
        const weight = candidateWeights[c]!;
        const crust = sampleCrustType[sample]!;
        if (mode === 0) {
          if (crust === CRUST_CONTINENTAL) {
            continentalWeightSum += weight;
            continentalThicknessSum += weight * sampleThickness[sample]!;
            if (samplePlate[sample] === assignedPlate) {
              assignedContinentalWeightSum += weight;
              continentalVolcanicSum += weight * sampleVolcanic[sample]!;
              continentalSedimentSum += weight * sampleSediment[sample]!;
            }
          }
        } else if (mode === 1) {
          if (
            samplePlate[sample] === assignedPlate &&
            crust === CRUST_OCEANIC
          ) {
            oceanicWeightSum += weight;
            oceanicAgeSum += weight * sampleAge[sample]!;
            oceanicThicknessSum += weight * sampleThickness[sample]!;
            oceanicVolcanicSum += weight * sampleVolcanic[sample]!;
            oceanicSedimentSum += weight * sampleSediment[sample]!;
          }
        } else if (samplePlate[sample] === assignedPlate) {
          weightSum += weight;
          thicknessSum += weight * sampleThickness[sample]!;
          if (crust === CRUST_CONTINENTAL) {
            assignedContinentalWeightSum += weight;
            continentalVolcanicSum += weight * sampleVolcanic[sample]!;
            continentalSedimentSum += weight * sampleSediment[sample]!;
          }
        }
      }
    }
    const assignedPlate = candidatePlates[assigned]!;
    const assignedSample = candidateBestSample[assigned]!;

    if (distinctCount >= 2) {
      cellKind[cell] = CELL_OVERLAP;
      diagnostics.overlapCells += 1;
      // Loser deletion is deferred until after boundary
      // classification (see deleteOverlapLosers): deleting here
      // unconditionally would erode crust at divergent and transform
      // boundaries too, contradicting 6.4 (transform: no crust
      // gain/loss). Assumption in the report.
      overlapCells[work.overlapCellCount] = cell;
      work.overlapCellCount += 1;
    } else {
      cellKind[cell] = CELL_ASSIGNED;
    }

    fieldPlateId[cell] = assignedPlate;
    if (hasContinentalInCell) {
      fieldCrustType[cell] = CRUST_CONTINENTAL;
      fieldThickness[cell] = continentalThicknessSum / continentalWeightSum;
      // Continental age is always 0; oceanic age never mixes in.
      fieldAge[cell] = 0;
    } else {
      fieldCrustType[cell] = sampleCrustType[assignedSample]!;
      fieldThickness[cell] =
        fieldCrustType[cell] === CRUST_OCEANIC
          ? oceanicThicknessSum / oceanicWeightSum
          : thicknessSum / weightSum;
      fieldAge[cell] =
        fieldCrustType[cell] === CRUST_CONTINENTAL
          ? 0
          : oceanicAgeSum / oceanicWeightSum;
    }
    if (fieldCrustType[cell] === CRUST_CONTINENTAL) {
      fieldVolcanic[cell] =
        assignedContinentalWeightSum > 0
          ? continentalVolcanicSum / assignedContinentalWeightSum
          : 0;
      fieldSediment[cell] =
        assignedContinentalWeightSum > 0
          ? continentalSedimentSum / assignedContinentalWeightSum
          : 0;
    } else {
      fieldVolcanic[cell] = oceanicVolcanicSum / oceanicWeightSum;
      fieldSediment[cell] = oceanicSedimentSum / oceanicWeightSum;
    }
    cellSample[cell] = assignedSample;
  }
}
