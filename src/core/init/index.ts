import { INITIAL_GENERATION_DEFAULTS, PLANET_DEFAULTS } from '../../config/defaults.ts';
import { computeBaseElevation } from '../isostasy.ts';
import { createRng, deriveSeed } from '../rng.ts';
import type { SphereGrid } from '../grid.ts';
import { generateCrust } from './crust.ts';
import { generateMotion } from './motion.ts';
import { generatePlates } from './plates.ts';
import type {
  GeneratedInitialState,
  InitialGenerationConfig,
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
export { generatePlates } from './plates.ts';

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

export function generateInitialState(
  grid: SphereGrid,
  config: InitialGenerationConfig,
  seed: number,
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
  const plates = generatePlates(
    grid,
    {
      ...config.initial.plates,
      radiusKm,
    },
    createRng(deriveSeed(seed, 'plates')),
  );
  const omega0 = generateMotion(
    plates.plateCount,
    createRng(deriveSeed(seed, 'motion')),
    {
      ...config.initial.motion,
      radiusKm,
    },
  );
  const elevationM = new Float32Array(grid.cellCount);
  computeBaseElevation(crust.crustType, crust.thickness, crust.age, elevationM);

  const boundaryType = new Uint8Array(grid.cellCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      if (plates.plateId[grid.neighborIndices[edge]!] !== plates.plateId[cell]) {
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
  };
}
