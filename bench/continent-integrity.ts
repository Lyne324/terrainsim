// Continent-integrity diagnosis (spec 4.4 step 7, M3 final
// finishing). Usage:
//   npm run diagnose:integrity
// For n=6 and n=7, seeds 1-10, compares continentIntegrity 0 vs
// 0.8 at step 0: internal continental boundary pairs (adjacent
// continental-continental cell pairs with different plateId),
// the fraction of landmasses below 10% of the globe that span
// multiple plates, plate area deviation from target, and plate
// connectivity (components per plate). Also checks that
// continentIntegrity=0 reproduces generateInitialState with
// integrity 0 exactly, and prints the symptom seed 3009679196.

import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  applyContinentIntegrity,
  generateCrust,
  generateInitialState,
  generatePlates,
} from '../src/core/init/index.ts';
import { createRng, deriveSeed } from '../src/core/rng.ts';

interface IntegrityMetrics {
  internalBoundaryPairs: number;
  landmasses: number;
  smallLandmasses: number;
  smallSpanning: number;
  maxAreaDeviation: number;
  meanAreaDeviation: number;
  maxComponentsPerPlate: number;
  movedCells: number;
  largestLandmassFraction: number;
  largeLandmassPairs: number;
  minFillRatio: number;
  maxFillRatio: number;
}

function metrics(
  grid: SphereGrid,
  crustType: Uint8Array,
  plateId: Uint16Array,
  plateCount: number,
  targetFractions: Float32Array,
): Omit<IntegrityMetrics, 'movedCells'> {
  let internalBoundaryPairs = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (crustType[cell] !== 1) continue;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbor = grid.neighborIndices[edge]!;
      if (neighbor <= cell || crustType[neighbor] !== 1) continue;
      if (plateId[neighbor] !== plateId[cell]) {
        internalBoundaryPairs += 1;
      }
    }
  }

  const totalArea = grid.areas.reduce((sum, area) => sum + area, 0);
  const visited = new Uint8Array(grid.cellCount);
  const queue = new Uint32Array(grid.cellCount);
  let landmasses = 0;
  let smallLandmasses = 0;
  let smallSpanning = 0;
  let largestLandmassFraction = 0;
  let largeLandmassPairs = 0;
  for (let start = 0; start < grid.cellCount; start += 1) {
    if (visited[start] !== 0 || crustType[start] !== 1) continue;
    let head = 0;
    let tail = 0;
    queue[tail] = start;
    tail += 1;
    visited[start] = 1;
    let area = 0;
    const plates = new Set<number>();
    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      area += grid.areas[cell]!;
      plates.add(plateId[cell]!);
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
    landmasses += 1;
    largestLandmassFraction = Math.max(
      largestLandmassFraction,
      area / totalArea,
    );
    if (area / totalArea < 0.1) {
      smallLandmasses += 1;
      if (plates.size > 1) smallSpanning += 1;
    } else {
      const inLandmass = new Set(queue.subarray(0, tail));
      for (let index = 0; index < tail; index += 1) {
        const cell = queue[index]!;
        for (
          let edge = grid.neighborOffsets[cell]!;
          edge < grid.neighborOffsets[cell + 1]!;
          edge += 1
        ) {
          const neighbor = grid.neighborIndices[edge]!;
          if (
            neighbor > cell &&
            inLandmass.has(neighbor) &&
            plateId[neighbor] !== plateId[cell]
          ) {
            largeLandmassPairs += 1;
          }
        }
      }
    }
  }

  const actualAreas = new Float64Array(plateCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    actualAreas[plateId[cell]!] =
      actualAreas[plateId[cell]!]! + grid.areas[cell]!;
  }
  let maxAreaDeviation = 0;
  let deviationSum = 0;
  let minFillRatio = Infinity;
  let maxFillRatio = 0;
  for (let plate = 0; plate < plateCount; plate += 1) {
    const deviation =
      Math.abs(actualAreas[plate]! / totalArea - targetFractions[plate]!) /
      targetFractions[plate]!;
    maxAreaDeviation = Math.max(maxAreaDeviation, deviation);
    deviationSum += deviation;
    const fill = actualAreas[plate]! / totalArea / targetFractions[plate]!;
    minFillRatio = Math.min(minFillRatio, fill);
    maxFillRatio = Math.max(maxFillRatio, fill);
  }

  // Components per plate (connectivity check).
  visited.fill(0);
  const componentsPerPlate = new Uint32Array(plateCount);
  for (let start = 0; start < grid.cellCount; start += 1) {
    if (visited[start] !== 0) continue;
    const plate = plateId[start]!;
    componentsPerPlate[plate] = componentsPerPlate[plate]! + 1;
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
  }

  return {
    internalBoundaryPairs,
    landmasses,
    smallLandmasses,
    smallSpanning,
    maxAreaDeviation,
    meanAreaDeviation: deviationSum / plateCount,
    maxComponentsPerPlate: Math.max(...componentsPerPlate),
    largestLandmassFraction,
    largeLandmassPairs,
    minFillRatio,
    maxFillRatio,
  };
}

function runCase(
  grid: SphereGrid,
  seed: number,
  continentIntegrity: number,
): IntegrityMetrics {
  const config = DEFAULT_INITIAL_GENERATION_CONFIG;
  const radiusKm = config.planet.radiusKm;
  const crust = generateCrust(
    grid,
    { ...config.initial.crust, radiusKm },
    createRng(deriveSeed(seed, 'crust')),
  );
  const plates = generatePlates(
    grid,
    { ...config.initial.plates, continentIntegrity, radiusKm },
    createRng(deriveSeed(seed, 'plates')),
  );
  const stats = applyContinentIntegrity(
    grid,
    plates.plateId,
    plates.plateCount,
    crust.crustType,
    plates.targetFractions,
    continentIntegrity,
    radiusKm,
    createRng(deriveSeed(seed, 'plates-integrity')),
  );
  return {
    ...metrics(
      grid,
      crust.crustType,
      plates.plateId,
      plates.plateCount,
      plates.targetFractions,
    ),
    movedCells: stats.movedCells,
  };
}

for (const n of [6, 7]) {
  const grid = createSphereGrid(n);
  console.log(`n=${n} cells=${grid.cellCount}`);
  console.log(
    'seed pairs0 pairs08 ratio small0 small08 spanning0 spanning08 ' +
      'maxDev0 maxDev08 meanDev08 maxComp08 moved largestFrac largePairs08 fill08',
  );
  let pairs0Sum = 0;
  let pairs08Sum = 0;
  let small08Sum = 0;
  let spanning08Sum = 0;
  let maxDev08 = 0;
  let maxComp08 = 0;
  for (let seed = 1; seed <= 10; seed += 1) {
    const before = runCase(grid, seed, 0);
    const after = runCase(grid, seed, 0.8);
    pairs0Sum += before.internalBoundaryPairs;
    pairs08Sum += after.internalBoundaryPairs;
    small08Sum += after.smallLandmasses;
    spanning08Sum += after.smallSpanning;
    maxDev08 = Math.max(maxDev08, after.maxAreaDeviation);
    maxComp08 = Math.max(maxComp08, after.maxComponentsPerPlate);
    console.log(
      `${seed} ${before.internalBoundaryPairs} ` +
        `${after.internalBoundaryPairs} ` +
        `${(after.internalBoundaryPairs / before.internalBoundaryPairs).toFixed(3)} ` +
        `${before.smallLandmasses} ${after.smallLandmasses} ` +
        `${before.smallSpanning} ${after.smallSpanning} ` +
        `${before.maxAreaDeviation.toFixed(3)} ` +
        `${after.maxAreaDeviation.toFixed(3)} ` +
        `${after.meanAreaDeviation.toFixed(3)} ` +
        `${after.maxComponentsPerPlate} ${after.movedCells} ` +
        `${after.largestLandmassFraction.toFixed(3)} ` +
        `${after.largeLandmassPairs} ` +
        `${after.minFillRatio.toFixed(2)}-${after.maxFillRatio.toFixed(2)}`,
    );
  }
  console.log(
    `average pairs0=${(pairs0Sum / 10).toFixed(1)} ` +
      `pairs08=${(pairs08Sum / 10).toFixed(1)} ` +
      `ratio=${(pairs08Sum / pairs0Sum).toFixed(3)} ` +
      `small_spanning08=${spanning08Sum}/${small08Sum}=` +
      `${(spanning08Sum / small08Sum).toFixed(3)} ` +
      `maxDev08=${maxDev08.toFixed(3)} maxComp08=${maxComp08}`,
  );
}

// Symptom seed and the integrity=0 exactness check.
{
  const grid = createSphereGrid(7);
  const seed = 3009679196;
  const before = runCase(grid, seed, 0);
  const after = runCase(grid, seed, 0.8);
  console.log(
    `symptom seed=${seed} n=7 pairs0=${before.internalBoundaryPairs} ` +
      `pairs08=${after.internalBoundaryPairs} ` +
      `spanning08=${after.smallSpanning}/${after.smallLandmasses} ` +
      `maxDev08=${after.maxAreaDeviation.toFixed(3)} ` +
      `maxComp08=${after.maxComponentsPerPlate}`,
  );
  const viaInitial = generateInitialState(
    grid,
    {
      ...DEFAULT_INITIAL_GENERATION_CONFIG,
      initial: {
        ...DEFAULT_INITIAL_GENERATION_CONFIG.initial,
        plates: {
          ...DEFAULT_INITIAL_GENERATION_CONFIG.initial.plates,
          continentIntegrity: 0,
        },
      },
    },
    seed,
  );
  const config = DEFAULT_INITIAL_GENERATION_CONFIG;
  const crust = generateCrust(
    grid,
    { ...config.initial.crust, radiusKm: config.planet.radiusKm },
    createRng(deriveSeed(seed, 'crust')),
  );
  const plates = generatePlates(
    grid,
    {
      ...config.initial.plates,
      continentIntegrity: 0,
      radiusKm: config.planet.radiusKm,
    },
    createRng(deriveSeed(seed, 'plates')),
  );
  applyContinentIntegrity(
    grid,
    plates.plateId,
    plates.plateCount,
    crust.crustType,
    plates.targetFractions,
    0,
    config.planet.radiusKm,
    createRng(deriveSeed(seed, 'plates-integrity')),
  );
  let identical = viaInitial.plateId.length === plates.plateId.length;
  for (let cell = 0; cell < grid.cellCount && identical; cell += 1) {
    identical = viaInitial.plateId[cell] === plates.plateId[cell];
  }
  console.log(`integrity0_exact_match=${identical}`);
}
