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

import {
  DEPOSITION_MAX_ITERATIONS,
  DEPOSITION_PROGRESS_TOLERANCE_RELATIVE,
  INITIAL_GENERATION_DEFAULTS,
} from '../../config/defaults.ts';
import { UniformClimate } from '../climate.ts';
import { computeBaseElevation } from '../isostasy.ts';
import {
  CONVERGENCE_OCEANIC_CONTINENTAL,
  CONVERGENCE_OCEANIC_OCEANIC,
  CRUST_CONTINENTAL,
  type SimState,
} from './state.ts';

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
  const seaLevelM = state.seaLevelM;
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
  const neighborChordLength = grid.neighborChordLength;
  const neighborOffsets = grid.neighborOffsets;
  const neighborIndices = grid.neighborIndices;
  const flowDistanceKm = work.flowDistanceKm;
  while (heapSize > 0) {
    const cell = heapPop(heap, filled, heapSize);
    heapSize -= 1;
    if (elevation[cell]! > seaLevelM) {
      order[work.flowOrderCount] = cell;
      work.flowOrderCount += 1;
    }
    const start = neighborOffsets[cell]!;
    const end = neighborOffsets[cell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      const neighbor = neighborIndices[edge]!;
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
      flowDistanceKm[neighbor] = neighborChordLength[edge]! * config.radiusKm;
      heapPush(heap, filled, heapSize, neighbor);
      heapSize += 1;
    }
  }

  // Drainage area: own area (solid angle * R^2) accumulated from
  // upstream to downstream, i.e. flowOrder in reverse. A land
  // cell whose receiver is sea keeps its total as the river
  // mouth accumulation consumed by deposition in M4 step (3).
  const drainage = work.drainageAreaKm2;
  const cellAreaKm2 = work.cellAreaKm2;
  for (let index = 0; index < work.flowOrderCount; index += 1) {
    const cell = order[index]!;
    drainage[cell] = cellAreaKm2[cell]!;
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
 * Accommodation limit (M4 final fix): a sea cell accepts
 * sediment only up to sea level and only up to the
 * sedimentMaxKm thickness cap: capacity is
 * min(capacity to sea level, sedimentMaxKm - current), with the
 * sea-level capacity derived from sedimentElevationMPerKm
 * (300 m/km), the same constant as the 6.8 elevation
 * composition. Without a cap, concentrated coastal deposition
 * raises sediment far above sea level, the next step erodes
 * that artificial mountain and redeposits it, and the feedback
 * piles sediment up without bound (measured: 1186 km of
 * sediment in the 200 Myr orogen test at K = 300). Volume that
 * does not fit within the deposition radius bypasses only to
 * sea cells within sedimentBypassRadiusKm (1000 km, BFS path
 * through sea cells) of an overflowing river mouth, in
 * proportion to their remaining capacity; overflow is pooled
 * across mouths for the bypass distribution, so a parcel can
 * land near a different mouth than its own, but never farther
 * than the bypass radius from every overflowing mouth. The
 * remainder is discarded as far-ocean outflow
 * (diagnostics.depositionOutflowVolumeKm3) rather than draping
 * the whole ocean. In the no-sea case there is nowhere to
 * deposit, so the whole flux is outflow.
 *
 * Consolidation (M4 final fix): after erosion and deposition,
 * sediment on cells above sea level (judged by the exact final
 * elevation composition and trench deepening
 * included) is converted to crust thickness every step.
 * Continental cells add it to thickness up to maxThicknessKm
 * (any excess over the cap stays as sediment). Oceanic cells
 * fill thickness only to oceanicThicknessKm; the excess moves
 * to adjacent sea cells within their accommodation (sea level
 * and the sediment cap), split in proportion to capacity, and
 * only what cannot move becomes consolidated thickness beyond
 * the oceanic cap (crust type stays oceanic; the isostatic
 * base elevation of oceanic crust does not depend on
 * thickness, so removing the sediment still lowers the cell).
 * Converted volume is diagnostics.sedimentConsolidatedVolumeKm3
 * and the balance reads eroded = deposited (net = gross -
 * consolidated) + consolidated + outflow.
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
  const seaLevelM = state.seaLevelM;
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
  work.depositionOverflowVolumeKm3.fill(0);

  // Implicit solver, downstream first.
  const coefficientK = config.erosionCoefficientK;
  const precipitationReference = config.precipitationReference;
  // The uniform provider returns one value for every cell;
  // hoist it out of the per-cell solver loop (M5.5). Other
  // providers still answer per cell.
  const uniformPrecipitation =
    state.climate instanceof UniformClimate
      ? state.climate.precipitation(0, state.timeMyr)
      : null;
  const drainageAreaKm2 = work.drainageAreaKm2;
  const flowDistanceKm = work.flowDistanceKm;
  const crustType = fields.crustType;
  const thickness = fields.thickness;
  const volcanic = fields.volcanic;
  const sediment = fields.sediment;
  let erodedVolumeKm3 = 0;
  let maxDepthM = 0;
  for (let index = 0; index < orderCount; index += 1) {
    const cell = order[index]!;
    const parent = receiver[cell]!;
    const heightM = filled[cell]!;
    const distanceKm = flowDistanceKm[cell]!;
    let solvedM = heightM;
    let appliedM = 0;
    if (parent >= 0 && distanceKm > 0 && coefficientK > 0) {
      const receiverStarM =
        elevation[parent]! > seaLevelM ? elevationStar[parent]! : seaLevelM;
      const precipitation =
        uniformPrecipitation ??
        state.climate.precipitation(cell, state.timeMyr);
      const effectiveK =
        coefficientK * (precipitation / precipitationReference);
      const factor =
        (effectiveK * Math.sqrt(drainageAreaKm2[cell]!) * config.dtMyr) /
        (config.metersPerKilometer * distanceKm);
      solvedM = (heightM + factor * receiverStarM) / (1 + factor);
      const depth = heightM - solvedM;
      if (depth > 0) {
        const baseAvailableM =
          crustType[cell] === CRUST_CONTINENTAL
            ? (thickness[cell]! - config.erosionContinentalMinThicknessKm) *
              config.metersPerKilometer
            : volcanic[cell]! * config.metersPerKilometer;
        const availableM =
          sediment[cell]! * config.metersPerKilometer +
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
  const neighborChordLength = grid.neighborChordLength;
  const queue = work.depositionQueue;
  const visited = work.depositionVisitedStamp;
  const distance = work.depositionDistanceKm;
  const weight = work.depositionWeight;
  const depositionCapacityKm = work.depositionCapacityKm;
  // Sediment thickness a cell can still accept: up to sea
  // level and up to the sedimentMaxKm cap, given this step's
  // deposition so far. Computed from the unsmoothed elevation
  // components (e_base + 1000 * volcanic +
  // sedimentElevationMPerKm * sediment, spec 6.8), not
  // fields.elevation: the trench term
  // in computeElevation can hold fields.elevation far below the
  // composed value, which let sediment stack tens of km past
  // sea level when capacity was judged from it. elevationBase
  // is the value computeElevation just produced for this step.
  const sedimentElevationMPerKm = config.sedimentElevationMPerKm;
  const sedimentCapacityKm = (cell: number): number => {
    const currentKm = fields.sediment[cell]! + depositionDeltaKm[cell]!;
    return Math.max(
      0,
      Math.min(
        (seaLevelM -
          (work.elevationBase[cell]! +
            config.metersPerKilometer * fields.volcanic[cell]! +
            sedimentElevationMPerKm * currentKm)) /
          sedimentElevationMPerKm,
        config.sedimentMaxKm - currentKm,
      ),
    );
  };
  let depositedVolumeKm3 = 0;
  let overflowKm3 = 0;
  let overflowSourceCount = 0;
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
        const nextDistanceKm =
          cellDistanceKm + neighborChordLength[edge]! * config.radiusKm;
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
    let distributionIterations = 0;
    while (remainingKm3 > 0) {
      distributionIterations += 1;
      if (distributionIterations > DEPOSITION_MAX_ITERATIONS) {
        // Safety valve only (see defaults.ts): leave the
        // remainder to the overflow path below.
        break;
      }
      // Capacity is cached for this iteration: a cell's own
      // delta is the only thing that changes its capacity, and
      // it is written once below, after the cache is read.
      let weightSum = 0;
      for (let index = 0; index < tail; index += 1) {
        const cell = queue[index]!;
        const capacityKm = sedimentCapacityKm(cell);
        depositionCapacityKm[cell] = capacityKm;
        if (capacityKm > 0) {
          weightSum += weight[cell]!;
        }
      }
      if (weightSum <= 0) {
        break;
      }
      let distributedKm3 = 0;
      for (let index = 0; index < tail; index += 1) {
        const cell = queue[index]!;
        const capacityKm = depositionCapacityKm[cell]!;
        if (capacityKm <= 0) {
          continue;
        }
        const cellWeight = weight[cell]! / weightSum;
        const cellAreaKm2 = work.cellAreaKm2[cell]!;
        const deltaKm = Math.min(
          capacityKm,
          (remainingKm3 * cellWeight) / cellAreaKm2,
        );
        depositionDeltaKm[cell] = depositionDeltaKm[cell]! + deltaKm;
        distributedKm3 += deltaKm * cellAreaKm2;
      }
      remainingKm3 -= distributedKm3;
      depositedVolumeKm3 += distributedKm3;
      if (
        distributedKm3 <=
        volumeKm3 * DEPOSITION_PROGRESS_TOLERANCE_RELATIVE
      ) {
        // No meaningful progress: the only capacity left is a
        // floating-point residue on cells already filled to
        // their cap (see defaults.ts). Without this break the
        // loop spins forever distributing ~0 per pass. The
        // remainder goes to the overflow (bypass/outflow)
        // path below, so the volume balance still closes.
        break;
      }
      // One pass distributes everything unless a cap bound;
      // the loop then redistributes only the capped excess.
      if (
        remainingKm3 <=
        volumeKm3 * DEPOSITION_PROGRESS_TOLERANCE_RELATIVE
      ) {
        remainingKm3 = 0;
      }
    }
    if (remainingKm3 > 0) {
      overflowKm3 += remainingKm3;
      work.depositionOverflowSources[overflowSourceCount] = source;
      overflowSourceCount += 1;
      work.depositionOverflowVolumeKm3[source] = remainingKm3;
    }
  }

  // Bypass overflow to sea cells within sedimentBypassRadiusKm
  // of an overflowing river mouth (multi-source BFS through sea
  // cells, accumulated chord distance), in proportion to their
  // remaining accommodation. Whatever does not fit there is
  // far-ocean outflow and is discarded. Diagnostic only:
  // bypass volume is the overflow entering this phase and
  // bypassCells the distinct cells that received a delta.
  let bypassVolumeKm3 = 0;
  let bypassCells = 0;
  let outflowVolumeKm3 = 0;
  if (overflowKm3 > 0) {
    bypassVolumeKm3 = overflowKm3;
    work.depositionGeneration += 1;
    if (work.depositionGeneration >= 0x7fff_ffff) {
      visited.fill(0);
      work.depositionGeneration = 1;
    }
    const bypassGeneration = work.depositionGeneration;
    let head = 0;
    let tail = 0;
    for (let index = 0; index < overflowSourceCount; index += 1) {
      const source = work.depositionOverflowSources[index]!;
      if (elevation[source]! > seaLevelM) {
        continue;
      }
      if (visited[source] === bypassGeneration) {
        continue;
      }
      visited[source] = bypassGeneration;
      distance[source] = 0;
      queue[tail] = source;
      tail += 1;
    }
    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      const cellDistanceKm = distance[cell]!;
      if (cellDistanceKm >= config.sedimentBypassRadiusKm) {
        continue;
      }
      const start = grid.neighborOffsets[cell]!;
      const end = grid.neighborOffsets[cell + 1]!;
      for (let edge = start; edge < end; edge += 1) {
        const neighbor = grid.neighborIndices[edge]!;
        if (visited[neighbor] === bypassGeneration) {
          continue;
        }
        if (elevation[neighbor]! > seaLevelM) {
          continue;
        }
        const nextDistanceKm =
          cellDistanceKm + neighborChordLength[edge]! * config.radiusKm;
        if (nextDistanceKm > config.sedimentBypassRadiusKm) {
          continue;
        }
        visited[neighbor] = bypassGeneration;
        distance[neighbor] = nextDistanceKm;
        queue[tail] = neighbor;
        tail += 1;
      }
    }
    let totalCapacityKm3 = 0;
    for (let index = 0; index < tail; index += 1) {
      const cell = queue[index]!;
      const capacityKm = sedimentCapacityKm(cell);
      weight[cell] = capacityKm;
      totalCapacityKm3 += capacityKm * grid.areas[cell]! * radiusSq;
    }
    let distributedKm3 = 0;
    if (totalCapacityKm3 > 0) {
      const bypassKm3 = Math.min(overflowKm3, totalCapacityKm3);
      for (let index = 0; index < tail; index += 1) {
        const cell = queue[index]!;
        const capacityKm = weight[cell]!;
        if (capacityKm <= 0) {
          continue;
        }
        const cellAreaKm2 = work.cellAreaKm2[cell]!;
        const deltaKm =
          (bypassKm3 * (capacityKm * cellAreaKm2)) /
          totalCapacityKm3 /
          cellAreaKm2;
        depositionDeltaKm[cell] = depositionDeltaKm[cell]! + deltaKm;
        depositedVolumeKm3 += deltaKm * cellAreaKm2;
        distributedKm3 += deltaKm * cellAreaKm2;
        if (deltaKm > 0) {
          bypassCells += 1;
        }
      }
    }
    outflowVolumeKm3 = Math.max(0, overflowKm3 - distributedKm3);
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
  for (let cell = 0; cell < cellCount; cell += 1) {
    const deltaKm = depositionDeltaKm[cell]!;
    if (deltaKm > 0) {
      fields.sediment[cell] = fields.sediment[cell]! + deltaKm;
    }
  }

  // Consolidation of above-sea sediment (see the process
  // comment). Judged on the exact final elevation composition
  // so a cell that the final composition lifts above sea
  // level consolidates too; elevationBase is first recomputed
  // from the post-erosion thickness/age. Cells are processed
  // in index order with immediate field updates: conversion
  // never raises a neighbour's final elevation (continental
  // conversion trades 300 m/km of sediment for ~151.5 m/km of
  // isostatic thickness, oceanic conversion only removes
  // sediment, and transfers are capped so the recipient's
  // final elevation stays at or below sea level), so one pass
  // leaves no above-sea sediment behind except continental
  // excess over the 70 km cap.
  computeBaseElevation(
    fields.crustType,
    fields.thickness,
    fields.age,
    work.elevationBase,
  );
  // Composed elevations are cached for this pass (M5.5): the
  // same cell is judged as itself and as a smoothing
  // neighbour of several transition cells. The cached value
  // is the exact expression below; entries are invalidated
  // wherever the pass mutates sediment/thickness/elevationBase.
  work.composedElevationGeneration += 1;
  if (work.composedElevationGeneration >= 0x7fff_ffff) {
    work.composedElevationStamp.fill(0);
    work.composedElevationGeneration = 1;
  }
  const composedGeneration = work.composedElevationGeneration;
  const composedCache = work.composedElevationCache;
  const composedStamp = work.composedElevationStamp;
  const elevationBase = work.elevationBase;
  const convergenceStamp = work.convergenceStamp;
  const convergenceGeneration = work.convergenceGeneration;
  const nearestConvergentSegment = work.nearestConvergentSegment;
  const segmentKind = work.segmentKind;
  const segmentSubductingPlate = work.segmentSubductingPlate;
  const boundaryDistanceKm = work.boundaryDistanceKm;
  const fieldPlateId = fields.plateId;
  const composedElevationM = (cell: number): number => {
    if (composedStamp[cell] === composedGeneration) {
      return composedCache[cell]!;
    }
    let composed =
      elevationBase[cell]! +
      config.metersPerKilometer * volcanic[cell]! +
      sedimentElevationMPerKm * sediment[cell]!;
    const segment =
      convergenceStamp[cell] === convergenceGeneration
        ? nearestConvergentSegment[cell]!
        : -1;
    if (
      segment >= 0 &&
      (segmentKind[segment] === CONVERGENCE_OCEANIC_CONTINENTAL ||
        segmentKind[segment] === CONVERGENCE_OCEANIC_OCEANIC) &&
      fieldPlateId[cell] === segmentSubductingPlate[segment]! &&
      crustType[cell] !== CRUST_CONTINENTAL &&
      boundaryDistanceKm[cell]! < config.trenchWidthKm
    ) {
      composed -=
        config.trenchDepthKm *
        config.metersPerKilometer *
        (1 - boundaryDistanceKm[cell]! / config.trenchWidthKm);
    }
    composedCache[cell] = composed;
    composedStamp[cell] = composedGeneration;
    return composed;
  };
  const finalElevationM = (cell: number): number => {
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    let transition = false;
    for (let edge = start; edge < end; edge += 1) {
      if (crustType[grid.neighborIndices[edge]!] !== crustType[cell]) {
        transition = true;
        break;
      }
    }
    if (!transition) {
      return composedElevationM(cell);
    }
    let sum = composedElevationM(cell);
    for (let edge = start; edge < end; edge += 1) {
      sum += composedElevationM(grid.neighborIndices[edge]!);
    }
    return sum / (1 + (end - start));
  };
  // Sediment an adjacent sea cell can still accept without its
  // composed or final (smoothed) elevation crossing sea level
  // and without crossing the thickness cap.
  const transferCapacityKm = (cell: number): number => {
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    let transition = false;
    for (let edge = start; edge < end; edge += 1) {
      if (crustType[grid.neighborIndices[edge]!] !== crustType[cell]) {
        transition = true;
        break;
      }
    }
    const smoothingFactor = transition ? 1 + (end - start) : 1;
    return Math.max(
      0,
      Math.min(
        (seaLevelM - composedElevationM(cell)) / sedimentElevationMPerKm,
        ((seaLevelM - finalElevationM(cell)) / sedimentElevationMPerKm) *
          smoothingFactor,
        config.sedimentMaxKm - sediment[cell]!,
      ),
    );
  };
  work.consolidationRemovedKm.fill(0);
  work.consolidationThicknessKm.fill(0);
  work.consolidationTransferKm.fill(0);
  let consolidatedVolumeKm3 = 0;
  let consolidationTransferredVolumeKm3 = 0;
  let consolidatedCells = 0;
  for (let cell = 0; cell < cellCount; cell += 1) {
    const sedimentKm = fields.sediment[cell]!;
    if (sedimentKm <= 0 || finalElevationM(cell) <= seaLevelM) {
      continue;
    }
    const cellAreaKm2 = work.cellAreaKm2[cell]!;
    let removedKm: number;
    let thicknessKm: number;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      thicknessKm = Math.min(
        sedimentKm,
        Math.max(0, config.maxThicknessKm - fields.thickness[cell]!),
      );
      removedKm = thicknessKm;
    } else {
      const toOceanicKm = Math.min(
        sedimentKm,
        Math.max(0, config.oceanicThicknessKm - fields.thickness[cell]!),
      );
      thicknessKm = toOceanicKm;
      removedKm = toOceanicKm;
      let excessKm = sedimentKm - toOceanicKm;
      if (excessKm > 0) {
        const start = grid.neighborOffsets[cell]!;
        const end = grid.neighborOffsets[cell + 1]!;
        let totalCapacityKm3 = 0;
        for (let edge = start; edge < end; edge += 1) {
          const neighbor = grid.neighborIndices[edge]!;
          const capacityKm = transferCapacityKm(neighbor);
          weight[neighbor] = capacityKm;
          totalCapacityKm3 +=
            capacityKm * grid.areas[neighbor]! * radiusSq;
        }
        const excessKm3 = excessKm * cellAreaKm2;
        const transferKm3 = Math.min(excessKm3, totalCapacityKm3);
        if (transferKm3 > 0 && totalCapacityKm3 > 0) {
          for (let edge = start; edge < end; edge += 1) {
            const neighbor = grid.neighborIndices[edge]!;
            const capacityKm = weight[neighbor]!;
            if (capacityKm <= 0) {
              continue;
            }
            const neighborAreaKm2 = work.cellAreaKm2[neighbor]!;
            const deltaKm =
              (transferKm3 * (capacityKm * neighborAreaKm2)) /
              totalCapacityKm3 /
              neighborAreaKm2;
            fields.sediment[neighbor] =
              fields.sediment[neighbor]! + deltaKm;
            composedStamp[neighbor] = 0;
            work.consolidationTransferKm[neighbor] =
              work.consolidationTransferKm[neighbor]! + deltaKm;
            consolidationTransferredVolumeKm3 += deltaKm * neighborAreaKm2;
          }
          removedKm += transferKm3 / cellAreaKm2;
          excessKm -= transferKm3 / cellAreaKm2;
        }
        if (excessKm > 0) {
          // Nowhere to pass it: consolidated thickness beyond
          // the oceanic cap (crust type stays oceanic).
          const fallbackKm = Math.min(
            excessKm,
            Math.max(
              0,
              config.maxThicknessKm -
                fields.thickness[cell]! -
                thicknessKm,
            ),
          );
          thicknessKm += fallbackKm;
          removedKm += fallbackKm;
        }
      }
    }
    if (removedKm <= 0) {
      continue;
    }
    fields.sediment[cell] = sedimentKm - removedKm;
    fields.thickness[cell] = fields.thickness[cell]! + thicknessKm;
    composedStamp[cell] = 0;
    if (
      fields.crustType[cell] === CRUST_CONTINENTAL &&
      thicknessKm > 0
    ) {
      // Keep the composed-elevation base in sync for later
      // cells' smoothing judgement in this pass.
      work.elevationBase[cell] =
        work.elevationBase[cell]! +
        config.metersPerKilometer *
          INITIAL_GENERATION_DEFAULTS.isostasy.continentalSlope *
          thicknessKm;
    }
    work.consolidationRemovedKm[cell] =
      work.consolidationRemovedKm[cell]! + removedKm;
    work.consolidationThicknessKm[cell] =
      work.consolidationThicknessKm[cell]! + thicknessKm;
    consolidatedVolumeKm3 += thicknessKm * cellAreaKm2;
    if (thicknessKm > 0) {
      consolidatedCells += 1;
    }
  }
  // One scan for the sediment maximum and the write-back
  // flag: cells with no erosion/deposition/consolidation
  // delta need no per-sample delta handling below (M5.5).
  const writebackNeeded = work.writebackNeeded;
  const consolidationRemoved = work.consolidationRemovedKm;
  const consolidationThickness = work.consolidationThicknessKm;
  const consolidationTransfer = work.consolidationTransferKm;
  let maxSedimentKm = 0;
  for (let cell = 0; cell < cellCount; cell += 1) {
    if (sediment[cell]! > maxSedimentKm) {
      maxSedimentKm = sediment[cell]!;
    }
    writebackNeeded[cell] =
      depthM[cell]! > 0 ||
      depositionDeltaKm[cell]! > 0 ||
      consolidationRemoved[cell]! > 0 ||
      consolidationThickness[cell]! > 0 ||
      consolidationTransfer[cell]! > 0
        ? 1
        : 0;
  }

  // Sample write-back: same delta to owning-plate samples in
  // the cell, floors applied per sample. The volume tallies are
  // diagnostic only (see diagnostics.ts): each sample's actual
  // delta is converted with its cell area, and cells holding an
  // owning-plate sample are marked so the field volume in
  // owner-less cells can be reported as the write-back loss.
  let sampleErodedVolumeKm3 = 0;
  let sampleDepositedVolumeKm3 = 0;
  work.writebackErodedDeltaSumKm.fill(0);
  work.writebackDepositedDeltaSumKm.fill(0);
  work.writebackOwnerCount.fill(0);
  work.depositionGeneration += 1;
  if (work.depositionGeneration >= 0x7fff_ffff) {
    visited.fill(0);
    work.depositionGeneration = 1;
  }
  const ownerGeneration = work.depositionGeneration;
  const writebackOwnerCount = work.writebackOwnerCount;
  const writebackErodedDeltaSumKm = work.writebackErodedDeltaSumKm;
  const writebackDepositedDeltaSumKm = work.writebackDepositedDeltaSumKm;
  const sampleAliveList = samples.aliveList;
  const sampleCell = samples.cell;
  const samplePlate = samples.plate;
  const sampleCrustType = samples.crustType;
  const sampleThickness = samples.thickness;
  const sampleVolcanic = samples.volcanic;
  const sampleSediment = samples.sediment;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = sampleAliveList[index]!;
    const cell = sampleCell[sample]!;
    if (samplePlate[sample] !== fieldPlateId[cell]!) {
      continue;
    }
    visited[cell] = ownerGeneration;
    writebackOwnerCount[cell] = writebackOwnerCount[cell]! + 1;
    if (writebackNeeded[cell] === 0) {
      continue;
    }
    const cellAreaKm2 = work.cellAreaKm2[cell]!;
    const appliedKm = depthM[cell]! / config.metersPerKilometer;
    if (appliedKm > 0) {
      let remainingKm = appliedKm;
      const sedimentTakenKm = Math.min(sampleSediment[sample]!, remainingKm);
      sampleSediment[sample] = sampleSediment[sample]! - sedimentTakenKm;
      remainingKm -= sedimentTakenKm;
      let baseTakenKm = 0;
      if (
        remainingKm > 0 && sampleCrustType[sample] === crustType[cell]!
      ) {
        if (sampleCrustType[sample] === CRUST_CONTINENTAL) {
          const beforeKm = sampleThickness[sample]!;
          sampleThickness[sample] = Math.max(
            config.erosionContinentalMinThicknessKm,
            beforeKm - remainingKm,
          );
          baseTakenKm = beforeKm - sampleThickness[sample]!;
        } else {
          const beforeKm = sampleVolcanic[sample]!;
          sampleVolcanic[sample] = Math.max(0, beforeKm - remainingKm);
          baseTakenKm = beforeKm - sampleVolcanic[sample]!;
        }
      }
      sampleErodedVolumeKm3 +=
        (sedimentTakenKm + baseTakenKm) * cellAreaKm2;
      writebackErodedDeltaSumKm[cell] =
        writebackErodedDeltaSumKm[cell]! + sedimentTakenKm + baseTakenKm;
    }
    const deltaKm = depositionDeltaKm[cell]!;
    if (deltaKm > 0) {
      // Sample sediment obeys the same thickness cap as the
      // field (a sample already over the cap keeps its excess;
      // it only ever decreases from there).
      const beforeKm = sampleSediment[sample]!;
      const appliedKm =
        beforeKm >= config.sedimentMaxKm
          ? 0
          : Math.min(deltaKm, config.sedimentMaxKm - beforeKm);
      sampleSediment[sample] = beforeKm + appliedKm;
      sampleDepositedVolumeKm3 += appliedKm * cellAreaKm2;
      writebackDepositedDeltaSumKm[cell] =
        writebackDepositedDeltaSumKm[cell]! + appliedKm;
    }
    // Consolidation write-back: remove the consolidated /
    // transferred-away sediment from owning samples, add the
    // thickness to samples of the field crust type, and add
    // transferred-in sediment under the cap.
    const consolidationRemovedKm = consolidationRemoved[cell]!;
    if (consolidationRemovedKm > 0) {
      sampleSediment[sample] = Math.max(
        0,
        sampleSediment[sample]! - consolidationRemovedKm,
      );
    }
    const consolidationThicknessKm = consolidationThickness[cell]!;
    if (
      consolidationThicknessKm > 0 &&
      sampleCrustType[sample] === crustType[cell]!
    ) {
      sampleThickness[sample] = Math.min(
        config.maxThicknessKm,
        sampleThickness[sample]! + consolidationThicknessKm,
      );
    }
    const consolidationTransferKm = consolidationTransfer[cell]!;
    if (consolidationTransferKm > 0) {
      const beforeKm = sampleSediment[sample]!;
      if (beforeKm < config.sedimentMaxKm) {
        sampleSediment[sample] =
          beforeKm +
          Math.min(
            consolidationTransferKm,
            config.sedimentMaxKm - beforeKm,
          );
      }
    }
  }
  let sampleMeanErodedVolumeKm3 = 0;
  let sampleMeanDepositedVolumeKm3 = 0;
  let noOwnerErodedVolumeKm3 = 0;
  let noOwnerDepositedVolumeKm3 = 0;
  for (let cell = 0; cell < cellCount; cell += 1) {
    const owners = writebackOwnerCount[cell]!;
    if (owners > 0) {
      const cellAreaKm2 = work.cellAreaKm2[cell]!;
      sampleMeanErodedVolumeKm3 +=
        (writebackErodedDeltaSumKm[cell]! / owners) * cellAreaKm2;
      sampleMeanDepositedVolumeKm3 +=
        (writebackDepositedDeltaSumKm[cell]! / owners) * cellAreaKm2;
    }
    if (visited[cell] !== ownerGeneration) {
      const cellAreaKm2 = work.cellAreaKm2[cell]!;
      noOwnerErodedVolumeKm3 +=
        (depthM[cell]! / config.metersPerKilometer) * cellAreaKm2;
      noOwnerDepositedVolumeKm3 += depositionDeltaKm[cell]! * cellAreaKm2;
    }
  }
  diagnostics.erosionErodedVolumeKm3 = erodedVolumeKm3;
  diagnostics.erosionDepositedGrossVolumeKm3 = depositedVolumeKm3;
  diagnostics.sedimentConsolidatedVolumeKm3 = consolidatedVolumeKm3;
  diagnostics.sedimentConsolidationTransferredVolumeKm3 =
    consolidationTransferredVolumeKm3;
  diagnostics.sedimentConsolidatedCells = consolidatedCells;
  diagnostics.depositionOutflowVolumeKm3 = outflowVolumeKm3;
  // Net deposition, so eroded = deposited + consolidated +
  // outflow holds to float rounding.
  diagnostics.erosionDepositedVolumeKm3 =
    depositedVolumeKm3 - consolidatedVolumeKm3;
  diagnostics.erosionMaxDepthM = maxDepthM;
  diagnostics.erosionMouthCells = mouthCells;
  diagnostics.maxSedimentKm = maxSedimentKm;
  diagnostics.erosionSampleErodedVolumeKm3 = sampleErodedVolumeKm3;
  diagnostics.erosionSampleDepositedVolumeKm3 = sampleDepositedVolumeKm3;
  diagnostics.erosionSampleMeanErodedVolumeKm3 =
    sampleMeanErodedVolumeKm3;
  diagnostics.erosionSampleMeanDepositedVolumeKm3 =
    sampleMeanDepositedVolumeKm3;
  diagnostics.erosionWritebackNoOwnerErodedVolumeKm3 =
    noOwnerErodedVolumeKm3;
  diagnostics.erosionWritebackNoOwnerDepositedVolumeKm3 =
    noOwnerDepositedVolumeKm3;
  diagnostics.depositionBypassVolumeKm3 = bypassVolumeKm3;
  diagnostics.depositionBypassCells = bypassCells;
}
