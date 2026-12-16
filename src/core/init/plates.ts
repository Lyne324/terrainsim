import { INITIAL_GENERATION_DEFAULTS } from '../../config/defaults.ts';
import { createNoise } from '../noise.ts';
import { findNearestCell } from '../grid.ts';
import type { Rng } from '../rng.ts';
import type { SphereGrid } from '../grid.ts';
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

function makeEveryPlateConnected(
  grid: SphereGrid,
  plateId: Uint16Array,
  plateCount: number,
): void {
  const visited = new Uint8Array(grid.cellCount);
  const componentQueue = new Uint32Array(grid.cellCount);
  const componentId = new Uint32Array(grid.cellCount);
  const componentHead = new Int32Array(grid.cellCount);
  const componentNext = new Int32Array(grid.cellCount);
  const adjacentCounts = new Uint32Array(plateCount);
  const largestSize = new Uint32Array(plateCount);
  const largestComponent = new Int32Array(plateCount);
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
    componentCount += 1;
  }

  const componentOwner = new Int32Array(componentCount);
  componentOwner.fill(-1);
  const mergeQueue = new Uint32Array(componentCount);
  let queueHead = 0;
  let queueTail = 0;
  for (let plate = 0; plate < plateCount; plate += 1) {
    const root = largestComponent[plate]!;
    if (root < 0) {
      throw new Error(`Plate ${plate} has no connected component`);
    }
    componentOwner[root] = plate;
    mergeQueue[queueTail] = root;
    queueTail += 1;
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
      let receiver = -1;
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
  const plateCount =
    params.plateCountMin +
    rng.nextInt(params.plateCountMax - params.plateCountMin + 1);
  if (plateCount >= PLATE_DEFAULTS.unassignedPlateId) {
    throw new RangeError('Plate count exceeds Uint16 capacity');
  }
  const targetFractions = createTargetFractions(
    plateCount,
    params.sizeVariation,
    params.minFraction,
    params.maxFraction,
    rng,
  );
  const seedPositions = placeSeeds(plateCount, rng);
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
  makeEveryPlateConnected(grid, plateId, plateCount);
  return { plateId, plateCount, seedPositions, targetFractions };
}
