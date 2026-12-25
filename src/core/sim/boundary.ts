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
  const cellKind = work.cellKind;
  const bfsQueue = work.bfsQueue;
  const componentSizes = work.componentSizes;
  const componentPlates = work.componentPlates;
  const plateLargestComponent = work.plateLargestComponent;
  const plateMainComponent = work.plateMainComponent;
  componentId.fill(-1);
  plateLargestComponent.fill(0);
  plateMainComponent.fill(-1);
  let componentCount = 0;
  for (let start = 0; start < cellCount; start += 1) {
    if (componentId[start] !== -1 || cellKind[start] === CELL_GAP) {
      continue;
    }
    const plate = plateId[start]!;
    let head = 0;
    let tail = 0;
    bfsQueue[tail] = start;
    tail += 1;
    componentId[start] = componentCount;
    while (head < tail) {
      const cell = bfsQueue[head]!;
      head += 1;
      const edgeStart = neighborOffsets[cell]!;
      const edgeEnd = neighborOffsets[cell + 1]!;
      for (let edge = edgeStart; edge < edgeEnd; edge += 1) {
        const neighbor = neighborIndices[edge]!;
        if (
          componentId[neighbor] === -1 &&
          cellKind[neighbor] !== CELL_GAP &&
          plateId[neighbor] === plate
        ) {
          componentId[neighbor] = componentCount;
          bfsQueue[tail] = neighbor;
          tail += 1;
        }
      }
    }
    componentSizes[componentCount] = tail;
    componentPlates[componentCount] = plate;
    if (tail > plateLargestComponent[plate]!) {
      plateLargestComponent[plate] = tail;
      plateMainComponent[plate] = componentCount;
    }
    componentCount += 1;
  }

  let flipCount = 0;
  for (let cell = 0; cell < cellCount; cell += 1) {
    if (cellKind[cell] === CELL_GAP) {
      continue;
    }
    const component = componentId[cell]!;
    const plate = plateId[cell]!;
    if (
      component === plateMainComponent[plate] ||
      componentSizes[component]! >= maxFragmentCells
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
      if (cellKind[neighbor] === CELL_GAP) {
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
        if (cellKind[other] !== CELL_GAP && plateId[other] === neighborPlate) {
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
  const positions = grid.positions;
  const plateI = fields.plateId[cellI]!;
  const plateJ = fields.plateId[cellJ]!;
  const offsetI = cellI * 3;
  const offsetJ = cellJ * 3;
  let mx = positions[offsetI]! + positions[offsetJ]!;
  let my = positions[offsetI + 1]! + positions[offsetJ + 1]!;
  let mz = positions[offsetI + 2]! + positions[offsetJ + 2]!;
  const inverseMid = 1 / Math.sqrt(mx * mx + my * my + mz * mz);
  mx *= inverseMid;
  my *= inverseMid;
  mz *= inverseMid;
  const dotJ =
    positions[offsetJ]! * mx +
    positions[offsetJ + 1]! * my +
    positions[offsetJ + 2]! * mz;
  let nx = positions[offsetJ]! - dotJ * mx;
  let ny = positions[offsetJ + 1]! - dotJ * my;
  let nz = positions[offsetJ + 2]! - dotJ * mz;
  const inverseNormal = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
  nx *= inverseNormal;
  ny *= inverseNormal;
  nz *= inverseNormal;
  // v = omega x (R * x), km/Myr.
  const radius = config.radiusKm;
  const omega = plates.omega;
  const oi = plateI * 3;
  const oj = plateJ * 3;
  const vix = (omega[oi + 1]! * mz - omega[oi + 2]! * my) * radius;
  const viy = (omega[oi + 2]! * mx - omega[oi]! * mz) * radius;
  const viz = (omega[oi]! * my - omega[oi + 1]! * mx) * radius;
  const vjx = (omega[oj + 1]! * mz - omega[oj + 2]! * my) * radius;
  const vjy = (omega[oj + 2]! * mx - omega[oj]! * mz) * radius;
  const vjz = (omega[oj]! * my - omega[oj + 1]! * mx) * radius;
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
// PCA weights 1 / (1 + depth) for the smoothing BFS depths,
// precomputed with the same expression (identical values).
const SMOOTHING_DEPTH_WEIGHTS = new Float64Array(65);
for (let depth = 0; depth < SMOOTHING_DEPTH_WEIGHTS.length; depth += 1) {
  SMOOTHING_DEPTH_WEIGHTS[depth] = 1 / (1 + depth);
}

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
  const segmentNormal = work.segmentNormal;
  const segmentMidpoint = work.segmentMidpoint;
  const segmentOffset = segment * 3;
  const depthLimit = config.boundaryNormalSmoothingDepth;
  if (depthLimit === 0) {
    out[outOffset] = segmentNormal[segmentOffset]!;
    out[outOffset + 1] = segmentNormal[segmentOffset + 1]!;
    out[outOffset + 2] = segmentNormal[segmentOffset + 2]!;
    return false;
  }
  const mx = segmentMidpoint[segmentOffset]!;
  const my = segmentMidpoint[segmentOffset + 1]!;
  const mz = segmentMidpoint[segmentOffset + 2]!;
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
  const segmentQueue = work.segmentQueue;
  const segmentVisitedStamp = work.segmentVisitedStamp;
  const segmentDistance = work.segmentDistance;
  const segmentAdjacency = work.segmentAdjacency;
  const segmentAdjacencyCount = work.segmentAdjacencyCount;
  // BFS over the segment adjacency, accumulating the PCA
  // sums at discovery time: discovery order is the queue
  // order the old second pass iterated, so every sum adds
  // the same terms in the same order (M5.5).
  let weightSum = 0;
  let meanA = 0;
  let meanB = 0;
  let covAA = 0;
  let covAB = 0;
  let covBB = 0;
  let head = 0;
  let tail = 0;
  segmentQueue[tail] = segment;
  tail += 1;
  segmentVisitedStamp[segment] = generation;
  segmentDistance[segment] = 0;
  while (head < tail) {
    const current = segmentQueue[head]!;
    head += 1;
    const depth = segmentDistance[current]!;
    const weight =
      depth < SMOOTHING_DEPTH_WEIGHTS.length
        ? SMOOTHING_DEPTH_WEIGHTS[depth]!
        : 1 / (1 + depth);
    const offset = current * 3;
    const px = segmentMidpoint[offset]!;
    const py = segmentMidpoint[offset + 1]!;
    const pz = segmentMidpoint[offset + 2]!;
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
    if (depth >= depthLimit) {
      continue;
    }
    const adjacencyOffset = current * 10;
    const adjacencyCount = segmentAdjacencyCount[current]!;
    for (let aIndex = 0; aIndex < adjacencyCount; aIndex += 1) {
      const other = segmentAdjacency[adjacencyOffset + aIndex]!;
      if (segmentVisitedStamp[other] === generation) {
        continue;
      }
      segmentVisitedStamp[other] = generation;
      segmentDistance[other] = depth + 1;
      segmentQueue[tail] = other;
      tail += 1;
    }
  }
  if (weightSum === 0) {
    out[outOffset] = segmentNormal[segmentOffset]!;
    out[outOffset + 1] = segmentNormal[segmentOffset + 1]!;
    out[outOffset + 2] = segmentNormal[segmentOffset + 2]!;
    return false;
  }
  meanA /= weightSum;
  meanB /= weightSum;
  covAA = covAA / weightSum - meanA * meanA;
  covAB = covAB / weightSum - meanA * meanB;
  covBB = covBB / weightSum - meanB * meanB;
  if (covAA + covBB === 0) {
    out[outOffset] = segmentNormal[segmentOffset]!;
    out[outOffset + 1] = segmentNormal[segmentOffset + 1]!;
    out[outOffset + 2] = segmentNormal[segmentOffset + 2]!;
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
    out[outOffset] = segmentNormal[segmentOffset]!;
    out[outOffset + 1] = segmentNormal[segmentOffset + 1]!;
    out[outOffset + 2] = segmentNormal[segmentOffset + 2]!;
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
    nx * segmentNormal[segmentOffset]! +
    ny * segmentNormal[segmentOffset + 1]! +
    nz * segmentNormal[segmentOffset + 2]!;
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
  const segmentCellI = work.segmentCellI;
  const segmentCellJ = work.segmentCellJ;
  const segmentPlateI = work.segmentPlateI;
  const segmentPlateJ = work.segmentPlateJ;
  const bucketCounts = work.segmentBucketCounts;
  const bucketOffsets = work.segmentBucketOffsets;
  const bucketCursor = work.segmentBucketCursor;
  const bucketEntries = work.segmentBucketEntries;
  const segmentAdjacency = work.segmentAdjacency;
  const segmentCount = work.segmentCount;
  bucketCounts.fill(0);
  for (let segment = 0; segment < segmentCount; segment += 1) {
    const cellI = segmentCellI[segment]!;
    const cellJ = segmentCellJ[segment]!;
    bucketCounts[cellI] = bucketCounts[cellI]! + 1;
    bucketCounts[cellJ] = bucketCounts[cellJ]! + 1;
  }
  let running = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    bucketOffsets[cell] = running;
    bucketCursor[cell] = running;
    running += bucketCounts[cell]!;
  }
  bucketOffsets[grid.cellCount] = running;
  for (let segment = 0; segment < segmentCount; segment += 1) {
    const cellI = segmentCellI[segment]!;
    const slotI = bucketCursor[cellI]!;
    bucketEntries[slotI] = segment;
    bucketCursor[cellI] = slotI + 1;
    const cellJ = segmentCellJ[segment]!;
    const slotJ = bucketCursor[cellJ]!;
    bucketEntries[slotJ] = segment;
    bucketCursor[cellJ] = slotJ + 1;
  }

  // Same-pair segment adjacency (sharing an endpoint cell), fixed
  // stride 10, for the smoothed-normal BFS.
  for (let segment = 0; segment < segmentCount; segment += 1) {
    const plateI = segmentPlateI[segment]!;
    const plateJ = segmentPlateJ[segment]!;
    const adjacencyOffset = segment * 10;
    let count = 0;
    for (let side = 0; side < 2; side += 1) {
      const cell = side === 0 ? segmentCellI[segment]! : segmentCellJ[segment]!;
      const start = bucketOffsets[cell]!;
      const end = bucketOffsets[cell + 1]!;
      for (let slot = start; slot < end; slot += 1) {
        const other = bucketEntries[slot]!;
        if (other === segment) {
          continue;
        }
        const otherPlateI = segmentPlateI[other]!;
        const otherPlateJ = segmentPlateJ[other]!;
        if (!(
          (otherPlateI === plateI && otherPlateJ === plateJ) ||
          (otherPlateI === plateJ && otherPlateJ === plateI)
        )) {
          continue;
        }
        let duplicate = false;
        for (let a = 0; a < count; a += 1) {
          if (segmentAdjacency[adjacencyOffset + a] === other) {
            duplicate = true;
            break;
          }
        }
        if (!duplicate && count < 10) {
          segmentAdjacency[adjacencyOffset + count] = other;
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
  const segmentType = work.segmentType;
  const segmentComponentSize = work.segmentComponentSize;
  const segmentQueue = work.segmentQueue;
  const segmentAdjacency = work.segmentAdjacency;
  const segmentAdjacencyCount = work.segmentAdjacencyCount;
  segmentComponentSize.fill(0);
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    if (
      segmentType[segment] !== BOUNDARY_DIVERGENT ||
      segmentComponentSize[segment] !== 0
    ) {
      continue;
    }
    let head = 0;
    let tail = 0;
    segmentQueue[tail] = segment;
    tail += 1;
    segmentComponentSize[segment] = -1;
    while (head < tail) {
      const current = segmentQueue[head]!;
      head += 1;
      const adjacencyOffset = current * 10;
      const adjacencyCount = segmentAdjacencyCount[current]!;
      for (let a = 0; a < adjacencyCount; a += 1) {
        const other = segmentAdjacency[adjacencyOffset + a]!;
        if (
          segmentType[other] === BOUNDARY_DIVERGENT &&
          segmentComponentSize[other] === 0
        ) {
          segmentComponentSize[other] = -1;
          segmentQueue[tail] = other;
          tail += 1;
        }
      }
    }
    for (let index = 0; index < tail; index += 1) {
      segmentComponentSize[segmentQueue[index]!] = tail;
    }
  }
}

export function finalizeSegmentRange(
  state: SimState,
  fromSegment: number,
): void {
  const { fields, work, config } = state;
  const epsilon = config.boundaryEpsilonCmYr;
  const segmentPlateI = work.segmentPlateI;
  const segmentPlateJ = work.segmentPlateJ;
  const segmentCellI = work.segmentCellI;
  const segmentCellJ = work.segmentCellJ;
  const segmentSmoothedNormal = work.segmentSmoothedNormal;
  const segmentVelocityDiff = work.segmentVelocityDiff;
  const segmentRawVnCmYr = work.segmentRawVnCmYr;
  const segmentVnCmYr = work.segmentVnCmYr;
  const segmentType = work.segmentType;
  const segmentKind = work.segmentKind;
  const segmentSubductingPlate = work.segmentSubductingPlate;
  const segmentUpperPlate = work.segmentUpperPlate;
  const boundaryType = fields.boundaryType;
  const crustType = fields.crustType;
  const age = fields.age;
  const cellConvergentPlateA1 = work.cellConvergentPlateA1;
  const cellConvergentPlateB1 = work.cellConvergentPlateB1;
  const cellConvergentPlateA2 = work.cellConvergentPlateA2;
  const cellConvergentPlateB2 = work.cellConvergentPlateB2;
  for (let segment = fromSegment; segment < work.segmentCount; segment += 1) {
    const plateI = segmentPlateI[segment]!;
    const plateJ = segmentPlateJ[segment]!;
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
    segmentSmoothedNormal[segmentOffset] = smoothedNormalScratch[0]!;
    segmentSmoothedNormal[segmentOffset + 1] = smoothedNormalScratch[1]!;
    segmentSmoothedNormal[segmentOffset + 2] = smoothedNormalScratch[2]!;
    const vnCmYr = smoothed
      ? (segmentVelocityDiff[segmentOffset]! * smoothedNormalScratch[0]! +
          segmentVelocityDiff[segmentOffset + 1]! *
            smoothedNormalScratch[1]! +
          segmentVelocityDiff[segmentOffset + 2]! *
            smoothedNormalScratch[2]!) /
        config.kmPerMyrPerCmYr
      : segmentRawVnCmYr[segment]!;
    segmentVnCmYr[segment] = vnCmYr;
    const type =
      vnCmYr > epsilon
        ? BOUNDARY_CONVERGENT
        : vnCmYr < -epsilon
          ? BOUNDARY_DIVERGENT
          : BOUNDARY_TRANSFORM;
    segmentType[segment] = type;

    const cellI = segmentCellI[segment]!;
    const cellJ = segmentCellJ[segment]!;
    let kind = CONVERGENCE_NONE;
    let subductingPlate = -1;
    let upperPlate = -1;
    if (type === BOUNDARY_CONVERGENT) {
      const crustI = crustType[cellI]!;
      const crustJ = crustType[cellJ]!;
      if (crustI === CRUST_CONTINENTAL && crustJ === CRUST_CONTINENTAL) {
        kind = CONVERGENCE_CONTINENTAL_CONTINENTAL;
      } else if (crustI === CRUST_OCEANIC && crustJ === CRUST_OCEANIC) {
        kind = CONVERGENCE_OCEANIC_OCEANIC;
        // Older side subducts; age tie -> larger plateId (the overlap
        // winner rule keeps the younger / smaller-plateId side on top).
        const ageI = age[cellI]!;
        const ageJ = age[cellJ]!;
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
    segmentKind[segment] = kind;
    segmentSubductingPlate[segment] = subductingPlate;
    segmentUpperPlate[segment] = upperPlate;

    // mergeBoundaryType inlined (priority convergent >
    // divergent > transform > interior; same comparisons).
    const typePriority = boundaryPriority(type);
    if (typePriority > boundaryPriority(boundaryType[cellI]!)) {
      boundaryType[cellI] = type;
    }
    if (typePriority > boundaryPriority(boundaryType[cellJ]!)) {
      boundaryType[cellJ] = type;
    }
    if (type === BOUNDARY_CONVERGENT) {
      // markConvergentPair inlined for both endpoint cells.
      for (let side = 0; side < 2; side += 1) {
        const cell = side === 0 ? cellI : cellJ;
        if (
          cellConvergentPlateA1[cell] === -1 ||
          (cellConvergentPlateA1[cell] === plateI &&
            cellConvergentPlateB1[cell] === plateJ)
        ) {
          cellConvergentPlateA1[cell] = plateI;
          cellConvergentPlateB1[cell] = plateJ;
        } else if (
          cellConvergentPlateA2[cell] === -1 ||
          (cellConvergentPlateA2[cell] === plateI &&
            cellConvergentPlateB2[cell] === plateJ)
        ) {
          cellConvergentPlateA2[cell] = plateI;
          cellConvergentPlateB2[cell] = plateJ;
        }
      }
    }
  }
}

// (e) Boundary classification over all inter-plate edges. Edges touching
// gap cells are skipped here (their plate is not decided yet) and are
// recorded after gap filling, followed by a re-finalize.
export function classifyBoundary(state: SimState): void {
  const { grid, fields, work } = state;
  work.segmentCount = 0;
  // The grid edge list is in the same (cell, neighbour) order
  // this scan has always recorded segments in (M5.5).
  const edgeCellI = grid.edgeCellI;
  const edgeCellJ = grid.edgeCellJ;
  const cellKind = work.cellKind;
  const plateId = fields.plateId;
  for (let edge = 0; edge < edgeCellI.length; edge += 1) {
    const cell = edgeCellI[edge]!;
    const neighbor = edgeCellJ[edge]!;
    if (cellKind[cell] === CELL_GAP || cellKind[neighbor] === CELL_GAP) {
      continue;
    }
    if (plateId[neighbor] === plateId[cell]) {
      continue;
    }
    recordBoundaryEdge(state, cell, neighbor);
  }
  finalizeBoundarySegments(state);
}
