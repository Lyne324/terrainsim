// Reference configuration preset (spec 5.6a, M5 stage (2)): an
// Earth-like manual layout used to calibrate kappa (and the
// continental resistance slope) so the fastest plate's
// equilibrium surface speed is about 10 cm/yr and
// continent-carrying plates move at about 1-3 cm/yr.
// continentIntegrity is 0: the manual continent/plate layout
// is used as given. Coast noise, thickness, age and boundary
// warp still come from the seeded RNG streams, so the preset
// is reproducible for a given seed.

import type { SphereGrid } from '../grid.ts';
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
 * Generates the reference initial state: manual plates and
 * continents, continentIntegrity 0, and omega0 from each
 * plate's centroid surface velocity.
 */
export function generateReferenceInitialState(
  grid: SphereGrid,
  seed: number = REFERENCE_SEED,
): GeneratedInitialState {
  const config = referenceInitialGenerationConfig();
  const initial = generateInitialState(grid, config, seed);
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
