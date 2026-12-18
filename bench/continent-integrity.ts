// Continent-integrity diagnosis (spec 4.4 step 7, M3 final
// finishing). Usage:
//   npm run diagnose:integrity
// For n=6 and n=7, seeds 1-10, compares continentIntegrity 0 vs
// 0.8 at step 0, at landmass thresholds 0.10
// (INTEGRITY_MAX_LANDMASS_FRACTION, current default) and 0.20
// (tried in the M3 final fix, not adopted: ocean-only area
// rebalancing breaks down and boundaries become convoluted):
// internal continental boundary pairs (adjacent
// continental-continental cell pairs with different plateId),
// the fraction of landmasses below the threshold that span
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
  maxLandmassFraction: number,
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
    if (area / totalArea < maxLandmassFraction) {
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
  maxLandmassFraction = 0.2,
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
    maxLandmassFraction,
  );
  return {
    ...metrics(
      grid,
      crust.crustType,
      plates.plateId,
      plates.plateCount,
      plates.targetFractions,
      maxLandmassFraction,
    ),
    movedCells: stats.movedCells,
  };
}

for (const n of [6, 7]) {
  const grid = createSphereGrid(n);
  console.log(`n=${n} cells=${grid.cellCount}`);
  console.log(
    'seed pairs0 pairs08_thr010 ratio010 pairs08_thr020 ratio020 ' +
      'spanning010 spanning020 maxDev010 maxDev020 maxComp020 ' +
      'moved020 largestFrac largePairs020 fill020',
  );
  let pairs0Sum = 0;
  let pairs010Sum = 0;
  let pairs020Sum = 0;
  let small010Sum = 0;
  let spanning010Sum = 0;
  let small020Sum = 0;
  let spanning020Sum = 0;
  let maxDev010 = 0;
  let maxDev020 = 0;
  let maxComp020 = 0;
  for (let seed = 1; seed <= 10; seed += 1) {
    const before = runCase(grid, seed, 0);
    const after010 = runCase(grid, seed, 0.8, 0.1);
    const after020 = runCase(grid, seed, 0.8, 0.2);
    pairs0Sum += before.internalBoundaryPairs;
    pairs010Sum += after010.internalBoundaryPairs;
    pairs020Sum += after020.internalBoundaryPairs;
    small010Sum += after010.smallLandmasses;
    spanning010Sum += after010.smallSpanning;
    small020Sum += after020.smallLandmasses;
    spanning020Sum += after020.smallSpanning;
    maxDev010 = Math.max(maxDev010, after010.maxAreaDeviation);
    maxDev020 = Math.max(maxDev020, after020.maxAreaDeviation);
    maxComp020 = Math.max(maxComp020, after020.maxComponentsPerPlate);
    console.log(
      `${seed} ${before.internalBoundaryPairs} ` +
        `${after010.internalBoundaryPairs} ` +
        `${(after010.internalBoundaryPairs / before.internalBoundaryPairs).toFixed(3)} ` +
        `${after020.internalBoundaryPairs} ` +
        `${(after020.internalBoundaryPairs / before.internalBoundaryPairs).toFixed(3)} ` +
        `${after010.smallSpanning}/${after010.smallLandmasses} ` +
        `${after020.smallSpanning}/${after020.smallLandmasses} ` +
        `${after010.maxAreaDeviation.toFixed(3)} ` +
        `${after020.maxAreaDeviation.toFixed(3)} ` +
        `${after020.maxComponentsPerPlate} ${after020.movedCells} ` +
        `${after020.largestLandmassFraction.toFixed(3)} ` +
        `${after020.largeLandmassPairs} ` +
        `${after020.minFillRatio.toFixed(2)}-${after020.maxFillRatio.toFixed(2)}`,
    );
  }
  console.log(
    `average pairs0=${(pairs0Sum / 10).toFixed(1)} ` +
      `pairs08_thr010=${(pairs010Sum / 10).toFixed(1)} ` +
      `ratio010=${(pairs010Sum / pairs0Sum).toFixed(3)} ` +
      `pairs08_thr020=${(pairs020Sum / 10).toFixed(1)} ` +
      `ratio020=${(pairs020Sum / pairs0Sum).toFixed(3)} ` +
      `small_spanning010=${spanning010Sum}/${small010Sum}=` +
      `${(spanning010Sum / small010Sum).toFixed(3)} ` +
      `small_spanning020=${spanning020Sum}/${small020Sum}=` +
      `${(spanning020Sum / small020Sum).toFixed(3)} ` +
      `maxDev010=${maxDev010.toFixed(3)} ` +
      `maxDev020=${maxDev020.toFixed(3)} maxComp020=${maxComp020}`,
  );
}

// Symptom seed and the integrity=0 exactness check.
{
  const grid = createSphereGrid(7);
  const seed = 3009679196;
  const before = runCase(grid, seed, 0);
  const after010 = runCase(grid, seed, 0.8, 0.1);
  const after = runCase(grid, seed, 0.8, 0.2);
  console.log(
    `symptom seed=${seed} n=7 pairs0=${before.internalBoundaryPairs} ` +
      `pairs08_thr010=${after010.internalBoundaryPairs} ` +
      `pairs08_thr020=${after.internalBoundaryPairs} ` +
      `spanning020=${after.smallSpanning}/${after.smallLandmasses} ` +
      `maxDev020=${after.maxAreaDeviation.toFixed(3)} ` +
      `maxComp020=${after.maxComponentsPerPlate}`,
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
