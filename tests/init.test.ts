import { describe, expect, it } from 'vitest';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
  omegaToPole,
  poleToOmega,
  surfaceSpeedCmYr,
} from '../src/core/init/index.ts';

function assertConnected(
  grid: ReturnType<typeof createSphereGrid>,
  plateId: Uint16Array,
  plateCount: number,
): void {
  const visited = new Uint8Array(grid.cellCount);
  const queue = new Uint32Array(grid.cellCount);
  for (let plate = 0; plate < plateCount; plate += 1) {
    let expectedSize = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (plateId[cell] === plate) expectedSize += 1;
    }
    expect(expectedSize).toBeGreaterThan(0);
    let start = -1;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (plateId[cell] === plate) {
        start = cell;
        break;
      }
    }
    let head = 0;
    let tail = 0;
    queue[tail] = start;
    tail += 1;
    visited[start] = 1;
    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbor = grid.neighborIndices[edge]!;
        if (plateId[neighbor] === plate && visited[neighbor] === 0) {
          visited[neighbor] = 1;
          queue[tail] = neighbor;
          tail += 1;
        }
      }
    }
    expect(tail).toBe(expectedSize);
  }
}

describe('initial state generation', () => {
  it('keeps target plate areas within twenty percent and each plate connected', () => {
    for (const subdivision of [6, 7]) {
      const grid = createSphereGrid(subdivision);
      for (let seed = 0; seed < 10; seed += 1) {
        const state = generateInitialState(
          grid,
          DEFAULT_INITIAL_GENERATION_CONFIG,
          seed,
        );
        const actualAreas = new Float64Array(state.plateCount);
        let totalArea = 0;
        let landArea = 0;
        let continentalCells = 0;
        let minimumContinentalThickness = Infinity;
        let maximumContinentalThickness = -Infinity;
        let oceanicThicknessIsValid = true;
        for (let cell = 0; cell < grid.cellCount; cell += 1) {
          const area = grid.areas[cell]!;
          totalArea += area;
          actualAreas[state.plateId[cell]!] =
            actualAreas[state.plateId[cell]!]! + area;
          if (state.crustType[cell] === 1) {
            landArea += area;
            continentalCells += 1;
            minimumContinentalThickness = Math.min(
              minimumContinentalThickness,
              state.thickness[cell]!,
            );
            maximumContinentalThickness = Math.max(
              maximumContinentalThickness,
              state.thickness[cell]!,
            );
          } else {
            oceanicThicknessIsValid &&= state.thickness[cell] === 7;
          }
        }
        expect(Math.abs(landArea / totalArea - 0.3)).toBeLessThanOrEqual(0.01);
        expect(continentalCells).toBeGreaterThan(0);
        expect(minimumContinentalThickness).toBeGreaterThanOrEqual(20);
        expect(maximumContinentalThickness).toBeLessThanOrEqual(70);
        expect(oceanicThicknessIsValid).toBe(true);
        for (let plate = 0; plate < state.plateCount; plate += 1) {
          const actualFraction = actualAreas[plate]! / totalArea;
          expect(
            Math.abs(actualFraction - state.targetFractions[plate]!) /
              state.targetFractions[plate]!,
          ).toBeLessThanOrEqual(0.2);
        }
        assertConnected(grid, state.plateId, state.plateCount);
      }
    }
  }, 120_000);

  it('is deterministic for a seed and changes when the seed changes', () => {
    const grid = createSphereGrid(2);
    const first = generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 123);
    const repeated = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      123,
    );
    const different = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      124,
    );
    expect(first.crustType).toEqual(repeated.crustType);
    expect(first.thickness).toEqual(repeated.thickness);
    expect(first.plateId).toEqual(repeated.plateId);
    expect(first.omega0).toEqual(repeated.omega0);
    expect(first.plateId).not.toEqual(different.plateId);
  });
});

describe('Euler pole conversions', () => {
  it('uses the specified speed conversion and round-trips the angular velocity', () => {
    const omega = poleToOmega(31, -122, 10, true);
    const magnitude = Math.hypot(...omega);
    expect(magnitude).toBeCloseTo(0.0157, 4);
    const pole = omegaToPole(omega);
    const roundTrip = poleToOmega(
      pole.latDeg,
      pole.lonDeg,
      pole.maxSpeedCmYr,
      pole.clockwise,
    );
    expect(roundTrip[0]).toBeCloseTo(omega[0], 12);
    expect(roundTrip[1]).toBeCloseTo(omega[1], 12);
    expect(roundTrip[2]).toBeCloseTo(omega[2], 12);
    expect(surfaceSpeedCmYr(omega, [0, 0, 1], 6371)).toBeCloseTo(
      10 * Math.cos((31 * Math.PI) / 180),
      3,
    );
  });
});
