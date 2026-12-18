// M4 step (1): climate provider, hotspots and volcanoes
// (spec 6.6, 6.7). Erosion flow routing is covered separately in
// tests/erosion-flow.test.ts; erosion/deposition proper is M4
// step (3) and not implemented yet.

import { describe, expect, it } from 'vitest';
import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import {
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  UniformClimate,
  applyVolcano,
  createClimateProvider,
  createSimState,
  stepSimulation,
  type SimInitInput,
  type SimState,
  type SimulationProcessConfig,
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
  crustOf: (plate: number) => number;
  thicknessOf: (plate: number) => number;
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
    const plate = spec.plateOf(
      grid.positions[offset]!,
      grid.positions[offset + 1]!,
      grid.positions[offset + 2]!,
    );
    plateId[cell] = plate;
    crustType[cell] = spec.crustOf(plate);
    thickness[cell] = spec.thicknessOf(plate);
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

function singleOceanicPlateInit(grid: SphereGrid): SimInitInput {
  return makeScenarioInit(grid, {
    plateOf: () => 0,
    crustOf: () => CRUST_OCEANIC,
    thicknessOf: () => 7,
    ageOf: () => 50,
    omega: [[0, 0, 0]],
  });
}

function maxSampleVolcanic(
  state: SimState,
  predicate: (plate: number) => boolean = () => true,
): number {
  let maximum = 0;
  for (let index = 0; index < state.samples.aliveCount; index += 1) {
    const sample = state.samples.aliveList[index]!;
    if (predicate(state.samples.plate[sample]!)) {
      maximum = Math.max(maximum, state.samples.volcanic[sample]!);
    }
  }
  return maximum;
}

describe('climate provider (6.6)', () => {
  it('uniform climate returns P=1.0 and T=15 everywhere', () => {
    const climate = new UniformClimate();
    expect(climate.precipitation(0, 0)).toBe(1);
    expect(climate.precipitation(12345, 678)).toBe(1);
    expect(climate.temperature(0, 0)).toBe(15);
    expect(climate.temperature(12345, 678)).toBe(15);
    const provider = createClimateProvider('uniform');
    expect(provider.precipitation(7, 7)).toBe(1);
    expect(provider.temperature(7, 7)).toBe(15);
  });

  it('state carries the configured provider and defaults', () => {
    const grid = createSphereGrid(3);
    const state = createSimState(singleOceanicPlateInit(grid), grid, {}, 1);
    expect(state.config.climateType).toBe('uniform');
    expect(state.config.volcanoEnabled).toBe(true);
    expect(state.config.erosionEnabled).toBe(true);
    expect(state.config.hotspotCount).toBe(4);
    expect(state.climate.precipitation(0, 0)).toBe(1);
    expect(state.climate.temperature(0, 0)).toBe(15);
  });

  it('rejects unknown climate type and invalid hotspot config', () => {
    const grid = createSphereGrid(3);
    const init = singleOceanicPlateInit(grid);
    expect(() =>
      createSimState(
        init,
        grid,
        { climateType: 'bogus' as SimulationProcessConfig['climateType'] },
        1,
      ),
    ).toThrow(RangeError);
    expect(() => createSimState(init, grid, { hotspotCount: 21 }, 1)).toThrow(
      RangeError,
    );
    expect(() => createSimState(init, grid, { hotspotCount: -1 }, 1)).toThrow(
      RangeError,
    );
    expect(() =>
      createSimState(
        init,
        grid,
        { hotspots: [{ position: [1, 0, 0], strength: 2 }] },
        1,
      ),
    ).toThrow(RangeError);
    expect(() =>
      createSimState(
        init,
        grid,
        { hotspots: [{ position: [0, 0, 0], strength: 1 }] },
        1,
      ),
    ).toThrow(RangeError);
  });
});

describe('hotspots (6.7)', () => {
  it('auto-generates deterministically from the seed', () => {
    const grid = createSphereGrid(3);
    const init = singleOceanicPlateInit(grid);
    const first = createSimState(init, grid, {}, 42);
    const second = createSimState(init, grid, {}, 42);
    const other = createSimState(init, grid, {}, 43);
    expect(first.hotspots.count).toBe(4);
    expect(Array.from(first.hotspots.position)).toEqual(
      Array.from(second.hotspots.position),
    );
    expect(Array.from(first.hotspots.strength)).toEqual(
      Array.from(second.hotspots.strength),
    );
    expect(Array.from(first.hotspots.position)).not.toEqual(
      Array.from(other.hotspots.position),
    );
    for (let hotspot = 0; hotspot < first.hotspots.count; hotspot += 1) {
      const offset = hotspot * 3;
      const norm = Math.hypot(
        first.hotspots.position[offset]!,
        first.hotspots.position[offset + 1]!,
        first.hotspots.position[offset + 2]!,
      );
      expect(norm).toBeCloseTo(1, 12);
      expect(first.hotspots.strength[hotspot]!).toBeGreaterThanOrEqual(0.5);
      expect(first.hotspots.strength[hotspot]!).toBeLessThanOrEqual(1.5);
    }
  });

  it('manual hotspots override the count and are normalised', () => {
    const grid = createSphereGrid(3);
    const state = createSimState(
      singleOceanicPlateInit(grid),
      grid,
      {
        hotspotCount: 7,
        hotspots: [{ position: [2, 0, 0], strength: 1.25 }],
      },
      1,
    );
    expect(state.hotspots.count).toBe(1);
    expect(state.hotspots.position[0]).toBeCloseTo(1, 12);
    expect(state.hotspots.position[1]).toBeCloseTo(0, 12);
    expect(state.hotspots.strength[0]).toBe(1.25);
  });

  it('hotspotCount 0 means no hotspots', () => {
    const grid = createSphereGrid(3);
    const state = createSimState(
      singleOceanicPlateInit(grid),
      grid,
      { hotspotCount: 0 },
      1,
    );
    expect(state.hotspots.count).toBe(0);
  });
});

describe('volcano process (6.7)', () => {
  it('adds Gaussian hotspot body within 100 km, then decays', () => {
    const grid = createSphereGrid(3);
    const centre: [number, number, number] = [
      grid.positions[0]!,
      grid.positions[1]!,
      grid.positions[2]!,
    ];
    const state = createSimState(
      singleOceanicPlateInit(grid),
      grid,
      { dtMyr: 1, hotspots: [{ position: centre, strength: 1 }] },
      1,
    );
    applyVolcano(state);
    // Sample 0 sits at the hotspot: 0.4 * 1 * exp(0) * 1 Myr,
    // then decay exp(-1/15). Neighbouring samples are ~900 km
    // away at n=3, outside the 100 km reach.
    // 3-decimal precision: the sample world position is Float32,
    // so its distance to the normalised hotspot is not exactly 0.
    const expected = 0.4 * Math.exp(-1 / 15);
    expect(state.samples.volcanic[0]!).toBeCloseTo(expected, 3);
    expect(state.fields.volcanic[0]!).toBeCloseTo(expected, 3);
    expect(state.diagnostics.hotspotVolcanicAddedKm).toBeCloseTo(0.4, 3);
    expect(state.diagnostics.maxVolcanicKm).toBeCloseTo(expected, 3);
    let others = 0;
    for (let index = 1; index < state.samples.aliveCount; index += 1) {
      others = Math.max(
        others,
        state.samples.volcanic[state.samples.aliveList[index]!]!,
      );
    }
    expect(others).toBe(0);
  });

  it('caps hotspot bodies at 5 km and decays existing bodies', () => {
    const grid = createSphereGrid(3);
    const centre: [number, number, number] = [
      grid.positions[0]!,
      grid.positions[1]!,
      grid.positions[2]!,
    ];
    const state = createSimState(
      singleOceanicPlateInit(grid),
      grid,
      { dtMyr: 1, hotspots: [{ position: centre, strength: 1.5 }] },
      1,
    );
    state.samples.volcanic[0] = 4.9;
    state.fields.volcanic[0] = 4.9;
    applyVolcano(state);
    // Addition 0.4 * 1.5 = 0.6 would reach 5.5; capped at 5,
    // then decayed. Only 0.1 km was actually applied.
    expect(state.samples.volcanic[0]!).toBeCloseTo(5 * Math.exp(-1 / 15), 6);
    expect(state.diagnostics.hotspotVolcanicAddedKm).toBeCloseTo(0.1, 6);

    const decayOnly = createSimState(
      singleOceanicPlateInit(grid),
      grid,
      { dtMyr: 1, hotspotCount: 0 },
      1,
    );
    decayOnly.samples.volcanic[0] = 2;
    applyVolcano(decayOnly);
    expect(decayOnly.samples.volcanic[0]!).toBeCloseTo(
      2 * Math.exp(-1 / 15),
      6,
    );
  });

  it('is a no-op when volcano is disabled', () => {
    const grid = createSphereGrid(3);
    const state = createSimState(
      singleOceanicPlateInit(grid),
      grid,
      {
        volcanoEnabled: false,
        hotspots: [{ position: [1, 0, 0], strength: 1.5 }],
      },
      1,
    );
    state.samples.volcanic[0] = 1.23;
    applyVolcano(state);
    expect(state.samples.volcanic[0]!).toBeCloseTo(1.23, 6);
    expect(state.diagnostics.maxVolcanicKm).toBe(0);
    expect(state.diagnostics.hotspotVolcanicAddedKm).toBe(0);
  });

  it('builds arc volcanoes on the upper plate only', () => {
    const grid = createSphereGrid(5);
    // Two hemispheres split by y=0; oceanic plate 0 subducts
    // under continental plate 1 (same setup as the M3 arc test).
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
      { dtMyr: 2, hotspotCount: 0, erosionEnabled: false },
      7,
    );
    let arcAdded = 0;
    for (let step = 0; step < 3; step += 1) {
      stepSimulation(state);
      arcAdded += state.diagnostics.arcVolcanicAddedKm;
    }
    expect(arcAdded).toBeGreaterThan(0);
    expect(maxSampleVolcanic(state, (plate) => plate === 1)).toBeGreaterThan(
      0.1,
    );
    expect(
      maxSampleVolcanic(state, (plate) => plate === 1),
    ).toBeLessThanOrEqual(3);
    // No hotspots and arc additions only on the upper plate, so
    // the subducting plate stays free of volcanic body.
    expect(maxSampleVolcanic(state, (plate) => plate === 0)).toBe(0);
    let maxFieldVolcanic = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      maxFieldVolcanic = Math.max(
        maxFieldVolcanic,
        state.fields.volcanic[cell]!,
      );
    }
    expect(maxFieldVolcanic).toBeGreaterThan(0);
  }, 60_000);

  it('forms a hotspot trail whose peaks are older downstream', () => {
    const grid = createSphereGrid(5);
    // Hotspot on a cell centre nearest the equator at lon 0, so a
    // sample row passes through it as the plate rotates eastward
    // about the z axis at 10 cm/yr.
    let hotspotCell = 0;
    let bestScore = Infinity;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const score = Math.abs(grid.lat[cell]!) + Math.abs(grid.lon[cell]!);
      if (score < bestScore) {
        bestScore = score;
        hotspotCell = cell;
      }
    }
    const hotspotPosition: [number, number, number] = [
      grid.positions[hotspotCell * 3]!,
      grid.positions[hotspotCell * 3 + 1]!,
      grid.positions[hotspotCell * 3 + 2]!,
    ];
    const hotspotLat = grid.lat[hotspotCell]!;
    const hotspotLon = grid.lon[hotspotCell]!;
    const omegaMagnitude = (10 * 10) / RADIUS_KM;
    const init = makeScenarioInit(grid, {
      plateOf: () => 0,
      crustOf: () => CRUST_OCEANIC,
      thicknessOf: () => 7,
      ageOf: () => 50,
      omega: [omegaForSpeed([0, 0, 1], 10)],
    });
    const state = createSimState(
      init,
      grid,
      {
        dtMyr: 0.5,
        erosionEnabled: false,
        resampleIntervalSteps: 0,
        hotspots: [{ position: hotspotPosition, strength: 1.5 }],
      },
      1,
    );
    // Crust origin-time gradient: crust was generated at a ridge
    // to the west and moves east, so originTime decreases (older)
    // eastward. A sample passing the hotspot at time t therefore
    // carries originTime ~= t, and trail peaks further downstream
    // (east) passed earlier and must be older.
    for (let index = 0; index < state.samples.aliveCount; index += 1) {
      const sample = state.samples.aliveList[index]!;
      const cell = state.samples.cell[sample]!;
      state.samples.originTimeMyr[sample] = -grid.lon[cell]! / omegaMagnitude;
    }
    for (let step = 0; step < 60; step += 1) {
      stepSimulation(state);
    }
    // Peak volcanic sample in longitude bins east of the hotspot,
    // near the hotspot latitude.
    const binWidthRad = 0.07;
    const binCount = 6;
    const peakVolcanic = new Float64Array(binCount).fill(-1);
    const peakOriginTime = new Float64Array(binCount).fill(NaN);
    for (let index = 0; index < state.samples.aliveCount; index += 1) {
      const sample = state.samples.aliveList[index]!;
      const offset = sample * 3;
      const x = state.samples.world[offset]!;
      const y = state.samples.world[offset + 1]!;
      const z = state.samples.world[offset + 2]!;
      const lat = Math.asin(Math.max(-1, Math.min(1, z)));
      if (Math.abs(lat - hotspotLat) > 0.04) {
        continue;
      }
      let lonRelative = Math.atan2(y, x) - hotspotLon;
      if (lonRelative < -Math.PI) lonRelative += 2 * Math.PI;
      if (lonRelative > Math.PI) lonRelative -= 2 * Math.PI;
      const bin = Math.floor(lonRelative / binWidthRad);
      if (bin < 0 || bin >= binCount) {
        continue;
      }
      const volcanic = state.samples.volcanic[sample]!;
      if (volcanic > peakVolcanic[bin]!) {
        peakVolcanic[bin] = volcanic;
        peakOriginTime[bin] = state.samples.originTimeMyr[sample]!;
      }
    }
    for (let bin = 0; bin < binCount; bin += 1) {
      expect(peakVolcanic[bin]!).toBeGreaterThan(0.03);
      if (bin > 0) {
        // Older downstream: originTime strictly decreases eastward.
        expect(peakOriginTime[bin]!).toBeLessThan(peakOriginTime[bin - 1]!);
      }
    }
  }, 120_000);
});
