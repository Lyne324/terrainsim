// M4 step (1): climate provider, hotspots and volcanoes
// (spec 6.6, 6.7). Erosion flow routing is covered separately in
// tests/erosion-flow.test.ts. The hotspot trail test tracks
// volcanic formation time inside the test (see below); the
// quantitative stationary/passage checks were added with the
// M4 confirmation diagnostics (bench/m4-diagnostics.ts).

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
  it('adds Gaussian hotspot body within 112.5 km, then decays', () => {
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
    // Sample 0 sits at the hotspot: 4.0 * 1 * exp(0) * 1 Myr,
    // then decay exp(-1/30) (M4 final-fix coefficients).
    // Neighbouring samples are ~900 km away at n=3, outside the
    // 112.5 km (1.5 sigma) reach.
    // 2-decimal precision: the sample world position is Float32,
    // so its distance to the normalised hotspot is not exactly 0
    // (at rate 4.0 the Gaussian falloff over that offset is
    // ~0.002 km).
    const expected = 4.0 * Math.exp(-1 / 30);
    expect(state.samples.volcanic[0]!).toBeCloseTo(expected, 2);
    expect(state.fields.volcanic[0]!).toBeCloseTo(expected, 2);
    expect(state.diagnostics.hotspotVolcanicAddedKm).toBeCloseTo(4.0, 2);
    expect(state.diagnostics.maxVolcanicKm).toBeCloseTo(expected, 2);
    let others = 0;
    for (let index = 1; index < state.samples.aliveCount; index += 1) {
      others = Math.max(
        others,
        state.samples.volcanic[state.samples.aliveList[index]!]!,
      );
    }
    expect(others).toBe(0);
  });

  it('caps hotspot bodies at 9 km and decays existing bodies', () => {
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
    state.samples.volcanic[0] = 8.9;
    state.fields.volcanic[0] = 8.9;
    applyVolcano(state);
    // Addition 4.0 * 1.5 = 6.0 would reach 14.9; capped at 9,
    // then decayed. Only 0.1 km was actually applied.
    expect(state.samples.volcanic[0]!).toBeCloseTo(9 * Math.exp(-1 / 30), 6);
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
      2 * Math.exp(-1 / 30),
      6,
    );
  });

  it('caps continental volcanic bodies at 2.5 km (M5 stage 0)', () => {
    const grid = createSphereGrid(3);
    const centre: [number, number, number] = [
      grid.positions[0]!,
      grid.positions[1]!,
      grid.positions[2]!,
    ];
    const continentalInit = makeScenarioInit(grid, {
      plateOf: () => 0,
      crustOf: () => CRUST_CONTINENTAL,
      thicknessOf: () => 35,
      ageOf: () => 0,
      omega: [[0, 0, 0]],
    });
    const state = createSimState(
      continentalInit,
      grid,
      { dtMyr: 1, hotspots: [{ position: centre, strength: 1.5 }] },
      1,
    );
    expect(state.config.volcanicMaxKmContinental).toBe(2.5);
    state.samples.volcanic[0] = 2.4;
    state.fields.volcanic[0] = 2.4;
    applyVolcano(state);
    // Hotspot addition 4.0 * 1.5 = 6.0 would reach 8.4 on oceanic
    // crust (cap 9); on continental crust the total is capped at
    // 2.5 km, so only 0.1 km is applied, then decay.
    expect(state.samples.volcanic[0]!).toBeCloseTo(2.5 * Math.exp(-1 / 30), 6);
    expect(state.fields.volcanic[0]!).toBeCloseTo(2.5 * Math.exp(-1 / 30), 6);
    expect(state.diagnostics.hotspotVolcanicAddedKm).toBeCloseTo(0.1, 6);

    // An existing continental body above the cap (e.g. an island
    // arc that just continentalised) is truncated to 2.5 km
    // before decay, even with no addition this step.
    const truncated = createSimState(
      continentalInit,
      grid,
      { dtMyr: 1, hotspotCount: 0 },
      1,
    );
    truncated.samples.volcanic[0] = 8;
    truncated.fields.volcanic[0] = 8;
    applyVolcano(truncated);
    expect(truncated.samples.volcanic[0]!).toBeCloseTo(
      2.5 * Math.exp(-1 / 30),
      6,
    );
    expect(truncated.fields.volcanic[0]!).toBeCloseTo(
      2.5 * Math.exp(-1 / 30),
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

  it('forms a hotspot trail whose peaks formed earlier downstream', () => {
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
        // Prescribed plate speed: freeze omega (M5 alpha).
        motionAlpha: 0,
        hotspots: [{ position: hotspotPosition, strength: 1.5 }],
      },
      1,
    );
    // Formation-time tracking, kept in the test so samples need
    // no extra attribute. originTimeMyr is the crust generation
    // time, not when its volcanic body formed, so it cannot
    // date the trail (an earlier version of this test imposed
    // an origin-time gradient by hand and only verified that
    // gradient, not the volcano process). Instead, each step
    // estimates the hotspot addition from the volcanic change
    // (after = min(cap, before + addition) * decay, arc
    // additions are absent on a single plate, erosion and
    // resample are off) and accumulates an addition-weighted
    // mean formation time per sample.
    const decayFactor = Math.exp(-0.5 / 30);
    const capacity = state.samples.volcanic.length;
    const previousVolcanic = new Float64Array(capacity);
    const additionWeight = new Float64Array(capacity);
    const weightedFormationTime = new Float64Array(capacity);
    let alivePrevious = new Uint8Array(capacity);
    for (let index = 0; index < state.samples.aliveCount; index += 1) {
      const sample = state.samples.aliveList[index]!;
      alivePrevious[sample] = 1;
      previousVolcanic[sample] = state.samples.volcanic[sample]!;
    }
    for (let step = 0; step < 60; step += 1) {
      stepSimulation(state);
      const aliveNow = new Uint8Array(capacity);
      for (let index = 0; index < state.samples.aliveCount; index += 1) {
        const sample = state.samples.aliveList[index]!;
        aliveNow[sample] = 1;
        const volcanic = state.samples.volcanic[sample]!;
        if (alivePrevious[sample] === 1) {
          const additionEstimate =
            volcanic / decayFactor - previousVolcanic[sample]!;
          if (additionEstimate > 1e-4) {
            additionWeight[sample] =
              additionWeight[sample]! + additionEstimate;
            weightedFormationTime[sample] =
              weightedFormationTime[sample]! +
              additionEstimate * state.timeMyr;
          }
        } else {
          // New (or reused-slot) sample: start tracking afresh.
          additionWeight[sample] = 0;
          weightedFormationTime[sample] = 0;
        }
        previousVolcanic[sample] = volcanic;
      }
      alivePrevious = aliveNow;
    }
    // Peak volcanic sample in longitude bins east of the hotspot,
    // near the hotspot latitude.
    const binWidthRad = 0.07;
    const binCount = 6;
    const peakVolcanic = new Float64Array(binCount).fill(-1);
    const peakFormationTime = new Float64Array(binCount).fill(NaN);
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
        peakFormationTime[bin] =
          additionWeight[sample]! > 0
            ? weightedFormationTime[sample]! / additionWeight[sample]!
            : NaN;
      }
    }
    for (let bin = 0; bin < binCount; bin += 1) {
      expect(peakVolcanic[bin]!).toBeGreaterThan(0.03);
      expect(Number.isFinite(peakFormationTime[bin]!)).toBe(true);
      if (bin > 0) {
        // Older downstream: the volcanic body formed strictly
        // earlier (smaller formation time) further east, in the
        // direction of plate motion away from the hotspot.
        expect(peakFormationTime[bin]!).toBeLessThan(
          peakFormationTime[bin - 1]!,
        );
      }
    }
  }, 120_000);

  it('stationary hotspot saturates at the cap, below the uncapped fixed point', () => {
    // Recurrence at the centre (dt = 1 Myr, strength 1):
    // v <- min(9, v + 4.0) * a with a = exp(-1/30). The
    // uncapped fixed point 4a/(1-a) ~= 118 km far exceeds the
    // 9 km cap, so the body saturates at 9a after each step.
    const grid = createSphereGrid(3);
    const centre: [number, number, number] = [
      grid.positions[0]!,
      grid.positions[1]!,
      grid.positions[2]!,
    ];
    const state = createSimState(
      singleOceanicPlateInit(grid),
      grid,
      {
        dtMyr: 1,
        erosionEnabled: false,
        resampleIntervalSteps: 0,
        hotspots: [{ position: centre, strength: 1 }],
      },
      1,
    );
    for (let step = 0; step < 50; step += 1) {
      stepSimulation(state);
    }
    const a = Math.exp(-1 / 30);
    expect((4.0 * a) / (1 - a)).toBeGreaterThan(9);
    expect(state.samples.volcanic[0]!).toBeCloseTo(9 * a, 3);
  }, 60_000);

  it.each([1, 10])(
    'hotspot passage peak at %i cm/yr matches the final-fix band',
    (speedCmYr) => {
      // A tracked sample passes through the hotspot centre
      // (hotspot placed on its trajectory). The no-decay
      // analytic integral is 4.0 * sqrt(pi) * 75 km / v with
      // v in km/Myr (1 cm/yr = 10 km/Myr). At 10 cm/yr the
      // measured peak must land in the 4-6 km acceptance band
      // (decay and the 112.5 km cutoff keep it below the
      // integral); at 1 cm/yr the passage is slow enough that
      // the body saturates near the 9 km cap instead.
      const grid = createSphereGrid(3);
      const speedKmMyr = speedCmYr * 10;
      const omegaMagnitude = speedKmMyr / RADIUS_KM;
      const init = makeScenarioInit(grid, {
        plateOf: () => 0,
        crustOf: () => CRUST_OCEANIC,
        thicknessOf: () => 7,
        ageOf: () => 50,
        omega: [omegaForSpeed([0, 0, 1], speedCmYr)],
      });
      const probe = createSimState(
        init,
        grid,
        {
          dtMyr: 0.1,
          erosionEnabled: false,
          resampleIntervalSteps: 0,
          hotspotCount: 0,
        },
        1,
      );
      const lat = Math.asin(
        Math.max(-1, Math.min(1, probe.samples.world[2]!)),
      );
      const lon = Math.atan2(probe.samples.world[1]!, probe.samples.world[0]!);
      const hotspotLon = lon + 300 / (RADIUS_KM * Math.cos(lat));
      const state = createSimState(
        init,
        grid,
        {
          dtMyr: 0.1,
          erosionEnabled: false,
          resampleIntervalSteps: 0,
          motionAlpha: 0,
          hotspots: [
            {
              position: [
                Math.cos(lat) * Math.cos(hotspotLon),
                Math.cos(lat) * Math.sin(hotspotLon),
                Math.sin(lat),
              ],
              strength: 1,
            },
          ],
        },
        1,
      );
      const steps = Math.ceil(700 / speedKmMyr / 0.1);
      let peakKm = 0;
      for (let step = 0; step < steps; step += 1) {
        stepSimulation(state);
        peakKm = Math.max(peakKm, state.samples.volcanic[0]!);
      }
      const analyticKm = (4.0 * Math.sqrt(Math.PI) * 75) / speedKmMyr;
      expect(peakKm).toBeLessThan(analyticKm);
      if (speedCmYr === 10) {
        expect(peakKm).toBeGreaterThanOrEqual(4);
        expect(peakKm).toBeLessThanOrEqual(6);
      } else {
        expect(peakKm).toBeGreaterThan(8);
        expect(peakKm).toBeLessThanOrEqual(9);
      }
      void omegaMagnitude;
    },
    120_000,
  );
});
