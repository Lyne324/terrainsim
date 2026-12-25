// M5 stage (1): force balance and motion update (spec 5.2-5.3).
// Sign tests use two-hemisphere artificial settings at n=5:
// plate 0 is the y < 0 hemisphere, plate 1 the y >= 0 one, so
// the boundary is the y = 0 great circle. A plate rotating
// about +z moves toward +y at the (1,0,0) side of the boundary
// (convergent there when the other plate is still or moves the
// other way) and toward -y at the (-1,0,0) side. Each test
// zeroes the other force coefficients so the torque sign is
// attributable to one force kind.

import { describe, expect, it } from 'vitest';
import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import { createRng } from '../src/core/rng.ts';
import {
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  FORCE_COLLISION_RESISTANCE,
  FORCE_RIDGE_PUSH,
  FORCE_SLAB_PULL,
  computeForces,
  createSimState,
  solveSymmetric3x3,
  stepSimulation,
  updatePlateMotion,
  type SimInitInput,
  type SimState,
  type SimulationProcessConfig,
} from '../src/core/sim.ts';

const RADIUS_KM = 6371;

function omegaZ(speedCmYr: number): [number, number, number] {
  return [0, 0, (speedCmYr * 10) / RADIUS_KM];
}

interface HemisphereSpec {
  crustOf: (plate: number) => number;
  thicknessOf: (plate: number) => number;
  ageOf: (plate: number) => number;
  omega: readonly (readonly [number, number, number])[];
}

function hemisphereInit(grid: SphereGrid, spec: HemisphereSpec): SimInitInput {
  const crustType = new Uint8Array(grid.cellCount);
  const thickness = new Float32Array(grid.cellCount);
  const age = new Float32Array(grid.cellCount);
  const plateId = new Uint16Array(grid.cellCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = grid.positions[cell * 3 + 1]! >= 0 ? 1 : 0;
    plateId[cell] = plate;
    crustType[cell] = spec.crustOf(plate);
    thickness[cell] = spec.thicknessOf(plate);
    age[cell] = spec.ageOf(plate);
  }
  const omega0 = new Float64Array(6);
  spec.omega.forEach((omega, plate) => omega0.set(omega, plate * 3));
  return {
    crustType,
    thickness,
    age,
    plateId,
    plateCount: 2,
    omega0,
    elevationM: new Float32Array(grid.cellCount),
    boundaryType: new Uint8Array(grid.cellCount),
  };
}

function hemisphereState(
  spec: HemisphereSpec,
  config: Partial<SimulationProcessConfig>,
): SimState {
  const grid = createSphereGrid(5);
  return createSimState(hemisphereInit(grid, spec), grid, config, 1);
}

function torqueZ(state: SimState, plate: number): number {
  return state.work.plateTorqueDrive[plate * 3 + 2]!;
}

function forceNorm(state: SimState, plate: number, kind: number): number {
  const offset = plate * 9 + kind * 3;
  const x = state.work.plateForceByType[offset]!;
  const y = state.work.plateForceByType[offset + 1]!;
  const z = state.work.plateForceByType[offset + 2]!;
  return Math.sqrt(x * x + y * y + z * z);
}

describe('solveSymmetric3x3 (5.3e)', () => {
  it('solves random symmetric positive definite systems', () => {
    const rng = createRng(20261221);
    for (let trial = 0; trial < 200; trial += 1) {
      // M = A^T A + I is symmetric positive definite.
      const a = new Float64Array(9);
      for (let index = 0; index < 9; index += 1) {
        a[index] = rng.nextRange(-2, 2);
      }
      const matrix = new Float64Array(9);
      for (let row = 0; row < 3; row += 1) {
        for (let col = 0; col < 3; col += 1) {
          let sum = row === col ? 1 : 0;
          for (let k = 0; k < 3; k += 1) {
            sum += a[k * 3 + row]! * a[k * 3 + col]!;
          }
          matrix[row * 3 + col] = sum;
        }
      }
      const rhs = new Float64Array([
        rng.nextRange(-5, 5),
        rng.nextRange(-5, 5),
        rng.nextRange(-5, 5),
      ]);
      const out = new Float64Array(3);
      const solved = solveSymmetric3x3(matrix, 0, rhs, 0, out, 0, 1e-12);
      expect(solved).toBe(true);
      for (let row = 0; row < 3; row += 1) {
        const product =
          matrix[row * 3]! * out[0]! +
          matrix[row * 3 + 1]! * out[1]! +
          matrix[row * 3 + 2]! * out[2]!;
        expect(Math.abs(product - rhs[row]!)).toBeLessThan(1e-9);
      }
    }
  });

  it('returns zero for near-singular matrices', () => {
    const rhs = new Float64Array([1, 2, 3]);
    const out = new Float64Array([9, 9, 9]);
    const nearSingular = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1e-15]);
    expect(solveSymmetric3x3(nearSingular, 0, rhs, 0, out, 0, 1e-12)).toBe(
      false,
    );
    expect([...out]).toEqual([0, 0, 0]);
    const zero = new Float64Array(9);
    out.set([9, 9, 9]);
    expect(solveSymmetric3x3(zero, 0, rhs, 0, out, 0, 1e-12)).toBe(false);
    expect([...out]).toEqual([0, 0, 0]);
  });
});

describe('force signs (5.3b)', () => {
  it('slab pull accelerates the subducting oceanic plate toward the boundary', () => {
    // Oceanic plate 0 (age 80) rotating toward continental
    // plate 1 at the (1,0,0) side; plate 1 still.
    const state = hemisphereState(
      {
        crustOf: (plate) => (plate === 1 ? CRUST_CONTINENTAL : CRUST_OCEANIC),
        thicknessOf: (plate) => (plate === 1 ? 35 : 7),
        ageOf: (plate) => (plate === 1 ? 0 : 80),
        omega: [omegaZ(5), omegaZ(0)],
      },
      { ridgePushCoefficient: 0, collisionResistanceCoefficient: 0 },
    );
    // Initial flags: oceanic side flagged regardless of age,
    // continental side not.
    const capacity = state.plates.capacity;
    expect(state.subductionFlags[0 * capacity + 1]).toBe(1);
    expect(state.subductionFlags[1 * capacity + 0]).toBe(0);
    computeForces(state);
    // Torque about +z: same sense as plate 0's rotation, i.e.
    // pulling it into the boundary. The upper plate gets no
    // slab-pull force at all.
    expect(torqueZ(state, 0)).toBeGreaterThan(0);
    expect(state.work.plateOmegaEq[2]!).toBeGreaterThan(0);
    expect(forceNorm(state, 0, FORCE_SLAB_PULL)).toBeGreaterThan(0);
    expect(forceNorm(state, 1, FORCE_SLAB_PULL)).toBe(0);
    expect(torqueZ(state, 1)).toBe(0);
  });

  it('ridge push drives both plates away from a divergent boundary', () => {
    // Both oceanic, rotating apart at the (1,0,0) side
    // (plate 0 toward -y there, plate 1 toward +y).
    const state = hemisphereState(
      {
        crustOf: () => CRUST_OCEANIC,
        thicknessOf: () => 7,
        ageOf: () => 50,
        omega: [omegaZ(-5), omegaZ(5)],
      },
      { slabPullCoefficient: 0, collisionResistanceCoefficient: 0 },
    );
    computeForces(state);
    // Each plate's ridge-push torque keeps its own rotation
    // sense: plate 0 about -z, plate 1 about +z, i.e. away
    // from the divergent side of the boundary.
    expect(torqueZ(state, 0)).toBeLessThan(0);
    expect(torqueZ(state, 1)).toBeGreaterThan(0);
    expect(forceNorm(state, 0, FORCE_RIDGE_PUSH)).toBeGreaterThan(0);
    expect(forceNorm(state, 1, FORCE_RIDGE_PUSH)).toBeGreaterThan(0);
  });

  it('collision resistance opposes continental convergence', () => {
    // Both continental, converging at the (1,0,0) side.
    const state = hemisphereState(
      {
        crustOf: () => CRUST_CONTINENTAL,
        thicknessOf: () => 35,
        ageOf: () => 0,
        omega: [omegaZ(5), omegaZ(-5)],
      },
      { slabPullCoefficient: 0, ridgePushCoefficient: 0 },
    );
    computeForces(state);
    // Resistance torque opposes each plate's rotation.
    expect(torqueZ(state, 0)).toBeLessThan(0);
    expect(torqueZ(state, 1)).toBeGreaterThan(0);
    expect(forceNorm(state, 0, FORCE_COLLISION_RESISTANCE)).toBeGreaterThan(0);
    expect(forceNorm(state, 1, FORCE_COLLISION_RESISTANCE)).toBeGreaterThan(0);
    // No subduction flags on a continental-continental boundary.
    const capacity = state.plates.capacity;
    expect(state.subductionFlags[0 * capacity + 1]).toBe(0);
    expect(state.subductionFlags[1 * capacity + 0]).toBe(0);
  });
});

describe('motion update (5.2)', () => {
  const oceanicContinental: HemisphereSpec = {
    crustOf: (plate) => (plate === 1 ? CRUST_CONTINENTAL : CRUST_OCEANIC),
    thicknessOf: (plate) => (plate === 1 ? 35 : 7),
    ageOf: (plate) => (plate === 1 ? 0 : 80),
    omega: [omegaZ(5), omegaZ(0)],
  };

  it('alpha = 0 freezes omega exactly', () => {
    const state = hemisphereState(oceanicContinental, { motionAlpha: 0 });
    const before = new Float64Array(state.plates.omega);
    for (let step = 0; step < 5; step += 1) {
      stepSimulation(state);
    }
    expect(state.plates.omega).toEqual(before);
  });

  it('velocityLocked plates stay at omega0 with alpha = 1', () => {
    const state = hemisphereState(oceanicContinental, { motionAlpha: 1 });
    state.plates.velocityLocked[0] = 1;
    // Perturb omega away from omega0; the lock resets it.
    state.plates.omega[2] = 0;
    updatePlateMotion(state);
    expect(state.plates.omega[2]).toBe(state.plates.omega0[2]);
  });

  it('caps the per-step surface-speed change and counts it', () => {
    const state = hemisphereState(oceanicContinental, {
      motionAlpha: 1,
      motionRelaxationTauMyr: 1,
      forceBalanceKappa: 1e6,
    });
    const before = new Float64Array(state.plates.omega);
    updatePlateMotion(state);
    const maxDeltaOmega = (0.5 * 10) / RADIUS_KM;
    for (let plate = 0; plate < state.plates.count; plate += 1) {
      const offset = plate * 3;
      const delta = Math.hypot(
        state.plates.omega[offset]! - before[offset]!,
        state.plates.omega[offset + 1]! - before[offset + 1]!,
        state.plates.omega[offset + 2]! - before[offset + 2]!,
      );
      expect(delta).toBeLessThanOrEqual(maxDeltaOmega * (1 + 1e-12));
    }
    expect(state.diagnostics.motionVelocityChangeLimitedCount).toBeGreaterThan(
      0,
    );
  });

  it('caps omega_target at VELOCITY_MAX_CM_YR and counts it (stage (2))', () => {
    const state = hemisphereState(oceanicContinental, {
      motionAlpha: 1,
      motionRelaxationTauMyr: 1,
      forceBalanceKappa: 1e6,
    });
    updatePlateMotion(state);
    const maxTargetOmega = (15 * 10) / RADIUS_KM;
    for (let plate = 0; plate < state.plates.count; plate += 1) {
      const offset = plate * 3;
      const targetNorm = Math.hypot(
        state.work.plateOmegaTarget[offset]!,
        state.work.plateOmegaTarget[offset + 1]!,
        state.work.plateOmegaTarget[offset + 2]!,
      );
      expect(targetNorm).toBeLessThanOrEqual(maxTargetOmega * (1 + 1e-12));
    }
    expect(state.diagnostics.motionVelocityTargetCappedCount).toBeGreaterThan(
      0,
    );
  });

  it('initialSubductionPairs flags only the listed pairs (stage (2))', () => {
    const capacityOf = (state: SimState) => state.plates.capacity;
    const listed = hemisphereState(oceanicContinental, {
      initialSubductionPairs: [[1, 0]],
    });
    // The automatic rule would flag 0 -> 1 (oceanic side); the
    // explicit list replaces it entirely.
    expect(listed.subductionFlags[1 * capacityOf(listed) + 0]).toBe(1);
    expect(listed.subductionFlags[0 * capacityOf(listed) + 1]).toBe(0);
    const empty = hemisphereState(oceanicContinental, {
      initialSubductionPairs: [],
    });
    expect(empty.subductionFlags[0 * capacityOf(empty) + 1]).toBe(0);
    expect(() =>
      hemisphereState(oceanicContinental, {
        initialSubductionPairs: [[0, 5]],
      }),
    ).toThrow(RangeError);
  });
});
