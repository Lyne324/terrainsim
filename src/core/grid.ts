export interface SphereGrid {
  n: number;
  cellCount: number;
  positions: Float32Array;
  lat: Float32Array;
  lon: Float32Array;
  neighborOffsets: Uint32Array;
  neighborIndices: Uint32Array;
  areas: Float32Array;
  triangles: Uint32Array;
  meanSpacing: number;
  /**
   * Undirected edges in (cell ascending, neighbour order,
   * neighbour > cell) order: the iteration order the boundary
   * classification and diffusion scans have always used, so
   * walking this list reproduces their segment/delta order
   * exactly while visiting each edge once (M5.5).
   */
  edgeCellI: Uint32Array;
  edgeCellJ: Uint32Array;
  /** sqrt(areas[i] * areas[j]) per undirected edge (diffusion). */
  edgeSqrtAreaProduct: Float64Array;
  /**
   * Chord length per directed neighbour edge (neighborIndices
   * order), computed from positions with the same expression
   * the erosion BFS used inline, so distances are identical.
   */
  neighborChordLength: Float64Array;
  /**
   * Largest triangle circumradius as a chord length: an upper
   * bound on the distance from any point on the sphere to the
   * nearest cell centre (the grid covering radius).
   */
  coveringRadiusChord: number;
}

const GOLDEN_RATIO = (1 + Math.sqrt(5)) / 2;
const INITIAL_VERTICES = new Float64Array([
  -1,
  GOLDEN_RATIO,
  0,
  1,
  GOLDEN_RATIO,
  0,
  -1,
  -GOLDEN_RATIO,
  0,
  1,
  -GOLDEN_RATIO,
  0,
  0,
  -1,
  GOLDEN_RATIO,
  0,
  1,
  GOLDEN_RATIO,
  0,
  -1,
  -GOLDEN_RATIO,
  0,
  1,
  -GOLDEN_RATIO,
  GOLDEN_RATIO,
  0,
  -1,
  GOLDEN_RATIO,
  0,
  1,
  -GOLDEN_RATIO,
  0,
  -1,
  -GOLDEN_RATIO,
  0,
  1,
]);

const INITIAL_TRIANGLES = new Uint32Array([
  0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2,
  10, 7, 6, 7, 1, 8, 3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4,
  11, 6, 2, 10, 8, 6, 7, 9, 8, 1,
]);

function normalizeVertices(vertices: Float64Array, count: number): void {
  for (let index = 0; index < count; index += 1) {
    const offset = index * 3;
    const x = vertices[offset]!;
    const y = vertices[offset + 1]!;
    const z = vertices[offset + 2]!;
    const inverseLength = 1 / Math.sqrt(x * x + y * y + z * z);
    vertices[offset] = x * inverseLength;
    vertices[offset + 1] = y * inverseLength;
    vertices[offset + 2] = z * inverseLength;
  }
}

function subdivide(
  vertices: Float64Array,
  vertexCount: number,
  triangles: Uint32Array,
  level: number,
): { vertices: Float64Array; vertexCount: number; triangles: Uint32Array } {
  const triangleCount = triangles.length / 3;
  const nextVertexCount = 10 * 4 ** (level + 1) + 2;
  const nextVertices = new Float64Array(nextVertexCount * 3);
  nextVertices.set(vertices);
  const nextTriangles = new Uint32Array(triangleCount * 12);
  const edgeVertices = new Map<number, number>();
  let writtenVertexCount = vertexCount;

  const midpoint = (first: number, second: number): number => {
    let low = first;
    let high = second;
    if (low > high) {
      low = second;
      high = first;
    }
    const key = low * vertexCount + high;
    const existing = edgeVertices.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const firstOffset = first * 3;
    const secondOffset = second * 3;
    const x = vertices[firstOffset]! + vertices[secondOffset]!;
    const y = vertices[firstOffset + 1]! + vertices[secondOffset + 1]!;
    const z = vertices[firstOffset + 2]! + vertices[secondOffset + 2]!;
    const inverseLength = 1 / Math.sqrt(x * x + y * y + z * z);
    const midpointIndex = writtenVertexCount;
    const midpointOffset = midpointIndex * 3;
    nextVertices[midpointOffset] = x * inverseLength;
    nextVertices[midpointOffset + 1] = y * inverseLength;
    nextVertices[midpointOffset + 2] = z * inverseLength;
    writtenVertexCount += 1;
    edgeVertices.set(key, midpointIndex);
    return midpointIndex;
  };

  let outputOffset = 0;
  for (let offset = 0; offset < triangles.length; offset += 3) {
    const a = triangles[offset]!;
    const b = triangles[offset + 1]!;
    const c = triangles[offset + 2]!;
    const ab = midpoint(a, b);
    const bc = midpoint(b, c);
    const ca = midpoint(c, a);

    nextTriangles[outputOffset] = a;
    nextTriangles[outputOffset + 1] = ab;
    nextTriangles[outputOffset + 2] = ca;
    nextTriangles[outputOffset + 3] = b;
    nextTriangles[outputOffset + 4] = bc;
    nextTriangles[outputOffset + 5] = ab;
    nextTriangles[outputOffset + 6] = c;
    nextTriangles[outputOffset + 7] = ca;
    nextTriangles[outputOffset + 8] = bc;
    nextTriangles[outputOffset + 9] = ab;
    nextTriangles[outputOffset + 10] = bc;
    nextTriangles[outputOffset + 11] = ca;
    outputOffset += 12;
  }

  if (writtenVertexCount !== nextVertexCount) {
    throw new Error(
      'Icosahedron subdivision produced an unexpected vertex count',
    );
  }
  return {
    vertices: nextVertices,
    vertexCount: nextVertexCount,
    triangles: nextTriangles,
  };
}

function buildAdjacency(
  triangles: Uint32Array,
  cellCount: number,
): { offsets: Uint32Array; indices: Uint32Array } {
  const counts = new Uint8Array(cellCount);
  const neighbors = new Uint32Array(cellCount * 6);

  const addNeighbor = (cell: number, neighbor: number): void => {
    const base = cell * 6;
    const count = counts[cell]!;
    for (let index = 0; index < count; index += 1) {
      if (neighbors[base + index] === neighbor) {
        return;
      }
    }
    if (count >= 6) {
      throw new Error(`Cell ${cell} has more than six neighbors`);
    }
    neighbors[base + count] = neighbor;
    counts[cell] = count + 1;
  };

  for (let offset = 0; offset < triangles.length; offset += 3) {
    const a = triangles[offset]!;
    const b = triangles[offset + 1]!;
    const c = triangles[offset + 2]!;
    if (a < b) {
      addNeighbor(a, b);
      addNeighbor(b, a);
    }
    if (b < c) {
      addNeighbor(b, c);
      addNeighbor(c, b);
    }
    if (c < a) {
      addNeighbor(c, a);
      addNeighbor(a, c);
    }
  }

  const offsets = new Uint32Array(cellCount + 1);
  for (let cell = 0; cell < cellCount; cell += 1) {
    offsets[cell + 1] = offsets[cell]! + counts[cell]!;
  }
  const indices = new Uint32Array(offsets[cellCount]!);
  for (let cell = 0; cell < cellCount; cell += 1) {
    const source = cell * 6;
    let target = offsets[cell]!;
    const end = source + counts[cell]!;
    for (let index = source; index < end; index += 1) {
      indices[target] = neighbors[index]!;
      target += 1;
    }
  }
  return { offsets, indices };
}

function buildAreas(
  vertices: Float64Array,
  triangles: Uint32Array,
  cellCount: number,
): Float32Array {
  const accumulated = new Float64Array(cellCount);
  for (let offset = 0; offset < triangles.length; offset += 3) {
    const a = triangles[offset]! * 3;
    const b = triangles[offset + 1]! * 3;
    const c = triangles[offset + 2]! * 3;
    const ax = vertices[a]!;
    const ay = vertices[a + 1]!;
    const az = vertices[a + 2]!;
    const bx = vertices[b]!;
    const by = vertices[b + 1]!;
    const bz = vertices[b + 2]!;
    const cx = vertices[c]!;
    const cy = vertices[c + 1]!;
    const cz = vertices[c + 2]!;
    const determinant =
      ax * (by * cz - bz * cy) +
      ay * (bz * cx - bx * cz) +
      az * (bx * cy - by * cx);
    const dotAb = ax * bx + ay * by + az * bz;
    const dotBc = bx * cx + by * cy + bz * cz;
    const dotCa = cx * ax + cy * ay + cz * az;
    const solidAngle =
      2 * Math.atan2(Math.abs(determinant), 1 + dotAb + dotBc + dotCa);
    const share = solidAngle / 3;
    const indexA = triangles[offset]!;
    const indexB = triangles[offset + 1]!;
    const indexC = triangles[offset + 2]!;
    accumulated[indexA] = accumulated[indexA]! + share;
    accumulated[indexB] = accumulated[indexB]! + share;
    accumulated[indexC] = accumulated[indexC]! + share;
  }
  return new Float32Array(accumulated);
}

export function createSphereGrid(n: number): SphereGrid {
  if (!Number.isInteger(n) || n < 1 || n > 8) {
    throw new RangeError('Subdivision level n must be an integer from 1 to 8');
  }

  let vertices: Float64Array<ArrayBufferLike> = new Float64Array(
    INITIAL_VERTICES,
  );
  let vertexCount = 12;
  let triangles: Uint32Array<ArrayBufferLike> = new Uint32Array(
    INITIAL_TRIANGLES,
  );
  normalizeVertices(vertices, vertexCount);

  for (let level = 0; level < n; level += 1) {
    const result = subdivide(vertices, vertexCount, triangles, level);
    vertices = result.vertices;
    vertexCount = result.vertexCount;
    triangles = result.triangles;
  }

  const positions = new Float32Array(vertexCount * 3);
  const lat = new Float32Array(vertexCount);
  const lon = new Float32Array(vertexCount);
  for (let cell = 0; cell < vertexCount; cell += 1) {
    const offset = cell * 3;
    const x = vertices[offset]!;
    const y = vertices[offset + 1]!;
    const z = vertices[offset + 2]!;
    positions[offset] = x;
    positions[offset + 1] = y;
    positions[offset + 2] = z;
    lat[cell] = Math.asin(Math.max(-1, Math.min(1, z)));
    lon[cell] = Math.atan2(y, x);
  }

  const adjacency = buildAdjacency(triangles, vertexCount);
  const areas = buildAreas(vertices, triangles, vertexCount);

  // Precomputed edge tables (M5.5 performance; values are the
  // exact expressions the step code used to recompute).
  const directedEdgeCount = adjacency.indices.length;
  const neighborChordLength = new Float64Array(directedEdgeCount);
  for (let cell = 0; cell < vertexCount; cell += 1) {
    const cellOffset = cell * 3;
    const cx = positions[cellOffset]!;
    const cy = positions[cellOffset + 1]!;
    const cz = positions[cellOffset + 2]!;
    for (
      let edge = adjacency.offsets[cell]!;
      edge < adjacency.offsets[cell + 1]!;
      edge += 1
    ) {
      const neighborOffset = adjacency.indices[edge]! * 3;
      const dx = positions[neighborOffset]! - cx;
      const dy = positions[neighborOffset + 1]! - cy;
      const dz = positions[neighborOffset + 2]! - cz;
      neighborChordLength[edge] = Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
  }
  const undirectedEdgeCount = directedEdgeCount / 2;
  const edgeCellI = new Uint32Array(undirectedEdgeCount);
  const edgeCellJ = new Uint32Array(undirectedEdgeCount);
  const edgeSqrtAreaProduct = new Float64Array(undirectedEdgeCount);
  let edgeIndex = 0;
  for (let cell = 0; cell < vertexCount; cell += 1) {
    for (
      let edge = adjacency.offsets[cell]!;
      edge < adjacency.offsets[cell + 1]!;
      edge += 1
    ) {
      const neighbor = adjacency.indices[edge]!;
      if (neighbor <= cell) {
        continue;
      }
      edgeCellI[edgeIndex] = cell;
      edgeCellJ[edgeIndex] = neighbor;
      edgeSqrtAreaProduct[edgeIndex] = Math.sqrt(areas[cell]! * areas[neighbor]!);
      edgeIndex += 1;
    }
  }

  // Covering radius: the farthest point of a spherical
  // triangle from its vertices is its circumcentre.
  let coveringRadiusChord = 0;
  for (let offset = 0; offset < triangles.length; offset += 3) {
    const a = triangles[offset]! * 3;
    const b = triangles[offset + 1]! * 3;
    const c = triangles[offset + 2]! * 3;
    const abx = vertices[b]! - vertices[a]!;
    const aby = vertices[b + 1]! - vertices[a + 1]!;
    const abz = vertices[b + 2]! - vertices[a + 2]!;
    const acx = vertices[c]! - vertices[a]!;
    const acy = vertices[c + 1]! - vertices[a + 1]!;
    const acz = vertices[c + 2]! - vertices[a + 2]!;
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const inverseLength = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
    nx *= inverseLength;
    ny *= inverseLength;
    nz *= inverseLength;
    if (nx * vertices[a]! + ny * vertices[a + 1]! + nz * vertices[a + 2]! < 0) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    const dx = vertices[a]! - nx;
    const dy = vertices[a + 1]! - ny;
    const dz = vertices[a + 2]! - nz;
    const chord = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (chord > coveringRadiusChord) {
      coveringRadiusChord = chord;
    }
  }

  return {
    n,
    cellCount: vertexCount,
    positions,
    lat,
    lon,
    neighborOffsets: adjacency.offsets,
    neighborIndices: adjacency.indices,
    areas,
    triangles,
    meanSpacing: Math.sqrt((4 * Math.PI) / vertexCount),
    edgeCellI,
    edgeCellJ,
    edgeSqrtAreaProduct,
    neighborChordLength,
    coveringRadiusChord,
  };
}

export function findNearestCell(
  grid: SphereGrid,
  x: number,
  y: number,
  z: number,
  hint?: number,
): number {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new RangeError('Query direction must contain finite values');
  }
  if (x === 0 && y === 0 && z === 0) {
    throw new RangeError('Query direction must not be the zero vector');
  }

  let cell = hint ?? 0;
  if (!Number.isInteger(cell) || cell < 0 || cell >= grid.cellCount) {
    throw new RangeError('Hint must be a valid cell index');
  }

  while (true) {
    const offset = cell * 3;
    let bestCell = cell;
    let bestDot =
      grid.positions[offset]! * x +
      grid.positions[offset + 1]! * y +
      grid.positions[offset + 2]! * z;
    for (
      let neighborOffset = grid.neighborOffsets[cell]!;
      neighborOffset < grid.neighborOffsets[cell + 1]!;
      neighborOffset += 1
    ) {
      const neighbor = grid.neighborIndices[neighborOffset]!;
      const positionOffset = neighbor * 3;
      const dot =
        grid.positions[positionOffset]! * x +
        grid.positions[positionOffset + 1]! * y +
        grid.positions[positionOffset + 2]! * z;
      if (dot > bestDot) {
        bestDot = dot;
        bestCell = neighbor;
      }
    }
    if (bestCell === cell) {
      return cell;
    }
    cell = bestCell;
  }
}
