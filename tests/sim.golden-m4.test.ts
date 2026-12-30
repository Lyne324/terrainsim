// Golden hashes pinning the exact M4-on simulation output
// (volcanoes/hotspots and erosion/deposition enabled, the
// production defaults). The M3 hashes in sim.golden.test.ts
// run with both disabled and are not updated; this file pins
// the new behaviour separately. If a hash changes, the M4
// behaviour changed: find and fix the cause, or update these
// values only with an intentional, reported behaviour change.
// Updated in the M4 final fix (sediment elevation 300 m/km,
// 6 km cap, consolidation, 1000 km bypass limit with far-ocean
// outflow, crust-matched volcanic/sediment IDW, and stronger
// hotspot coefficients); the OFF hashes in sim.golden.test.ts
// are unchanged.
// Updated again in M5 stage (0): volcanic bodies on continental
// crust are capped at 2.5 km in total
// (VOLCANIC_MAX_KM_CONTINENTAL; oceanic caps unchanged), which
// changes the ON behaviour intentionally. The OFF hashes are
// still unchanged. This is the M4(ON) baseline that M5 stage
// (1) must reproduce with alpha = 0 and events off.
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
//
// Trial defaults (adopt-motion commit 1, 2026-12-29):
// motionRelaxationTauMyr 8 -> 40 and
// collisionResistanceCoefficient 0.1 -> 0.3. The six
// alpha = 0 / events-off hashes are unchanged (omega is
// frozen, so neither value can act); only the all-defaults
// hash at the bottom changed.
//
// Hashes updated 2026-12-30 for the land defaults
// (adopt-land): crustDiffusionWritebackRelaxation 0.75 ->
// 0.25 and continentalThicknessTransferFraction 0.25 ->
// 0.5 (diag-land2 calibration). Unlike the motion values,
// both act under alpha = 0 / events off, so all seven
// hashes in this file changed.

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
  '1:0': 'c0c4fbbc17f1b481',
  '2:0': '44964864e9dc704d',
  '3:0': 'cde549bee939b589',
  '1:default': '40ee87fda07eb6d0',
  '2:default': 'f6e6562ad66d97aa',
  '3:default': 'bf677236aeb6ddd8',
};

describe('sim golden hashes (M4 volcano + erosion on)', () => {
  for (const seed of [1, 2, 3]) {
    for (const integrity of ['0', 'default'] as const) {
      it(`n=5 seed=${seed} continentIntegrity=${integrity} 50 steps`, () => {
        const grid = createSphereGrid(5);
        const config =
          integrity === '0'
            ? configWithIntegrity(0)
            : DEFAULT_INITIAL_GENERATION_CONFIG;
        const initial = generateInitialState(grid, config, seed);
        // M5 stage (1): alpha = 0 freezes omega, so these hashes
        // pin the M4-on fixed-omega baseline; the alpha = 1
        // behaviour gets its own hash in stage (5).
        const state = createSimState(
          initial,
          grid,
          {
            motionAlpha: 0,
            motionSpinFactor: 1,
            seaLevelMode: 'fixed',
            // Stage (3): events off (alpha = 0 AND events off
            // is the golden guardrail).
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

describe('sim golden hash (M5 stage (7) new defaults)', () => {
  it('n=5 seed=1 50 steps, all defaults', () => {
    const grid = createSphereGrid(5);
    const initial = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      1,
    );
    const state = createSimState(initial, grid, {}, 1);
    for (let step = 0; step < 50; step += 1) {
      stepSimulation(state);
    }
    expect(hashState(state)).toBe('372d734b20d2be51');
  }, 60_000);
});
