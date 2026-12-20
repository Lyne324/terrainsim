// Boundary segments and classification (spec 5.3(a), 6.1):
// segment v_n with PCA smoothing, convergent/divergent/
// transform labelling, and the majority filter for isolated
// plateId fragments.

import {
  BOUNDARY_CONVERGENT,
  BOUNDARY_DIVERGENT,
  BOUNDARY_INTERIOR,
  BOUNDARY_TRANSFORM,
  CELL_GAP,
  CONVERGENCE_CONTINENTAL_CONTINENTAL,
  CONVERGENCE_NONE,
  CONVERGENCE_OCEANIC_CONTINENTAL,
  CONVERGENCE_OCEANIC_OCEANIC,
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  type SimState,
} from './state.ts';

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
export function majorityFilter(state: SimState): void {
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
        fields.crustType[cell] === CRUST_CONTINENTAL ? 0 : fields.age[source]!;
      fields.volcanic[cell] = fields.volcanic[source]!;
      fields.sediment[cell] = fields.sediment[source]!;
    }
    work.cellSample[cell] = -1;
    diagnostics.majorityFilteredCells += 1;
  }
}

export function boundaryPriority(type: number): number {
  return type === BOUNDARY_CONVERGENT
    ? 3
    : type === BOUNDARY_DIVERGENT
      ? 2
      : type === BOUNDARY_TRANSFORM
        ? 1
        : 0;
}

export function mergeBoundaryType(
  state: SimState,
  cell: number,
  type: number,
): void {
  const current = state.fields.boundaryType[cell]!;
  if (boundaryPriority(type) > boundaryPriority(current)) {
    state.fields.boundaryType[cell] = type;
  }
}

export function markConvergentPair(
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

export function isConvergentPair(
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

// Records one inter-plate edge (5.3a): midpoint, tangent-plane normal
// from cell i to j, and raw v_n = (v_i - v_j) . n in cm/yr. The
// segment type is decided later from the smoothed v_n (see
// finalizeBoundarySegments).
export function recordBoundaryEdge(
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
/**
 * PCA-smoothed segment normal; returns false (and writes the
 * raw normal) when smoothing is off or degenerate, matching
 * the raw-v_n fallbacks classification has always used.
 */
export function smoothedSegmentNormal(
  state: SimState,
  segment: number,
  out: Float32Array | Float64Array,
  outOffset: number,
): boolean {
  const { work, config } = state;
  const segmentOffset0 = segment * 3;
  const writeRaw = (): void => {
    out[outOffset] = work.segmentNormal[segmentOffset0]!;
    out[outOffset + 1] = work.segmentNormal[segmentOffset0 + 1]!;
    out[outOffset + 2] = work.segmentNormal[segmentOffset0 + 2]!;
  };
  const depthLimit = config.boundaryNormalSmoothingDepth;
  if (depthLimit === 0) {
    writeRaw();
    return false;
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
    writeRaw();
    return false;
  }
  meanA /= weightSum;
  meanB /= weightSum;
  covAA = covAA / weightSum - meanA * meanA;
  covAB = covAB / weightSum - meanA * meanB;
  covBB = covBB / weightSum - meanB * meanB;
  if (covAA + covBB === 0) {
    writeRaw();
    return false;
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
    writeRaw();
    return false;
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
  out[outOffset] = nx;
  out[outOffset + 1] = ny;
  out[outOffset + 2] = nz;
  return true;
}

const smoothedNormalScratch = new Float64Array(3);

export function smoothedVnCmYr(state: SimState, segment: number): number {
  const { work, config } = state;
  if (config.boundaryNormalSmoothingDepth === 0) {
    return work.segmentRawVnCmYr[segment]!;
  }
  smoothedSegmentNormal(state, segment, smoothedNormalScratch, 0);
  const segmentOffset = segment * 3;
  return (
    (work.segmentVelocityDiff[segmentOffset]! * smoothedNormalScratch[0]! +
      work.segmentVelocityDiff[segmentOffset + 1]! *
        smoothedNormalScratch[1]! +
      work.segmentVelocityDiff[segmentOffset + 2]! *
        smoothedNormalScratch[2]!) /
    config.kmPerMyrPerCmYr
  );
}

// Decides segment types from the smoothed v_n and writes
// boundaryType / convergence kinds / convergent-pair marks.
export function finalizeBoundarySegments(
  state: SimState,
  fromSegment = 0,
): void {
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
export function labelDivergentComponents(state: SimState): void {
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

export function finalizeSegmentRange(
  state: SimState,
  fromSegment: number,
): void {
  const { fields, work, config } = state;
  const epsilon = config.boundaryEpsilonCmYr;
  for (let segment = fromSegment; segment < work.segmentCount; segment += 1) {
    const plateI = work.segmentPlateI[segment]!;
    const plateJ = work.segmentPlateJ[segment]!;
    // Compute in Float64 (v_n must match the pre-stage-(2)
    // values exactly for the alpha = 0 golden hashes), then
    // store the Float32 copy the force calculation reads.
    const smoothed = smoothedSegmentNormal(
      state,
      segment,
      smoothedNormalScratch,
      0,
    );
    const segmentOffset = segment * 3;
    work.segmentSmoothedNormal[segmentOffset] = smoothedNormalScratch[0]!;
    work.segmentSmoothedNormal[segmentOffset + 1] =
      smoothedNormalScratch[1]!;
    work.segmentSmoothedNormal[segmentOffset + 2] =
      smoothedNormalScratch[2]!;
    const vnCmYr = smoothed
      ? (work.segmentVelocityDiff[segmentOffset]! *
          smoothedNormalScratch[0]! +
          work.segmentVelocityDiff[segmentOffset + 1]! *
            smoothedNormalScratch[1]! +
          work.segmentVelocityDiff[segmentOffset + 2]! *
            smoothedNormalScratch[2]!) /
        config.kmPerMyrPerCmYr
      : work.segmentRawVnCmYr[segment]!;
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
export function classifyBoundary(state: SimState): void {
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
