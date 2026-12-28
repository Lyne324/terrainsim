// Golden hashes pinning the exact simulation output before the
// src/core/sim.ts module split (refactoring must not change
// behaviour). If a hash changes, the behaviour changed: find and
// fix the cause instead of updating the expected values.
//
// M4: these cases run with volcano and erosion disabled, which
// must reproduce the M3 (post-split) hashes exactly. The M4-on
// behaviour gets its own separate hash test when erosion lands;
// these expected values are not updated.
//
// Each case runs n=5, 50 steps, with continentIntegrity 0 and
// the default, for three seeds. The hash is FNV-1a 64-bit over
// the raw bytes of the world fields (elevation, plateId,
// crustType, thickness, age, volcanic, sediment, boundaryType)
// and, in alive-list order, each alive sample's local position,
// plate, crustType, thickness and age.
//
// Hashes updated 2026-12-28 for the initial plate-boundary
// collapse fix (landmass-move fill guard + rebalance safety
// valve): only the default-integrity seed 1 and 3 hashes
// changed, because their initial plate shapes changed. The
// integrity-0 hashes and seed 2 are unchanged, as expected
// for a change inside the continent-integrity step.

// Hashes updated 2026-12-28 for the removal of elevation
// transition smoothing (smooth0): the elevation field itself
// is hashed and changes at every crust-transition cell, and
// the erosion/deposition trajectory follows, so all hashes
// in this file changed.

import { describe, expect, it } from 'vitest';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
  type InitialGenerationConfig,
} from '../src/core/init/index.ts';
import {
  createSimState,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';

const FNV_OFFSET = 14695981039346656037n;
const FNV_PRIME = 1099511628211n;
const MASK_64 = (1n << 64n) - 1n;

function hashBytes(hash: bigint, bytes: Uint8Array): bigint {
  let result = hash;
  for (let index = 0; index < bytes.length; index += 1) {
    result ^= BigInt(bytes[index]!);
    result = (result * FNV_PRIME) & MASK_64;
  }
  return result;
}

function hashArray(hash: bigint, array: ArrayBufferView): bigint {
  return hashBytes(
    hash,
    new Uint8Array(array.buffer, array.byteOffset, array.byteLength),
  );
}

const scratch = new DataView(new ArrayBuffer(8));

function hashUint32(hash: bigint, value: number): bigint {
  scratch.setUint32(0, value);
  return hashBytes(hash, new Uint8Array(scratch.buffer, 0, 4));
}

function hashFloat32(hash: bigint, value: number): bigint {
  scratch.setFloat32(0, value);
  return hashBytes(hash, new Uint8Array(scratch.buffer, 0, 4));
}

function hashState(state: SimState): string {
  const { fields, samples } = state;
  let hash = FNV_OFFSET;
  hash = hashArray(hash, fields.elevation);
  hash = hashArray(hash, fields.plateId);
  hash = hashArray(hash, fields.crustType);
  hash = hashArray(hash, fields.thickness);
  hash = hashArray(hash, fields.age);
  hash = hashArray(hash, fields.volcanic);
  hash = hashArray(hash, fields.sediment);
  hash = hashArray(hash, fields.boundaryType);
  hash = hashUint32(hash, samples.aliveCount);
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    hash = hashArray(hash, samples.local.subarray(sample * 3, sample * 3 + 3));
    hash = hashUint32(hash, samples.plate[sample]!);
    hash = hashUint32(hash, samples.crustType[sample]!);
    hash = hashFloat32(hash, samples.thickness[sample]!);
    hash = hashFloat32(hash, samples.age[sample]!);
  }
  return hash.toString(16).padStart(16, '0');
}

function configWithIntegrity(
  continentIntegrity: number,
): InitialGenerationConfig {
  return {
    ...DEFAULT_INITIAL_GENERATION_CONFIG,
    initial: {
      ...DEFAULT_INITIAL_GENERATION_CONFIG.initial,
      plates: {
        ...DEFAULT_INITIAL_GENERATION_CONFIG.initial.plates,
        continentIntegrity,
      },
    },
  };
}

const EXPECTED_HASHES: Record<string, string> = {
  '1:0': '15af2315554622ad',
  '2:0': '0142c5f1b9d95565',
  '3:0': 'a487be2c6239230e',
  '1:default': '27032b3b4a72ff8f',
  '2:default': 'b6b68fdf8577fadc',
  '3:default': '10b178c675c59a66',
};

describe('sim golden hashes (pre-refactor behaviour)', () => {
  for (const seed of [1, 2, 3]) {
    for (const integrity of ['0', 'default'] as const) {
      it(`n=5 seed=${seed} continentIntegrity=${integrity} 50 steps`, () => {
        const grid = createSphereGrid(5);
        const config =
          integrity === '0'
            ? configWithIntegrity(0)
            : DEFAULT_INITIAL_GENERATION_CONFIG;
        const initial = generateInitialState(grid, config, seed);
        const state = createSimState(
          initial,
          grid,
          {
            volcanoEnabled: false,
            erosionEnabled: false,
            // M5 stage (1): alpha = 0 freezes omega, reproducing
            // the fixed-omega M3/M4 baseline hashes exactly.
            // Stage (3): events off as well (the guardrail is
            // alpha = 0 AND events off).
            motionAlpha: 0,
            motionSpinFactor: 1,
            seaLevelMode: 'fixed',
            eventCollisionLockEnabled: false,
            eventSlabBreakoffEnabled: false,
            eventSmallPlateMergeEnabled: false,
            eventSubductionInitiationEnabled: false,
            eventContinentalRiftEnabled: false,
          },
          seed,
        );
        for (let step = 0; step < 50; step += 1) {
          stepSimulation(state);
        }
        const hash = hashState(state);
        expect(hash).toBe(EXPECTED_HASHES[`${seed}:${integrity}`]);
      }, 60_000);
    }
  }
});
