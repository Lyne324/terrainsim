// Diagnosis: initial-state plate boundary convolution.
// Usage: npx tsx bench/diag-boundary.ts [image-output-dir] [mode]
// Modes: (none) main table + stage experiments + images,
// integrity = continent-integrity sub-step decomposition,
// fixes = rebalancing guard prototypes,
// guard = landmass-move fill-guard prototypes,
// images = regenerate the four plate-map images only.
//
// Measures boundary quality of the step-0 plate shapes for
// n=6 and n=7, seeds 1-20, at the default (earth preset)
// configuration, and decomposes the cause by generation stage.
// The plate-generation pipeline of src/core/init/plates.ts is
// replicated here with switches (warp amplitude, grow vs pure
// weighted Voronoi, undersized correction, size variation,
// seed spacing, continent integrity) so each stage's
// contribution can be measured without touching product code.
// The replica at default settings is verified to reproduce
// generateInitialState's plateId exactly before any experiment
// runs; if that check fails the script aborts.
//
// Metric definitions:
// - boundary-cell fraction: cells with at least one neighbour
//   on a different plate, divided by all cells. Same definition
//   as the quality guard in tests/init.test.ts.
// - boundary complexity (per plate): boundary cells of the
//   plate divided by sqrt(plate cells); reported as max/mean
//   over plates. Same definition as tests/init.test.ts. A
//   compact disc-like plate scores ~2*sqrt(pi) ~= 3.5; long
//   tendrils and convoluted edges raise it.
// - boundary-edge density: undirected neighbour pairs with
//   different plateId, divided by cell count.
// - fragments: connected components per plate beyond the
//   largest one, summed over plates (isolated pieces), with
//   their sizes. Connectivity correction should make this 0.
// - tendril-cell fraction: cells with at most 2 same-plate
//   neighbours (of 5-6), divided by all cells. Captures
//   one-cell-wide peninsulas/bridges that stay "connected"
//   and so are invisible to the fragment count.
// - area deviation: max |actual-target|/target over plates.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zlibSync } from 'fflate';
import {
  INITIAL_GENERATION_DEFAULTS,
  INTEGRITY_MAX_LANDMASS_FRACTION,
} from '../src/config/defaults.ts';
import {
  createSphereGrid,
  findNearestCell,
  type SphereGrid,
} from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  applyContinentIntegrity,
  correctPlateConnectivity,
  generateCrust,
  generateInitialState,
  rebalancePlateAreasOceanic,
  type ContinentIntegrityStats,
} from '../src/core/init/index.ts';
import { createNoise } from '../src/core/noise.ts';
import { createRng, deriveSeed, type Rng } from '../src/core/rng.ts';

const PLATE_DEFAULTS = INITIAL_GENERATION_DEFAULTS.platesAlgorithm;
const CONFIG = DEFAULT_INITIAL_GENERATION_CONFIG;
const RADIUS_KM = CONFIG.planet.radiusKm;

interface Metrics {
  plateCount: number;
  boundaryFraction: number;
  edgeDensity: number;
  maxComplexity: number;
  meanComplexity: number;
  worstPlate: number;
  fragments: number;
  fragmentSizes: number[];
  tendrilFraction: number;
  maxAreaDeviation: number;
}

function measure(
  grid: SphereGrid,
  plateId: Uint16Array,
  plateCount: number,
  targetFractions: Float32Array,
): Metrics {
  const plateCells = new Float64Array(plateCount);
  const plateBoundary = new Float64Array(plateCount);
  const plateAreas = new Float64Array(plateCount);
  let totalArea = 0;
  let boundaryCells = 0;
  let boundaryEdges = 0;
  let tendrilCells = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = plateId[cell]!;
    plateCells[plate] = plateCells[plate]! + 1;
    plateAreas[plate] = plateAreas[plate]! + grid.areas[cell]!;
    totalArea += grid.areas[cell]!;
    let same = 0;
    let boundary = false;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbor = grid.neighborIndices[edge]!;
      if (plateId[neighbor] === plate) {
        same += 1;
      } else {
        boundary = true;
        if (neighbor > cell) boundaryEdges += 1;
      }
    }
    if (boundary) {
      boundaryCells += 1;
      plateBoundary[plate] = plateBoundary[plate]! + 1;
    }
    if (same <= 2) tendrilCells += 1;
  }
  let maxComplexity = 0;
  let complexitySum = 0;
  let worstPlate = -1;
  let maxAreaDeviation = 0;
  for (let plate = 0; plate < plateCount; plate += 1) {
    const complexity =
      plateBoundary[plate]! / Math.sqrt(Math.max(1, plateCells[plate]!));
    complexitySum += complexity;
    if (complexity > maxComplexity) {
      maxComplexity = complexity;
      worstPlate = plate;
    }
    const deviation =
      Math.abs(plateAreas[plate]! / totalArea - targetFractions[plate]!) /
      targetFractions[plate]!;
    maxAreaDeviation = Math.max(maxAreaDeviation, deviation);
  }
  // Connected components per plate (fragments beyond largest).
  const visited = new Uint8Array(grid.cellCount);
  const queue = new Uint32Array(grid.cellCount);
  const largest = new Float64Array(plateCount);
  const fragmentSizes: number[] = [];
  for (let start = 0; start < grid.cellCount; start += 1) {
    if (visited[start] !== 0) continue;
    const plate = plateId[start]!;
    let head = 0;
    let tail = 0;
    queue[tail] = start;
    tail += 1;
    visited[start] = 1;
    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbor = grid.neighborIndices[edge]!;
        if (visited[neighbor] === 0 && plateId[neighbor] === plate) {
          visited[neighbor] = 1;
          queue[tail] = neighbor;
          tail += 1;
        }
      }
    }
    if (tail > largest[plate]!) {
      if (largest[plate]! > 0) fragmentSizes.push(largest[plate]!);
      largest[plate] = tail;
    } else {
      fragmentSizes.push(tail);
    }
  }
  fragmentSizes.sort((a, b) => b - a);
  return {
    plateCount,
    boundaryFraction: boundaryCells / grid.cellCount,
    edgeDensity: boundaryEdges / grid.cellCount,
    maxComplexity,
    meanComplexity: complexitySum / plateCount,
    worstPlate,
    fragments: fragmentSizes.length,
    fragmentSizes,
    tendrilFraction: tendrilCells / grid.cellCount,
    maxAreaDeviation,
  };
}

// ---- Replica of src/core/init/plates.ts with stage switches ----

interface ReplicaOptions {
  warpAmplitudeKm: number;
  mode: 'grow' | 'voronoi';
  undersizedCorrection: boolean;
  sizeVariation: number;
  seedSpacingRad: number;
  integrity: number;
}

const DEFAULT_OPTIONS: ReplicaOptions = {
  warpAmplitudeKm: PLATE_DEFAULTS.domainWarpAmplitudeKm,
  mode: 'grow',
  undersizedCorrection: true,
  sizeVariation: CONFIG.initial.plates.sizeVariation,
  seedSpacingRad: PLATE_DEFAULTS.minimumSeedSpacingRad,
  integrity: CONFIG.initial.plates.continentIntegrity,
};

function placeSeeds(count: number, spacingRad: number, rng: Rng): Float32Array {
  const positions = new Float32Array(count * 3);
  let minimumSpacing = spacingRad;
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
  amplitudeKm: number,
  rng: Rng,
): Float32Array {
  const noise = createNoise(rng.nextU32());
  const warped = new Float32Array(grid.positions.length);
  const amplitude = amplitudeKm / RADIUS_KM;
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
      costs[key] = Math.sqrt(Math.max(0, 2 - 2 * dot)) / weights[plate]!;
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

interface ReplicaResult {
  plateId: Uint16Array;
  plateCount: number;
  targetFractions: Float32Array;
  seedPositions: Float32Array;
  crustType: Uint8Array;
  integrityStats: ContinentIntegrityStats | null;
  stages: { name: string; plateId: Uint16Array }[];
}

function generateReplica(
  grid: SphereGrid,
  seed: number,
  options: ReplicaOptions,
  collectStages: boolean,
): ReplicaResult {
  const params = CONFIG.initial.plates;
  const rng = createRng(deriveSeed(seed, 'plates'));
  const plateCount =
    params.plateCountMin +
    rng.nextInt(params.plateCountMax - params.plateCountMin + 1);
  const targetFractions = createTargetFractions(
    plateCount,
    options.sizeVariation,
    params.minFraction,
    params.maxFraction,
    rng,
  );
  const seedPositions = placeSeeds(plateCount, options.seedSpacingRad, rng);
  const warpedPositions = createWarpedPositions(
    grid,
    options.warpAmplitudeKm,
    rng,
  );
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
        weights[plate] =
          weights[plate]! *
          Math.pow(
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
  const stages: { name: string; plateId: Uint16Array }[] = [];
  const snapshot = (name: string): void => {
    if (collectStages) stages.push({ name, plateId: new Uint16Array(plateId) });
  };
  snapshot('weighted-voronoi');
  if (options.mode === 'grow') {
    growConnectedPlatesToTargets(
      grid,
      warpedPositions,
      seedPositions,
      weights,
      targetFractions,
      plateId,
    );
    snapshot('after-grow');
  }
  if (options.undersizedCorrection) {
    correctUndersizedRegions(grid, plateId, targetFractions);
    snapshot('after-undersized-correction');
  }
  correctPlateConnectivity(grid, plateId, plateCount);
  snapshot('after-connectivity (= pre-integrity)');

  const crust = generateCrust(
    grid,
    { ...CONFIG.initial.crust, radiusKm: RADIUS_KM },
    createRng(deriveSeed(seed, 'crust')),
  );
  let integrityStats: ContinentIntegrityStats | null = null;
  if (options.integrity > 0) {
    integrityStats = applyContinentIntegrity(
      grid,
      plateId,
      plateCount,
      crust.crustType,
      targetFractions,
      options.integrity,
      RADIUS_KM,
      createRng(deriveSeed(seed, 'plates-integrity')),
    );
    snapshot('after-integrity+rebalance+connectivity');
  }
  return {
    plateId,
    plateCount,
    targetFractions,
    seedPositions,
    crustType: crust.crustType,
    integrityStats,
    stages,
  };
}

// ---- PNG rendering (equirectangular plate map) ----

const PALETTE: [number, number, number][] = [
  [230, 25, 75], [60, 180, 75], [255, 225, 25], [0, 130, 200],
  [245, 130, 48], [145, 30, 180], [70, 240, 240], [240, 50, 230],
  [210, 245, 60], [250, 190, 212], [0, 128, 128], [220, 190, 255],
  [170, 110, 40], [255, 250, 200], [128, 0, 0], [170, 255, 195],
  [128, 128, 0], [255, 215, 180], [0, 0, 128], [128, 128, 128],
];

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC_TABLE[index] = value >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  for (let index = 0; index < 4; index += 1) {
    chunk[4 + index] = type.charCodeAt(index);
  }
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

function renderPlateMap(
  grid: SphereGrid,
  plateId: Uint16Array,
  crustType: Uint8Array,
  seedPositions: Float32Array,
  plateCount: number,
): Uint8Array {
  const width = 1440;
  const height = 720;
  const pixels = new Uint8Array(width * height * 3);
  const plot = (px: number, py: number, r: number, g: number, b: number): void => {
    const x = ((px % width) + width) % width;
    if (py < 0 || py >= height) return;
    const offset = (py * width + x) * 3;
    pixels[offset] = r;
    pixels[offset + 1] = g;
    pixels[offset + 2] = b;
  };
  const toPixel = (lat: number, lon: number): [number, number] => [
    Math.floor(((lon + Math.PI) / (2 * Math.PI)) * width),
    Math.floor(((Math.PI / 2 - lat) / Math.PI) * height),
  ];
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const [cx, cy] = toPixel(grid.lat[cell]!, grid.lon[cell]!);
    const color = PALETTE[plateId[cell]! % PALETTE.length]!;
    const scale = crustType[cell] === 1 ? 1 : 0.42;
    // Widen the splat in longitude near the poles, where
    // equirectangular pixels compress.
    const halfWidth = Math.min(
      8,
      Math.max(1, Math.ceil(1 / Math.max(0.15, Math.cos(grid.lat[cell]!)))),
    );
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -halfWidth; dx <= halfWidth; dx += 1) {
        plot(
          cx + dx,
          cy + dy,
          Math.round(color[0] * scale),
          Math.round(color[1] * scale),
          Math.round(color[2] * scale),
        );
      }
    }
  }
  // Boundary cells as black centre pixels.
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    let boundary = false;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      if (plateId[grid.neighborIndices[edge]!] !== plateId[cell]) {
        boundary = true;
        break;
      }
    }
    if (!boundary) continue;
    const [cx, cy] = toPixel(grid.lat[cell]!, grid.lon[cell]!);
    plot(cx, cy, 10, 10, 10);
  }
  // Plate seeds as white dots.
  for (let plate = 0; plate < plateCount; plate += 1) {
    const x = seedPositions[plate * 3]!;
    const y = seedPositions[plate * 3 + 1]!;
    const z = seedPositions[plate * 3 + 2]!;
    const [cx, cy] = toPixel(Math.asin(z), Math.atan2(y, x));
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        if (Math.abs(dx) + Math.abs(dy) <= 2) plot(cx + dx, cy + dy, 255, 255, 255);
      }
    }
  }
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let row = 0; row < height; row += 1) {
    raw.set(
      pixels.subarray(row * width * 3, (row + 1) * width * 3),
      row * (1 + width * 3) + 1,
    );
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlibSync(raw, { level: 6 })),
    pngChunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}

// ---- Helpers ----

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function pearson(xs: number[], ys: number[]): number {
  const mx = mean(xs);
  const my = mean(ys);
  let numerator = 0;
  let dx = 0;
  let dy = 0;
  for (let index = 0; index < xs.length; index += 1) {
    numerator += (xs[index]! - mx) * (ys[index]! - my);
    dx += (xs[index]! - mx) ** 2;
    dy += (ys[index]! - my) ** 2;
  }
  return numerator / Math.sqrt(dx * dy);
}

function fmt(value: number, digits = 4): string {
  return value.toFixed(digits);
}

// ---- Continent-integrity decomposition ----
// Replica of applyContinentIntegrity (plates.ts) with switches
// for the connectivity correction and the oceanic area
// rebalancing that follow the landmass moves, so the three
// sub-steps can be measured separately. With both switches on
// it must reproduce production exactly (checked in main).

interface IntegritySwitches {
  connectivityAfterMove: boolean;
  rebalance: boolean;
  // Candidate fix: skip a landmass move when it would push
  // the receiving plate above the +30% fill band or any donor
  // plate below the -30% band.
  moveFillGuard?: boolean;
}

function applyIntegrityVariant(
  grid: SphereGrid,
  plateId: Uint16Array,
  plateCount: number,
  crustType: Uint8Array,
  targetFractions: Float32Array,
  continentIntegrity: number,
  rng: Rng,
  switches: IntegritySwitches,
  guardStats?: { skippedByGuard: number },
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
  if (continentIntegrity <= 0) return stats;
  const cellCount = grid.cellCount;
  const totalArea = grid.areas.reduce((sum, area) => sum + area, 0);
  const spacingKm = grid.meanSpacing * RADIUS_KM;
  const visited = new Uint8Array(cellCount);
  const queue = new Uint32Array(cellCount);
  const distanceKm = new Float32Array(cellCount);
  const distanceStamp = new Int32Array(cellCount);
  let distanceGeneration = 0;
  const overlapArea = new Float64Array(plateCount);
  const plateCellCounts = new Uint32Array(plateCount);
  const assignedAreas = new Float64Array(plateCount);
  for (let cell = 0; cell < cellCount; cell += 1) {
    plateCellCounts[plateId[cell]!] = plateCellCounts[plateId[cell]!]! + 1;
    assignedAreas[plateId[cell]!] =
      assignedAreas[plateId[cell]!]! + grid.areas[cell]!;
  }
  interface LandmassMove {
    cells: number[];
    plate: number;
  }
  const moves: LandmassMove[] = [];
  for (let start = 0; start < cellCount; start += 1) {
    if (visited[start] !== 0 || crustType[start] !== 1) continue;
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
        if (visited[neighbor] === 0 && crustType[neighbor] === 1) {
          visited[neighbor] = 1;
          queue[tail] = neighbor;
          tail += 1;
        }
      }
    }
    stats.landmasses += 1;
    if (landmassArea / totalArea >= INTEGRITY_MAX_LANDMASS_FRACTION) continue;
    stats.eligibleLandmasses += 1;
    if (rng.nextFloat() >= continentIntegrity) continue;
    let plate = 0;
    for (let candidate = 1; candidate < plateCount; candidate += 1) {
      if (overlapArea[candidate]! > overlapArea[plate]!) plate = candidate;
    }
    moves.push({ cells: Array.from(queue.subarray(0, tail)), plate });
    stats.selectedLandmasses += 1;
  }
  for (const move of moves) {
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
      if (cellDistance >= PLATE_DEFAULTS.continentIntegrityMarginKm) continue;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbor = grid.neighborIndices[edge]!;
        if (distanceStamp[neighbor] === distanceGeneration) continue;
        if (crustType[neighbor] === 1) continue;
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
    if (switches.moveFillGuard === true) {
      const areaDelta = new Float64Array(plateCount);
      for (const cells of [move.cells, marginCells]) {
        for (const cell of cells) {
          if (plateId[cell] !== move.plate) {
            areaDelta[plateId[cell]!] =
              areaDelta[plateId[cell]!]! - grid.areas[cell]!;
            areaDelta[move.plate] =
              areaDelta[move.plate]! + grid.areas[cell]!;
          }
        }
      }
      const minimumRatio =
        PLATE_DEFAULTS.continentIntegrityAreaMinimumRatio;
      const maximumRatio = 2 - minimumRatio;
      let outOfBand = false;
      for (let plate = 0; plate < plateCount; plate += 1) {
        if (areaDelta[plate] === 0) continue;
        const fillAfter =
          (assignedAreas[plate]! + areaDelta[plate]!) /
          (totalArea * targetFractions[plate]!);
        if (
          (plate === move.plate && fillAfter > maximumRatio) ||
          (plate !== move.plate && fillAfter < minimumRatio)
        ) {
          outOfBand = true;
          break;
        }
      }
      if (outOfBand) {
        stats.skippedFillGuard += 1;
        if (guardStats !== undefined) guardStats.skippedByGuard += 1;
        continue;
      }
    }
    for (const cells of [move.cells, marginCells]) {
      for (const cell of cells) {
        if (plateId[cell] !== move.plate) {
          plateCellCounts[plateId[cell]!] =
            plateCellCounts[plateId[cell]!]! - 1;
          plateCellCounts[move.plate] = plateCellCounts[move.plate]! + 1;
          assignedAreas[plateId[cell]!] =
            assignedAreas[plateId[cell]!]! - grid.areas[cell]!;
          assignedAreas[move.plate] =
            assignedAreas[move.plate]! + grid.areas[cell]!;
          plateId[cell] = move.plate;
          stats.movedCells += 1;
        }
      }
    }
  }
  if (stats.movedCells > 0) {
    if (switches.connectivityAfterMove) {
      correctPlateConnectivity(grid, plateId, plateCount);
    }
    if (switches.rebalance) {
      stats.rebalancedCells = rebalancePlateAreasOceanic(
        grid,
        plateId,
        plateCount,
        crustType,
        targetFractions,
      );
      correctPlateConnectivity(grid, plateId, plateCount);
    }
  }
  return stats;
}

function fillDiagnostics(
  grid: SphereGrid,
  plateId: Uint16Array,
  plateCount: number,
  crustType: Uint8Array,
  targetFractions: Float32Array,
): string[] {
  const totalArea = grid.areas.reduce((sum, area) => sum + area, 0);
  const areas = new Float64Array(plateCount);
  const continentalAreas = new Float64Array(plateCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    areas[plateId[cell]!] = areas[plateId[cell]!]! + grid.areas[cell]!;
    if (crustType[cell] === 1) {
      continentalAreas[plateId[cell]!] =
        continentalAreas[plateId[cell]!]! + grid.areas[cell]!;
    }
  }
  const lines: string[] = [];
  for (let plate = 0; plate < plateCount; plate += 1) {
    const fill = areas[plate]! / (totalArea * targetFractions[plate]!);
    const continentalFill =
      continentalAreas[plate]! / (totalArea * targetFractions[plate]!);
    lines.push(
      `plate ${plate}: target%=${fmt(targetFractions[plate]! * 100, 2)} fill=${fmt(fill, 3)} continentalArea/target=${fmt(continentalFill, 3)}`,
    );
  }
  return lines;
}

function runIntegrityDecomposition(log: (line: string) => void): void {
  const grid = createSphereGrid(7);
  const switchSets: { name: string; switches: IntegritySwitches }[] = [
    {
      name: 'move only',
      switches: { connectivityAfterMove: false, rebalance: false },
    },
    {
      name: 'move+connectivity',
      switches: { connectivityAfterMove: true, rebalance: false },
    },
    {
      name: 'move+connectivity+rebalance (=production)',
      switches: { connectivityAfterMove: true, rebalance: true },
    },
  ];
  const perVariant = new Map<string, Metrics[]>();
  log('## integrity decomposition n=7 seeds 1-20');
  log(
    '| seed | movedCells | rebalancedCells | boundary% move | boundary% move+conn | boundary% full | maxComplexity full |',
  );
  log('|---:|---:|---:|---:|---:|---:|---:|');
  for (let seed = 1; seed <= 20; seed += 1) {
    const pre = generateReplica(
      grid,
      seed,
      { ...DEFAULT_OPTIONS, integrity: 0 },
      false,
    );
    const boundaryByVariant: number[] = [];
    let movedCells = 0;
    let rebalancedCells = 0;
    let fullComplexity = 0;
    for (const { name, switches } of switchSets) {
      const plateId = new Uint16Array(pre.plateId);
      const stats = applyIntegrityVariant(
        grid,
        plateId,
        pre.plateCount,
        pre.crustType,
        pre.targetFractions,
        DEFAULT_OPTIONS.integrity,
        createRng(deriveSeed(seed, 'plates-integrity')),
        switches,
      );
      const metrics = measure(
        grid,
        plateId,
        pre.plateCount,
        pre.targetFractions,
      );
      const list = perVariant.get(name) ?? [];
      list.push(metrics);
      perVariant.set(name, list);
      boundaryByVariant.push(metrics.boundaryFraction * 100);
      if (switches.rebalance) {
        movedCells = stats.movedCells;
        rebalancedCells = stats.rebalancedCells;
        fullComplexity = metrics.maxComplexity;
        if (seed === 1 || seed === 17) {
          const production = generateInitialState(grid, CONFIG, seed);
          let diff = 0;
          for (let cell = 0; cell < grid.cellCount; cell += 1) {
            if (production.plateId[cell] !== plateId[cell]) diff += 1;
          }
          log(`integrity-replica-check seed=${seed} diffCells=${diff}`);
          if (diff !== 0) throw new Error('Integrity replica mismatch');
        }
      }
    }
    log(
      `| ${seed} | ${movedCells} | ${rebalancedCells} | ${fmt(boundaryByVariant[0]!, 2)} | ${fmt(boundaryByVariant[1]!, 2)} | ${fmt(boundaryByVariant[2]!, 2)} | ${fmt(fullComplexity, 2)} |`,
    );
  }
  for (const { name } of switchSets) {
    const results = perVariant.get(name)!;
    log(
      `${name}: mean boundary%=${fmt(mean(results.map((m) => m.boundaryFraction)) * 100, 2)} max=${fmt(Math.max(...results.map((m) => m.boundaryFraction)) * 100, 2)} mean maxComplexity=${fmt(mean(results.map((m) => m.maxComplexity)), 2)} max=${fmt(Math.max(...results.map((m) => m.maxComplexity)), 2)} mean tendril%=${fmt(mean(results.map((m) => m.tendrilFraction)) * 100, 3)} totalFragments=${results.reduce((s, m) => s + m.fragments, 0)} mean maxAreaDev=${fmt(mean(results.map((m) => m.maxAreaDeviation)), 3)}`,
    );
  }
  // Fill-ratio feasibility after the move (before rebalance)
  // for the three damaged seeds: can oceanic-only rebalancing
  // even reach the +/-30% band, given continental cells are
  // immovable?
  for (const seed of [1, 17, 18]) {
    const pre = generateReplica(
      grid,
      seed,
      { ...DEFAULT_OPTIONS, integrity: 0 },
      false,
    );
    const plateId = new Uint16Array(pre.plateId);
    applyIntegrityVariant(
      grid,
      plateId,
      pre.plateCount,
      pre.crustType,
      pre.targetFractions,
      DEFAULT_OPTIONS.integrity,
      createRng(deriveSeed(seed, 'plates-integrity')),
      { connectivityAfterMove: true, rebalance: false },
    );
    log(`\nfill after move+connectivity, before rebalance, seed=${seed}:`);
    for (const line of fillDiagnostics(
      grid,
      plateId,
      pre.plateCount,
      pre.crustType,
      pre.targetFractions,
    )) {
      log(`  ${line}`);
    }
  }
}

// ---- Candidate-fix prototypes for the rebalancing step ----
// Copies of rebalancePlateAreasOceanic with guard options, to
// measure fix proposals without touching product code:
// - moveCapFraction: stop after moving this fraction of cells.
// - minReceiverNeighbors: stricter than production's 2.
// - boundaryNonIncrease: only move when receiver neighbours
//   strictly outnumber same-plate neighbours, so the boundary
//   edge count cannot grow.
// - feasibilityExempt: plates whose immovable continental
//   area alone exceeds the band maximum are excluded from the
//   all-in-band test, so the loop can terminate.
// - outOfBandOnly: sources must be above the band maximum and
//   receivers below the band minimum (before the move).

interface RebalanceOptions {
  moveCapFraction: number;
  minReceiverNeighbors: number;
  boundaryNonIncrease: boolean;
  feasibilityExempt: boolean;
  outOfBandOnly: boolean;
}

function rebalanceVariant(
  grid: SphereGrid,
  plateId: Uint16Array,
  plateCount: number,
  crustType: Uint8Array,
  targetFractions: Float32Array,
  options: RebalanceOptions,
): number {
  const totalArea = grid.areas.reduce((sum, area) => sum + area, 0);
  const assignedAreas = new Float64Array(plateCount);
  const continentalAreas = new Float64Array(plateCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    assignedAreas[plateId[cell]!] =
      assignedAreas[plateId[cell]!]! + grid.areas[cell]!;
    if (crustType[cell] === 1) {
      continentalAreas[plateId[cell]!] =
        continentalAreas[plateId[cell]!]! + grid.areas[cell]!;
    }
  }
  const fillRatio = (plate: number): number =>
    assignedAreas[plate]! / (totalArea * targetFractions[plate]!);
  const minimumRatio =
    PLATE_DEFAULTS.continentIntegrityAreaMinimumRatio;
  const targetRatio =
    PLATE_DEFAULTS.continentIntegrityAreaCorrectionTargetRatio;
  const maximumRatio = 2 - minimumRatio;
  const exempt = new Uint8Array(plateCount);
  if (options.feasibilityExempt) {
    for (let plate = 0; plate < plateCount; plate += 1) {
      if (
        continentalAreas[plate]! / (totalArea * targetFractions[plate]!) >
        maximumRatio
      ) {
        exempt[plate] = 1;
      }
    }
  }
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
    if (sameNeighbors <= 1) return true;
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

  const moveCap = Math.floor(options.moveCapFraction * grid.cellCount);
  let moved = 0;
  const sourceFloors = [maximumRatio, targetRatio, 0.85, minimumRatio];
  for (const sourceFloor of sourceFloors) {
    for (
      let pass = 0;
      pass < PLATE_DEFAULTS.continentIntegrityAreaCorrectionPasses;
      pass += 1
    ) {
      let allInBand = true;
      for (let plate = 0; plate < plateCount; plate += 1) {
        if (exempt[plate] === 1) continue;
        const fill = fillRatio(plate);
        if (fill < minimumRatio || fill > maximumRatio) {
          allInBand = false;
          break;
        }
      }
      if (allInBand || moved >= moveCap) return moved;
      let changed = false;
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        if (moved >= moveCap) break;
        if (crustType[cell] === 1) continue;
        const source = plateId[cell]!;
        if (options.outOfBandOnly && fillRatio(source) <= maximumRatio) {
          continue;
        }
        const cellArea = grid.areas[cell]!;
        const sourceFillAfter =
          (assignedAreas[source]! - cellArea) /
          (totalArea * targetFractions[source]!);
        if (sourceFillAfter < sourceFloor) continue;
        let receiver = -1;
        let lowestFill: number = options.outOfBandOnly
          ? minimumRatio
          : targetRatio;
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
        let receiverNeighbors = 0;
        let sameNeighbors = 0;
        for (
          let edge = grid.neighborOffsets[cell]!;
          edge < grid.neighborOffsets[cell + 1]!;
          edge += 1
        ) {
          const neighborPlate = plateId[grid.neighborIndices[edge]!]!;
          if (neighborPlate === receiver) receiverNeighbors += 1;
          else if (neighborPlate === source) sameNeighbors += 1;
        }
        if (receiverNeighbors < options.minReceiverNeighbors) continue;
        if (
          options.boundaryNonIncrease &&
          receiverNeighbors <= sameNeighbors
        ) {
          continue;
        }
        if (!removalKeepsConnected(cell, source)) continue;
        plateId[cell] = receiver;
        assignedAreas[source] = assignedAreas[source]! - cellArea;
        assignedAreas[receiver] = assignedAreas[receiver]! + cellArea;
        moved += 1;
        changed = true;
      }
      if (!changed) break;
    }
  }
  return moved;
}

function runFixPrototypes(log: (line: string) => void): void {
  const grid = createSphereGrid(7);
  const base: RebalanceOptions = {
    moveCapFraction: Infinity,
    minReceiverNeighbors: 2,
    boundaryNonIncrease: false,
    feasibilityExempt: false,
    outOfBandOnly: false,
  };
  const candidates: { name: string; options: RebalanceOptions }[] = [
    { name: 'production (replica)', options: base },
    {
      name: 'F1 move cap 2% cells',
      options: { ...base, moveCapFraction: 0.02 },
    },
    {
      name: 'F2 receiverNeighbors>=3',
      options: { ...base, minReceiverNeighbors: 3 },
    },
    {
      name: 'F3 boundary non-increase',
      options: { ...base, boundaryNonIncrease: true },
    },
    {
      name: 'F4 feasibility exempt only',
      options: { ...base, feasibilityExempt: true },
    },
    {
      name: 'F5 out-of-band pairs only',
      options: { ...base, outOfBandOnly: true },
    },
    {
      name: 'F6 F3+F4+cap2%',
      options: {
        ...base,
        boundaryNonIncrease: true,
        feasibilityExempt: true,
        moveCapFraction: 0.02,
      },
    },
    {
      name: 'F7 F3+F4+F5+cap5%',
      options: {
        ...base,
        boundaryNonIncrease: true,
        feasibilityExempt: true,
        outOfBandOnly: true,
        moveCapFraction: 0.05,
      },
    },
  ];
  // Precompute move+connectivity states once per seed.
  const preStates: {
    seed: number;
    plateId: Uint16Array;
    plateCount: number;
    crustType: Uint8Array;
    targetFractions: Float32Array;
  }[] = [];
  for (let seed = 1; seed <= 20; seed += 1) {
    const pre = generateReplica(
      grid,
      seed,
      { ...DEFAULT_OPTIONS, integrity: 0 },
      false,
    );
    const plateId = new Uint16Array(pre.plateId);
    applyIntegrityVariant(
      grid,
      plateId,
      pre.plateCount,
      pre.crustType,
      pre.targetFractions,
      DEFAULT_OPTIONS.integrity,
      createRng(deriveSeed(seed, 'plates-integrity')),
      { connectivityAfterMove: true, rebalance: false },
    );
    preStates.push({
      seed,
      plateId,
      plateCount: pre.plateCount,
      crustType: pre.crustType,
      targetFractions: pre.targetFractions,
    });
  }
  log('## fix prototypes n=7 seeds 1-20 (rebalance variants)');
  log(
    '| candidate | mean boundary% | max boundary% | mean maxComplexity | max maxComplexity | mean tendril% | mean maxAreaDev | max maxAreaDev | total movedCells | seed17 boundary% | seed1 boundary% |',
  );
  log('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const candidate of candidates) {
    const results: Metrics[] = [];
    let totalMoved = 0;
    const boundaryBySeed = new Map<number, number>();
    for (const pre of preStates) {
      const plateId = new Uint16Array(pre.plateId);
      totalMoved += rebalanceVariant(
        grid,
        plateId,
        pre.plateCount,
        pre.crustType,
        pre.targetFractions,
        candidate.options,
      );
      correctPlateConnectivity(grid, plateId, pre.plateCount);
      const metrics = measure(
        grid,
        plateId,
        pre.plateCount,
        pre.targetFractions,
      );
      results.push(metrics);
      boundaryBySeed.set(pre.seed, metrics.boundaryFraction * 100);
    }
    log(
      `| ${candidate.name} | ${fmt(mean(results.map((m) => m.boundaryFraction)) * 100, 2)} | ${fmt(Math.max(...results.map((m) => m.boundaryFraction)) * 100, 2)} | ${fmt(mean(results.map((m) => m.maxComplexity)), 2)} | ${fmt(Math.max(...results.map((m) => m.maxComplexity)), 2)} | ${fmt(mean(results.map((m) => m.tendrilFraction)) * 100, 3)} | ${fmt(mean(results.map((m) => m.maxAreaDeviation)), 3)} | ${fmt(Math.max(...results.map((m) => m.maxAreaDeviation)), 3)} | ${totalMoved} | ${fmt(boundaryBySeed.get(17)!, 2)} | ${fmt(boundaryBySeed.get(1)!, 2)} |`,
    );
  }
}

function internalContinentalPairs(
  grid: SphereGrid,
  plateId: Uint16Array,
  crustType: Uint8Array,
): number {
  let pairs = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (crustType[cell] !== 1) continue;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbor = grid.neighborIndices[edge]!;
      if (
        neighbor > cell &&
        crustType[neighbor] === 1 &&
        plateId[neighbor] !== plateId[cell]
      ) {
        pairs += 1;
      }
    }
  }
  return pairs;
}

function runMoveGuardPrototypes(log: (line: string) => void): void {
  const grid = createSphereGrid(7);
  interface Candidate {
    name: string;
    switches: IntegritySwitches;
    rebalanceOptions: RebalanceOptions | null;
  }
  const productionRebalance: RebalanceOptions = {
    moveCapFraction: Infinity,
    minReceiverNeighbors: 2,
    boundaryNonIncrease: false,
    feasibilityExempt: false,
    outOfBandOnly: false,
  };
  const candidates: Candidate[] = [
    {
      name: 'production',
      switches: { connectivityAfterMove: true, rebalance: true },
      rebalanceOptions: null,
    },
    {
      name: 'G1 move fill guard + production rebalance',
      switches: {
        connectivityAfterMove: true,
        rebalance: true,
        moveFillGuard: true,
      },
      rebalanceOptions: null,
    },
    {
      name: 'G2 move fill guard, no rebalance',
      switches: {
        connectivityAfterMove: true,
        rebalance: false,
        moveFillGuard: true,
      },
      rebalanceOptions: null,
    },
    {
      name: 'G3 move fill guard + receiverNeighbors>=3 rebalance',
      switches: {
        connectivityAfterMove: true,
        rebalance: false,
        moveFillGuard: true,
      },
      rebalanceOptions: { ...productionRebalance, minReceiverNeighbors: 3 },
    },
    {
      name: 'G4 no guard + receiverNeighbors>=3 rebalance',
      switches: { connectivityAfterMove: true, rebalance: false },
      rebalanceOptions: { ...productionRebalance, minReceiverNeighbors: 3 },
    },
  ];
  log('## move-guard prototypes n=7 seeds 1-20');
  log(
    '| candidate | mean boundary% | max boundary% | mean maxComplexity | max maxComplexity | mean tendril% | mean maxAreaDev | max maxAreaDev | mean internalPairs | total movedCells | total rebalancedCells | total skippedByGuard |',
  );
  log('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const candidate of candidates) {
    const results: Metrics[] = [];
    const pairCounts: number[] = [];
    let totalMoved = 0;
    let totalRebalanced = 0;
    let totalSkipped = 0;
    for (let seed = 1; seed <= 20; seed += 1) {
      const pre = generateReplica(
        grid,
        seed,
        { ...DEFAULT_OPTIONS, integrity: 0 },
        false,
      );
      const plateId = new Uint16Array(pre.plateId);
      const guardStats = { skippedByGuard: 0 };
      const stats = applyIntegrityVariant(
        grid,
        plateId,
        pre.plateCount,
        pre.crustType,
        pre.targetFractions,
        DEFAULT_OPTIONS.integrity,
        createRng(deriveSeed(seed, 'plates-integrity')),
        candidate.switches,
        guardStats,
      );
      totalMoved += stats.movedCells;
      totalRebalanced += stats.rebalancedCells;
      totalSkipped += guardStats.skippedByGuard;
      if (candidate.rebalanceOptions !== null) {
        totalRebalanced += rebalanceVariant(
          grid,
          plateId,
          pre.plateCount,
          pre.crustType,
          pre.targetFractions,
          candidate.rebalanceOptions,
        );
        correctPlateConnectivity(grid, plateId, pre.plateCount);
      }
      results.push(
        measure(grid, plateId, pre.plateCount, pre.targetFractions),
      );
      pairCounts.push(internalContinentalPairs(grid, plateId, pre.crustType));
    }
    log(
      `| ${candidate.name} | ${fmt(mean(results.map((m) => m.boundaryFraction)) * 100, 2)} | ${fmt(Math.max(...results.map((m) => m.boundaryFraction)) * 100, 2)} | ${fmt(mean(results.map((m) => m.maxComplexity)), 2)} | ${fmt(Math.max(...results.map((m) => m.maxComplexity)), 2)} | ${fmt(mean(results.map((m) => m.tendrilFraction)) * 100, 3)} | ${fmt(mean(results.map((m) => m.maxAreaDeviation)), 3)} | ${fmt(Math.max(...results.map((m) => m.maxAreaDeviation)), 3)} | ${fmt(mean(pairCounts), 0)} | ${totalMoved} | ${totalRebalanced} | ${totalSkipped} |`,
    );
  }
  // Reference: internal pairs with integrity 0.
  const zeroPairs: number[] = [];
  for (let seed = 1; seed <= 20; seed += 1) {
    const pre = generateReplica(
      grid,
      seed,
      { ...DEFAULT_OPTIONS, integrity: 0 },
      false,
    );
    zeroPairs.push(internalContinentalPairs(grid, pre.plateId, pre.crustType));
  }
  log(`integrity 0 mean internalPairs=${fmt(mean(zeroPairs), 0)}`);
}

// ---- Main ----

const imageDir = process.argv[2] ?? 'diag-boundary-images';
const startedAt = Date.now();
const log = (line: string): void => {
  console.log(line);
};

// 0. Replica fidelity check against production.
for (const [n, seeds] of [
  [6, [1, 2, 3]],
  [7, [1]],
] as const) {
  const grid = createSphereGrid(n);
  for (const seed of seeds) {
    const production = generateInitialState(grid, CONFIG, seed);
    const replica = generateReplica(grid, seed, DEFAULT_OPTIONS, false);
    let diff = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (production.plateId[cell] !== replica.plateId[cell]) diff += 1;
    }
    log(`replica-check n=${n} seed=${seed} diffCells=${diff}`);
    if (diff !== 0) {
      throw new Error('Replica does not match production; aborting');
    }
  }
}

if (process.argv[3] === 'guard') {
  runMoveGuardPrototypes(log);
  log(`\ndone elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`);
  process.exit(0);
}
if (process.argv[3] === 'images') {
  // Regenerate only the four plate-map images (n=7).
  const grid = createSphereGrid(7);
  mkdirSync(imageDir, { recursive: true });
  const jobs: { file: string; seed: number; options: ReplicaOptions }[] = [
    { file: 'n7-best-seed11.png', seed: 11, options: DEFAULT_OPTIONS },
    { file: 'n7-worst-seed17.png', seed: 17, options: DEFAULT_OPTIONS },
    { file: 'n7-seed1-default.png', seed: 1, options: DEFAULT_OPTIONS },
    {
      file: 'n7-seed1-integrity0.png',
      seed: 1,
      options: { ...DEFAULT_OPTIONS, integrity: 0 },
    },
  ];
  for (const job of jobs) {
    const replica = generateReplica(grid, job.seed, job.options, false);
    writeFileSync(
      join(imageDir, job.file),
      renderPlateMap(
        grid,
        replica.plateId,
        replica.crustType,
        replica.seedPositions,
        replica.plateCount,
      ),
    );
    log(`image ${job.file}`);
  }
  process.exit(0);
}
if (process.argv[3] === 'fixes') {
  runFixPrototypes(log);
  log(`\ndone elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`);
  process.exit(0);
}
if (process.argv[3] === 'integrity') {
  runIntegrityDecomposition(log);
  log(`\ndone elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`);
  process.exit(0);
}

// 1. Main table: production defaults, n=6/7, seeds 1-20.
interface Row {
  n: number;
  seed: number;
  metrics: Metrics;
  minTarget: number;
  maxTarget: number;
}
const rows: Row[] = [];
for (const n of [6, 7]) {
  const grid = createSphereGrid(n);
  log(`\n## main table n=${n} (cells=${grid.cellCount})`);
  log(
    '| seed | plates | boundary% | edgeDensity | maxComplexity | meanComplexity | fragments | tendril% | maxAreaDev | target min-max % |',
  );
  log('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (let seed = 1; seed <= 20; seed += 1) {
    const state = generateInitialState(grid, CONFIG, seed);
    const metrics = measure(
      grid,
      state.plateId,
      state.plateCount,
      state.targetFractions,
    );
    const minTarget = Math.min(...state.targetFractions);
    const maxTarget = Math.max(...state.targetFractions);
    rows.push({ n, seed, metrics, minTarget, maxTarget });
    log(
      `| ${seed} | ${metrics.plateCount} | ${fmt(metrics.boundaryFraction * 100, 2)} | ${fmt(metrics.edgeDensity, 3)} | ${fmt(metrics.maxComplexity, 2)} | ${fmt(metrics.meanComplexity, 2)} | ${metrics.fragments} | ${fmt(metrics.tendrilFraction * 100, 3)} | ${fmt(metrics.maxAreaDeviation, 3)} | ${fmt(minTarget * 100, 2)}-${fmt(maxTarget * 100, 2)} |`,
    );
  }
  const subset = rows.filter((row) => row.n === n);
  const worst = [...subset].sort(
    (a, b) => b.metrics.maxComplexity - a.metrics.maxComplexity,
  );
  log(
    `n=${n} mean boundary%=${fmt(mean(subset.map((r) => r.metrics.boundaryFraction)) * 100, 2)} max=${fmt(Math.max(...subset.map((r) => r.metrics.boundaryFraction)) * 100, 2)} ` +
      `mean maxComplexity=${fmt(mean(subset.map((r) => r.metrics.maxComplexity)), 2)} max=${fmt(Math.max(...subset.map((r) => r.metrics.maxComplexity)), 2)} ` +
      `mean tendril%=${fmt(mean(subset.map((r) => r.metrics.tendrilFraction)) * 100, 3)} totalFragments=${subset.reduce((s, r) => s + r.metrics.fragments, 0)}`,
  );
  log(
    `n=${n} worst by maxComplexity: ${worst
      .slice(0, 5)
      .map((r) => `seed${r.seed}=${fmt(r.metrics.maxComplexity, 2)}`)
      .join(', ')}; best: seed${worst[worst.length - 1]!.seed}=${fmt(worst[worst.length - 1]!.metrics.maxComplexity, 2)}`,
  );
  log(
    `n=${n} correlation maxComplexity vs plateCount=${fmt(pearson(subset.map((r) => r.metrics.plateCount), subset.map((r) => r.metrics.maxComplexity)), 3)} ` +
      `vs minTarget=${fmt(pearson(subset.map((r) => r.minTarget), subset.map((r) => r.metrics.maxComplexity)), 3)} ` +
      `vs maxTarget=${fmt(pearson(subset.map((r) => r.maxTarget), subset.map((r) => r.metrics.maxComplexity)), 3)}`,
  );
}

// 2. Stage decomposition for seed 1 and the worst n=7 seed.
const n7Rows = rows.filter((row) => row.n === 7);
const worstN7 = [...n7Rows].sort(
  (a, b) => b.metrics.maxComplexity - a.metrics.maxComplexity,
)[0]!;
const grid7 = createSphereGrid(7);
for (const seed of [...new Set([1, worstN7.seed])]) {
  const replica = generateReplica(grid7, seed, DEFAULT_OPTIONS, true);
  log(`\n## stages n=7 seed=${seed} plates=${replica.plateCount}`);
  log('| stage | boundary% | maxComplexity | meanComplexity | fragments (sizes) | tendril% | maxAreaDev |');
  log('|---|---:|---:|---:|---|---:|---:|');
  for (const stage of replica.stages) {
    const metrics = measure(
      grid7,
      stage.plateId,
      replica.plateCount,
      replica.targetFractions,
    );
    log(
      `| ${stage.name} | ${fmt(metrics.boundaryFraction * 100, 2)} | ${fmt(metrics.maxComplexity, 2)} | ${fmt(metrics.meanComplexity, 2)} | ${metrics.fragments} (${metrics.fragmentSizes.slice(0, 5).join(',')}) | ${fmt(metrics.tendrilFraction * 100, 3)} | ${fmt(metrics.maxAreaDeviation, 3)} |`,
    );
  }
  const stats = replica.integrityStats;
  if (stats !== null) {
    log(
      `integrity stats seed=${seed}: landmasses=${stats.landmasses} eligible=${stats.eligibleLandmasses} selected=${stats.selectedLandmasses} skippedErasing=${stats.skippedErasingPlate} movedCells=${stats.movedCells} rebalancedCells=${stats.rebalancedCells}`,
    );
  }
}

// 3. Stage-switch experiments, n=7, seeds 1-20.
interface Variant {
  name: string;
  options: ReplicaOptions;
}
const variants: Variant[] = [
  { name: 'default (integrity 0.8)', options: DEFAULT_OPTIONS },
  { name: 'integrity 0', options: { ...DEFAULT_OPTIONS, integrity: 0 } },
  {
    name: 'warp 0km, integrity 0',
    options: { ...DEFAULT_OPTIONS, warpAmplitudeKm: 0, integrity: 0 },
  },
  {
    name: 'warp 0km, integrity 0.8',
    options: { ...DEFAULT_OPTIONS, warpAmplitudeKm: 0 },
  },
  {
    name: 'warp 600km, integrity 0',
    options: { ...DEFAULT_OPTIONS, warpAmplitudeKm: 600, integrity: 0 },
  },
  {
    name: 'voronoi (no grow), integrity 0',
    options: { ...DEFAULT_OPTIONS, mode: 'voronoi', integrity: 0 },
  },
  {
    name: 'voronoi (no grow), integrity 0.8',
    options: { ...DEFAULT_OPTIONS, mode: 'voronoi' },
  },
  {
    name: 'no undersized correction, integrity 0.8',
    options: { ...DEFAULT_OPTIONS, undersizedCorrection: false },
  },
  {
    name: 'sizeVariation 0, integrity 0',
    options: { ...DEFAULT_OPTIONS, sizeVariation: 0, integrity: 0 },
  },
  {
    name: 'sizeVariation 0, integrity 0.8',
    options: { ...DEFAULT_OPTIONS, sizeVariation: 0 },
  },
  {
    name: 'seed spacing 0, integrity 0',
    options: { ...DEFAULT_OPTIONS, seedSpacingRad: 0, integrity: 0 },
  },
  {
    name: 'seed spacing 0.45rad, integrity 0',
    options: { ...DEFAULT_OPTIONS, seedSpacingRad: 0.45, integrity: 0 },
  },
];
log('\n## experiments n=7 seeds 1-20');
log(
  '| variant | mean boundary% | max boundary% | mean maxComplexity | max maxComplexity | mean tendril% | total fragments | mean maxAreaDev |',
);
log('|---|---:|---:|---:|---:|---:|---:|---:|');
const variantResults = new Map<string, Metrics[]>();
for (const variant of variants) {
  const results: Metrics[] = [];
  for (let seed = 1; seed <= 20; seed += 1) {
    const replica = generateReplica(grid7, seed, variant.options, false);
    results.push(
      measure(grid7, replica.plateId, replica.plateCount, replica.targetFractions),
    );
  }
  variantResults.set(variant.name, results);
  log(
    `| ${variant.name} | ${fmt(mean(results.map((m) => m.boundaryFraction)) * 100, 2)} | ${fmt(Math.max(...results.map((m) => m.boundaryFraction)) * 100, 2)} | ${fmt(mean(results.map((m) => m.maxComplexity)), 2)} | ${fmt(Math.max(...results.map((m) => m.maxComplexity)), 2)} | ${fmt(mean(results.map((m) => m.tendrilFraction)) * 100, 3)} | ${results.reduce((s, m) => s + m.fragments, 0)} | ${fmt(mean(results.map((m) => m.maxAreaDeviation)), 3)} |`,
  );
  log(`progress variant done: ${variant.name} elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`);
}
// Paired integrity delta per seed.
const defaultResults = variantResults.get('default (integrity 0.8)')!;
const zeroResults = variantResults.get('integrity 0')!;
log('\n## paired integrity delta n=7 (default minus integrity 0)');
log('| seed | boundary% delta | maxComplexity delta | tendril% delta |');
log('|---:|---:|---:|---:|');
for (let seed = 1; seed <= 20; seed += 1) {
  const after = defaultResults[seed - 1]!;
  const before = zeroResults[seed - 1]!;
  log(
    `| ${seed} | ${fmt((after.boundaryFraction - before.boundaryFraction) * 100, 2)} | ${fmt(after.maxComplexity - before.maxComplexity, 2)} | ${fmt((after.tendrilFraction - before.tendrilFraction) * 100, 3)} |`,
  );
}

// 4. Images: best / worst / seed 1 at n=7 default, seed 1 integrity 0.
mkdirSync(imageDir, { recursive: true });
const sortedN7 = [...n7Rows].sort(
  (a, b) => a.metrics.maxComplexity - b.metrics.maxComplexity,
);
const bestSeed = sortedN7[0]!.seed;
const worstSeed = sortedN7[sortedN7.length - 1]!.seed;
const secondWorstSeed = sortedN7[sortedN7.length - 2]!.seed;
const imageJobs: { file: string; seed: number; options: ReplicaOptions }[] = [
  { file: `n7-best-seed${bestSeed}.png`, seed: bestSeed, options: DEFAULT_OPTIONS },
  { file: `n7-worst-seed${worstSeed}.png`, seed: worstSeed, options: DEFAULT_OPTIONS },
  { file: 'n7-seed1-default.png', seed: 1, options: DEFAULT_OPTIONS },
  {
    file: 'n7-seed1-integrity0.png',
    seed: 1,
    options: { ...DEFAULT_OPTIONS, integrity: 0 },
  },
];
if (worstSeed === 1) {
  imageJobs.push({
    file: `n7-second-worst-seed${secondWorstSeed}.png`,
    seed: secondWorstSeed,
    options: DEFAULT_OPTIONS,
  });
}
for (const job of imageJobs) {
  const replica = generateReplica(grid7, job.seed, job.options, false);
  const png = renderPlateMap(
    grid7,
    replica.plateId,
    replica.crustType,
    replica.seedPositions,
    replica.plateCount,
  );
  writeFileSync(join(imageDir, job.file), png);
  const metrics = measure(
    grid7,
    replica.plateId,
    replica.plateCount,
    replica.targetFractions,
  );
  log(
    `image ${job.file} seed=${job.seed} plates=${replica.plateCount} boundary%=${fmt(metrics.boundaryFraction * 100, 2)} maxComplexity=${fmt(metrics.maxComplexity, 2)} tendril%=${fmt(metrics.tendrilFraction * 100, 3)}`,
  );
}
log(`\ndone elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`);
