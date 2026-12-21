// M5 stage (2): reference configuration preset (spec 5.6a).

import { describe, expect, it } from 'vitest';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  REFERENCE_CONTINENTS,
  REFERENCE_INITIAL_SUBDUCTION_PAIRS,
  REFERENCE_PLATES,
  generateReferenceInitialState,
  plateCentroids,
  referenceInitialGenerationConfig,
  referenceProcessConfig,
} from '../src/core/init/index.ts';
import { createSimState } from '../src/core/sim.ts';

describe('reference preset (5.6a)', () => {
  it('has 8 plates, 6 continents, integrity 0 and 5 subduction pairs', () => {
    expect(REFERENCE_PLATES).toHaveLength(8);
    expect(REFERENCE_CONTINENTS).toHaveLength(6);
    expect(REFERENCE_INITIAL_SUBDUCTION_PAIRS).toHaveLength(5);
    const config = referenceInitialGenerationConfig();
    expect(config.initial.plates.continentIntegrity).toBe(0);
    expect(referenceProcessConfig().initialSubductionPairs).toEqual(
      REFERENCE_INITIAL_SUBDUCTION_PAIRS,
    );
  });

  it('generates the manual layout with centroid velocities (n=5)', () => {
    const grid = createSphereGrid(5);
    const initial = generateReferenceInitialState(grid);
    expect(initial.plateCount).toBe(8);
    const totalArea = grid.areas.reduce((sum, area) => sum + area, 0);
    const areas = new Float64Array(8);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      areas[initial.plateId[cell]!] =
        areas[initial.plateId[cell]!]! + grid.areas[cell]! / totalArea;
    }
    const centroids = plateCentroids(grid, initial.plateId, 8);
    REFERENCE_PLATES.forEach((plate, index) => {
      // Plate areas roughly follow the manual weights (sum
      // 8.0); the continent snap's connectivity corridors and
      // oceanic rebalance shift them by up to ~3.6 points at
      // n=5 (stage (2b)).
      expect(Math.abs(areas[index]! - plate.weight / 8)).toBeLessThan(0.045);
      // |omega0| * R equals the specified centroid speed, and
      // the surface velocity at the centroid is the specified
      // tangent velocity.
      const offset = index * 3;
      const omega = [
        initial.omega0[offset]!,
        initial.omega0[offset + 1]!,
        initial.omega0[offset + 2]!,
      ];
      const speed = (Math.hypot(omega[0]!, omega[1]!, omega[2]!) * 6371) / 10;
      expect(speed).toBeCloseTo(
        Math.hypot(plate.velocityEastCmYr, plate.velocityNorthCmYr),
        6,
      );
      const centroid = [
        centroids[offset]!,
        centroids[offset + 1]!,
        centroids[offset + 2]!,
      ];
      // v = omega x (R x), converted to cm/yr.
      const velocity = [
        (omega[1]! * centroid[2]! - omega[2]! * centroid[1]!) * 637.1,
        (omega[2]! * centroid[0]! - omega[0]! * centroid[2]!) * 637.1,
        (omega[0]! * centroid[1]! - omega[1]! * centroid[0]!) * 637.1,
      ];
      const longitude = Math.atan2(centroid[1]!, centroid[0]!);
      const east = [-Math.sin(longitude), Math.cos(longitude), 0];
      const north = [
        centroid[1]! * east[2]! - centroid[2]! * east[1]!,
        centroid[2]! * east[0]! - centroid[0]! * east[2]!,
        centroid[0]! * east[1]! - centroid[1]! * east[0]!,
      ];
      const eastComponent =
        velocity[0]! * east[0]! +
        velocity[1]! * east[1]! +
        velocity[2]! * east[2]!;
      const northComponent =
        velocity[0]! * north[0]! +
        velocity[1]! * north[1]! +
        velocity[2]! * north[2]!;
      expect(eastComponent).toBeCloseTo(plate.velocityEastCmYr, 6);
      expect(northComponent).toBeCloseTo(plate.velocityNorthCmYr, 6);
    });
    // Continental crust is a substantial minority of the globe.
    let continentalArea = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (initial.crustType[cell] === 1) {
        continentalArea += grid.areas[cell]! / totalArea;
      }
    }
    expect(continentalArea).toBeGreaterThan(0.2);
    expect(continentalArea).toBeLessThan(0.4);
  });

  it('continent snap keeps Pacific and Nazca oceanic (stage (2b))', () => {
    const grid = createSphereGrid(6);
    const initial = generateReferenceInitialState(grid);
    const areas = new Float64Array(8);
    const continental = new Float64Array(8);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const plate = initial.plateId[cell]!;
      areas[plate] = areas[plate]! + grid.areas[cell]!;
      if (initial.crustType[cell] === 1) {
        continental[plate] = continental[plate]! + grid.areas[cell]!;
      }
    }
    // Pacific (0) and Nazca (7) carry at most 2% continental
    // crust after the snap (5.6% / 18.9% before it).
    expect(continental[0]! / areas[0]!).toBeLessThanOrEqual(0.02);
    expect(continental[7]! / areas[7]!).toBeLessThanOrEqual(0.02);
  });

  it('flags exactly the five reference subduction pairs', () => {
    const grid = createSphereGrid(5);
    const initial = generateReferenceInitialState(grid);
    const state = createSimState(initial, grid, referenceProcessConfig(), 1);
    const capacity = state.plates.capacity;
    const flagged: string[] = [];
    for (let a = 0; a < 8; a += 1) {
      for (let b = 0; b < 8; b += 1) {
        if (state.subductionFlags[a * capacity + b] === 1) {
          flagged.push(`${a}->${b}`);
        }
      }
    }
    expect(flagged.sort()).toEqual(['0->1', '0->3', '0->5', '5->3', '7->2']);
  });
});
