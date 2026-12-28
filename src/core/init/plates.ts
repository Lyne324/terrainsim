import {
  INITIAL_GENERATION_DEFAULTS,
  INTEGRITY_MAX_LANDMASS_FRACTION,
} from '../../config/defaults.ts';
import { createNoise } from '../noise.ts';
import { findNearestCell } from '../grid.ts';
import type { Rng } from '../rng.ts';
import type { SphereGrid } from '../grid.ts';
import { latLonToUnitVector } from './geo.ts';
import type { PlateGenerationParams } from './types.ts';

const PLATE_DEFAULTS = INITIAL_GENERATION_DEFAULTS.platesAlgorithm;

function assertParams(params: PlateGenerationParams): void {
  if (
    !Number.isInteger(params.plateCountMin) ||
    !Number.isInteger(params.plateCountMax) ||
    params.plateCountMin < 1 ||
    params.plateCountMax < params.plateCountMin ||
    !Number.isFinite(params.sizeVariation) ||
    params.sizeVariation < 0 ||
    !Number.isFinite(params.minFraction) ||
    params.minFraction <= 0 ||
    !Number.isFinite(params.maxFraction) ||
    params.maxFraction < params.minFraction ||
    !Number.isFinite(params.continentIntegrity) ||
    params.continentIntegrity < 0 ||
    params.continentIntegrity > 1 ||
    !Number.isFinite(params.radiusKm) ||
    params.radiusKm <= 0
  ) {
    throw new RangeError('Invalid plate generation parameters');
  }
}

function placeSeeds(count: number, rng: Rng): Float32Array {
  const positions = new Float32Array(count * 3);
  let minimumSpacing = PLATE_DEFAULTS.minimumSeedSpacingRad;
  for (let plate = 0; plate < count; plate += 1) {
    let attempts = 0;
    for (;;) {
      const z = rng.nextRange(-1, 1);
      const longitude = rng.nextRange(-Math.PI, Math.PI);
      const radial = Math.sqrt(1 - z * z);
      const x = radial * Math.cos(longitude);
      const y = radial * Math.sin(longitude);
      let accepted = true;
      for (let previous = 0; previous < plate; previous += 1) {
        const offset = previous * 3;
        const dot =
          x * positions[offset]! +
          y * positions[offset + 1]! +
          z * positions[offset + 2]!;
        if (dot > Math.cos(minimumSpacing)) {
          accepted = false;
          break;
        }
      }
      if (accepted) {
        const offset = plate * 3;
        positions[offset] = x;
        positions[offset + 1] = y;
        positions[offset + 2] = z;
        break;
      }
      attempts += 1;
      if (attempts >= PLATE_DEFAULTS.seedPlacementAttempts) {
        minimumSpacing *=
          INITIAL_GENERATION_DEFAULTS.continent.centerSpacingRelaxation;
        attempts = 0;
      }
    }
  }
  return positions;
}

function createTargetFractions(
  count: number,
  variation: number,
  minimum: number,
  maximum: number,
  rng: Rng,
): Float32Array {
  if (count * minimum > 1 || count * maximum < 1) {
    throw new RangeError('Plate fraction limits cannot sum to one');
  }
  const raw = new Float64Array(count);
  const fractions = new Float32Array(count);
  const active = new Uint8Array(count);
  active.fill(1);
  for (let plate = 0; plate < count; plate += 1) {
    raw[plate] = Math.exp(
      variation * rng.nextGaussian() - (variation * variation) / 2,
    );
  }
  let remaining = 1;
  for (let pass = 0; pass < count; pass += 1) {
    let rawTotal = 0;
    for (let plate = 0; plate < count; plate += 1) {
      if (active[plate] === 1) rawTotal += raw[plate]!;
    }
    let clamped = false;
    for (let plate = 0; plate < count; plate += 1) {
      if (active[plate] === 0) continue;
      const candidate = (remaining * raw[plate]!) / rawTotal;
      if (candidate < minimum) {
        fractions[plate] = minimum;
        remaining -= minimum;
        active[plate] = 0;
        clamped = true;
      } else if (candidate > maximum) {
        fractions[plate] = maximum;
        remaining -= maximum;
        active[plate] = 0;
        clamped = true;
      }
    }
    if (!clamped) {
      for (let plate = 0; plate < count; plate += 1) {
        if (active[plate] === 1) {
          fractions[plate] = (remaining * raw[plate]!) / rawTotal;
        }
      }
      break;
    }
  }
  return fractions;
}

function createWarpedPositions(
  grid: SphereGrid,
  radiusKm: number,
  rng: Rng,
): Float32Array {
  const noise = createNoise(rng.nextU32());
  const warped = new Float32Array(grid.positions.length);
  const amplitude =
    PLATE_DEFAULTS.domainWarpAmplitudeKm / radiusKm;
  const frequency = PLATE_DEFAULTS.domainWarpFrequency;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const offset = cell * 3;
    const x = grid.positions[offset]!;
    const y = grid.positions[offset + 1]!;
    const z = grid.positions[offset + 2]!;
    const warpX = noise.noise3(x * frequency + 19, y * frequency, z * frequency);
    const warpY = noise.noise3(x * frequency, y * frequency + 37, z * frequency);
    const warpZ = noise.noise3(x * frequency, y * frequency, z * frequency + 71);
    const radialWarp = warpX * x + warpY * y + warpZ * z;
    const displacedX = x + amplitude * (warpX - radialWarp * x);
    const displacedY = y + amplitude * (warpY - radialWarp * y);
    const displacedZ = z + amplitude * (warpZ - radialWarp * z);
    const inverseLength =
      1 / Math.sqrt(displacedX ** 2 + displacedY ** 2 + displacedZ ** 2);
    warped[offset] = displacedX * inverseLength;
    warped[offset + 1] = displacedY * inverseLength;
    warped[offset + 2] = displacedZ * inverseLength;
  }
  return warped;
}

function assignCells(
  grid: SphereGrid,
  positions: Float32Array,
  seedPositions: Float32Array,
  inverseWeightsSquared: Float64Array,
  plateCount: number,
  plateId: Uint16Array,
  actualAreas: Float64Array,
): void {
  actualAreas.fill(0);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const offset = cell * 3;
    let selectedPlate = 0;
    let selectedDistance = Infinity;
    for (let plate = 0; plate < plateCount; plate += 1) {
      const seedOffset = plate * 3;
      const dot =
        positions[offset]! * seedPositions[seedOffset]! +
        positions[offset + 1]! * seedPositions[seedOffset + 1]! +
        positions[offset + 2]! * seedPositions[seedOffset + 2]!;
      const distanceSquared =
        Math.max(0, 2 - 2 * dot) * inverseWeightsSquared[plate]!;
      if (distanceSquared < selectedDistance) {
        selectedDistance = distanceSquared;
        selectedPlate = plate;
      }
    }
    plateId[cell] = selectedPlate;
    actualAreas[selectedPlate] =
      actualAreas[selectedPlate]! + grid.areas[cell]!;
  }
}

/**
 * Spec 4.4 step 6 connectivity correction: every plate
 * becomes a single connected region by merging enclaves
 * into the adjacent plate with the most contact. Locked
 * cells (`lockedCells` mask, shape lock spec 4.7 / M7-C2)
 * are never reassigned: every component containing locked
 * cells stays with its plate, and unlocked enclaves merge
 * away. With no locked cells this is exactly the original
 * correction, so generated shapes are unchanged.
 */
export function correctPlateConnectivity(
  grid: SphereGrid,
  plateId: Uint16Array,
  plateCount: number,
  lockedCells?: Uint8Array,
): void {
  const visited = new Uint8Array(grid.cellCount);
  const componentQueue = new Uint32Array(grid.cellCount);
  const componentId = new Uint32Array(grid.cellCount);
  const componentHead = new Int32Array(grid.cellCount);
  const componentNext = new Int32Array(grid.cellCount);
  const adjacentCounts = new Uint32Array(plateCount);
  const largestSize = new Uint32Array(plateCount);
  const largestComponent = new Int32Array(plateCount);
  const componentLabel: number[] = [];
  const componentHasLocked: boolean[] = [];
  largestComponent.fill(-1);
  componentHead.fill(-1);
  componentNext.fill(-1);
  let componentCount = 0;

  for (let start = 0; start < grid.cellCount; start += 1) {
    if (visited[start] !== 0) continue;
    const label = plateId[start]!;
    let head = 0;
    let tail = 0;
    componentQueue[tail] = start;
    tail += 1;
    visited[start] = 1;
    const id = componentCount;
    let lastCell = -1;
    while (head < tail) {
      const cell = componentQueue[head]!;
      head += 1;
      componentId[cell] = id;
      if (lastCell < 0) componentHead[id] = cell;
      else componentNext[lastCell] = cell;
      lastCell = cell;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbor = grid.neighborIndices[edge]!;
        if (visited[neighbor] === 0 && plateId[neighbor] === label) {
          visited[neighbor] = 1;
          componentQueue[tail] = neighbor;
          tail += 1;
        }
      }
    }
    if (tail > largestSize[label]!) {
      largestSize[label] = tail;
      largestComponent[label] = id;
    }
    componentLabel[id] = label;
    let hasLocked = false;
    if (lockedCells !== undefined) {
      for (let index = 0; index < tail; index += 1) {
        if (lockedCells[componentQueue[index]!] === 1) {
          hasLocked = true;
          break;
        }
      }
    }
    componentHasLocked[id] = hasLocked;
    componentCount += 1;
  }

  const componentOwner = new Int32Array(componentCount);
  componentOwner.fill(-1);
  const mergeQueue = new Uint32Array(componentCount);
  let queueHead = 0;
  let queueTail = 0;
  const plateHasLockedComponent = new Uint8Array(plateCount);
  for (let id = 0; id < componentCount; id += 1) {
    if (componentHasLocked[id] === true) {
      plateHasLockedComponent[componentLabel[id]!] = 1;
    }
  }
  for (let plate = 0; plate < plateCount; plate += 1) {
    if (largestComponent[plate]! < 0) {
      throw new Error(`Plate ${plate} has no connected component`);
    }
    if (plateHasLockedComponent[plate] === 1) {
      // Locked components stay with their plate verbatim.
      for (let id = 0; id < componentCount; id += 1) {
        if (
          componentLabel[id] === plate &&
          componentHasLocked[id] === true
        ) {
          componentOwner[id] = plate;
          mergeQueue[queueTail] = id;
          queueTail += 1;
        }
      }
    } else {
      const root = largestComponent[plate]!;
      componentOwner[root] = plate;
      mergeQueue[queueTail] = root;
      queueTail += 1;
    }
  }

  while (queueHead < queueTail) {
    const currentComponent = mergeQueue[queueHead]!;
    queueHead += 1;
    const owner = componentOwner[currentComponent]!;
    for (
      let cell = componentHead[currentComponent]!;
      cell >= 0;
      cell = componentNext[cell]!
    ) {
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighborComponent = componentId[grid.neighborIndices[edge]!]!;
        if (componentOwner[neighborComponent]! >= 0) continue;
        adjacentCounts.fill(0);
        for (
          let candidateCell = componentHead[neighborComponent]!;
          candidateCell >= 0;
          candidateCell = componentNext[candidateCell]!
        ) {
          for (
            let candidateEdge = grid.neighborOffsets[candidateCell]!;
            candidateEdge < grid.neighborOffsets[candidateCell + 1]!;
            candidateEdge += 1
          ) {
            const adjacentComponent =
              componentId[grid.neighborIndices[candidateEdge]!]!;
            const adjacentOwner = componentOwner[adjacentComponent]!;
            if (adjacentOwner >= 0) {
              adjacentCounts[adjacentOwner] =
                adjacentCounts[adjacentOwner]! + 1;
            }
          }
        }
        let mergeOwner = owner;
        let mostContacts = 0;
        for (let candidate = 0; candidate < plateCount; candidate += 1) {
          if (adjacentCounts[candidate]! > mostContacts) {
            mergeOwner = candidate;
            mostContacts = adjacentCounts[candidate]!;
          }
        }
        componentOwner[neighborComponent] = mergeOwner;
        mergeQueue[queueTail] = neighborComponent;
        queueTail += 1;
      }
    }
  }

  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    plateId[cell] = componentOwner[componentId[cell]!]!;
  }
}

function growConnectedPlatesToTargets(
  grid: SphereGrid,
  warpedPositions: Float32Array,
  seedPositions: Float32Array,
  weights: Float64Array,
  targetFractions: Float32Array,
  plateId: Uint16Array,
): void {
  const plateCount = targetFractions.length;
  const cellCount = grid.cellCount;
  const unassigned = PLATE_DEFAULTS.unassignedPlateId;
  const frontier = new Uint32Array(plateCount * cellCount);
  const frontierSizes = new Uint32Array(plateCount);
  const queued = new Uint8Array(plateCount * cellCount);
  const costs = new Float32Array(plateCount * cellCount);
  const assignedAreas = new Float64Array(plateCount);
  const totalArea = grid.areas.reduce((sum, area) => sum + area, 0);

  plateId.fill(unassigned);
  const enqueueNeighbors = (plate: number, cell: number): void => {
    const seedOffset = plate * 3;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbor = grid.neighborIndices[edge]!;
      const key = plate * cellCount + neighbor;
      if (plateId[neighbor] !== unassigned || queued[key] !== 0) continue;
      queued[key] = 1;
      const offset = neighbor * 3;
      const dot =
        warpedPositions[offset]! * seedPositions[seedOffset]! +
        warpedPositions[offset + 1]! * seedPositions[seedOffset + 1]! +
        warpedPositions[offset + 2]! * seedPositions[seedOffset + 2]!;
      costs[key] =
        Math.sqrt(Math.max(0, 2 - 2 * dot)) / weights[plate]!;
      let size = frontierSizes[plate]!;
      const base = plate * cellCount;
      let index = size;
      frontier[base + index] = neighbor;
      size += 1;
      while (index > 0) {
        const parent = Math.floor((index - 1) / 2);
        const parentCell = frontier[base + parent]!;
        const currentCell = frontier[base + index]!;
        if (
          costs[plate * cellCount + currentCell]! >=
          costs[plate * cellCount + parentCell]!
        ) {
          break;
        }
        frontier[base + parent] = currentCell;
        frontier[base + index] = parentCell;
        index = parent;
      }
      frontierSizes[plate] = size;
    }
  };
  const popFrontier = (plate: number): number => {
    const base = plate * cellCount;
    const root = frontier[base]!;
    const size = frontierSizes[plate]! - 1;
    frontierSizes[plate] = size;
    if (size === 0) return root;
    const last = frontier[base + size]!;
    let index = 0;
    while (true) {
      const left = index * 2 + 1;
      if (left >= size) break;
      const right = left + 1;
      let child = left;
      if (
        right < size &&
        costs[plate * cellCount + frontier[base + right]!]! <
          costs[plate * cellCount + frontier[base + left]!]!
      ) {
        child = right;
      }
      if (
        costs[plate * cellCount + last]! <=
        costs[plate * cellCount + frontier[base + child]!]!
      ) {
        break;
      }
      frontier[base + index] = frontier[base + child]!;
      index = child;
    }
    frontier[base + index] = last;
    return root;
  };

  for (let plate = 0; plate < plateCount; plate += 1) {
    const seedOffset = plate * 3;
    let cell = findNearestCell(
      grid,
      seedPositions[seedOffset]!,
      seedPositions[seedOffset + 1]!,
      seedPositions[seedOffset + 2]!,
    );
    if (plateId[cell] !== unassigned) {
      let bestDot = -Infinity;
      for (let candidate = 0; candidate < cellCount; candidate += 1) {
        if (plateId[candidate] !== unassigned) continue;
        const offset = candidate * 3;
        const dot =
          grid.positions[offset]! * seedPositions[seedOffset]! +
          grid.positions[offset + 1]! * seedPositions[seedOffset + 1]! +
          grid.positions[offset + 2]! * seedPositions[seedOffset + 2]!;
        if (dot > bestDot) {
          cell = candidate;
          bestDot = dot;
        }
      }
    }
    plateId[cell] = plate;
    assignedAreas[plate] = grid.areas[cell]!;
    enqueueNeighbors(plate, cell);
  }

  let assignedCount = plateCount;
  while (assignedCount < cellCount) {
    let selectedPlate = -1;
    let smallestFillRatio = Infinity;
    for (let plate = 0; plate < plateCount; plate += 1) {
      if (frontierSizes[plate] === 0) continue;
      const fillRatio =
        assignedAreas[plate]! / (totalArea * targetFractions[plate]!);
      if (fillRatio < smallestFillRatio) {
        selectedPlate = plate;
        smallestFillRatio = fillRatio;
      }
    }
    if (selectedPlate < 0) {
      throw new Error('Unable to connect all plate regions');
    }
    let cell = popFrontier(selectedPlate);
    while (plateId[cell] !== unassigned) {
      if (frontierSizes[selectedPlate] === 0) {
        cell = -1;
        break;
      }
      cell = popFrontier(selectedPlate);
    }
    if (cell < 0) continue;
    plateId[cell] = selectedPlate;
    assignedAreas[selectedPlate] =
      assignedAreas[selectedPlate]! + grid.areas[cell]!;
    assignedCount += 1;
    enqueueNeighbors(selectedPlate, cell);
  }
}

function correctUndersizedRegions(
  grid: SphereGrid,
  plateId: Uint16Array,
  targetFractions: Float32Array,
): void {
  const plateCount = targetFractions.length;
  const totalArea = grid.areas.reduce((sum, area) => sum + area, 0);
  const assignedAreas = new Float64Array(plateCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = plateId[cell]!;
    assignedAreas[plate] = assignedAreas[plate]! + grid.areas[cell]!;
  }
  const minimumRatio = PLATE_DEFAULTS.minimumAcceptedAreaRatio;
  const correctionTargetRatio = PLATE_DEFAULTS.areaCorrectionTargetRatio;
  const discovery = new Int32Array(grid.cellCount);
  const lowLink = new Int32Array(grid.cellCount);
  const parent = new Int32Array(grid.cellCount);
  const childCount = new Uint8Array(grid.cellCount);
  const nextEdge = new Uint32Array(grid.cellCount);
  const stack = new Uint32Array(grid.cellCount);
  const articulation = new Uint8Array(grid.cellCount);

  for (
    let pass = 0;
    pass < PLATE_DEFAULTS.maximumAreaCorrectionPasses;
    pass += 1
  ) {
    discovery.fill(0);
    parent.fill(-1);
    childCount.fill(0);
    articulation.fill(0);
    let visitIndex = 0;
    for (let root = 0; root < grid.cellCount; root += 1) {
      if (discovery[root] !== 0) continue;
      let stackSize = 1;
      stack[0] = root;
      discovery[root] = visitIndex + 1;
      lowLink[root] = visitIndex + 1;
      visitIndex += 1;
      nextEdge[root] = grid.neighborOffsets[root]!;
      while (stackSize > 0) {
        const cell = stack[stackSize - 1]!;
        const edge = nextEdge[cell]!;
        if (edge < grid.neighborOffsets[cell + 1]!) {
          nextEdge[cell] = edge + 1;
          const neighbor = grid.neighborIndices[edge]!;
          if (plateId[neighbor] !== plateId[cell]) continue;
          if (discovery[neighbor] === 0) {
            parent[neighbor] = cell;
            childCount[cell] = childCount[cell]! + 1;
            discovery[neighbor] = visitIndex + 1;
            lowLink[neighbor] = visitIndex + 1;
            visitIndex += 1;
            nextEdge[neighbor] = grid.neighborOffsets[neighbor]!;
            stack[stackSize] = neighbor;
            stackSize += 1;
          } else if (parent[cell] !== neighbor) {
            lowLink[cell] = Math.min(lowLink[cell]!, discovery[neighbor]!);
          }
          continue;
        }

        stackSize -= 1;
        const parentCell = parent[cell]!;
        if (parentCell < 0) {
          if (childCount[cell]! > 1) articulation[cell] = 1;
        } else {
          lowLink[parentCell] = Math.min(
            lowLink[parentCell]!,
            lowLink[cell]!,
          );
          if (
            parent[parentCell]! >= 0 &&
            lowLink[cell]! >= discovery[parentCell]!
          ) {
            articulation[parentCell] = 1;
          }
        }
      }
    }

    let changed = false;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const source = plateId[cell]!;
      const cellArea = grid.areas[cell]!;
      const sourceMinimum =
        totalArea * targetFractions[source]! * minimumRatio;
      if (
        articulation[cell] !== 0 ||
        assignedAreas[source]! - cellArea < sourceMinimum
      ) {
        continue;
      }

      let samePlateNeighbors = 0;
      let receiver: number = -1;
      let lowestFillRatio: number = correctionTargetRatio;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighborPlate = plateId[grid.neighborIndices[edge]!]!;
        if (neighborPlate === source) {
          samePlateNeighbors += 1;
          continue;
        }
        const fillRatio =
          assignedAreas[neighborPlate]! /
          (totalArea * targetFractions[neighborPlate]!);
        if (fillRatio < lowestFillRatio) {
          receiver = neighborPlate;
          lowestFillRatio = fillRatio;
        }
      }
      if (samePlateNeighbors < 2 || receiver < 0) continue;
      plateId[cell] = receiver;
      assignedAreas[source] = assignedAreas[source]! - cellArea;
      assignedAreas[receiver] = assignedAreas[receiver]! + cellArea;
      changed = true;
    }
    if (!changed) break;
  }
}


const CRUST_CONTINENTAL_CELL = 1;

// Plate-area rebalancing after continent-integrity moves: move
// oceanic boundary cells from oversized plates to undersized
// neighbours until every plate is within the acceptance band
// (fill ratio continentIntegrityAreaMinimumRatio..2-minimum, i.e.
// +/-30% of target) or no safe move remains. Continental cells
// never move, so unified landmasses stay unified. A cell may
// move only if removing it does not disconnect its plate: its
// same-plate neighbours must stay connected through same-plate
// cells within two rings (local articulation check, recomputed
// for every candidate -- a pass-level articulation set goes stale
// as soon as cells move within the pass, which is how an earlier
// aggressive correction disconnected plates and the connectivity
// merge then wrecked the areas). Phases prefer taking from the
// most oversized plates first.
//
// Safety valve (boundary-collapse diagnosis, 2026-12-27): the
// loop used to run all phases x passes whenever the band was
// unreachable (a plate whose continental cells alone exceed
// the band), and each move roughened the boundary, creating
// more movable cells -- a positive feedback that collapsed
// some seeds to a checkerboard (boundary-cell fraction 61%,
// millions of cell moves). Two stop conditions now bound it
// structurally: a cell moves only if at least
// continentIntegrityAreaCorrectionMinReceiverNeighbors of its
// neighbours already belong to the receiver, and the whole
// rebalance returns once it has moved
// continentIntegrityAreaCorrectionMaxMovedFraction of all
// cells, even if a plate remains outside the band. The
// landmass-move fill guard in applyContinentIntegrity keeps
// fills in band beforehand, so in practice neither bound is
// what achieves the +/-30% areas.
export function rebalancePlateAreasOceanic(
  grid: SphereGrid,
  plateId: Uint16Array,
  plateCount: number,
  crustType: Uint8Array,
  targetFractions: Float32Array,
  // The safety valve bounds the continent-integrity rebalance,
  // where unreachable fills caused the boundary collapse. The
  // reference preset's manual layout (integrity 0) keeps the
  // original behaviour: its plate areas are calibrated
  // against the stronger rebalance (spec 5.6a) and no landmass
  // move can push its fills out of band.
  safetyValve = true,
): number {
  const totalArea = grid.areas.reduce((sum, area) => sum + area, 0);
  const assignedAreas = new Float64Array(plateCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    assignedAreas[plateId[cell]!] =
      assignedAreas[plateId[cell]!]! + grid.areas[cell]!;
  }
  const fillRatio = (plate: number): number =>
    assignedAreas[plate]! / (totalArea * targetFractions[plate]!);
  const minimumRatio = PLATE_DEFAULTS.continentIntegrityAreaMinimumRatio;
  const targetRatio =
    PLATE_DEFAULTS.continentIntegrityAreaCorrectionTargetRatio;
  const maximumRatio = 2 - minimumRatio;

  // Local connectivity check buffers (two rings around a cell).
  const localQueue = new Uint32Array(64);
  const localSeen = new Int32Array(grid.cellCount);
  let localGeneration = 0;
  const removalKeepsConnected = (cell: number, plate: number): boolean => {
    let sameNeighbors = 0;
    let firstNeighbor = -1;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbor = grid.neighborIndices[edge]!;
      if (plateId[neighbor] === plate) {
        sameNeighbors += 1;
        if (firstNeighbor < 0) firstNeighbor = neighbor;
      }
    }
    if (sameNeighbors <= 1) {
      return true;
    }
    // BFS from the first same-plate neighbour through same-plate
    // cells within two rings of the candidate (excluding it);
    // every same-plate neighbour must be reached.
    localGeneration += 1;
    let head = 0;
    let tail = 0;
    localQueue[tail] = firstNeighbor;
    tail += 1;
    localSeen[firstNeighbor] = localGeneration;
    let reached = 0;
    while (head < tail) {
      const current = localQueue[head]!;
      head += 1;
      // Count reached direct neighbours of the candidate.
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        if (grid.neighborIndices[edge] === current) {
          reached += 1;
          break;
        }
      }
      for (
        let edge = grid.neighborOffsets[current]!;
        edge < grid.neighborOffsets[current + 1]!;
        edge += 1
      ) {
        const neighbor = grid.neighborIndices[edge]!;
        if (
          neighbor === cell ||
          plateId[neighbor] !== plate ||
          localSeen[neighbor] === localGeneration
        ) {
          continue;
        }
        // Only expand within two rings of the candidate: the
        // neighbour must touch the candidate or one of its cells.
        let nearCandidate = false;
        for (
          let inner = grid.neighborOffsets[neighbor]!;
          inner < grid.neighborOffsets[neighbor + 1]!;
          inner += 1
        ) {
          const innerCell = grid.neighborIndices[inner]!;
          if (innerCell === cell) {
            nearCandidate = true;
            break;
          }
          for (
            let outer = grid.neighborOffsets[cell]!;
            outer < grid.neighborOffsets[cell + 1]!;
            outer += 1
          ) {
            if (grid.neighborIndices[outer] === innerCell) {
              nearCandidate = true;
              break;
            }
          }
          if (nearCandidate) break;
        }
        if (!nearCandidate || tail >= localQueue.length) continue;
        localSeen[neighbor] = localGeneration;
        localQueue[tail] = neighbor;
        tail += 1;
      }
    }
    return reached >= sameNeighbors;
  };

  let moved = 0;
  const maxMoved = safetyValve
    ? Math.floor(
        grid.cellCount *
          PLATE_DEFAULTS.continentIntegrityAreaCorrectionMaxMovedFraction,
      )
    : Infinity;
  const minReceiverNeighbors = safetyValve
    ? PLATE_DEFAULTS.continentIntegrityAreaCorrectionMinReceiverNeighbors
    : 2;
  // Source fill-after floors, most oversized sources first.
  const sourceFloors = [maximumRatio, targetRatio, 0.85, minimumRatio];
  for (const sourceFloor of sourceFloors) {
    for (
      let pass = 0;
      pass < PLATE_DEFAULTS.continentIntegrityAreaCorrectionPasses;
      pass += 1
    ) {
      let allInBand = true;
      for (let plate = 0; plate < plateCount; plate += 1) {
        const fill = fillRatio(plate);
        if (fill < minimumRatio || fill > maximumRatio) {
          allInBand = false;
          break;
        }
      }
      if (allInBand) {
        return moved;
      }
      let changed = false;
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        if (crustType[cell] === CRUST_CONTINENTAL_CELL) continue;
        const source = plateId[cell]!;
        const cellArea = grid.areas[cell]!;
        const sourceFillAfter =
          (assignedAreas[source]! - cellArea) /
          (totalArea * targetFractions[source]!);
        if (sourceFillAfter < sourceFloor) continue;
        let receiver = -1;
        let lowestFill: number = targetRatio;
        for (
          let edge = grid.neighborOffsets[cell]!;
          edge < grid.neighborOffsets[cell + 1]!;
          edge += 1
        ) {
          const neighborPlate = plateId[grid.neighborIndices[edge]!]!;
          if (neighborPlate === source) continue;
          const fill = fillRatio(neighborPlate);
          if (fill < lowestFill) {
            receiver = neighborPlate;
            lowestFill = fill;
          }
        }
        if (receiver < 0) continue;
        // Boundary-smoothness guard / safety valve: only move
        // cells already touching the receiver in at least
        // continentIntegrityAreaCorrectionMinReceiverNeighbors
        // places, so rebalancing smooths boundaries instead of
        // nibbling tendrils into the plate shapes (with the old
        // threshold of 2, roughening created more movable cells
        // and the loop collapsed some seeds entirely; see the
        // safety-valve note above).
        let receiverNeighbors = 0;
        for (
          let edge = grid.neighborOffsets[cell]!;
          edge < grid.neighborOffsets[cell + 1]!;
          edge += 1
        ) {
          if (plateId[grid.neighborIndices[edge]!] === receiver) {
            receiverNeighbors += 1;
          }
        }
        if (receiverNeighbors < minReceiverNeighbors) {
          continue;
        }
        if (!removalKeepsConnected(cell, source)) continue;
        plateId[cell] = receiver;
        assignedAreas[source] = assignedAreas[source]! - cellArea;
        assignedAreas[receiver] = assignedAreas[receiver]! + cellArea;
        moved += 1;
        changed = true;
        if (moved >= maxMoved) {
          return moved;
        }
      }
      if (!changed) break;
    }
  }
  return moved;
}

// Continent integrity (spec 4.4 step 7, M3 final finishing).
// Initial plate boundaries used to cross continent interiors, so
// divergence/convergence started inside continents (seed
// 3009679196 step 0); on Earth most continents sit inside a plate.
// After the plate assignment (including the step-6 connectivity
// correction), each landmass (connected component of continental
// crust cells) smaller than INTEGRITY_MAX_LANDMASS_FRACTION
// of the globe is, with probability continentIntegrity, moved
// wholesale -- together with the oceanic cells within
// continentIntegrityMarginKm of its edge -- onto P, the plate it
// overlaps most (by area). Larger landmasses keep their internal
// boundaries (supercontinent). The step-6 connectivity correction
// is re-applied afterwards, so every plate stays a single
// connected region; a moved landmass that is disconnected from
// P's main component is merged as a whole into a neighbouring
// plate by that correction, so it stays unified either way.
// continentIntegrity = 0 returns before touching plateId or the
// RNG, reproducing the pre-integrity result exactly. The RNG is
// the dedicated deriveSeed(seed, 'plates-integrity') stream, so
// this step does not perturb any other module's random sequence.
// A landmass move that would erase a plate entirely is skipped
// (the plate would have no cells left for its omega).
// Fill guard (G1, boundary-collapse diagnosis, 2026-12-27): a
// move is also skipped when it would push the receiving
// plate's fill ratio above the rebalance band
// (2 - continentIntegrityAreaMinimumRatio) or any donor
// plate's fill below the band minimum. Without it, moves left
// fills far outside the band -- sometimes unreachable, since
// continental cells never move in the rebalance -- and the
// oceanic rebalance then destroyed the boundary shapes trying
// to compensate. The guard is evaluated after the selection
// draw, so the RNG stream is unchanged; skipped moves are
// counted in stats.skippedFillGuard.
export interface ContinentIntegrityStats {
  landmasses: number;
  eligibleLandmasses: number;
  selectedLandmasses: number;
  skippedErasingPlate: number;
  skippedFillGuard: number;
  movedCells: number;
  rebalancedCells: number;
}

export function applyContinentIntegrity(
  grid: SphereGrid,
  plateId: Uint16Array,
  plateCount: number,
  crustType: Uint8Array,
  targetFractions: Float32Array,
  continentIntegrity: number,
  radiusKm: number,
  rng: Rng,
  // Landmass area threshold (fraction of the globe). The default
  // is the production constant; bench/continent-integrity.ts
  // passes 0.1 to compare against the previous threshold.
  maxLandmassFraction: number = INTEGRITY_MAX_LANDMASS_FRACTION,
): ContinentIntegrityStats {
  const stats: ContinentIntegrityStats = {
    landmasses: 0,
    eligibleLandmasses: 0,
    selectedLandmasses: 0,
    skippedErasingPlate: 0,
    skippedFillGuard: 0,
    movedCells: 0,
    rebalancedCells: 0,
  };
  if (continentIntegrity <= 0) {
    return stats;
  }
  const cellCount = grid.cellCount;
  const totalArea = grid.areas.reduce((sum, area) => sum + area, 0);
  const spacingKm = grid.meanSpacing * radiusKm;
  const visited = new Uint8Array(cellCount);
  const queue = new Uint32Array(cellCount);
  const distanceKm = new Float32Array(cellCount);
  const distanceStamp = new Int32Array(cellCount);
  let distanceGeneration = 0;
  const overlapArea = new Float64Array(plateCount);
  const plateCellCounts = new Uint32Array(plateCount);
  const assignedAreas = new Float64Array(plateCount);
  for (let cell = 0; cell < cellCount; cell += 1) {
    plateCellCounts[plateId[cell]!] =
      plateCellCounts[plateId[cell]!]! + 1;
    assignedAreas[plateId[cell]!] =
      assignedAreas[plateId[cell]!]! + grid.areas[cell]!;
  }

  // Collect landmasses and decide selection against the original
  // assignment first, so one landmass's move does not change
  // another landmass's majority plate P.
  interface LandmassMove {
    cells: number[];
    plate: number;
  }
  const moves: LandmassMove[] = [];
  for (let start = 0; start < cellCount; start += 1) {
    if (visited[start] !== 0 || crustType[start] !== CRUST_CONTINENTAL_CELL) {
      continue;
    }
    let head = 0;
    let tail = 0;
    queue[tail] = start;
    tail += 1;
    visited[start] = 1;
    overlapArea.fill(0);
    let landmassArea = 0;
    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      landmassArea += grid.areas[cell]!;
      overlapArea[plateId[cell]!] =
        overlapArea[plateId[cell]!]! + grid.areas[cell]!;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbor = grid.neighborIndices[edge]!;
        if (
          visited[neighbor] === 0 &&
          crustType[neighbor] === CRUST_CONTINENTAL_CELL
        ) {
          visited[neighbor] = 1;
          queue[tail] = neighbor;
          tail += 1;
        }
      }
    }
    stats.landmasses += 1;
    if (
      landmassArea / totalArea >= maxLandmassFraction
    ) {
      continue;
    }
    stats.eligibleLandmasses += 1;
    if (rng.nextFloat() >= continentIntegrity) {
      continue;
    }
    let plate = 0;
    for (let candidate = 1; candidate < plateCount; candidate += 1) {
      if (overlapArea[candidate]! > overlapArea[plate]!) {
        plate = candidate;
      }
    }
    moves.push({ cells: Array.from(queue.subarray(0, tail)), plate });
    stats.selectedLandmasses += 1;
  }

  for (const move of moves) {
    // Ocean margin: BFS outward from the landmass edge through
    // oceanic cells only, up to the margin width (edge length
    // approximated by the mean cell spacing).
    distanceGeneration += 1;
    const marginCells: number[] = [];
    let head = 0;
    let tail = 0;
    for (const cell of move.cells) {
      distanceStamp[cell] = distanceGeneration;
      distanceKm[cell] = 0;
      queue[tail] = cell;
      tail += 1;
    }
    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      const cellDistance = distanceKm[cell]!;
      if (cellDistance >= PLATE_DEFAULTS.continentIntegrityMarginKm) {
        continue;
      }
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbor = grid.neighborIndices[edge]!;
        if (distanceStamp[neighbor] === distanceGeneration) continue;
        if (crustType[neighbor] === CRUST_CONTINENTAL_CELL) continue;
        const neighborDistance = cellDistance + spacingKm;
        if (neighborDistance > PLATE_DEFAULTS.continentIntegrityMarginKm) {
          continue;
        }
        distanceStamp[neighbor] = distanceGeneration;
        distanceKm[neighbor] = neighborDistance;
        queue[tail] = neighbor;
        tail += 1;
        marginCells.push(neighbor);
      }
    }

    // Skip the move if it would erase a plate entirely.
    const losses = new Uint32Array(plateCount);
    for (const cell of move.cells) {
      if (plateId[cell] !== move.plate) {
        losses[plateId[cell]!] = losses[plateId[cell]!]! + 1;
      }
    }
    for (const cell of marginCells) {
      if (plateId[cell] !== move.plate) {
        losses[plateId[cell]!] = losses[plateId[cell]!]! + 1;
      }
    }
    let erasesPlate = false;
    for (let plate = 0; plate < plateCount; plate += 1) {
      if (losses[plate]! > 0 && losses[plate]! >= plateCellCounts[plate]!) {
        erasesPlate = true;
        break;
      }
    }
    if (erasesPlate) {
      stats.skippedErasingPlate += 1;
      continue;
    }
    // Fill guard (G1): skip the move if it would push the
    // receiver above the rebalance band or any donor below it.
    const minimumRatio = PLATE_DEFAULTS.continentIntegrityAreaMinimumRatio;
    const maximumRatio = 2 - minimumRatio;
    const areaDeltas = new Float64Array(plateCount);
    for (const cells of [move.cells, marginCells]) {
      for (const cell of cells) {
        if (plateId[cell] !== move.plate) {
          areaDeltas[plateId[cell]!] =
            areaDeltas[plateId[cell]!]! - grid.areas[cell]!;
          areaDeltas[move.plate] =
            areaDeltas[move.plate]! + grid.areas[cell]!;
        }
      }
    }
    let breaksBand = false;
    for (let plate = 0; plate < plateCount; plate += 1) {
      if (areaDeltas[plate] === 0) continue;
      const fillAfter =
        (assignedAreas[plate]! + areaDeltas[plate]!) /
        (totalArea * targetFractions[plate]!);
      if (
        (plate === move.plate && fillAfter > maximumRatio) ||
        (plate !== move.plate && fillAfter < minimumRatio)
      ) {
        breaksBand = true;
        break;
      }
    }
    if (breaksBand) {
      stats.skippedFillGuard += 1;
      continue;
    }
    for (let plate = 0; plate < plateCount; plate += 1) {
      assignedAreas[plate] = assignedAreas[plate]! + areaDeltas[plate]!;
    }
    for (const cells of [move.cells, marginCells]) {
      for (const cell of cells) {
        if (plateId[cell] !== move.plate) {
          plateCellCounts[plateId[cell]!] =
            plateCellCounts[plateId[cell]!]! - 1;
          plateCellCounts[move.plate] = plateCellCounts[move.plate]! + 1;
          plateId[cell] = move.plate;
          stats.movedCells += 1;
        }
      }
    }
  }

  if (stats.movedCells > 0) {
    // Re-apply the step-6 connectivity correction (4.4): moves may
    // have split the plates they took cells from.
    correctPlateConnectivity(grid, plateId, plateCount);
    // Rebalance plate areas toward their targets (acceptance:
    // within +/-30%) by moving oceanic boundary cells only, so
    // unified landmasses are never split again; then re-apply
    // connectivity once more.
    stats.rebalancedCells = rebalancePlateAreasOceanic(
      grid,
      plateId,
      plateCount,
      crustType,
      targetFractions,
    );
    correctPlateConnectivity(grid, plateId, plateCount);
  }
  return stats;
}

export function generatePlates(
  grid: SphereGrid,
  params: PlateGenerationParams,
  rng: Rng,
): {
  plateId: Uint16Array;
  plateCount: number;
  seedPositions: Float32Array;
  targetFractions: Float32Array;
} {
  assertParams(params);
  const manual = params.manualSeeds;
  const plateCount =
    manual?.length ??
    params.plateCountMin +
      rng.nextInt(params.plateCountMax - params.plateCountMin + 1);
  if (plateCount < 1 || plateCount >= PLATE_DEFAULTS.unassignedPlateId) {
    throw new RangeError('Plate count exceeds Uint16 capacity');
  }
  let targetFractions: Float32Array;
  let seedPositions: Float32Array;
  if (manual === undefined) {
    targetFractions = createTargetFractions(
      plateCount,
      params.sizeVariation,
      params.minFraction,
      params.maxFraction,
      rng,
    );
    seedPositions = placeSeeds(plateCount, rng);
  } else {
    const totalWeight = manual.reduce((sum, seed) => sum + seed.weight, 0);
    if (!Number.isFinite(totalWeight) || totalWeight <= 0) {
      throw new RangeError(
        'Manual plate weights must sum to a positive value',
      );
    }
    targetFractions = new Float32Array(plateCount);
    seedPositions = new Float32Array(plateCount * 3);
    manual.forEach((seed, plate) => {
      if (!Number.isFinite(seed.weight) || seed.weight <= 0) {
        throw new RangeError('Manual plate weight must be positive');
      }
      targetFractions[plate] = seed.weight / totalWeight;
      seedPositions.set(
        latLonToUnitVector(seed.latDeg, seed.lonDeg),
        plate * 3,
      );
    });
  }
  const warpedPositions = createWarpedPositions(grid, params.radiusKm, rng);
  const weights = new Float64Array(plateCount);
  const inverseWeightsSquared = new Float64Array(plateCount);
  for (let plate = 0; plate < plateCount; plate += 1) {
    weights[plate] = Math.sqrt(targetFractions[plate]!);
  }
  const plateId = new Uint16Array(grid.cellCount);
  const actualAreas = new Float64Array(plateCount);
  const totalArea = grid.areas.reduce((sum, area) => sum + area, 0);
  let bestAreaError = Infinity;
  let nonImprovingIterations = 0;

  for (
    let iteration = 0;
    iteration < PLATE_DEFAULTS.maxWeightIterations;
    iteration += 1
  ) {
    for (let plate = 0; plate < plateCount; plate += 1) {
      inverseWeightsSquared[plate] =
        1 / (weights[plate]! * weights[plate]!);
    }
    assignCells(
      grid,
      warpedPositions,
      seedPositions,
      inverseWeightsSquared,
      plateCount,
      plateId,
      actualAreas,
    );
    let maximumError = 0;
    for (let plate = 0; plate < plateCount; plate += 1) {
      const actualFraction = actualAreas[plate]! / totalArea;
      maximumError = Math.max(
        maximumError,
        Math.abs(actualFraction - targetFractions[plate]!) /
          targetFractions[plate]!,
      );
    }
    if (
      iteration >= PLATE_DEFAULTS.minimumIterations &&
      maximumError <= PLATE_DEFAULTS.areaToleranceFraction
    ) {
      break;
    }
    if (
      maximumError <
      bestAreaError - PLATE_DEFAULTS.areaErrorImprovementThreshold
    ) {
      bestAreaError = maximumError;
      nonImprovingIterations = 0;
    } else {
      nonImprovingIterations += 1;
    }
    if (
      nonImprovingIterations >=
      PLATE_DEFAULTS.maxNonImprovingWeightIterations
    ) {
      break;
    }
    for (let plate = 0; plate < plateCount; plate += 1) {
      const actualFraction = actualAreas[plate]! / totalArea;
      if (actualFraction > 0) {
        weights[plate] = weights[plate]! * Math.pow(
          targetFractions[plate]! / actualFraction,
          PLATE_DEFAULTS.weightCorrectionExponent,
        );
      } else {
        weights[plate] =
          weights[plate]! * PLATE_DEFAULTS.emptyPlateWeightMultiplier;
      }
    }
    let meanLogWeight = 0;
    for (let plate = 0; plate < plateCount; plate += 1) {
      meanLogWeight += Math.log(weights[plate]!);
    }
    const normalization = Math.exp(meanLogWeight / plateCount);
    for (let plate = 0; plate < plateCount; plate += 1) {
      weights[plate] = weights[plate]! / normalization;
    }
  }

  assignCells(
    grid,
    warpedPositions,
    seedPositions,
    inverseWeightsSquared,
    plateCount,
    plateId,
    actualAreas,
  );
  growConnectedPlatesToTargets(
    grid,
    warpedPositions,
    seedPositions,
    weights,
    targetFractions,
    plateId,
  );
  correctUndersizedRegions(grid, plateId, targetFractions);
  correctPlateConnectivity(grid, plateId, plateCount);
  return { plateId, plateCount, seedPositions, targetFractions };
}
