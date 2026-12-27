import {
  EDIT_DEFAULTS,
  INITIAL_GENERATION_DEFAULTS,
  PLANET_DEFAULTS,
} from '../../config/defaults.ts';
import { computeBaseElevation } from '../isostasy.ts';
import { createRng, deriveSeed } from '../rng.ts';
import type { SphereGrid } from '../grid.ts';
import { generateCrust } from './crust.ts';
import { generateMotion } from './motion.ts';
import {
  applyContinentIntegrity,
  correctPlateConnectivity,
  generatePlates,
} from './plates.ts';
import type {
  GeneratedInitialState,
  InitialGenerationConfig,
  ManualInitialSpec,
} from './types.ts';

export type {
  CrustGenerationParams,
  GeneratedInitialState,
  InitialGenerationConfig,
  MotionGenerationParams,
  PlateGenerationParams,
} from './types.ts';
export { generateCrust, findThresholdByArea } from './crust.ts';
export {
  generateMotion,
  omegaToPole,
  poleToOmega,
  surfaceSpeedCmYr,
} from './motion.ts';
export {
  applyContinentIntegrity,
  correctPlateConnectivity,
  generatePlates,
  rebalancePlateAreasOceanic,
  type ContinentIntegrityStats,
} from './plates.ts';
export {
  REFERENCE_CONTINENT_NAMES,
  REFERENCE_CONTINENTS,
  REFERENCE_INITIAL_SUBDUCTION_PAIRS,
  REFERENCE_PLATES,
  REFERENCE_SEED,
  generateReferenceInitialState,
  omegaFromCentroidVelocity,
  plateCentroids,
  referenceInitialGenerationConfig,
  referenceContinentIndex,
  referenceProcessConfig,
  snapReferenceContinents,
  type ContinentSnapStats,
  type ReferencePlate,
} from './reference.ts';
export type {
  ManualContinentCenter,
  ManualInitialSpec,
  ManualPlateMotion,
  ManualPlateSeed,
} from './types.ts';

export const DEFAULT_INITIAL_GENERATION_CONFIG: InitialGenerationConfig = {
  planet: {
    radiusKm: PLANET_DEFAULTS.radiusKm,
    crustThicknessKm: {
      ...PLANET_DEFAULTS.crustThicknessKm,
    },
  },
  initial: {
    crust: { ...INITIAL_GENERATION_DEFAULTS.crust },
    plates: { ...INITIAL_GENERATION_DEFAULTS.plates },
    motion: { ...INITIAL_GENERATION_DEFAULTS.motion },
  },
};

/**
 * Spec 4.3 elevation -> crust inference, duplicated in
 * miniature from sim/edit.ts so init stays below sim in
 * the module graph. The constants are the shared
 * EDIT_DEFAULTS / isostasy defaults, so the two cannot
 * drift numerically.
 */
function deriveCrust(elevationM: number): {
  crustType: number;
  thicknessKm: number;
  ageMyr: number;
} {
  const iso = INITIAL_GENERATION_DEFAULTS.isostasy;
  if (elevationM > EDIT_DEFAULTS.paintCrustThresholdM) {
    const thicknessKm =
      iso.continentalReferenceThicknessKm +
      (elevationM / iso.metersPerKilometer -
        iso.continentalReferenceElevationKm) /
        iso.continentalSlope;
    return {
      crustType: 1,
      thicknessKm: Math.min(
        EDIT_DEFAULTS.paintContinentalThicknessMaxKm,
        Math.max(EDIT_DEFAULTS.paintContinentalThicknessMinKm, thicknessKm),
      ),
      ageMyr: 0,
    };
  }
  const depthKm = Math.min(
    EDIT_DEFAULTS.paintOceanicDepthMaxKm,
    Math.max(
      EDIT_DEFAULTS.paintOceanicDepthMinKm,
      -elevationM / iso.metersPerKilometer,
    ),
  );
  return {
    crustType: 0,
    thicknessKm: INITIAL_GENERATION_DEFAULTS.continent.oceanicThicknessKm,
    ageMyr:
      ((depthKm - iso.oceanicReferenceDepthKm) /
        iso.oceanicAgeSlopeKmPerSqrtMyr) **
      2,
  };
}

export function generateInitialState(
  grid: SphereGrid,
  config: InitialGenerationConfig,
  seed: number,
  manual?: ManualInitialSpec,
): GeneratedInitialState {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
    throw new RangeError('Seed must be a 32-bit unsigned integer');
  }
  const radiusKm = config.planet.radiusKm;
  const crust = generateCrust(
    grid,
    {
      ...config.initial.crust,
      radiusKm,
    },
    createRng(deriveSeed(seed, 'crust')),
  );
  // Crust lock region (spec 4.7): locked cells take the
  // locked elevation's crust whatever regeneration drew.
  if (
    manual?.crustLockMask !== undefined &&
    manual.crustLockElevationM !== undefined &&
    manual.crustLockApplied !== false
  ) {
    if (
      manual.crustLockMask.length !== grid.cellCount ||
      manual.crustLockElevationM.length !== grid.cellCount
    ) {
      throw new RangeError('Crust lock layer length does not match the grid');
    }
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (manual.crustLockMask[cell] !== 1) continue;
      const derived = deriveCrust(manual.crustLockElevationM[cell]!);
      crust.crustType[cell] = derived.crustType;
      crust.thickness[cell] = derived.thicknessKm;
      crust.age[cell] = derived.ageMyr;
    }
  }
  const plates = generatePlates(
    grid,
    {
      ...config.initial.plates,
      radiusKm,
    },
    createRng(deriveSeed(seed, 'plates')),
  );
  const shapeLockedIds = new Set(manual?.shapeLockedPlateIds ?? []);
  const lockedCells = new Uint8Array(grid.cellCount);
  let hasLockedCells = false;
  if (manual?.plateId !== undefined) {
    // Authoritative ID layer (spec 4.5): replaces the
    // generated shapes. Seed points were only the editing
    // aid that produced this layer.
    if (manual.plateId.length !== grid.cellCount) {
      throw new RangeError('Plate ID layer length does not match the grid');
    }
    let plateCount = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      plateCount = Math.max(plateCount, manual.plateId[cell]! + 1);
      if (shapeLockedIds.has(manual.plateId[cell]!)) {
        lockedCells[cell] = 1;
        hasLockedCells = true;
      }
    }
    if (plateCount < 1) {
      throw new RangeError('Plate ID layer is empty');
    }
    plates.plateId.set(manual.plateId);
    plates.plateCount = plateCount;
    // Target fractions / seed positions become the layer's
    // actual area shares and centroids (diagnostics and
    // any later seed-based edit start from the truth).
    plates.targetFractions = new Float32Array(plateCount);
    plates.seedPositions = new Float32Array(plateCount * 3);
    let totalArea = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      totalArea += grid.areas[cell]!;
    }
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const plate = plates.plateId[cell]!;
      plates.targetFractions[plate] =
        plates.targetFractions[plate]! + grid.areas[cell]! / totalArea;
      for (let axis = 0; axis < 3; axis += 1) {
        plates.seedPositions[plate * 3 + axis] =
          plates.seedPositions[plate * 3 + axis]! +
          grid.positions[cell * 3 + axis]! * grid.areas[cell]!;
      }
    }
    for (let plate = 0; plate < plateCount; plate += 1) {
      const offset = plate * 3;
      const length = Math.hypot(
        plates.seedPositions[offset]!,
        plates.seedPositions[offset + 1]!,
        plates.seedPositions[offset + 2]!,
      );
      if (length > 0) {
        for (let axis = 0; axis < 3; axis += 1) {
          plates.seedPositions[offset + axis] =
            plates.seedPositions[offset + axis]! / length;
        }
      }
    }
    correctPlateConnectivity(
      grid,
      plates.plateId,
      plates.plateCount,
      hasLockedCells ? lockedCells : undefined,
    );
  } else if (
    manual?.lockedPlateId !== undefined &&
    shapeLockedIds.size > 0
  ) {
    // Regeneration with shape locks: locked plates' cells
    // are copied over the re-rolled shapes; connectivity
    // correction then merges unlocked enclaves without
    // ever moving a locked cell.
    if (manual.lockedPlateId.length !== grid.cellCount) {
      throw new RangeError('Locked plate layer length does not match the grid');
    }
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (shapeLockedIds.has(manual.lockedPlateId[cell]!)) {
        plates.plateId[cell] = manual.lockedPlateId[cell]!;
        lockedCells[cell] = 1;
        hasLockedCells = true;
      }
    }
    plates.plateCount = Math.max(
      plates.plateCount,
      ...[...shapeLockedIds].map((id) => id + 1),
    );
    if (plates.targetFractions.length < plates.plateCount) {
      const target = new Float32Array(plates.plateCount);
      target.set(plates.targetFractions);
      plates.targetFractions = target;
      const seeds = new Float32Array(plates.plateCount * 3);
      seeds.set(plates.seedPositions);
      plates.seedPositions = seeds;
    }
    // A re-rolled plate can lose every cell to the locked
    // overlay; rescue it with the unlocked cell nearest
    // its seed so every id owns a region (deterministic).
    const owned = new Uint32Array(plates.plateCount);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      owned[plates.plateId[cell]!] = owned[plates.plateId[cell]!]! + 1;
    }
    for (let plate = 0; plate < plates.plateCount; plate += 1) {
      if (owned[plate]! > 0) continue;
      let bestCell = -1;
      let bestDot = -Infinity;
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        if (lockedCells[cell] === 1) continue;
        if (owned[plates.plateId[cell]!]! <= 1) continue;
        const dot =
          grid.positions[cell * 3]! * plates.seedPositions[plate * 3]! +
          grid.positions[cell * 3 + 1]! *
            plates.seedPositions[plate * 3 + 1]! +
          grid.positions[cell * 3 + 2]! *
            plates.seedPositions[plate * 3 + 2]!;
        if (dot > bestDot) {
          bestDot = dot;
          bestCell = cell;
        }
      }
      if (bestCell < 0) {
        throw new RangeError('No unlocked cell available for a locked overlay');
      }
      owned[plates.plateId[bestCell]!] =
        owned[plates.plateId[bestCell]!]! - 1;
      plates.plateId[bestCell] = plate;
      owned[plate] = 1;
    }
    correctPlateConnectivity(
      grid,
      plates.plateId,
      plates.plateCount,
      hasLockedCells ? lockedCells : undefined,
    );
  } else {
    // Spec 4.4 step 7: unify small landmasses onto one plate.
    // continentIntegrity = 0 leaves plateId untouched (exact
    // pre-integrity result); the dedicated RNG stream keeps every
    // other module's sequence unchanged either way. Skipped
    // for manual ID layers / shape locks above, which it
    // would silently rewrite.
    applyContinentIntegrity(
      grid,
      plates.plateId,
      plates.plateCount,
      crust.crustType,
      plates.targetFractions,
      config.initial.plates.continentIntegrity,
      radiusKm,
      createRng(deriveSeed(seed, 'plates-integrity')),
    );
  }
  const omega0 = generateMotion(
    plates.plateCount,
    createRng(deriveSeed(seed, 'motion')),
    {
      ...config.initial.motion,
      radiusKm,
    },
  );
  const velocityLocked = new Uint8Array(plates.plateCount);
  const shapeLocked = new Uint8Array(plates.plateCount);
  for (const id of shapeLockedIds) {
    if (id >= 0 && id < plates.plateCount) shapeLocked[id] = 1;
  }
  for (const id of manual?.velocityLockedPlateIds ?? []) {
    if (id >= 0 && id < plates.plateCount) velocityLocked[id] = 1;
  }
  // Manual motion (spec 4.6) overrides the auto draw per
  // plate; the draw itself is unchanged, so unlisted
  // plates keep exactly their auto omega0.
  for (const entry of config.initial.motion.manualMotion ?? []) {
    if (
      !Number.isInteger(entry.plateId) ||
      entry.plateId < 0 ||
      entry.plateId >= plates.plateCount ||
      !entry.omega.every((value) => Number.isFinite(value))
    ) {
      throw new RangeError(`Invalid manual motion for plate ${entry.plateId}`);
    }
    omega0[entry.plateId * 3] = entry.omega[0];
    omega0[entry.plateId * 3 + 1] = entry.omega[1];
    omega0[entry.plateId * 3 + 2] = entry.omega[2];
    if (entry.velocityLocked === true) {
      velocityLocked[entry.plateId] = 1;
    }
  }
  const elevationM = new Float32Array(grid.cellCount);
  computeBaseElevation(crust.crustType, crust.thickness, crust.age, elevationM);

  const boundaryType = new Uint8Array(grid.cellCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      if (
        plates.plateId[grid.neighborIndices[edge]!] !== plates.plateId[cell]
      ) {
        boundaryType[cell] = 1;
        break;
      }
    }
  }

  return {
    ...crust,
    ...plates,
    omega0,
    elevationM,
    boundaryType,
    velocityLocked,
    shapeLocked,
  };
}
