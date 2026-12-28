// Reference configuration preset (spec 5.6a, M5 stage (2)): an
// Earth-like manual layout used to calibrate kappa (and the
// continental resistance slope) so the fastest plate's
// equilibrium surface speed is about 10 cm/yr and
// continent-carrying plates move at about 1-3 cm/yr.
// continentIntegrity is 0: the manual continent/plate layout
// is used as given, except for the continent snap (stage
// (2b)): each continent's continental cells are assigned
// wholesale to the plate containing its centre, so the
// weighted-Voronoi plate boundaries do not split continents
// and create false continental-continental convergence at
// t = 0 (Nazca carried 18.9% continental crust before the
// snap, Pacific 5.6%). Coast noise, thickness, age and
// boundary warp still come from the seeded RNG streams, so
// the preset is reproducible for a given seed.

import { INITIAL_GENERATION_DEFAULTS } from '../../config/defaults.ts';
import { findNearestCell, type SphereGrid } from '../grid.ts';
import { latLonToUnitVector } from './geo.ts';
import { rebalancePlateAreasOceanic } from './plates.ts';
import type { SimulationProcessConfig } from '../sim/state.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from './index.ts';
import type {
  GeneratedInitialState,
  InitialGenerationConfig,
  ManualContinentCenter,
  ManualPlateSeed,
} from './types.ts';

export interface ReferencePlate extends ManualPlateSeed {
  name: string;
  /** Initial surface velocity at the plate centroid, cm/yr. */
  velocityEastCmYr: number;
  velocityNorthCmYr: number;
}

export const REFERENCE_SEED = 1;

/** Plate seeds (lat, lon, weight) and initial centroid velocities. */
export const REFERENCE_PLATES: readonly ReferencePlate[] = [
  {
    name: 'Pacific',
    latDeg: 0,
    lonDeg: -160,
    weight: 2.0,
    velocityEastCmYr: -5.7,
    velocityNorthCmYr: 5.7,
  },
  {
    name: 'North America',
    latDeg: 45,
    lonDeg: -100,
    weight: 1.0,
    velocityEastCmYr: -2.0,
    velocityNorthCmYr: -1.0,
  },
  {
    name: 'South America',
    latDeg: -15,
    lonDeg: -60,
    weight: 0.7,
    velocityEastCmYr: -2.5,
    velocityNorthCmYr: 0.3,
  },
  {
    name: 'Eurasia',
    latDeg: 50,
    lonDeg: 80,
    weight: 1.3,
    velocityEastCmYr: 0.7,
    velocityNorthCmYr: -0.7,
  },
  {
    name: 'Africa',
    latDeg: 5,
    lonDeg: 20,
    weight: 1.0,
    velocityEastCmYr: 1.5,
    velocityNorthCmYr: 1.5,
  },
  {
    name: 'India-Australia',
    latDeg: -15,
    lonDeg: 110,
    weight: 0.9,
    velocityEastCmYr: 1.0,
    velocityNorthCmYr: 6.4,
  },
  {
    name: 'Antarctica',
    latDeg: -85,
    lonDeg: 0,
    weight: 0.8,
    velocityEastCmYr: 0.3,
    velocityNorthCmYr: 0,
  },
  {
    name: 'Nazca',
    latDeg: -20,
    lonDeg: -90,
    weight: 0.3,
    velocityEastCmYr: 7.0,
    velocityNorthCmYr: 0,
  },
];

/** Continent names, aligned with REFERENCE_CONTINENTS. */
export const REFERENCE_CONTINENT_NAMES: readonly string[] = [
  'North America',
  'South America',
  'Eurasia',
  'Africa',
  'Australia',
  'Antarctica',
];

/** Continent centres (lat, lon, size). */
export const REFERENCE_CONTINENTS: readonly ManualContinentCenter[] = [
  { latDeg: 45, lonDeg: -100, size: 1.0 },
  { latDeg: -15, lonDeg: -60, size: 0.8 },
  { latDeg: 50, lonDeg: 80, size: 1.6 },
  { latDeg: 5, lonDeg: 20, size: 1.1 },
  { latDeg: -25, lonDeg: 135, size: 0.5 },
  { latDeg: -85, lonDeg: 0, size: 0.6 },
];

/**
 * Initial subduction pairs [subducting, upper] by plate index:
 * Pacific -> North America, Pacific -> Eurasia,
 * Pacific -> India-Australia, Nazca -> South America,
 * India-Australia -> Eurasia (oceanic part only; slab pull
 * never acts on continental-continental segments).
 */
export const REFERENCE_INITIAL_SUBDUCTION_PAIRS: readonly (readonly [
  number,
  number,
])[] = [
  [0, 1],
  [0, 3],
  [0, 5],
  [7, 2],
  [5, 3],
];

export function referenceInitialGenerationConfig(): InitialGenerationConfig {
  const base = DEFAULT_INITIAL_GENERATION_CONFIG;
  return {
    planet: {
      radiusKm: base.planet.radiusKm,
      crustThicknessKm: { ...base.planet.crustThicknessKm },
    },
    initial: {
      crust: {
        ...base.initial.crust,
        continentCount: REFERENCE_CONTINENTS.length,
        manualCenters: REFERENCE_CONTINENTS,
      },
      plates: {
        ...base.initial.plates,
        plateCountMin: REFERENCE_PLATES.length,
        plateCountMax: REFERENCE_PLATES.length,
        continentIntegrity: 0,
        manualSeeds: REFERENCE_PLATES,
      },
      motion: { ...base.initial.motion },
    },
  };
}

/** Process config for the reference preset (alpha = 1, explicit pairs). */
export function referenceProcessConfig(): Partial<SimulationProcessConfig> {
  return {
    motionAlpha: 1,
    initialSubductionPairs: REFERENCE_INITIAL_SUBDUCTION_PAIRS,
  };
}

/**
 * Omega whose surface velocity at unit vector x is the tangent
 * velocity (east, north) in cm/yr: omega = (x cross v) / R,
 * with v converted to km/Myr. |omega| * R = |(east, north)|.
 */
export function omegaFromCentroidVelocity(
  centroid: readonly [number, number, number],
  velocityEastCmYr: number,
  velocityNorthCmYr: number,
  radiusKm: number,
): [number, number, number] {
  const [x, y, z] = centroid;
  const longitude = Math.atan2(y, x);
  // East unit vector; north = x cross east.
  const east: [number, number, number] = [
    -Math.sin(longitude),
    Math.cos(longitude),
    0,
  ];
  const north: [number, number, number] = [
    y * east[2] - z * east[1],
    z * east[0] - x * east[2],
    x * east[1] - y * east[0],
  ];
  const kmPerMyrPerCmYr = 10;
  const vx =
    (east[0] * velocityEastCmYr + north[0] * velocityNorthCmYr) *
    kmPerMyrPerCmYr;
  const vy =
    (east[1] * velocityEastCmYr + north[1] * velocityNorthCmYr) *
    kmPerMyrPerCmYr;
  const vz =
    (east[2] * velocityEastCmYr + north[2] * velocityNorthCmYr) *
    kmPerMyrPerCmYr;
  return [
    (y * vz - z * vy) / radiusKm,
    (z * vx - x * vz) / radiusKm,
    (x * vy - y * vx) / radiusKm,
  ];
}

/** Area-weighted plate centroids as unit vectors. */
export function plateCentroids(
  grid: SphereGrid,
  plateId: Uint16Array,
  plateCount: number,
): Float64Array {
  const sums = new Float64Array(plateCount * 3);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = plateId[cell]!;
    if (plate >= plateCount) continue;
    const area = grid.areas[cell]!;
    const offset = cell * 3;
    sums[plate * 3] = sums[plate * 3]! + area * grid.positions[offset]!;
    sums[plate * 3 + 1] =
      sums[plate * 3 + 1]! + area * grid.positions[offset + 1]!;
    sums[plate * 3 + 2] =
      sums[plate * 3 + 2]! + area * grid.positions[offset + 2]!;
  }
  for (let plate = 0; plate < plateCount; plate += 1) {
    const offset = plate * 3;
    const norm = Math.hypot(
      sums[offset]!,
      sums[offset + 1]!,
      sums[offset + 2]!,
    );
    if (norm > 0) {
      sums[offset] = sums[offset]! / norm;
      sums[offset + 1] = sums[offset + 1]! / norm;
      sums[offset + 2] = sums[offset + 2]! / norm;
    }
  }
  return sums;
}

/**
 * Continent membership of every cell: the manual centre with
 * the highest proximity score (the same Gaussian the crust
 * generator uses), or -1 for oceanic cells. This partitions
 * the continental cells among the six continents.
 */
export function referenceContinentIndex(
  grid: SphereGrid,
  crustType: Uint8Array,
): Int16Array {
  const centers = REFERENCE_CONTINENTS.map((center) => ({
    position: latLonToUnitVector(center.latDeg, center.lonDeg),
    size: center.size,
  }));
  const scale = INITIAL_GENERATION_DEFAULTS.continent.proximityScaleRad;
  const result = new Int16Array(grid.cellCount).fill(-1);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (crustType[cell] !== 1) continue;
    const offset = cell * 3;
    const x = grid.positions[offset]!;
    const y = grid.positions[offset + 1]!;
    const z = grid.positions[offset + 2]!;
    let best = -1;
    let bestScore = -Infinity;
    centers.forEach((center, index) => {
      const dot = Math.max(
        -1,
        Math.min(
          1,
          x * center.position[0] +
            y * center.position[1] +
            z * center.position[2],
        ),
      );
      const distance = Math.acos(dot);
      const score =
        center.size * Math.exp(-((distance / scale) * (distance / scale)));
      if (score > bestScore) {
        bestScore = score;
        best = index;
      }
    });
    result[cell] = best;
  }
  return result;
}

/**
 * Connectivity correction that never moves a continental
 * cell (stage (2b)): oceanic fragments of a plate are
 * reassigned to their majority neighbour plate, and a
 * disconnected component containing continental cells (a
 * snapped continent separated from its plate's main region)
 * is reconnected by carving a corridor of oceanic cells
 * across the intervening plates. The stock
 * makeEveryPlateConnected would instead reassign the whole
 * fragment, putting continental crust back onto Pacific /
 * Nazca. Iterates because corridors can split other plates.
 */
function connectPlatesPreservingContinents(
  grid: SphereGrid,
  plateId: Uint16Array,
  plateCount: number,
  crustType: Uint8Array,
): void {
  const componentId = new Int32Array(grid.cellCount);
  const queue = new Uint32Array(grid.cellCount);
  const parent = new Int32Array(grid.cellCount);
  for (let iteration = 0; iteration < 16; iteration += 1) {
    // Label same-plate components.
    componentId.fill(-1);
    const components: {
      plate: number;
      cells: number[];
      continental: number;
    }[] = [];
    for (let start = 0; start < grid.cellCount; start += 1) {
      if (componentId[start] !== -1) continue;
      const plate = plateId[start]!;
      const id = components.length;
      const cells: number[] = [];
      let continental = 0;
      let head = 0;
      let tail = 0;
      queue[tail] = start;
      tail += 1;
      componentId[start] = id;
      while (head < tail) {
        const cell = queue[head]!;
        head += 1;
        cells.push(cell);
        if (crustType[cell] === 1) continental += 1;
        for (
          let edge = grid.neighborOffsets[cell]!;
          edge < grid.neighborOffsets[cell + 1]!;
          edge += 1
        ) {
          const neighbor = grid.neighborIndices[edge]!;
          if (componentId[neighbor] === -1 && plateId[neighbor] === plate) {
            componentId[neighbor] = id;
            queue[tail] = neighbor;
            tail += 1;
          }
        }
      }
      components.push({ plate, cells, continental });
    }
    const largestByPlate = new Array<number>(plateCount).fill(-1);
    components.forEach((component, id) => {
      const largest = largestByPlate[component.plate]!;
      if (
        largest === -1 ||
        component.cells.length > components[largest]!.cells.length
      ) {
        largestByPlate[component.plate] = id;
      }
    });
    let changed = false;
    for (let id = 0; id < components.length; id += 1) {
      const component = components[id]!;
      if (largestByPlate[component.plate] === id) continue;
      if (component.continental === 0) {
        // Oceanic fragment: majority neighbour plate takes it.
        const counts = new Map<number, number>();
        for (const cell of component.cells) {
          for (
            let edge = grid.neighborOffsets[cell]!;
            edge < grid.neighborOffsets[cell + 1]!;
            edge += 1
          ) {
            const neighborPlate = plateId[grid.neighborIndices[edge]!]!;
            if (neighborPlate !== component.plate) {
              counts.set(neighborPlate, (counts.get(neighborPlate) ?? 0) + 1);
            }
          }
        }
        let bestPlate = -1;
        let bestCount = -1;
        for (const [plate, count] of counts) {
          if (count > bestCount) {
            bestCount = count;
            bestPlate = plate;
          }
        }
        if (bestPlate >= 0) {
          for (const cell of component.cells) plateId[cell] = bestPlate;
          changed = true;
        }
        continue;
      }
      // Continental fragment: BFS through oceanic cells (and
      // this plate's cells) to the plate's largest component,
      // then assign the oceanic path cells to this plate.
      const mainId = largestByPlate[component.plate]!;
      parent.fill(-2);
      let head = 0;
      let tail = 0;
      for (const cell of component.cells) {
        parent[cell] = -1;
        queue[tail] = cell;
        tail += 1;
      }
      let reached = -1;
      while (head < tail && reached === -1) {
        const cell = queue[head]!;
        head += 1;
        for (
          let edge = grid.neighborOffsets[cell]!;
          edge < grid.neighborOffsets[cell + 1]!;
          edge += 1
        ) {
          const neighbor = grid.neighborIndices[edge]!;
          if (parent[neighbor] !== -2) continue;
          if (componentId[neighbor] === mainId) {
            parent[neighbor] = cell;
            reached = neighbor;
            break;
          }
          const traversable =
            crustType[neighbor] === 0 || plateId[neighbor] === component.plate;
          if (!traversable) continue;
          parent[neighbor] = cell;
          queue[tail] = neighbor;
          tail += 1;
        }
      }
      if (reached === -1) continue;
      let cell = reached;
      while (cell !== -1) {
        if (crustType[cell] === 0 && plateId[cell] !== component.plate) {
          plateId[cell] = component.plate;
          changed = true;
        }
        cell = parent[cell]!;
      }
    }
    if (!changed) break;
  }
}

export interface ContinentSnapStats {
  /** Plate containing each continent centre, before the snap. */
  centerPlates: number[];
  /** Continental cells whose plate changed in the snap itself. */
  snappedCells: number;
  /** Cells moved by the connectivity correction. */
  connectivityMovedCells: number;
  /** Oceanic cells moved by the area rebalance. */
  rebalancedCells: number;
}

/**
 * Continent snap (stage (2b)): assign every continent's
 * continental cells to the plate containing the continent
 * centre, then re-apply the connectivity correction and the
 * oceanic-only area rebalance (spec 4.4; continental cells
 * are not moved by the rebalance). Mutates initial.plateId
 * and initial.boundaryType.
 */
export function snapReferenceContinents(
  grid: SphereGrid,
  initial: GeneratedInitialState,
): ContinentSnapStats {
  const centerPlates = REFERENCE_CONTINENTS.map((center) => {
    const [x, y, z] = latLonToUnitVector(center.latDeg, center.lonDeg);
    return initial.plateId[findNearestCell(grid, x, y, z)]!;
  });
  const membership = referenceContinentIndex(grid, initial.crustType);
  let snappedCells = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const continent = membership[cell]!;
    if (continent < 0) continue;
    const target = centerPlates[continent]!;
    if (initial.plateId[cell] !== target) {
      initial.plateId[cell] = target;
      snappedCells += 1;
    }
  }
  const countChanges = (before: Uint16Array): number => {
    let changed = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (initial.plateId[cell] !== before[cell]) changed += 1;
    }
    return changed;
  };
  let before = Uint16Array.from(initial.plateId);
  connectPlatesPreservingContinents(
    grid,
    initial.plateId,
    initial.plateCount,
    initial.crustType,
  );
  const connectivityMovedCells = countChanges(before);
  const rebalancedCells = rebalancePlateAreasOceanic(
    grid,
    initial.plateId,
    initial.plateCount,
    initial.crustType,
    initial.targetFractions,
    // No safety valve: manual layout, integrity 0 (see
    // rebalancePlateAreasOceanic).
    false,
  );
  before = Uint16Array.from(initial.plateId);
  connectPlatesPreservingContinents(
    grid,
    initial.plateId,
    initial.plateCount,
    initial.crustType,
  );
  const finalConnectivityMoved = countChanges(before);
  // Boundary flags follow the final plate assignment.
  initial.boundaryType.fill(0);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      if (
        initial.plateId[grid.neighborIndices[edge]!] !== initial.plateId[cell]
      ) {
        initial.boundaryType[cell] = 1;
        break;
      }
    }
  }
  return {
    centerPlates,
    snappedCells,
    connectivityMovedCells: connectivityMovedCells + finalConnectivityMoved,
    rebalancedCells,
  };
}

/**
 * Generates the reference initial state: manual plates and
 * continents, continentIntegrity 0, continent snap (stage
 * (2b); pass continentSnap = false for the pre-snap layout
 * used by the stage (2b) before/after diagnostics), and
 * omega0 from each plate's centroid surface velocity.
 */
export function generateReferenceInitialState(
  grid: SphereGrid,
  seed: number = REFERENCE_SEED,
  continentSnap: boolean = true,
): GeneratedInitialState {
  const config = referenceInitialGenerationConfig();
  const initial = generateInitialState(grid, config, seed);
  if (continentSnap) {
    snapReferenceContinents(grid, initial);
  }
  const centroids = plateCentroids(grid, initial.plateId, initial.plateCount);
  const omega0 = new Float64Array(initial.plateCount * 3);
  REFERENCE_PLATES.forEach((plate, index) => {
    const offset = index * 3;
    const omega = omegaFromCentroidVelocity(
      [centroids[offset]!, centroids[offset + 1]!, centroids[offset + 2]!],
      plate.velocityEastCmYr,
      plate.velocityNorthCmYr,
      config.planet.radiusKm,
    );
    omega0.set(omega, offset);
  });
  return { ...initial, omega0 };
}
