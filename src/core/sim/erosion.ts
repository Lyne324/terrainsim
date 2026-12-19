// Erosion and deposition (spec 6.6, M4): Priority-Flood flow
// routing with an epsilon increment, seeded from the sea, plus
// drainage-area accumulation (step 2), and the implicit
// stream-power erosion solver, river-mouth deposition and
// sample write-back that consume the tree (step 3). The parent
// through which the flood reaches a land cell is its receiver,
// so every land cell drains along a tree to a sea outlet (no
// cycles, no closed depressions: the epsilon makes filled
// elevation strictly increase inland even across flats and
// depressions, which act as filled lakes).
//
// Hillslope diffusion is deliberately not implemented (spec
// 6.6 item 5 defaults its coefficient to 0). The lateral
// diffusion that does exist (diffuseContinentalCrust in
// fields.ts) is a different process: it spreads continental
// thickness within a plate to suppress cell-to-cell thickness
// noise from collision transfer, conserving continental volume
// and ignoring drainage. Erosion here is drainage-driven mass
// removal from land to sea sediment; the two must not be
// conflated or double-counted.
//
// Buffers live in SimWorkBuffers, allocated in createSimState.
// No allocation happens here; the binary heap is a typed array
// ordered by (filledElevationM, cell) for deterministic
// tie-breaking. buildErosionFlowTree always routes (tests and
// diagnosis call it explicitly); applyErosion is the step
// entry point and is a no-op when erosion is disabled, which
// keeps the M3 golden hashes exact with volcano+erosion off.

import { CRUST_CONTINENTAL, type SimState } from './state.ts';

function heapLess(
  filledElevationM: Float64Array,
  first: number,
  second: number,
): boolean {
  const firstFilled = filledElevationM[first]!;
  const secondFilled = filledElevationM[second]!;
  return (
    firstFilled < secondFilled ||
    (firstFilled === secondFilled && first < second)
  );
}

function heapSiftDown(
  heap: Int32Array,
  filledElevationM: Float64Array,
  size: number,
  startIndex: number,
): void {
  let index = startIndex;
  for (;;) {
    const left = index * 2 + 1;
    const right = left + 1;
    let smallest = index;
    if (
      left < size &&
      heapLess(filledElevationM, heap[left]!, heap[smallest]!)
    ) {
      smallest = left;
    }
    if (
      right < size &&
      heapLess(filledElevationM, heap[right]!, heap[smallest]!)
    ) {
      smallest = right;
    }
    if (smallest === index) {
      return;
    }
    const temporary = heap[index]!;
    heap[index] = heap[smallest]!;
    heap[smallest] = temporary;
    index = smallest;
  }
}

// Pushes cell into heap[0..size); the caller increments its size.
function heapPush(
  heap: Int32Array,
  filledElevationM: Float64Array,
  size: number,
  cell: number,
): void {
  let index = size;
  heap[index] = cell;
  while (index > 0) {
    const parent = (index - 1) >> 1;
    if (!heapLess(filledElevationM, heap[index]!, heap[parent]!)) {
      break;
    }
    const temporary = heap[index]!;
    heap[index] = heap[parent]!;
    heap[parent] = temporary;
    index = parent;
  }
}

// Pops the minimum of heap[0..size); the caller decrements size.
function heapPop(
  heap: Int32Array,
  filledElevationM: Float64Array,
  size: number,
): number {
  const top = heap[0]!;
  const remaining = size - 1;
  if (remaining > 0) {
    heap[0] = heap[remaining]!;
    heapSiftDown(heap, filledElevationM, remaining, 0);
  }
  return top;
}

/**
 * Builds the flow tree from fields.elevation and accumulates
 * drainage area. Results in work buffers:
 * - flowReceiver[cell]: receiver cell for land cells (a land or
 *   sea neighbour), -1 for sea cells and the all-land outlet.
 * - flowOrder[0..flowOrderCount): land cells in Priority-Flood
 *   pop order, downstream before upstream (a land receiver
 *   always precedes its tributaries). This is the processing
 *   order for the implicit erosion solver in M4 step (3);
 *   drainage accumulation runs it in reverse.
 * - drainageAreaKm2[cell]: upstream area including the cell
 *   itself, km^2 (0 for sea cells).
 * - flowDistanceKm[cell]: chord distance to the receiver, km.
 * - filledElevationM[cell]: Priority-Flood filled elevation, m
 *   (strictly increasing along any receiver chain inland).
 *
 * Seeding uses only sea cells adjacent to land as outlets. That
 * gives the same tree as seeding every sea cell: sea cells all
 * pop before any land cell (filled elevation at or below sea
 * level), so a coastal land cell is claimed by the lowest
 * adjacent sea cell either way, and inland expansion is
 * unchanged. If there is no sea cell at all, the lowest land
 * cell becomes the single outlet (assumption: spec 6.6 assumes
 * sea outlets exist; this keeps the tree total regardless).
 */
export function buildErosionFlowTree(state: SimState): void {
  const { grid, fields, work, config, diagnostics } = state;
  const cellCount = grid.cellCount;
  const seaLevelM = config.seaLevelM;
  const elevation = fields.elevation;
  const receiver = work.flowReceiver;
  const order = work.flowOrder;
  const filled = work.filledElevationM;
  const heap = work.flowHeapCells;

  work.flowGeneration += 1;
  if (work.flowGeneration >= 0x7fff_ffff) {
    work.flowVisitedStamp.fill(0);
    work.flowGeneration = 1;
  }
  const generation = work.flowGeneration;
  const visited = work.flowVisitedStamp;

  receiver.fill(-1);
  work.flowDistanceKm.fill(0);
  work.drainageAreaKm2.fill(0);
  work.flowOrderCount = 0;

  let landCount = 0;
  let heapSize = 0;
  for (let cell = 0; cell < cellCount; cell += 1) {
    if (elevation[cell]! > seaLevelM) {
      landCount += 1;
      continue;
    }
    // Sea cell: an outlet seed only when adjacent to land.
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    let coastal = false;
    for (let edge = start; edge < end; edge += 1) {
      if (elevation[grid.neighborIndices[edge]!]! > seaLevelM) {
        coastal = true;
        break;
      }
    }
    if (coastal) {
      visited[cell] = generation;
      filled[cell] = elevation[cell]!;
      heap[heapSize] = cell;
      heapSize += 1;
    }
  }

  diagnostics.erosionLandCells = landCount;
  diagnostics.erosionMaxDrainageAreaKm2 = 0;
  if (landCount === 0) {
    return;
  }
  if (heapSize === 0) {
    // No sea: seed the lowest land cell as the single outlet.
    let outlet = 0;
    for (let cell = 1; cell < cellCount; cell += 1) {
      if (elevation[cell]! < elevation[outlet]!) {
        outlet = cell;
      }
    }
    visited[outlet] = generation;
    filled[outlet] = elevation[outlet]!;
    heap[0] = outlet;
    heapSize = 1;
  }
  for (let index = (heapSize >> 1) - 1; index >= 0; index -= 1) {
    heapSiftDown(heap, filled, heapSize, index);
  }

  const epsilonM = config.erosionFloodEpsilonM;
  const positions = grid.positions;
  while (heapSize > 0) {
    const cell = heapPop(heap, filled, heapSize);
    heapSize -= 1;
    if (elevation[cell]! > seaLevelM) {
      order[work.flowOrderCount] = cell;
      work.flowOrderCount += 1;
    }
    const cellOffset = cell * 3;
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      const neighbor = grid.neighborIndices[edge]!;
      if (visited[neighbor] === generation) {
        continue;
      }
      if (elevation[neighbor]! <= seaLevelM) {
        // Non-coastal sea cell; never a receiver and never routed.
        continue;
      }
      visited[neighbor] = generation;
      receiver[neighbor] = cell;
      const spillElevation = filled[cell]! + epsilonM;
      filled[neighbor] =
        elevation[neighbor]! > spillElevation
          ? elevation[neighbor]!
          : spillElevation;
      const neighborOffset = neighbor * 3;
      const dx = positions[neighborOffset]! - positions[cellOffset]!;
      const dy = positions[neighborOffset + 1]! - positions[cellOffset + 1]!;
      const dz = positions[neighborOffset + 2]! - positions[cellOffset + 2]!;
      work.flowDistanceKm[neighbor] =
        Math.sqrt(dx * dx + dy * dy + dz * dz) * config.radiusKm;
      heapPush(heap, filled, heapSize, neighbor);
      heapSize += 1;
    }
  }

  // Drainage area: own area (solid angle * R^2) accumulated from
  // upstream to downstream, i.e. flowOrder in reverse. A land
  // cell whose receiver is sea keeps its total as the river
  // mouth accumulation consumed by deposition in M4 step (3).
  const radiusSq = config.radiusKm * config.radiusKm;
  const drainage = work.drainageAreaKm2;
  for (let index = 0; index < work.flowOrderCount; index += 1) {
    const cell = order[index]!;
    drainage[cell] = grid.areas[cell]! * radiusSq;
  }
  let maxDrainageAreaKm2 = 0;
  for (let index = work.flowOrderCount - 1; index >= 0; index -= 1) {
    const cell = order[index]!;
    if (drainage[cell]! > maxDrainageAreaKm2) {
      maxDrainageAreaKm2 = drainage[cell]!;
    }
    const parent = receiver[cell]!;
    if (parent >= 0 && elevation[parent]! > seaLevelM) {
      drainage[parent] = drainage[parent]! + drainage[cell]!;
    }
  }
  diagnostics.erosionMaxDrainageAreaKm2 = maxDrainageAreaKm2;
}

/**
 * Implicit stream-power erosion and deposition (spec 6.6),
 * consuming the flow tree from buildErosionFlowTree. Runs after
 * isostasy in the step; the caller recomputes elevation after
 * it. No-op when config.erosionEnabled is false.
 *
 * Solver (Braun & Willett n=1, downstream-first over flowOrder,
 * so the receiver's solved elevation h_r* is already known):
 *   F = K_eff * sqrt(A) * dt / (1000 * L),  K_eff = K * P / P0
 *   h* = (h + F * h_r*) / (1 + F),  D = max(0, h - h*) [m]
 * h is the Priority-Flood filled elevation (depressions act as
 * filled lakes, so every land cell has a downhill receiver);
 * a sea receiver contributes the sea level as h_r* (base level,
 * not the seabed elevation). A is drainage area in km^2, L the
 * chord distance to the receiver in km, P the climate
 * precipitation for the cell.
 *
 * The applied depth is capped by what the cell can actually
 * lose: the sediment layer erodes first (it is the topmost
 * material; without this, deposited sediment that rises above
 * sea level could never erode and would pile up without
 * bound), then continental cells erode thickness down to
 * erosionContinentalMinThicknessKm and oceanic land cells
 * (volcanic islands) erode the volcanic body down to 0. Only
 * the applied
 * depth enters the sediment flux, so eroded and deposited
 * volumes conserve exactly. Note the spec 6.6 premise: D/1000
 * km comes off the thickness, so isostatic surface lowering is
 * ~15% of D for continental crust (100% for volcanic islands,
 * where elevation carries 1000 * volcanic directly).
 *
 * Deposition: each river mouth (land cell whose receiver is
 * sea) carries Qs = sum of applied depth * cell area over its
 * upstream tree (km^3). Qs is spread over sea cells within
 * depositionRadiusKm of the receiver, reached by BFS over the
 * neighbour graph through sea cells, with weight
 * exp(-d / depositionDecayKm), d the accumulated chord distance
 * along the BFS path. The distribution is normalised, so the
 * deposited volume equals Qs to float rounding.
 *
 * Assumption (accommodation limit): a sea cell accepts
 * sediment only up to sea level (elevation carries
 * 500 * sediment, spec 6.8). Without a cap, the concentrated
 * coastal deposition raises sediment far above sea level, the
 * next step erodes that artificial mountain and redeposits
 * it, and the feedback piles sediment up without bound
 * (measured: 1186 km of sediment in the 200 Myr orogen test at
 * K = 300). Volume that does not fit within the radius
 * bypasses to the remaining sea accommodation in proportion
 * to capacity (deep-sea drape); only if the whole ocean is
 * filled to sea level does the excess stack uniformly over
 * sea cells by area. In the no-sea fallback the single land
 * outlet receives its own sediment (lake sediment), keeping
 * the volume balance closed in all cases.
 *
 * Write-back follows diffuseContinentalCrust: world fields are
 * updated in parallel and the same delta is applied to samples
 * of the owning plate in the cell (samples are authoritative;
 * fields are re-derived at the next assign). A deposition
 * delta whose cell holds no owning-plate sample is not
 * written back (it shows in the field for this step only);
 * funnelling such deltas onto the assigned sample was tried
 * and rejected because one sample serving many cells
 * accumulated their summed delta and IDW then spread a
 * hugely amplified sediment thickness over its neighbourhood.
 */
export function applyErosion(state: SimState): void {
  const { grid, fields, samples, work, config, diagnostics } = state;
  if (!config.erosionEnabled) {
    return;
  }
  buildErosionFlowTree(state);
  const cellCount = grid.cellCount;
  const seaLevelM = config.seaLevelM;
  const radiusSq = config.radiusKm * config.radiusKm;
  const elevation = fields.elevation;
  const receiver = work.flowReceiver;
  const order = work.flowOrder;
  const orderCount = work.flowOrderCount;
  const filled = work.filledElevationM;
  const elevationStar = work.erosionElevationStarM;
  const depthM = work.erosionDepthM;
  const fluxKm3 = work.erosionSedimentFluxKm3;
  const depositionDeltaKm = work.depositionDeltaKm;
  depthM.fill(0);
  fluxKm3.fill(0);
  depositionDeltaKm.fill(0);
  work.depositionSourceVolumeKm3.fill(0);

  // Implicit solver, downstream first.
  const coefficientK = config.erosionCoefficientK;
  const precipitationReference = config.precipitationReference;
  let erodedVolumeKm3 = 0;
  let maxDepthM = 0;
  for (let index = 0; index < orderCount; index += 1) {
    const cell = order[index]!;
    const parent = receiver[cell]!;
    const heightM = filled[cell]!;
    const distanceKm = work.flowDistanceKm[cell]!;
    let solvedM = heightM;
    let appliedM = 0;
    if (parent >= 0 && distanceKm > 0 && coefficientK > 0) {
      const receiverStarM =
        elevation[parent]! > seaLevelM ? elevationStar[parent]! : seaLevelM;
      const precipitation = state.climate.precipitation(cell, state.timeMyr);
      const effectiveK =
        coefficientK * (precipitation / precipitationReference);
      const factor =
        (effectiveK * Math.sqrt(work.drainageAreaKm2[cell]!) * config.dtMyr) /
        (config.metersPerKilometer * distanceKm);
      solvedM = (heightM + factor * receiverStarM) / (1 + factor);
      const depth = heightM - solvedM;
      if (depth > 0) {
        const baseAvailableM =
          fields.crustType[cell] === CRUST_CONTINENTAL
            ? (fields.thickness[cell]! -
                config.erosionContinentalMinThicknessKm) *
              config.metersPerKilometer
            : fields.volcanic[cell]! * config.metersPerKilometer;
        const availableM =
          fields.sediment[cell]! * config.metersPerKilometer +
          Math.max(0, baseAvailableM);
        appliedM = Math.min(depth, Math.max(0, availableM));
      }
    }
    elevationStar[cell] = solvedM;
    depthM[cell] = appliedM;
    if (appliedM > maxDepthM) {
      maxDepthM = appliedM;
    }
    const volumeKm3 =
      (appliedM / config.metersPerKilometer) * grid.areas[cell]! * radiusSq;
    fluxKm3[cell] = volumeKm3;
    erodedVolumeKm3 += volumeKm3;
  }

  // Accumulate sediment flux upstream -> downstream; a mouth
  // cell then holds its whole upstream Qs. Mouths sharing one
  // receiver sea cell are aggregated into a single source.
  let mouthCells = 0;
  let sourceCount = 0;
  work.flowGeneration += 1;
  if (work.flowGeneration >= 0x7fff_ffff) {
    work.flowVisitedStamp.fill(0);
    work.flowGeneration = 1;
  }
  const sourceGeneration = work.flowGeneration;
  for (let index = orderCount - 1; index >= 0; index -= 1) {
    const cell = order[index]!;
    const parent = receiver[cell]!;
    if (parent >= 0 && elevation[parent]! > seaLevelM) {
      fluxKm3[parent] = fluxKm3[parent]! + fluxKm3[cell]!;
      continue;
    }
    mouthCells += 1;
    const source = parent >= 0 ? parent : cell;
    if (work.flowVisitedStamp[source] !== sourceGeneration) {
      work.flowVisitedStamp[source] = sourceGeneration;
      work.depositionSources[sourceCount] = source;
      sourceCount += 1;
    }
    work.depositionSourceVolumeKm3[source] =
      work.depositionSourceVolumeKm3[source]! + fluxKm3[cell]!;
  }

  // Deposition BFS per distinct source.
  const positions = grid.positions;
  const queue = work.depositionQueue;
  const visited = work.depositionVisitedStamp;
  const distance = work.depositionDistanceKm;
  const weight = work.depositionWeight;
  // Sediment thickness that would bring a cell to sea level,
  // given this step's deposition so far. Computed from the
  // unsmoothed elevation components (e_base + 1000 * volcanic
  // + 500 * sediment, spec 6.8), not fields.elevation: the
  // transition smoothing and trench term in computeElevation
  // can hold fields.elevation far below the composed value,
  // which let sediment stack tens of km past sea level when
  // capacity was judged from it. elevationBase is the value
  // computeElevation just produced for this step.
  const sedimentElevationMPerKm = config.metersPerKilometer / 2;
  const sedimentCapacityKm = (cell: number): number =>
    Math.max(
      0,
      (seaLevelM -
        (work.elevationBase[cell]! +
          config.metersPerKilometer * fields.volcanic[cell]! +
          sedimentElevationMPerKm *
            (fields.sediment[cell]! + depositionDeltaKm[cell]!))) /
        sedimentElevationMPerKm,
    );
  let depositedVolumeKm3 = 0;
  let overflowKm3 = 0;
  for (let sourceIndex = 0; sourceIndex < sourceCount; sourceIndex += 1) {
    const source = work.depositionSources[sourceIndex]!;
    const volumeKm3 = work.depositionSourceVolumeKm3[source]!;
    if (volumeKm3 <= 0) {
      continue;
    }
    work.depositionGeneration += 1;
    if (work.depositionGeneration >= 0x7fff_ffff) {
      visited.fill(0);
      work.depositionGeneration = 1;
    }
    const generation = work.depositionGeneration;
    let head = 0;
    let tail = 0;
    visited[source] = generation;
    distance[source] = 0;
    weight[source] = 1;
    queue[tail] = source;
    tail += 1;
    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      const cellDistanceKm = distance[cell]!;
      if (cellDistanceKm >= config.depositionRadiusKm) {
        continue;
      }
      const cellOffset = cell * 3;
      const start = grid.neighborOffsets[cell]!;
      const end = grid.neighborOffsets[cell + 1]!;
      for (let edge = start; edge < end; edge += 1) {
        const neighbor = grid.neighborIndices[edge]!;
        if (visited[neighbor] === generation) {
          continue;
        }
        // Spread through sea cells only; the no-sea land outlet
        // is its own source and does not expand onto land.
        if (elevation[neighbor]! > seaLevelM) {
          continue;
        }
        const neighborOffset = neighbor * 3;
        const dx = positions[neighborOffset]! - positions[cellOffset]!;
        const dy = positions[neighborOffset + 1]! - positions[cellOffset + 1]!;
        const dz = positions[neighborOffset + 2]! - positions[cellOffset + 2]!;
        const nextDistanceKm =
          cellDistanceKm +
          Math.sqrt(dx * dx + dy * dy + dz * dz) * config.radiusKm;
        if (nextDistanceKm > config.depositionRadiusKm) {
          continue;
        }
        visited[neighbor] = generation;
        distance[neighbor] = nextDistanceKm;
        weight[neighbor] = Math.exp(
          -nextDistanceKm / config.depositionDecayKm,
        );
        queue[tail] = neighbor;
        tail += 1;
      }
    }
    // Weighted distribution with a per-cell accommodation cap
    // (fill to sea level); iterate because capped cells hand
    // their share back to the rest.
    let remainingKm3 = volumeKm3;
    while (remainingKm3 > 0) {
      let weightSum = 0;
      for (let index = 0; index < tail; index += 1) {
        const cell = queue[index]!;
        if (sedimentCapacityKm(cell) > 0) {
          weightSum += weight[cell]!;
        }
      }
      if (weightSum <= 0) {
        break;
      }
      let distributedKm3 = 0;
      for (let index = 0; index < tail; index += 1) {
        const cell = queue[index]!;
        const capacityKm = sedimentCapacityKm(cell);
        if (capacityKm <= 0) {
          continue;
        }
        const cellWeight = weight[cell]! / weightSum;
        const cellAreaKm2 = grid.areas[cell]! * radiusSq;
        const deltaKm = Math.min(
          capacityKm,
          (remainingKm3 * cellWeight) / cellAreaKm2,
        );
        depositionDeltaKm[cell] = depositionDeltaKm[cell]! + deltaKm;
        distributedKm3 += deltaKm * cellAreaKm2;
      }
      if (distributedKm3 <= 0) {
        break;
      }
      remainingKm3 -= distributedKm3;
      depositedVolumeKm3 += distributedKm3;
      // One pass distributes everything unless a cap bound;
      // the loop then redistributes only the capped excess.
      if (remainingKm3 <= volumeKm3 * 1e-12) {
        remainingKm3 = 0;
      }
    }
    overflowKm3 += remainingKm3;
  }

  // Bypass overflow to the remaining sea accommodation, in
  // proportion to capacity; if the ocean is full, stack the
  // rest uniformly over sea cells by area (volume is always
  // conserved). With no sea at all, the outlet source takes it.
  // Diagnostic only (M4 confirmation): bypass volume and the
  // distinct cells receiving it. Receivers are marked with a
  // fresh deposition generation in the scratch stamp buffer.
  let bypassVolumeKm3 = 0;
  let bypassCells = 0;
  work.depositionGeneration += 1;
  if (work.depositionGeneration >= 0x7fff_ffff) {
    visited.fill(0);
    work.depositionGeneration = 1;
  }
  const bypassGeneration = work.depositionGeneration;
  const markBypassCell = (cell: number, deltaKm: number): void => {
    if (deltaKm > 0 && visited[cell] !== bypassGeneration) {
      visited[cell] = bypassGeneration;
      bypassCells += 1;
    }
  };
  if (overflowKm3 > 0) {
    bypassVolumeKm3 = overflowKm3;
    let totalCapacityKm3 = 0;
    let seaAreaKm2 = 0;
    for (let cell = 0; cell < cellCount; cell += 1) {
      if (elevation[cell]! > seaLevelM) {
        continue;
      }
      seaAreaKm2 += grid.areas[cell]! * radiusSq;
      const capacityKm = sedimentCapacityKm(cell);
      weight[cell] = capacityKm;
      totalCapacityKm3 += capacityKm * grid.areas[cell]! * radiusSq;
    }
    if (totalCapacityKm3 > 0) {
      const bypassKm3 = Math.min(overflowKm3, totalCapacityKm3);
      for (let cell = 0; cell < cellCount; cell += 1) {
        if (elevation[cell]! > seaLevelM) {
          continue;
        }
        const capacityKm = weight[cell]!;
        if (capacityKm <= 0) {
          continue;
        }
        const cellAreaKm2 = grid.areas[cell]! * radiusSq;
        const deltaKm =
          (bypassKm3 * (capacityKm * cellAreaKm2)) /
          totalCapacityKm3 /
          cellAreaKm2;
        depositionDeltaKm[cell] = depositionDeltaKm[cell]! + deltaKm;
        depositedVolumeKm3 += deltaKm * cellAreaKm2;
        markBypassCell(cell, deltaKm);
      }
      overflowKm3 -= bypassKm3;
    }
    if (overflowKm3 > 0 && seaAreaKm2 > 0) {
      for (let cell = 0; cell < cellCount; cell += 1) {
        if (elevation[cell]! > seaLevelM) {
          continue;
        }
        const cellAreaKm2 = grid.areas[cell]! * radiusSq;
        const deltaKm = (overflowKm3 * cellAreaKm2) / seaAreaKm2 / cellAreaKm2;
        depositionDeltaKm[cell] = depositionDeltaKm[cell]! + deltaKm;
        depositedVolumeKm3 += deltaKm * cellAreaKm2;
        markBypassCell(cell, deltaKm);
      }
    } else if (overflowKm3 > 0 && sourceCount > 0) {
      const source = work.depositionSources[0]!;
      const cellAreaKm2 = grid.areas[source]! * radiusSq;
      depositionDeltaKm[source] =
        depositionDeltaKm[source]! + overflowKm3 / cellAreaKm2;
      depositedVolumeKm3 += overflowKm3;
      markBypassCell(source, overflowKm3 / cellAreaKm2);
    }
  }

  // Field updates in parallel with the sample write-back below.
  for (let index = 0; index < orderCount; index += 1) {
    const cell = order[index]!;
    const appliedKm = depthM[cell]! / config.metersPerKilometer;
    if (appliedKm <= 0) {
      continue;
    }
    // Sediment layer first, then thickness / volcanic body.
    let remainingKm = appliedKm;
    const sedimentTakenKm = Math.min(fields.sediment[cell]!, remainingKm);
    fields.sediment[cell] = fields.sediment[cell]! - sedimentTakenKm;
    remainingKm -= sedimentTakenKm;
    if (remainingKm > 0) {
      if (fields.crustType[cell] === CRUST_CONTINENTAL) {
        fields.thickness[cell] = Math.max(
          config.erosionContinentalMinThicknessKm,
          fields.thickness[cell]! - remainingKm,
        );
      } else {
        fields.volcanic[cell] = Math.max(
          0,
          fields.volcanic[cell]! - remainingKm,
        );
      }
    }
  }
  let maxSedimentKm = 0;
  for (let cell = 0; cell < cellCount; cell += 1) {
    const deltaKm = depositionDeltaKm[cell]!;
    if (deltaKm > 0) {
      fields.sediment[cell] = fields.sediment[cell]! + deltaKm;
    }
    if (fields.sediment[cell]! > maxSedimentKm) {
      maxSedimentKm = fields.sediment[cell]!;
    }
  }

  // Sample write-back: same delta to owning-plate samples in
  // the cell, floors applied per sample. The volume tallies are
  // diagnostic only (see diagnostics.ts): each sample's actual
  // delta is converted with its cell area, and cells holding an
  // owning-plate sample are marked so the field volume in
  // owner-less cells can be reported as the write-back loss.
  let sampleErodedVolumeKm3 = 0;
  let sampleDepositedVolumeKm3 = 0;
  work.depositionGeneration += 1;
  if (work.depositionGeneration >= 0x7fff_ffff) {
    visited.fill(0);
    work.depositionGeneration = 1;
  }
  const ownerGeneration = work.depositionGeneration;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    const cell = samples.cell[sample]!;
    if (samples.plate[sample] !== fields.plateId[cell]!) {
      continue;
    }
    visited[cell] = ownerGeneration;
    const cellAreaKm2 = grid.areas[cell]! * radiusSq;
    const appliedKm = depthM[cell]! / config.metersPerKilometer;
    if (appliedKm > 0) {
      let remainingKm = appliedKm;
      const sedimentTakenKm = Math.min(samples.sediment[sample]!, remainingKm);
      samples.sediment[sample] = samples.sediment[sample]! - sedimentTakenKm;
      remainingKm -= sedimentTakenKm;
      let baseTakenKm = 0;
      if (
        remainingKm > 0 &&
        samples.crustType[sample] === fields.crustType[cell]!
      ) {
        if (samples.crustType[sample] === CRUST_CONTINENTAL) {
          const beforeKm = samples.thickness[sample]!;
          samples.thickness[sample] = Math.max(
            config.erosionContinentalMinThicknessKm,
            beforeKm - remainingKm,
          );
          baseTakenKm = beforeKm - samples.thickness[sample]!;
        } else {
          const beforeKm = samples.volcanic[sample]!;
          samples.volcanic[sample] = Math.max(0, beforeKm - remainingKm);
          baseTakenKm = beforeKm - samples.volcanic[sample]!;
        }
      }
      sampleErodedVolumeKm3 +=
        (sedimentTakenKm + baseTakenKm) * cellAreaKm2;
    }
    const deltaKm = depositionDeltaKm[cell]!;
    if (deltaKm > 0) {
      samples.sediment[sample] = samples.sediment[sample]! + deltaKm;
      sampleDepositedVolumeKm3 += deltaKm * cellAreaKm2;
    }
  }
  let noOwnerErodedVolumeKm3 = 0;
  let noOwnerDepositedVolumeKm3 = 0;
  for (let cell = 0; cell < cellCount; cell += 1) {
    if (visited[cell] === ownerGeneration) {
      continue;
    }
    const cellAreaKm2 = grid.areas[cell]! * radiusSq;
    noOwnerErodedVolumeKm3 +=
      (depthM[cell]! / config.metersPerKilometer) * cellAreaKm2;
    noOwnerDepositedVolumeKm3 += depositionDeltaKm[cell]! * cellAreaKm2;
  }
  diagnostics.erosionErodedVolumeKm3 = erodedVolumeKm3;
  diagnostics.erosionDepositedVolumeKm3 = depositedVolumeKm3;
  diagnostics.erosionMaxDepthM = maxDepthM;
  diagnostics.erosionMouthCells = mouthCells;
  diagnostics.maxSedimentKm = maxSedimentKm;
  diagnostics.erosionSampleErodedVolumeKm3 = sampleErodedVolumeKm3;
  diagnostics.erosionSampleDepositedVolumeKm3 = sampleDepositedVolumeKm3;
  diagnostics.erosionWritebackNoOwnerErodedVolumeKm3 =
    noOwnerErodedVolumeKm3;
  diagnostics.erosionWritebackNoOwnerDepositedVolumeKm3 =
    noOwnerDepositedVolumeKm3;
  diagnostics.depositionBypassVolumeKm3 = bypassVolumeKm3;
  diagnostics.depositionBypassCells = bypassCells;
}
