// M4 step (2): erosion flow routing (spec 6.6) - Priority-Flood
// with epsilon, receiver tree to sea outlets, drainage area.
// The implicit erosion/deposition step that consumes the tree is
// M4 step (3) and not implemented yet.

import { describe, expect, it } from 'vitest';
import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  CRUST_OCEANIC,
  buildErosionFlowTree,
  createSimState,
  type SimInitInput,
  type SimState,
} from '../src/core/sim.ts';

const RADIUS_KM = 6371;

function singlePlateInit(grid: SphereGrid): SimInitInput {
  const crustType = new Uint8Array(grid.cellCount).fill(CRUST_OCEANIC);
  const thickness = new Float32Array(grid.cellCount).fill(7);
  const age = new Float32Array(grid.cellCount).fill(50);
  return {
    crustType,
    thickness,
    age,
    plateId: new Uint16Array(grid.cellCount),
    plateCount: 1,
    omega0: new Float64Array(3),
    elevationM: new Float32Array(grid.cellCount),
    boundaryType: new Uint8Array(grid.cellCount),
  };
}

function makeState(
  n: number,
  elevationOf: (x: number, y: number, z: number) => number,
): SimState {
  const grid = createSphereGrid(n);
  const state = createSimState(singlePlateInit(grid), grid, {}, 1);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const offset = cell * 3;
    state.fields.elevation[cell] = elevationOf(
      grid.positions[offset]!,
      grid.positions[offset + 1]!,
      grid.positions[offset + 2]!,
    );
  }
  return state;
}

/**
 * Asserts the flow-tree invariants of spec 6.6 / the M4 acceptance
 * criterion: every land cell reaches a sea outlet by following
 * receivers, with no cycles; receivers are neighbours with lower
 * filled elevation; flowOrder is downstream-first; drainage area
 * is at least the cell's own area and river-mouth totals sum to
 * the total land area. Returns land count and mouth count.
 * `allowLandOutlet` covers the no-sea fallback (single lowest
 * land cell as outlet).
 */
function assertFlowTree(
  state: SimState,
  allowLandOutlet = false,
): { landCount: number; mouthCount: number } {
  const { grid, fields, work, config } = state;
  const seaLevelM = config.seaLevelM;
  const isLand = (cell: number): boolean => fields.elevation[cell]! > seaLevelM;
  let landCount = 0;
  let totalLandAreaKm2 = 0;
  const radiusSq = RADIUS_KM * RADIUS_KM;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (isLand(cell)) {
      landCount += 1;
      totalLandAreaKm2 += grid.areas[cell]! * radiusSq;
    }
  }
  expect(work.flowOrderCount).toBe(landCount);
  expect(state.diagnostics.erosionLandCells).toBe(landCount);

  const orderIndex = new Int32Array(grid.cellCount).fill(-1);
  for (let index = 0; index < work.flowOrderCount; index += 1) {
    const cell = work.flowOrder[index]!;
    expect(isLand(cell)).toBe(true);
    expect(orderIndex[cell]).toBe(-1);
    orderIndex[cell] = index;
  }

  let violations = 0;
  let mouthCount = 0;
  let mouthDrainageKm2 = 0;
  let maxDrainageKm2 = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (!isLand(cell)) {
      if (work.flowReceiver[cell] !== -1) violations += 1;
      if (work.drainageAreaKm2[cell] !== 0) violations += 1;
      continue;
    }
    const parent = work.flowReceiver[cell]!;
    const ownAreaKm2 = grid.areas[cell]! * radiusSq;
    if (work.drainageAreaKm2[cell]! < ownAreaKm2 * (1 - 1e-9)) {
      violations += 1;
    }
    maxDrainageKm2 = Math.max(maxDrainageKm2, work.drainageAreaKm2[cell]!);
    if (parent === -1) {
      // Only the no-sea outlet may be a land root.
      if (!allowLandOutlet) violations += 1;
      mouthCount += 1;
      mouthDrainageKm2 += work.drainageAreaKm2[cell]!;
      continue;
    }
    // Receiver is a neighbour with strictly lower filled elevation.
    let isNeighbor = false;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      if (grid.neighborIndices[edge] === parent) {
        isNeighbor = true;
        break;
      }
    }
    if (!isNeighbor) violations += 1;
    if (!(work.filledElevationM[parent]! < work.filledElevationM[cell]!)) {
      violations += 1;
    }
    if (!(work.flowDistanceKm[cell]! > 0)) violations += 1;
    if (isLand(parent)) {
      // Downstream-first order: receiver precedes tributary.
      if (!(orderIndex[parent]! < orderIndex[cell]!)) violations += 1;
    } else {
      mouthCount += 1;
      mouthDrainageKm2 += work.drainageAreaKm2[cell]!;
    }
    // Follow receivers to the outlet; the step bound turns any
    // cycle into a violation instead of an infinite loop.
    let current = cell;
    let steps = 0;
    while (work.flowReceiver[current] !== -1 && steps <= landCount) {
      current = work.flowReceiver[current]!;
      steps += 1;
    }
    if (steps > landCount) violations += 1;
    if (!allowLandOutlet && isLand(current)) violations += 1;
  }
  expect(violations).toBe(0);
  if (landCount > 0) {
    expect(mouthCount).toBeGreaterThan(0);
    // Drainage conservation: mouths together drain all land.
    expect(
      Math.abs(mouthDrainageKm2 - totalLandAreaKm2) / totalLandAreaKm2,
    ).toBeLessThan(1e-9);
    expect(state.diagnostics.erosionMaxDrainageAreaKm2).toBeCloseTo(
      maxDrainageKm2,
      6,
    );
  }
  return { landCount, mouthCount };
}

describe('erosion flow routing (6.6)', () => {
  it('routes a continent cap to sea outlets as a tree', () => {
    // Land cap around (1,0,0): elevation crosses sea level at
    // dot = 0.5, rising to 2000 m at the centre.
    const state = makeState(4, (x) => (x - 0.5) * 4000);
    buildErosionFlowTree(state);
    const { landCount, mouthCount } = assertFlowTree(state);
    expect(landCount).toBeGreaterThan(100);
    expect(mouthCount).toBeGreaterThan(1);
    // Interior drainage accumulates well beyond one cell.
    const ownAreaKm2 = state.grid.areas[0]! * RADIUS_KM * RADIUS_KM;
    expect(state.diagnostics.erosionMaxDrainageAreaKm2).toBeGreaterThan(
      ownAreaKm2 * 5,
    );
  });

  it('drains flats and a closed depression via the epsilon fill', () => {
    // Flat 1000 m plateau with a 500 m closed depression in the
    // middle (still above sea level): without Priority-Flood
    // epsilon the depression would have no downhill receiver.
    const state = makeState(4, (x) => {
      if (x > 0.8) return 500;
      if (x > 0.5) return 1000;
      return -1000;
    });
    buildErosionFlowTree(state);
    assertFlowTree(state);
    // Depression cells are filled above the plateau rim.
    let centreCell = 0;
    for (let cell = 1; cell < state.grid.cellCount; cell += 1) {
      if (
        state.grid.positions[cell * 3]! > state.grid.positions[centreCell * 3]!
      ) {
        centreCell = cell;
      }
    }
    expect(state.fields.elevation[centreCell]!).toBe(500);
    expect(state.work.filledElevationM[centreCell]!).toBeGreaterThan(1000);
  });

  it('handles all-ocean and all-land worlds', () => {
    const ocean = makeState(3, () => -1000);
    buildErosionFlowTree(ocean);
    expect(ocean.work.flowOrderCount).toBe(0);
    expect(ocean.diagnostics.erosionLandCells).toBe(0);
    expect(ocean.diagnostics.erosionMaxDrainageAreaKm2).toBe(0);
    assertFlowTree(ocean);

    // No sea: the lowest land cell becomes the single outlet and
    // accumulates the whole sphere's drainage area.
    const land = makeState(3, (_x, _y, z) => 1000 + 500 * z);
    buildErosionFlowTree(land);
    const { mouthCount } = assertFlowTree(land, true);
    expect(mouthCount).toBe(1);
    const sphereAreaKm2 = 4 * Math.PI * RADIUS_KM * RADIUS_KM;
    expect(
      Math.abs(land.diagnostics.erosionMaxDrainageAreaKm2 - sphereAreaKm2) /
        sphereAreaKm2,
    ).toBeLessThan(1e-6);
  });

  it('is deterministic across repeated builds', () => {
    const state = makeState(
      4,
      (x, y, z) => (x + 0.5 * y - 0.3 * z - 0.4) * 3000,
    );
    buildErosionFlowTree(state);
    const receiver = Int32Array.from(state.work.flowReceiver);
    const order = Int32Array.from(
      state.work.flowOrder.subarray(0, state.work.flowOrderCount),
    );
    const drainage = Float64Array.from(state.work.drainageAreaKm2);
    buildErosionFlowTree(state);
    expect(Array.from(state.work.flowReceiver)).toEqual(Array.from(receiver));
    expect(
      Array.from(state.work.flowOrder.subarray(0, state.work.flowOrderCount)),
    ).toEqual(Array.from(order));
    expect(Array.from(state.work.drainageAreaKm2)).toEqual(
      Array.from(drainage),
    );
  });

  it('routes a generated initial world (n=5) to the sea', () => {
    const grid = createSphereGrid(5);
    const initial = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      1,
    );
    const state = createSimState(
      initial,
      grid,
      { volcanoEnabled: false, erosionEnabled: false },
      1,
    );
    buildErosionFlowTree(state);
    const { landCount, mouthCount } = assertFlowTree(state);
    expect(landCount).toBeGreaterThan(0);
    expect(mouthCount).toBeGreaterThan(0);
  }, 60_000);
});
