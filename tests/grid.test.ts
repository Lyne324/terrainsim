import { describe, expect, it } from 'vitest';
import { createSphereGrid, findNearestCell } from '../src/core/grid.ts';
import { createRng } from '../src/core/rng.ts';

function dot(
  grid: ReturnType<typeof createSphereGrid>,
  cell: number,
  x: number,
  y: number,
  z: number,
): number {
  const offset = cell * 3;
  return (
    grid.positions[offset]! * x +
    grid.positions[offset + 1]! * y +
    grid.positions[offset + 2]! * z
  );
}

describe('icosphere world grid', () => {
  it('has the required vertex count for subdivision levels one through eight', () => {
    for (let n = 1; n <= 8; n += 1) {
      const grid = createSphereGrid(n);
      expect(grid.cellCount).toBe(10 * 4 ** n + 2);
      expect(grid.positions).toHaveLength(grid.cellCount * 3);
      expect(grid.neighborOffsets).toHaveLength(grid.cellCount + 1);
      expect(grid.triangles.length).toBe(60 * 4 ** n);
    }
  }, 30_000);

  it('has twelve pentagonal cells, symmetric edges, and a connected graph', () => {
    const grid = createSphereGrid(4);
    let pentagonalCells = 0;
    const visited = new Uint8Array(grid.cellCount);
    const queue = new Uint32Array(grid.cellCount);
    let head = 0;
    let tail = 0;
    queue[tail] = 0;
    tail += 1;
    visited[0] = 1;

    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const start = grid.neighborOffsets[cell]!;
      const end = grid.neighborOffsets[cell + 1]!;
      const degree = end - start;
      if (degree === 5) pentagonalCells += 1;
      else expect(degree).toBe(6);
      for (let offset = start; offset < end; offset += 1) {
        const neighbor = grid.neighborIndices[offset]!;
        let isSymmetric = false;
        for (
          let reverse = grid.neighborOffsets[neighbor]!;
          reverse < grid.neighborOffsets[neighbor + 1]!;
          reverse += 1
        ) {
          if (grid.neighborIndices[reverse] === cell) {
            isSymmetric = true;
            break;
          }
        }
        expect(isSymmetric).toBe(true);
      }
    }

    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      for (
        let offset = grid.neighborOffsets[cell]!;
        offset < grid.neighborOffsets[cell + 1]!;
        offset += 1
      ) {
        const neighbor = grid.neighborIndices[offset]!;
        if (visited[neighbor] === 0) {
          visited[neighbor] = 1;
          queue[tail] = neighbor;
          tail += 1;
        }
      }
    }

    expect(pentagonalCells).toBe(12);
    expect(tail).toBe(grid.cellCount);
  });

  it('assigns spherical area summing to 4π', () => {
    const grid = createSphereGrid(6);
    let area = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      area += grid.areas[cell]!;
    }
    expect(Math.abs(area - 4 * Math.PI) / (4 * Math.PI)).toBeLessThan(1e-4);
  });

  it('winds every render triangle outward', () => {
    const grid = createSphereGrid(2);
    for (let offset = 0; offset < grid.triangles.length; offset += 3) {
      const a = grid.triangles[offset]! * 3;
      const b = grid.triangles[offset + 1]! * 3;
      const c = grid.triangles[offset + 2]! * 3;
      const abX = grid.positions[b]! - grid.positions[a]!;
      const abY = grid.positions[b + 1]! - grid.positions[a + 1]!;
      const abZ = grid.positions[b + 2]! - grid.positions[a + 2]!;
      const acX = grid.positions[c]! - grid.positions[a]!;
      const acY = grid.positions[c + 1]! - grid.positions[a + 1]!;
      const acZ = grid.positions[c + 2]! - grid.positions[a + 2]!;
      const normalX = abY * acZ - abZ * acY;
      const normalY = abZ * acX - abX * acZ;
      const normalZ = abX * acY - abY * acX;
      const centroidX =
        grid.positions[a]! + grid.positions[b]! + grid.positions[c]!;
      const centroidY =
        grid.positions[a + 1]! +
        grid.positions[b + 1]! +
        grid.positions[c + 1]!;
      const centroidZ =
        grid.positions[a + 2]! +
        grid.positions[b + 2]! +
        grid.positions[c + 2]!;
      expect(
        normalX * centroidX + normalY * centroidY + normalZ * centroidZ,
      ).toBeGreaterThan(0);
    }
  });

  it('finds every cell from its own position and matches brute force for random points', () => {
    const grid = createSphereGrid(3);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const offset = cell * 3;
      expect(
        findNearestCell(
          grid,
          grid.positions[offset]!,
          grid.positions[offset + 1]!,
          grid.positions[offset + 2]!,
          cell,
        ),
      ).toBe(cell);
    }

    const rng = createRng(901);
    for (let sample = 0; sample < 1000; sample += 1) {
      const x = rng.nextRange(-1, 1);
      const y = rng.nextRange(-1, 1);
      const z = rng.nextRange(-1, 1);
      let closest = 0;
      let closestDot = dot(grid, 0, x, y, z);
      for (let cell = 1; cell < grid.cellCount; cell += 1) {
        const candidateDot = dot(grid, cell, x, y, z);
        if (candidateDot > closestDot) {
          closest = cell;
          closestDot = candidateDot;
        }
      }
      expect(findNearestCell(grid, x, y, z)).toBe(closest);
    }
  });

  it('rejects invalid subdivision levels and zero query directions', () => {
    expect(() => createSphereGrid(0)).toThrow(RangeError);
    const grid = createSphereGrid(1);
    expect(() => findNearestCell(grid, 0, 0, 0)).toThrow(RangeError);
  });
});
