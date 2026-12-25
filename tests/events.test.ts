// M5 stage (3): discrete events (spec 5.4). Artificial
// small scenarios at n=5 only; the reference-configuration
// trajectory is sensitive to coefficient rounding and is not
// used as a numeric expectation.

import { describe, expect, it } from 'vitest';
import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import { classifyBoundary } from '../src/core/sim/boundary.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  EVENT_COLLISION_LOCK,
  EVENT_SLAB_BREAKOFF,
  EVENT_SMALL_PLATE_MERGE,
  EVENT_CONTINENTAL_RIFT,
  EVENT_SUBDUCTION_INITIATION,
  applyDiscreteEvents,
  splitPlateContinentalRift,
  computeForces,
  createSimState,
  stepSimulation,
  type SimInitInput,
  type SimState,
  type SimulationProcessConfig,
} from '../src/core/sim.ts';

const RADIUS_KM = 6371;

function omegaZ(speedCmYr: number): [number, number, number] {
  return [0, 0, (speedCmYr * 10) / RADIUS_KM];
}

interface ScenarioSpec {
  plateCount: number;
  plateOf: (grid: SphereGrid, cell: number) => number;
  crustOf: (grid: SphereGrid, cell: number, plate: number) => number;
  ageOf?: (plate: number) => number;
  omega: readonly (readonly [number, number, number])[];
}

function scenarioState(
  spec: ScenarioSpec,
  config: Partial<SimulationProcessConfig>,
): SimState {
  const grid = createSphereGrid(5);
  const crustType = new Uint8Array(grid.cellCount);
  const thickness = new Float32Array(grid.cellCount);
  const age = new Float32Array(grid.cellCount);
  const plateId = new Uint16Array(grid.cellCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = spec.plateOf(grid, cell);
    plateId[cell] = plate;
    crustType[cell] = spec.crustOf(grid, cell, plate);
    thickness[cell] = crustType[cell] === CRUST_CONTINENTAL ? 35 : 7;
    age[cell] = spec.ageOf?.(plate) ?? 0;
  }
  const omega0 = new Float64Array(spec.plateCount * 3);
  spec.omega.forEach((omega, plate) => omega0.set(omega, plate * 3));
  const init: SimInitInput = {
    crustType,
    thickness,
    age,
    plateId,
    plateCount: spec.plateCount,
    omega0,
    elevationM: new Float32Array(grid.cellCount),
    boundaryType: new Uint8Array(grid.cellCount),
  };
  return createSimState(init, grid, { motionAlpha: 0, ...config }, 1);
}

const hemispherePlate = (grid: SphereGrid, cell: number): number =>
  grid.positions[cell * 3 + 1]! >= 0 ? 1 : 0;

const EVENTS_OFF = {
  eventCollisionLockEnabled: false,
  eventSlabBreakoffEnabled: false,
  eventSmallPlateMergeEnabled: false,
  eventSubductionInitiationEnabled: false,
  eventContinentalRiftEnabled: false,
};

function applyEventsTimes(state: SimState, times: number): void {
  for (let index = 0; index < times; index += 1) {
    classifyBoundary(state);
    applyDiscreteEvents(state);
  }
}

describe('collision locking (5.4)', () => {
  it('merges after 15 Myr of slow continental convergence', () => {
    const state = scenarioState(
      {
        plateCount: 2,
        plateOf: hemispherePlate,
        crustOf: () => CRUST_CONTINENTAL,
        // Converging slowly on the +x side: mean v_n < 1.
        omega: [omegaZ(0.4), omegaZ(-0.2)],
      },
      {
        ...EVENTS_OFF,
        eventCollisionLockEnabled: true,
        minPlateCount: 1,
      },
    );
    applyEventsTimes(state, 14);
    expect(state.plates.activeCount).toBe(2);
    applyEventsTimes(state, 1);
    expect(state.plates.activeCount).toBe(1);
    // New id, old slots deactivated.
    expect(state.plates.count).toBe(3);
    expect(state.plates.active[0]).toBe(0);
    expect(state.plates.active[1]).toBe(0);
    expect(state.plates.active[2]).toBe(1);
    // Merged speed lies between the two pre-collision speeds.
    const speedCmYr = (state.plates.omega[2 * 3 + 2]! * RADIUS_KM) / 10;
    expect(speedCmYr).toBeGreaterThan(-0.2);
    expect(speedCmYr).toBeLessThan(0.4);
    // Every cell and sample carries the new id.
    expect([...state.fields.plateId].every((plate) => plate === 2)).toBe(true);
    let samplesUpdated = true;
    for (let index = 0; index < state.samples.aliveCount; index += 1) {
      const sample = state.samples.aliveList[index]!;
      if (state.samples.plate[sample] !== 2) samplesUpdated = false;
    }
    expect(samplesUpdated).toBe(true);
    expect(state.eventLog.count).toBe(1);
    expect(state.eventLog.type[0]).toBe(EVENT_COLLISION_LOCK);
    expect(state.eventLog.plateNew[0]).toBe(2);
  });
});

describe('slab breakoff (5.4)', () => {
  it('clears slab pull 30 Myr after collision begins', () => {
    const state = scenarioState(
      {
        plateCount: 2,
        plateOf: hemispherePlate,
        crustOf: () => CRUST_CONTINENTAL,
        // Fast convergence: no locking (mean v_n > 1).
        omega: [omegaZ(2), omegaZ(-1)],
      },
      {
        ...EVENTS_OFF,
        eventSlabBreakoffEnabled: true,
        initialSubductionPairs: [[0, 1]],
      },
    );
    const capacity = state.plates.capacity;
    expect(state.subductionFlags[0 * capacity + 1]).toBe(1);
    applyEventsTimes(state, 29);
    expect(state.subductionFlags[0 * capacity + 1]).toBe(1);
    applyEventsTimes(state, 1);
    expect(state.subductionFlags[0 * capacity + 1]).toBe(0);
    computeForces(state);
    // No slab-pull torque remains on either plate.
    for (const plate of [0, 1]) {
      const offset = plate * 9;
      const norm = Math.hypot(
        state.work.plateTorqueByType[offset]!,
        state.work.plateTorqueByType[offset + 1]!,
        state.work.plateTorqueByType[offset + 2]!,
      );
      expect(norm).toBe(0);
    }
    expect(state.eventLog.type[0]).toBe(EVENT_SLAB_BREAKOFF);
  });
});

function quadrantWithTinyPlate(tinyPlate: boolean): ScenarioSpec {
  return {
    plateCount: tinyPlate ? 5 : 4,
    plateOf: (grid, cell) => {
      const x = grid.positions[cell * 3]!;
      const y = grid.positions[cell * 3 + 1]!;
      const z = grid.positions[cell * 3 + 2]!;
      // A few cells around the north pole form the tiny plate.
      if (tinyPlate && z > 0.999) return 4;
      if (x >= 0) return y >= 0 ? 0 : 1;
      return y >= 0 ? 2 : 3;
    },
    crustOf: () => CRUST_OCEANIC,
    omega: [omegaZ(0), omegaZ(0), omegaZ(0), omegaZ(0), omegaZ(0)],
  };
}

describe('small-plate merging (5.4)', () => {
  it('merges a plate below 0.1% area into its longest-contact neighbour', () => {
    const state = scenarioState(quadrantWithTinyPlate(true), {
      ...EVENTS_OFF,
      eventSmallPlateMergeEnabled: true,
    });
    const tinyCells = [...state.fields.plateId].filter(
      (plate) => plate === 4,
    ).length;
    expect(tinyCells).toBeGreaterThan(0);
    expect(tinyCells / state.grid.cellCount).toBeLessThan(0.001);
    applyEventsTimes(state, 1);
    expect(state.plates.active[4]).toBe(0);
    expect(state.plates.activeCount).toBe(4);
    expect([...state.fields.plateId].includes(4)).toBe(false);
    let sampleRemains = false;
    for (let index = 0; index < state.samples.aliveCount; index += 1) {
      const sample = state.samples.aliveList[index]!;
      if (state.samples.plate[sample] === 4) sampleRemains = true;
    }
    expect(sampleRemains).toBe(false);
    expect(state.eventLog.type[0]).toBe(EVENT_SMALL_PLATE_MERGE);
    expect(state.eventLog.plateA[0]).toBe(4);
  });

  it('guard fix: tiny-plate cleanup is exempt at MIN_PLATE_COUNT', () => {
    // Four effective plates plus a tiny fifth: the tiny
    // plate still merges away (stage (4) guard fix).
    const state = scenarioState(quadrantWithTinyPlate(true), {
      ...EVENTS_OFF,
      eventSmallPlateMergeEnabled: true,
    });
    applyEventsTimes(state, 1);
    expect(state.plates.active[4]).toBe(0);
    expect(state.plates.activeCount).toBe(4);
    expect(state.diagnostics.eventSmallPlateGuardSkippedCount).toBe(0);
  });

  it('guard fix: collision locking is guarded by effective count', () => {
    // Two colliding continental hemispheres plus two dummy
    // oceanic plates and a tiny plate: effective count is 4
    // (= MIN_PLATE_COUNT), so locking is skipped even though
    // five plates are active.
    const state = scenarioState(
      {
        plateCount: 5,
        plateOf: (grid, cell) => {
          const x = grid.positions[cell * 3]!;
          const y = grid.positions[cell * 3 + 1]!;
          const z = grid.positions[cell * 3 + 2]!;
          if (z > 0.999) return 4;
          if (x >= 0) return y >= 0 ? 0 : 1;
          return y >= 0 ? 2 : 3;
        },
        crustOf: (_grid, _cell, plate) =>
          plate <= 1 ? CRUST_CONTINENTAL : CRUST_OCEANIC,
        omega: [omegaZ(-0.2), omegaZ(0.4), omegaZ(0), omegaZ(0), omegaZ(0)],
      },
      { ...EVENTS_OFF, eventCollisionLockEnabled: true },
    );
    applyEventsTimes(state, 20);
    expect(state.plates.active[0]).toBe(1);
    expect(state.plates.active[1]).toBe(1);
    expect(state.diagnostics.eventCollisionGuardSkippedCount).toBeGreaterThan(
      0,
    );
  });
});

describe('subduction initiation (5.4)', () => {
  const spec = (age: number): ScenarioSpec => ({
    plateCount: 2,
    plateOf: hemispherePlate,
    crustOf: (_grid, _cell, plate) =>
      plate === 0 ? CRUST_OCEANIC : CRUST_CONTINENTAL,
    ageOf: (plate) => (plate === 0 ? age : 0),
    omega: [omegaZ(3), omegaZ(0)],
  });

  it('flags old oceanic crust at a convergent boundary, deterministically', () => {
    const config: Partial<SimulationProcessConfig> = {
      ...EVENTS_OFF,
      eventSubductionInitiationEnabled: true,
      initialSubductionPairs: [],
      // p = 1 - exp(-100) ~ 1 per boundary cell: the seeded
      // RNG stream makes the outcome deterministic.
      subductionInitiationProbabilityPerMyr: 100,
    };
    const first = scenarioState(spec(150), config);
    const second = scenarioState(spec(150), config);
    applyEventsTimes(first, 1);
    applyEventsTimes(second, 1);
    const capacity = first.plates.capacity;
    expect(first.subductionFlags[0 * capacity + 1]).toBe(1);
    expect([...second.subductionFlags]).toEqual([...first.subductionFlags]);
    expect(first.eventLog.type[0]).toBe(EVENT_SUBDUCTION_INITIATION);
  });

  it('does not flag oceanic crust at or below 120 Myr', () => {
    const state = scenarioState(spec(120), {
      ...EVENTS_OFF,
      eventSubductionInitiationEnabled: true,
      initialSubductionPairs: [],
      subductionInitiationProbabilityPerMyr: 100,
    });
    applyEventsTimes(state, 5);
    expect([...state.subductionFlags].every((flag) => flag === 0)).toBe(true);
  });
});

describe('continental rifting (5.4)', () => {
  const riftSpec: ScenarioSpec = {
    plateCount: 2,
    plateOf: hemispherePlate,
    crustOf: (_grid, _cell, plate) =>
      plate === 0 ? CRUST_CONTINENTAL : CRUST_OCEANIC,
    omega: [omegaZ(0), omegaZ(0)],
  };

  it('splits with separation velocity perpendicular to the line', () => {
    const state = scenarioState(riftSpec, { ...EVENTS_OFF });
    const result = splitPlateContinentalRift(state, 0);
    expect(result).not.toBeNull();
    const { plateA, plateB, midpoint, lineDirection, lengthKm } = result!;
    expect(lengthKm).toBeGreaterThanOrEqual(2000);
    expect(state.plates.active[0]).toBe(0);
    expect(state.plates.active[plateA]).toBe(1);
    expect(state.plates.active[plateB]).toBe(1);
    // Surface velocity at the midpoint: v = omega x (R c).
    const velocity = (plate: number): [number, number, number] => {
      const omega = [
        state.plates.omega[plate * 3]!,
        state.plates.omega[plate * 3 + 1]!,
        state.plates.omega[plate * 3 + 2]!,
      ];
      return [
        (omega[1]! * midpoint[2] - omega[2]! * midpoint[1]) * RADIUS_KM,
        (omega[2]! * midpoint[0] - omega[0]! * midpoint[2]) * RADIUS_KM,
        (omega[0]! * midpoint[1] - omega[1]! * midpoint[0]) * RADIUS_KM,
      ];
    };
    const va = velocity(plateA);
    const vb = velocity(plateB);
    const relative = [
      (va[0] - vb[0]) / 10,
      (va[1] - vb[1]) / 10,
      (va[2] - vb[2]) / 10,
    ];
    const magnitude = Math.hypot(relative[0]!, relative[1]!, relative[2]!);
    expect(magnitude).toBeGreaterThan(3.9);
    expect(magnitude).toBeLessThan(4.1);
    const cosAngle =
      Math.abs(
        relative[0]! * lineDirection[0] +
          relative[1]! * lineDirection[1] +
          relative[2]! * lineDirection[2],
      ) / magnitude;
    // Within 10 degrees of perpendicular.
    expect(cosAngle).toBeLessThan(Math.sin((10 * Math.PI) / 180));
    expect(state.eventLog.type[0]).toBe(EVENT_CONTINENTAL_RIFT);
    // Split boundary is rift-qualified regardless of length.
    const capacity = state.plates.capacity;
    expect(state.riftQualifiedPairs[plateA * capacity + plateB]).toBe(1);
  });

  it('fires after the stagnation duration at high probability', () => {
    const state = scenarioState(riftSpec, {
      ...EVENTS_OFF,
      eventContinentalRiftEnabled: true,
      riftStagnationDurationMyr: 2,
      riftProbabilityPerMyr: 100,
    });
    applyEventsTimes(state, 1);
    expect(state.plates.active[0]).toBe(1);
    applyEventsTimes(state, 1);
    expect(state.plates.active[0]).toBe(0);
    expect(state.diagnostics.eventRiftCount).toBe(1);
  });
});

describe('event invariants', () => {
  it('all cells keep values and active plate ids after events', () => {
    const state = scenarioState(quadrantWithTinyPlate(true), {
      ...EVENTS_OFF,
      eventSmallPlateMergeEnabled: true,
    });
    applyEventsTimes(state, 1);
    for (let cell = 0; cell < state.grid.cellCount; cell += 1) {
      expect(state.plates.active[state.fields.plateId[cell]!]).toBe(1);
      expect(Number.isFinite(state.fields.thickness[cell]!)).toBe(true);
      expect(Number.isFinite(state.fields.elevation[cell]!)).toBe(true);
    }
  });
});

describe('M5 acceptance 5.6c/e', () => {
  it('collision decelerates both plates to <=50% within 30 Myr', () => {
    const state = scenarioState(
      {
        plateCount: 2,
        plateOf: hemispherePlate,
        crustOf: () => CRUST_CONTINENTAL,
        omega: [omegaZ(5), omegaZ(-5)],
      },
      { ...EVENTS_OFF, motionAlpha: 1 },
    );
    const speed = (plate: number): number =>
      (Math.hypot(
        state.plates.omega[plate * 3]!,
        state.plates.omega[plate * 3 + 1]!,
        state.plates.omega[plate * 3 + 2]!,
      ) *
        RADIUS_KM) /
      10;
    let reachedStep = -1;
    for (let step = 1; step <= 30; step += 1) {
      stepSimulation(state);
      if (speed(0) <= 2.5 && speed(1) <= 2.5) {
        reachedStep = step;
        break;
      }
    }
    expect(reachedStep).toBeGreaterThan(0);
    expect(reachedStep).toBeLessThanOrEqual(30);
  });

  it('same seed and config reproduce exactly, events included', () => {
    const runOnce = (): string => {
      const grid = createSphereGrid(5);
      const state = createSimState(
        generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 7),
        grid,
        { motionAlpha: 1 },
        7,
      );
      for (let step = 0; step < 25; step += 1) stepSimulation(state);
      const parts: string[] = [];
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        parts.push(
          `${state.fields.plateId[cell]},${state.fields.thickness[cell]},${state.fields.elevation[cell]}`,
        );
      }
      for (let plate = 0; plate < state.plates.count; plate += 1) {
        parts.push(
          `${state.plates.active[plate]},${state.plates.omega[plate * 3]},${state.plates.omega[plate * 3 + 1]},${state.plates.omega[plate * 3 + 2]}`,
        );
      }
      for (let index = 0; index < state.eventLog.count; index += 1) {
        parts.push(
          `${state.eventLog.timeMyr[index]},${state.eventLog.type[index]},${state.eventLog.plateA[index]},${state.eventLog.plateB[index]},${state.eventLog.plateNew[index]}`,
        );
      }
      return parts.join(';');
    };
    expect(runOnce()).toBe(runOnce());
  }, 60_000);
});
