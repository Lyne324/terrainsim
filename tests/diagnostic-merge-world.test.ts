// Regression test (M6 diagnostic, fixed): after a plate
// merge / split, a crust sample keeps its world position.
// The invariant the rotation step relies on is
// world == Q[plate] * local for every alive sample. A merge
// or split that changes samples.plate without converting
// samples.local into the new plate's frame breaks it, and
// the next rotatePlates call moves the sample to
// Q[newPlate] * local_oldFrame — a teleport. Ownership
// changes therefore recompute local = Q[new]^-1 * world
// (reassignSamplePlate in events.ts); these tests pin that
// for all three paths (collision lock, small-plate merge,
// continental rift).

import { describe, expect, it } from 'vitest';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  CRUST_CONTINENTAL,
  createSimState,
  mergePlatesCollision,
  mergeSmallPlate,
  splitPlateContinentalRift,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';

/** Max |world - Q[plate] * local| over continental samples, km. */
function maxWorldLocalMismatchKm(state: SimState): number {
  const { samples, plates, config } = state;
  let maxKm = 0;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    if (samples.crustType[sample] !== CRUST_CONTINENTAL) continue;
    const offset = sample * 3;
    const lx = samples.local[offset]!;
    const ly = samples.local[offset + 1]!;
    const lz = samples.local[offset + 2]!;
    const q = samples.plate[sample]! * 4;
    const qx = plates.quaternion[q]!;
    const qy = plates.quaternion[q + 1]!;
    const qz = plates.quaternion[q + 2]!;
    const qw = plates.quaternion[q + 3]!;
    const cx = qy * lz - qz * ly + qw * lx;
    const cy = qz * lx - qx * lz + qw * ly;
    const cz = qx * ly - qy * lx + qw * lz;
    const px = lx + 2 * (qy * cz - qz * cy);
    const py = ly + 2 * (qz * cx - qx * cz);
    const pz = lz + 2 * (qx * cy - qy * cx);
    // Chord length (acos(dot) is ill-conditioned near 0).
    const dx = samples.world[offset]! - px;
    const dy = samples.world[offset + 1]! - py;
    const dz = samples.world[offset + 2]! - pz;
    const chord = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const km = 2 * Math.asin(Math.min(1, chord / 2)) * config.radiusKm;
    if (km > maxKm) maxKm = km;
  }
  return maxKm;
}

/** State after enough steps that plate quaternions are far from identity. */
function steppedState(seed: number, steps: number): SimState {
  const grid = createSphereGrid(5);
  const initial = generateInitialState(
    grid,
    DEFAULT_INITIAL_GENERATION_CONFIG,
    seed,
  );
  const state = createSimState(initial, grid, {}, seed);
  for (let step = 0; step < steps; step += 1) stepSimulation(state);
  return state;
}

/** Active plates sorted by cell count, largest first. */
function platesBySize(state: SimState): number[] {
  const counts = new Int32Array(state.plates.capacity);
  for (let cell = 0; cell < state.grid.cellCount; cell += 1) {
    const plate = state.fields.plateId[cell]!;
    counts[plate] = counts[plate]! + 1;
  }
  const active: number[] = [];
  for (let plate = 0; plate < state.plates.count; plate += 1) {
    if (state.plates.active[plate] === 1 && counts[plate]! > 0) {
      active.push(plate);
    }
  }
  return active.sort((a, b) => counts[b]! - counts[a]!);
}

describe('sample world position across merge/split', () => {
  it('invariant holds during ordinary stepping (control)', () => {
    const state = steppedState(1, 30);
    expect(maxWorldLocalMismatchKm(state)).toBeLessThan(1);
  }, 60_000);

  it('collision merge keeps sample world positions', () => {
    const state = steppedState(1, 30);
    const [plateA, plateB] = platesBySize(state);
    const merged = mergePlatesCollision(state, plateA!, plateB!);
    expect(merged).toBeGreaterThanOrEqual(0);
    expect(maxWorldLocalMismatchKm(state)).toBeLessThan(1);
  }, 60_000);

  it('small-plate merge keeps sample world positions', () => {
    const state = steppedState(1, 30);
    const bySize = platesBySize(state);
    const neighbour = bySize[0]!;
    const small = bySize[bySize.length - 1]!;
    const merged = mergeSmallPlate(state, small, neighbour);
    expect(merged).toBe(neighbour);
    expect(maxWorldLocalMismatchKm(state)).toBeLessThan(1);
  }, 60_000);

  it('continental rift split keeps sample world positions', () => {
    // Try a few seeds/plates until a split geometry succeeds.
    let splitState: SimState | null = null;
    for (const seed of [1, 2, 3]) {
      const state = steppedState(seed, 30);
      for (const plate of platesBySize(state)) {
        if (splitPlateContinentalRift(state, plate) !== null) {
          splitState = state;
          break;
        }
      }
      if (splitState !== null) break;
    }
    expect(splitState).not.toBeNull();
    expect(maxWorldLocalMismatchKm(splitState!)).toBeLessThan(1);
  }, 60_000);
});
