// M4 step (3): implicit stream-power erosion, river-mouth
// deposition, volume conservation and sediment accretion on
// subduction (spec 6.6, 6.4). Flow routing itself is covered
// in tests/erosion-flow.test.ts; volcanoes in
// tests/climate-volcano.test.ts.

import { describe, expect, it } from 'vitest';
import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  applyErosion,
  createSimState,
  stepSimulation,
  type SimInitInput,
  type SimState,
} from '../src/core/sim.ts';

const RADIUS_KM = 6371;

function omegaForSpeed(
  axis: readonly [number, number, number],
  speedCmYr: number,
): [number, number, number] {
  const magnitude = (speedCmYr * 10) / RADIUS_KM;
  return [axis[0] * magnitude, axis[1] * magnitude, axis[2] * magnitude];
}

interface ScenarioSpec {
  plateOf: (x: number, y: number, z: number) => number;
  crustOf: (plate: number, x: number, y: number, z: number) => number;
  thicknessOf: (plate: number, x: number, y: number, z: number) => number;
  ageOf: (plate: number) => number;
  omega: readonly (readonly [number, number, number])[];
}

function makeScenarioInit(grid: SphereGrid, spec: ScenarioSpec): SimInitInput {
  const plateCount = spec.omega.length;
  const crustType = new Uint8Array(grid.cellCount);
  const thickness = new Float32Array(grid.cellCount);
  const age = new Float32Array(grid.cellCount);
  const plateId = new Uint16Array(grid.cellCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const offset = cell * 3;
    const x = grid.positions[offset]!;
    const y = grid.positions[offset + 1]!;
    const z = grid.positions[offset + 2]!;
    const plate = spec.plateOf(x, y, z);
    plateId[cell] = plate;
    crustType[cell] = spec.crustOf(plate, x, y, z);
    thickness[cell] = spec.thicknessOf(plate, x, y, z);
    age[cell] = spec.ageOf(plate);
  }
  const omega0 = new Float64Array(plateCount * 3);
  spec.omega.forEach((omega, plate) => {
    omega0.set(omega, plate * 3);
  });
  return {
    crustType,
    thickness,
    age,
    plateId,
    plateCount,
    omega0,
    elevationM: new Float32Array(grid.cellCount),
    boundaryType: new Uint8Array(grid.cellCount),
  };
}

function maxField(state: SimState, values: Float32Array): number {
  let maximum = -Infinity;
  for (let cell = 0; cell < state.grid.cellCount; cell += 1) {
    maximum = Math.max(maximum, values[cell]!);
  }
  return maximum;
}

describe('implicit erosion and deposition (6.6)', () => {
  it('conserves volume: eroded = deposited + consolidated + outflow', () => {
    const grid = createSphereGrid(5);
    const initial = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      1,
    );
    const state = createSimState(initial, grid, {}, 1);
    let totalEroded = 0;
    let totalAccounted = 0;
    for (let step = 0; step < 10; step += 1) {
      stepSimulation(state);
      const d = state.diagnostics;
      expect(d.erosionErodedVolumeKm3).toBeGreaterThan(0);
      // Balance (M4 final fix): net deposited + consolidated +
      // far-ocean outflow, and gross deposited + outflow, both
      // reproduce the eroded volume.
      const accounted =
        d.erosionDepositedVolumeKm3 +
        d.sedimentConsolidatedVolumeKm3 +
        d.depositionOutflowVolumeKm3;
      expect(
        Math.abs(accounted - d.erosionErodedVolumeKm3) /
          d.erosionErodedVolumeKm3,
      ).toBeLessThan(0.01);
      expect(
        Math.abs(
          d.erosionDepositedGrossVolumeKm3 +
            d.depositionOutflowVolumeKm3 -
            d.erosionErodedVolumeKm3,
        ) / d.erosionErodedVolumeKm3,
      ).toBeLessThan(0.01);
      totalEroded += d.erosionErodedVolumeKm3;
      totalAccounted += accounted;
    }
    expect(Math.abs(totalAccounted - totalEroded) / totalEroded).toBeLessThan(
      0.01,
    );
    // Sediment thickness cap (6 km) holds on the field.
    expect(maxField(state, state.fields.sediment)).toBeLessThanOrEqual(6.001);
    // Sediment actually accumulated on sea cells and samples.
    expect(maxField(state, state.fields.sediment)).toBeGreaterThan(0);
    expect(state.diagnostics.maxSedimentKm).toBeGreaterThan(0);
    expect(state.diagnostics.erosionMouthCells).toBeGreaterThan(0);
    expect(state.diagnostics.erosionMaxDepthM).toBeGreaterThan(0);
  }, 120_000);

  it('is a no-op when erosion is disabled', () => {
    const grid = createSphereGrid(4);
    const init = makeScenarioInit(grid, {
      plateOf: () => 0,
      crustOf: (_plate, x) => (x > 0.5 ? CRUST_CONTINENTAL : CRUST_OCEANIC),
      thicknessOf: (_plate, x) => (x > 0.5 ? 45 : 7),
      ageOf: () => 50,
      omega: [[0, 0, 0]],
    });
    const state = createSimState(
      init,
      grid,
      { erosionEnabled: false, volcanoEnabled: false },
      1,
    );
    const thicknessBefore = Float32Array.from(state.fields.thickness);
    applyErosion(state);
    expect(state.diagnostics.erosionErodedVolumeKm3).toBe(0);
    expect(Array.from(state.fields.thickness)).toEqual(
      Array.from(thicknessBefore),
    );
    expect(maxField(state, state.fields.sediment)).toBe(0);
  });

  it('erodes continental thickness toward the 20 km floor, never below', () => {
    const grid = createSphereGrid(4);
    // Continental cap already near the floor: 21 km thick crust
    // stands below sea level isostatically, so give it volcanic
    // body to lift it into the erosion target range. Erosion
    // must stop at the floor even with a huge K.
    const init = makeScenarioInit(grid, {
      plateOf: () => 0,
      crustOf: (_plate, x) => (x > 0.3 ? CRUST_CONTINENTAL : CRUST_OCEANIC),
      thicknessOf: (_plate, x) => (x > 0.3 ? 21 : 7),
      ageOf: () => 50,
      omega: [[0, 0, 0]],
    });
    const state = createSimState(
      init,
      grid,
      { volcanoEnabled: false, erosionCoefficientK: 100_000 },
      1,
    );
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (state.fields.crustType[cell] === CRUST_CONTINENTAL) {
        state.fields.volcanic[cell] = 4;
        state.samples.volcanic[cell] = 4;
      }
    }
    // Recompute elevation through a step with erosion off would
    // need a config change; instead set elevation directly the
    // way computeElevation would (e_base + 1000 * volcanic).
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const offset = cell * 3;
      const x = grid.positions[offset]!;
      state.fields.elevation[cell] =
        state.fields.crustType[cell] === CRUST_CONTINENTAL
          ? (x - 0.3) * 4000
          : -4000;
    }
    applyErosion(state);
    expect(state.diagnostics.erosionErodedVolumeKm3).toBeGreaterThan(0);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (state.fields.crustType[cell] === CRUST_CONTINENTAL) {
        expect(state.fields.thickness[cell]!).toBeGreaterThanOrEqual(20);
      }
    }
    for (let index = 0; index < state.samples.aliveCount; index += 1) {
      const sample = state.samples.aliveList[index]!;
      if (state.samples.crustType[sample] === CRUST_CONTINENTAL) {
        expect(state.samples.thickness[sample]!).toBeGreaterThanOrEqual(20);
      }
    }
    const d = state.diagnostics;
    expect(
      Math.abs(
        d.erosionDepositedVolumeKm3 +
          d.sedimentConsolidatedVolumeKm3 +
          d.depositionOutflowVolumeKm3 -
          d.erosionErodedVolumeKm3,
      ) / d.erosionErodedVolumeKm3,
    ).toBeLessThan(0.01);
  });

  it('erodes volcanic islands through the volcanic body, floor 0', () => {
    const grid = createSphereGrid(4);
    const init = makeScenarioInit(grid, {
      plateOf: () => 0,
      crustOf: () => CRUST_OCEANIC,
      thicknessOf: () => 7,
      ageOf: () => 50,
      omega: [[0, 0, 0]],
    });
    const state = createSimState(
      init,
      grid,
      { volcanoEnabled: false, erosionCoefficientK: 100_000 },
      1,
    );
    // Volcanic island cap around (1, 0, 0).
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const x = grid.positions[cell * 3]!;
      if (x > 0.7) {
        state.fields.volcanic[cell] = 3;
        state.samples.volcanic[cell] = 3;
        state.fields.elevation[cell] = (x - 0.7) * 10_000;
      } else {
        state.fields.elevation[cell] = -4000;
      }
    }
    applyErosion(state);
    expect(state.diagnostics.erosionErodedVolumeKm3).toBeGreaterThan(0);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      expect(state.fields.volcanic[cell]!).toBeGreaterThanOrEqual(0);
      // Oceanic thickness is untouched by erosion.
      expect(state.fields.thickness[cell]!).toBe(7);
    }
    expect(maxField(state, state.fields.sediment)).toBeGreaterThan(0);
  });

  it('accretes 30% of subducting sediment to the upper continent (6.4)', () => {
    const grid = createSphereGrid(5);
    // Oceanic plate 0 (y < 0) subducts under continental
    // plate 1 (y >= 0), same setup as the arc-volcano test.
    const init = makeScenarioInit(grid, {
      plateOf: (_x, y) => (y >= 0 ? 1 : 0),
      crustOf: (plate) => (plate === 1 ? CRUST_CONTINENTAL : CRUST_OCEANIC),
      thicknessOf: (plate) => (plate === 1 ? 35 : 7),
      ageOf: (plate) => (plate === 1 ? 0 : 50),
      omega: [omegaForSpeed([0, 0, 1], 5), omegaForSpeed([0, 0, -1], 5)],
    });
    const state = createSimState(
      init,
      grid,
      { volcanoEnabled: false, erosionEnabled: false, hotspotCount: 0 },
      7,
    );
    // Load every oceanic sample with sediment; subduction
    // deletion must accrete 30% of it onto plate-1 continents.
    for (let index = 0; index < state.samples.aliveCount; index += 1) {
      const sample = state.samples.aliveList[index]!;
      if (state.samples.crustType[sample] === CRUST_OCEANIC) {
        state.samples.sediment[sample] = 2;
      }
    }
    let accreted = 0;
    let deletedOceanic = 0;
    for (let step = 0; step < 5; step += 1) {
      stepSimulation(state);
      accreted += state.diagnostics.sedimentAccretedKm;
      deletedOceanic += state.diagnostics.deletedOceanicOverlapSamples;
    }
    expect(deletedOceanic).toBeGreaterThan(0);
    expect(accreted).toBeGreaterThan(0);
    // Each deleted sample carried 2 km sediment, so accretion
    // per deletion is at most 0.3 * 2 km (cap/recipient losses
    // only reduce it).
    expect(accreted).toBeLessThanOrEqual(deletedOceanic * 0.6 + 1e-9);
  }, 120_000);

  it('consolidates above-sea continental sediment into thickness', () => {
    const grid = createSphereGrid(4);
    const init = makeScenarioInit(grid, {
      plateOf: () => 0,
      crustOf: (_plate, x) => (x > 0.5 ? CRUST_CONTINENTAL : CRUST_OCEANIC),
      thicknessOf: (_plate, x) => (x > 0.5 ? 45 : 7),
      ageOf: () => 50,
      omega: [[0, 0, 0]],
    });
    const state = createSimState(
      init,
      grid,
      { volcanoEnabled: false, erosionCoefficientK: 0 },
      1,
    );
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (state.fields.crustType[cell] === CRUST_CONTINENTAL) {
        state.fields.sediment[cell] = 2;
        state.fields.elevation[cell] = 2000;
      } else {
        state.fields.elevation[cell] = -4000;
      }
    }
    for (let index = 0; index < state.samples.aliveCount; index += 1) {
      const sample = state.samples.aliveList[index]!;
      if (state.samples.crustType[sample] === CRUST_CONTINENTAL) {
        state.samples.sediment[sample] = 2;
      }
    }
    applyErosion(state);
    expect(state.diagnostics.sedimentConsolidatedVolumeKm3).toBeGreaterThan(0);
    expect(state.diagnostics.sedimentConsolidatedCells).toBeGreaterThan(0);
    // Interior continental cells (final elevation above sea
    // level even after transition smoothing) consolidate fully;
    // coastal cells the smoothing holds below sea level keep
    // their sediment, by the above-sea rule.
    let interiorCells = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const x = grid.positions[cell * 3]!;
      if (state.fields.crustType[cell] === CRUST_CONTINENTAL && x > 0.9) {
        interiorCells += 1;
        expect(state.fields.sediment[cell]!).toBeCloseTo(0, 6);
        expect(state.fields.thickness[cell]!).toBeCloseTo(47, 4);
      }
    }
    expect(interiorCells).toBeGreaterThan(0);
  });

  it('passes oceanic-land sediment excess to adjacent sea cells', () => {
    const grid = createSphereGrid(4);
    const init = makeScenarioInit(grid, {
      plateOf: () => 0,
      crustOf: () => CRUST_OCEANIC,
      thicknessOf: () => 7,
      ageOf: () => 50,
      omega: [[0, 0, 0]],
    });
    const state = createSimState(
      init,
      grid,
      { volcanoEnabled: false, erosionCoefficientK: 0 },
      1,
    );
    // Volcanic island cap carrying 2 km of sediment; oceanic
    // thickness is already at the 7 km cap, so consolidation
    // must hand the sediment to adjacent sea cells instead of
    // thickening the crust.
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const x = grid.positions[cell * 3]!;
      if (x > 0.7) {
        state.fields.volcanic[cell] = 6;
        state.samples.volcanic[cell] = 6;
        state.fields.sediment[cell] = 2;
        state.samples.sediment[cell] = 2;
        state.fields.elevation[cell] = 1000;
      } else {
        state.fields.elevation[cell] = -4000;
      }
    }
    applyErosion(state);
    expect(
      state.diagnostics.sedimentConsolidationTransferredVolumeKm3,
    ).toBeGreaterThan(0);
    // Island sediment is gone everywhere; coastal island cells
    // handed it to adjacent sea (thickness stays 7), interior
    // island cells with no adjacent sea cell took the fallback
    // consolidated thickness (7 + 2 = 9).
    let coastalIslandCells = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const x = grid.positions[cell * 3]!;
      if (x > 0.7) {
        expect(state.fields.sediment[cell]!).toBeCloseTo(0, 6);
        expect([7, 9]).toContain(Math.round(state.fields.thickness[cell]!));
        if (Math.abs(state.fields.thickness[cell]! - 7) < 1e-6) {
          coastalIslandCells += 1;
        }
      } else {
        expect(state.fields.thickness[cell]!).toBeCloseTo(7, 6);
      }
    }
    expect(coastalIslandCells).toBeGreaterThan(0);
  });

  it('discards overflow as far-ocean outflow when accommodation is full', () => {
    const grid = createSphereGrid(4);
    const init = makeScenarioInit(grid, {
      plateOf: () => 0,
      crustOf: (_plate, x) => (x > 0.8 ? CRUST_CONTINENTAL : CRUST_OCEANIC),
      thicknessOf: (_plate, x) => (x > 0.8 ? 45 : 7),
      ageOf: () => 50,
      omega: [[0, 0, 0]],
    });
    const state = createSimState(
      init,
      grid,
      { volcanoEnabled: false, erosionCoefficientK: 100_000 },
      1,
    );
    // Sea floor already at the 6 km sediment cap everywhere, so
    // neither river-mouth deposition nor bypass has anywhere to
    // put the eroded volume: it all leaves as outflow.
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (state.fields.crustType[cell] === CRUST_CONTINENTAL) {
        state.fields.elevation[cell] = 2000;
      } else {
        state.fields.sediment[cell] = 6;
        state.samples.sediment[cell] = 6;
        state.fields.elevation[cell] = -2000;
      }
    }
    applyErosion(state);
    const d = state.diagnostics;
    expect(d.erosionErodedVolumeKm3).toBeGreaterThan(0);
    expect(d.erosionDepositedGrossVolumeKm3).toBeCloseTo(0, 6);
    expect(d.depositionOutflowVolumeKm3).toBeCloseTo(
      d.erosionErodedVolumeKm3,
      3,
    );
  });

  it('lowers a 60 km orogen to at most half height in 200 Myr (6.9f)', () => {
    // Acceptance: a 60 km-thick range, no plate motion
    // (omega = 0), volcanoes off, 200 Myr of erosion at the
    // default K must bring the maximum elevation to <= 50% of
    // its initial value. The range is a continental cap whose
    // thickness falls from 60 km at the centre to shelf values
    // at the coast, on a single stationary plate.
    const grid = createSphereGrid(5);
    const init = makeScenarioInit(grid, {
      plateOf: () => 0,
      crustOf: (_plate, x) => (x > 0.2 ? CRUST_CONTINENTAL : CRUST_OCEANIC),
      thicknessOf: (_plate, x) => {
        if (x <= 0.2) return 7;
        // 60 km at x = 1, ~34 km at the coast x = 0.2.
        return 34 + ((x - 0.2) / 0.8) ** 1.5 * 26;
      },
      ageOf: () => 50,
      omega: [[0, 0, 0]],
    });
    const state = createSimState(
      init,
      grid,
      { volcanoEnabled: false, hotspotCount: 0 },
      1,
    );
    const initialMaxM = maxField(state, state.fields.elevation);
    expect(initialMaxM).toBeGreaterThan(3000);
    for (let step = 0; step < 200; step += 1) {
      stepSimulation(state);
    }
    const finalMaxM = maxField(state, state.fields.elevation);
    expect(finalMaxM).toBeLessThanOrEqual(initialMaxM * 0.5);
  }, 300_000);
});
