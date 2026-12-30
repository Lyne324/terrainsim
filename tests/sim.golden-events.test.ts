// Golden hash over an interval in which plate ownership
// actually changes (M6 ownership-coordinate fix): n=5,
// seed 10, 260 steps at all defaults contains collision
// locks, a small-plate merge and a continental rift
// (asserted below from the event log), so the hash pins the
// local = Q[new]^-1 * world conversion on all three paths.
// The scenario moved from seed 3 to seed 5 on 2026-12-28:
// the initial plate-boundary collapse fix changed seed 3's
// initial shapes and its 260 steps no longer contain a
// continental rift (lock 3, merge 1, rift 0); seed 5 was the
// only seed in 1-10 containing all three kinds (lock 6,
// merge 1, rift 1).
// The scenario moved again from seed 5 to seed 28 on
// 2026-12-28 when the elevation transition smoothing was
// removed (smooth0): seed 5's 260 steps then contain no
// continental rift (lock 4, merge 1, rift 0), and no seed in
// 1-20 contains all three kinds; seed 28 is the first seed
// in a 1-100 scan that does (lock 4, merge 1, rift 1). The
// hash changes because the elevation field is hashed and
// changes at every crust-transition cell.
// Hash updated 2026-12-26 when the collision-lock minimum
// contact length default became 1000 km (was 0): the
// interval still contains all three event kinds, and the
// alpha = 0 / events-off goldens and the 50-step
// all-defaults hash were unchanged.
// The scenario moved again from seed 28 to seed 10 on
// 2026-12-29 with the trial motion defaults (adopt-motion
// commit 1: tau 8 -> 40, C_cr 0.1 -> 0.3): seed 28 then has
// lock 2, rift 1 but no small-plate merge; seed 10 is the
// first seed in a 1-60 scan containing all three kinds
// (lock 1, merge 1, rift 1). The alpha = 0 / events-off
// goldens are unchanged by this commit.
// Hash updated 2026-12-30 for the land defaults
// (adopt-land): crustDiffusionWritebackRelaxation 0.75 ->
// 0.25 and continentalThicknessTransferFraction 0.25 ->
// 0.5 (diag-land2 calibration). Seed 10 still contains all
// three event kinds in 260 steps (lock 2, small merge 1,
// rift 1), so the scenario and its asserts are unchanged;
// only the trajectory, and therefore the hash, changed.
// The older golden files (sim.golden.test.ts,
// sim.golden-m4.test.ts) never merge or split within their
// 50 steps and cannot see this behaviour. Hash definition
// is the same FNV-1a 64-bit as sim.golden-m4.test.ts.

import { describe, expect, it } from 'vitest';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  EVENT_COLLISION_LOCK,
  EVENT_CONTINENTAL_RIFT,
  EVENT_SMALL_PLATE_MERGE,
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

function eventCount(state: SimState, type: number): number {
  let count = 0;
  for (let index = 0; index < state.eventLog.count; index += 1) {
    if (state.eventLog.type[index] === type) count += 1;
  }
  return count;
}

describe('sim golden hash (merge/split interval, all defaults)', () => {
  it('n=5 seed=10 260 steps with lock, small merge and rift', () => {
    const grid = createSphereGrid(5);
    const initial = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      10,
    );
    const state = createSimState(initial, grid, {}, 10);
    for (let step = 0; step < 260; step += 1) {
      stepSimulation(state);
    }
    expect(eventCount(state, EVENT_COLLISION_LOCK)).toBeGreaterThanOrEqual(1);
    expect(
      eventCount(state, EVENT_SMALL_PLATE_MERGE),
    ).toBeGreaterThanOrEqual(1);
    expect(
      eventCount(state, EVENT_CONTINENTAL_RIFT),
    ).toBeGreaterThanOrEqual(1);
    expect(hashState(state)).toBe('663d3e392edd3458');
  }, 180_000);
});
