// Convergence (spec 6.4): overlap-loser deletion (subduction,
// continental merge) and arc/collision thickening from the
// convergence-distance field.

import { isConvergentPair } from './boundary.ts';
import {
  CONVERGENCE_NONE,
  CONVERGENCE_OCEANIC_CONTINENTAL,
  CONVERGENCE_OCEANIC_OCEANIC,
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  type SimState,
  type SimulationProcessConfig,
  deleteSample,
  transferContinentalThickness,
} from './state.ts';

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

// Sediment accretion (spec 6.4): before an oceanic sample is
// deleted by subduction, sedimentAccretionFraction of its
// sediment thickness is added to the nearest continental
// sample of the upper plate within
// sedimentAccretionSearchRadiusKm (chord distance, no trig).
// The search BFS-expands over neighbour cells from the deleted
// sample's cell and inspects bucket samples; buckets are
// current here (assign ran earlier this step) and dead samples
// are skipped. Recipient thickness is capped at maxThicknessKm;
// the excess, and the whole amount when no recipient exists
// within the radius (e.g. oceanic-oceanic subduction far from
// any continent), is counted as lost. The recipient cell's
// field thickness is updated in parallel when it belongs to
// the upper plate, matching converge()'s field handling.
// Skipped entirely when the sample carries no sediment, so
// erosion-off runs (sediment always 0) are bit-identical.
function accreteSediment(
  state: SimState,
  sample: number,
  upperPlate: number,
): void {
  const { grid, samples, fields, work, config, diagnostics } = state;
  const amountKm = samples.sediment[sample]! * config.sedimentAccretionFraction;
  if (amountKm <= 0) {
    return;
  }
  const sampleOffset = sample * 3;
  const sx = samples.world[sampleOffset]!;
  const sy = samples.world[sampleOffset + 1]!;
  const sz = samples.world[sampleOffset + 2]!;
  const radiusKm = config.sedimentAccretionSearchRadiusKm;
  const radiusSq = radiusKm * radiusKm;
  const planetRadiusSq = config.radiusKm * config.radiusKm;
  // BFS over cells whose centre is within the radius plus one
  // spacing (a recipient sample in such a cell can still be
  // within the radius of the deleted sample).
  const cellReachKm = radiusKm + grid.meanSpacing * config.radiusKm;
  const cellReachSq = cellReachKm * cellReachKm;
  work.bfsGeneration += 1;
  if (work.bfsGeneration >= 0x7fff_ffff) {
    work.bfsVisitedStamp.fill(0);
    work.bfsGeneration = 1;
  }
  const generation = work.bfsGeneration;
  let head = 0;
  let tail = 0;
  const startCell = samples.cell[sample]!;
  work.bfsVisitedStamp[startCell] = generation;
  work.bfsQueue[tail] = startCell;
  tail += 1;
  let recipient = -1;
  let recipientDistSq = Infinity;
  while (head < tail) {
    const cell = work.bfsQueue[head]!;
    head += 1;
    const bucketStart = work.bucketOffsets[cell]!;
    const bucketEnd = work.bucketOffsets[cell + 1]!;
    for (let slot = bucketStart; slot < bucketEnd; slot += 1) {
      const candidate = work.bucketEntries[slot]!;
      if (
        candidate === sample ||
        samples.alive[candidate] === 0 ||
        samples.plate[candidate] !== upperPlate ||
        samples.crustType[candidate] !== CRUST_CONTINENTAL
      ) {
        continue;
      }
      const offset = candidate * 3;
      const dx = samples.world[offset]! - sx;
      const dy = samples.world[offset + 1]! - sy;
      const dz = samples.world[offset + 2]! - sz;
      const distSq = (dx * dx + dy * dy + dz * dz) * planetRadiusSq;
      if (distSq <= radiusSq && distSq < recipientDistSq) {
        recipientDistSq = distSq;
        recipient = candidate;
      }
    }
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      const neighbor = grid.neighborIndices[edge]!;
      if (work.bfsVisitedStamp[neighbor] === generation) {
        continue;
      }
      const offset = neighbor * 3;
      const dx = grid.positions[offset]! - sx;
      const dy = grid.positions[offset + 1]! - sy;
      const dz = grid.positions[offset + 2]! - sz;
      if ((dx * dx + dy * dy + dz * dz) * planetRadiusSq > cellReachSq) {
        continue;
      }
      work.bfsVisitedStamp[neighbor] = generation;
      work.bfsQueue[tail] = neighbor;
      tail += 1;
    }
  }
  if (recipient < 0) {
    diagnostics.sedimentAccretionLostKm += amountKm;
    return;
  }
  const roomKm = config.maxThicknessKm - samples.thickness[recipient]!;
  const appliedKm = Math.min(amountKm, Math.max(0, roomKm));
  samples.thickness[recipient] = samples.thickness[recipient]! + appliedKm;
  diagnostics.sedimentAccretedKm += appliedKm;
  diagnostics.sedimentAccretionLostKm += amountKm - appliedKm;
  const recipientCell = samples.cell[recipient]!;
  if (
    fields.plateId[recipientCell] === upperPlate &&
    fields.crustType[recipientCell] === CRUST_CONTINENTAL
  ) {
    fields.thickness[recipientCell] = Math.min(
      config.maxThicknessKm,
      fields.thickness[recipientCell]! + appliedKm,
    );
  }
}

export function deleteOverlapLosers(state: SimState): void {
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
        let upperContinentalPlate = -1;
        for (let k = 0; k < continentalPlateCount; k += 1) {
          const continentalPlate = work.candidatePlates[k]!;
          if (
            continentalPlate !== otherPlate &&
            isConvergentPair(state, cell, otherPlate, continentalPlate)
          ) {
            upperContinentalPlate = continentalPlate;
            break;
          }
        }
        if (upperContinentalPlate >= 0) {
          accreteSediment(state, sample, upperContinentalPlate);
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
        accreteSediment(state, sample, ownerPlate);
        diagnostics.deletedOceanicOverlapSamples += 1;
      }
      deleteSample(state, sample);
      diagnostics.deletedOverlapSamples += 1;
    }
  }
}

// Smooth arc kernel (M3 finishing): raised-cosine-shaped polynomial
// (1 - x^2)^2 on |x| < 1, x = (distance - centre) / halfWidth, so
// no trig is needed in the hot path. Peak 1 at the band centre,
// zero at centre +/- halfWidth (100-350 km with the defaults).
export function arcKernel(
  config: SimulationProcessConfig,
  distanceKm: number,
): number {
  const centre = (config.arcInnerKm + config.arcOuterKm) / 2;
  const x = (distanceKm - centre) / config.arcKernelHalfWidthKm;
  if (x <= -1 || x >= 1) return 0;
  const t = 1 - x * x;
  return t * t;
}

export function segmentChordDistanceKm(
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
export function buildConvergenceDistance(state: SimState): void {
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
  let stampedCellCount = 0;
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    if (work.segmentKind[segment] === CONVERGENCE_NONE) {
      continue;
    }
    for (let side = 0; side < 2; side += 1) {
      const cell =
        side === 0 ? work.segmentCellI[segment]! : work.segmentCellJ[segment]!;
      if (work.convergenceStamp[cell] !== generation) {
        work.convergenceStamp[cell] = generation;
        work.convergenceCells[stampedCellCount] = cell;
        stampedCellCount += 1;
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
        if (work.convergenceStamp[neighbor] !== generation) {
          work.convergenceCells[stampedCellCount] = neighbor;
          stampedCellCount += 1;
        }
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

  // convergenceCells holds every stamped cell once, in
  // first-stamp order (collected during seeding/discovery
  // below). The BFS queue itself contains duplicate entries
  // (the Float32 stored hop distance rounds up, so same-hop
  // rediscovery passes the strict-less requeue test) and can
  // overflow its cellCount capacity, dropping late entries;
  // buildMultiSegmentArcDelta has always consumed that queue
  // as-is, so stamped cells missing from it keep stale delta
  // values, which the field loop and arc delta must still see.
  work.convergenceStampedCount = stampedCellCount;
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
    work.convergenceDeltaUpperPlate[cell] = work.segmentUpperPlate[segment]!;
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
        if (
          distanceKm >= config.arcInnerKm &&
          distanceKm <= config.arcOuterKm
        ) {
          delta = config.arcThickeningKmPerMyrPerCmYr * vn * config.dtMyr;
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

export function buildMultiSegmentArcDelta(
  state: SimState,
  stampedCount: number,
  spacingKm: number,
): void {
  const { grid, work, config } = state;
  const candidates = work.convergenceCandidates;
  const candidateDistSq = work.convergenceCandidateDistSq;
  // Only stamped cells' candidate slots are ever read (the
  // parent chain stays within the stamped set), so clear
  // those instead of the whole cellCount * 4 buffer (M5.5).
  for (let index = 0; index < stampedCount; index += 1) {
    const base = work.bfsQueue[index]! * 4;
    candidates[base] = -1;
    candidates[base + 1] = -1;
    candidates[base + 2] = -1;
    candidates[base + 3] = -1;
  }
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
        candidateDistSq[base + slot] = (dx * dx + dy * dy + dz * dz) * radiusSq;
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
// Sediment accretion (30%, spec 6.4) happens in
// deleteOverlapLosers above, before subduction deletion.
// Oceanic samples only thicken in the island-arc case
// (oceanic-oceanic, upper plate); oceanic crust on the upper plate
// of an oceanic-continental boundary stays 7 km (M3 finishing).
export function converge(state: SimState): void {
  const { samples, fields, work, config } = state;
  buildConvergenceDistance(state);

  const convergenceStamp = work.convergenceStamp;
  const convergenceGeneration = work.convergenceGeneration;
  const convergenceDeltaKm = work.convergenceDeltaKm;
  const convergenceDeltaKind = work.convergenceDeltaKind;
  const convergenceDeltaUpperPlate = work.convergenceDeltaUpperPlate;
  const aliveList = samples.aliveList;
  const sampleCell = samples.cell;
  const samplePlate = samples.plate;
  const sampleCrustType = samples.crustType;
  const sampleThickness = samples.thickness;
  const sampleAge = samples.age;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = aliveList[index]!;
    const cell = sampleCell[sample]!;
    if (convergenceStamp[cell] !== convergenceGeneration) {
      continue;
    }
    const delta = convergenceDeltaKm[cell]!;
    if (delta <= 0) {
      continue;
    }
    const kind = convergenceDeltaKind[cell]!;
    if (samplePlate[sample] !== convergenceDeltaUpperPlate[cell]!) {
      continue;
    }
    if (
      sampleCrustType[sample] === CRUST_OCEANIC &&
      kind !== CONVERGENCE_OCEANIC_OCEANIC
    ) {
      continue;
    }
    const thicknessBefore = sampleThickness[sample]!;
    sampleThickness[sample] = Math.min(
      config.maxThicknessKm,
      thicknessBefore + delta,
    );
    if (sampleCrustType[sample] === CRUST_CONTINENTAL) {
      const applied = sampleThickness[sample]! - thicknessBefore;
      state.diagnostics.arcThickeningContinentalKm += applied;
      state.diagnostics.continentalThicknessCapTruncationKm += delta - applied;
    }
    if (
      kind === CONVERGENCE_OCEANIC_OCEANIC &&
      sampleCrustType[sample] === CRUST_OCEANIC &&
      sampleThickness[sample]! > config.islandArcContinentalThresholdKm
    ) {
      sampleCrustType[sample] = CRUST_CONTINENTAL;
      sampleAge[sample] = 0;
      state.diagnostics.islandArcContinentalizedSamples += 1;
      state.diagnostics.islandArcContinentalizedThicknessKm +=
        sampleThickness[sample]!;
    }
  }

  if (!config.fieldConvergenceThickeningEnabled) {
    return;
  }
  // Stamped cells only; each cell's update is independent,
  // so BFS order gives the same fields as the cell scan.
  for (let index = 0; index < work.convergenceStampedCount; index += 1) {
    const cell = work.convergenceCells[index]!;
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
