// M7 stage A exports (spec 9.4, 9.7e/f): 16-bit PNG
// round-trip error at n=7 4096x2048 (smooth terrain
// criterion, generated terrain measured), RAW, colour
// images in every projection, GLB vertex count = cell
// count and Three.js GLTFLoader readability, OBJ, cell
// CSV/JSON, plate-info JSON, progress and cancellation.

import { unzlibSync } from 'fflate';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { describe, expect, it } from 'vitest';
import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  ExportCancelledError,
  exportCellsCsv,
  exportCellsJson,
  exportColorImage,
  exportGlb,
  exportHeightmapPng16,
  exportHeightmapRaw,
  exportObj,
  exportPlateInfoJson,
} from '../src/io/export.ts';
import type { PlaybackFrame } from '../src/playback/frame.ts';
import type { ExportSnapshot } from '../src/worker/protocol.ts';

function makeSnapshot(
  grid: SphereGrid,
  elevationM: Float32Array,
): ExportSnapshot {
  const cellCount = grid.cellCount;
  const plateId = new Uint16Array(cellCount);
  const crustType = new Uint8Array(cellCount);
  for (let cell = 0; cell < cellCount; cell += 1) {
    plateId[cell] = cell % 3;
    crustType[cell] = elevationM[cell]! > 0 ? 1 : 0;
  }
  return {
    step: 12,
    timeMyr: 12,
    seaLevelM: 0,
    radiusKm: 6371,
    subdivision: grid.n,
    elevationM,
    plateId,
    crustType,
    thicknessKm: new Float32Array(cellCount).fill(20),
    ageMyr: new Float32Array(cellCount).fill(50),
    volcanicKm: new Float32Array(cellCount),
    sedimentKm: new Float32Array(cellCount),
    boundaryType: new Uint8Array(cellCount),
    plates: [0, 1, 2].map((plateIdValue) => ({
      plateId: plateIdValue,
      active: true,
      omega: [0.001 * (plateIdValue + 1), 0, 0.002] as [number, number, number],
      quaternion: [0, 0, 0, 1] as [number, number, number, number],
      areaFraction: 1 / 3,
      areaKm2: 1e8,
      continentFraction: 0.3,
      cellCount: Math.floor(cellCount / 3),
    })),
    events: [
      {
        type: 1,
        timeMyr: 5,
        position: [1, 0, 0],
        plateA: 0,
        plateB: 1,
        plateNew: -1,
      },
    ],
    hotspots: {
      count: 0,
      position: new Float64Array(0),
      strength: new Float64Array(0),
    },
  };
}

function smoothElevation(grid: SphereGrid): Float32Array {
  const elevation = new Float32Array(grid.cellCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const x = grid.positions[cell * 3]!;
    const y = grid.positions[cell * 3 + 1]!;
    const z = grid.positions[cell * 3 + 2]!;
    elevation[cell] =
      1800 * z +
      1200 * x * y -
      800 * x +
      1800 * Math.exp(-((x - 0.5) ** 2 + (y - 0.2) ** 2 + (z - 0.3) ** 2) * 3);
  }
  return elevation;
}

/** Minimal 16-bit grayscale PNG decoder (filter 0 rows),
 * standing in for the stage B importer. */
function decodePng16(png: Uint8Array): {
  width: number;
  height: number;
  samples: Uint16Array;
} {
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat: Uint8Array[] = [];
  while (offset < png.length) {
    const length = new DataView(png.buffer, png.byteOffset + offset).getUint32(
      0,
    );
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      const view = new DataView(data.buffer, data.byteOffset);
      width = view.getUint32(0);
      height = view.getUint32(4);
      expect(data[8]).toBe(16); // bit depth
      expect(data[9]).toBe(0); // grayscale
    }
    if (type === 'IDAT') idat.push(data);
    offset += 12 + length;
  }
  const joined = new Uint8Array(
    idat.reduce((sum, chunk) => sum + chunk.length, 0),
  );
  let joinedOffset = 0;
  for (const chunk of idat) {
    joined.set(chunk, joinedOffset);
    joinedOffset += chunk.length;
  }
  const raw = unzlibSync(joined);
  const samples = new Uint16Array(width * height);
  for (let row = 0; row < height; row += 1) {
    const rowOffset = row * (1 + width * 2);
    expect(raw[rowOffset]).toBe(0);
    for (let column = 0; column < width; column += 1) {
      samples[row * width + column] =
        (raw[rowOffset + 1 + column * 2]! << 8) |
        raw[rowOffset + 2 + column * 2]!;
    }
  }
  return { width, height, samples };
}

/** Bilinear sample at each cell, as the stage B importer
 * will (spec 9.5), returning round-trip error statistics. */
function roundTripErrors(
  grid: SphereGrid,
  elevationM: Float32Array,
  decoded: { width: number; height: number; samples: Uint16Array },
  minM: number,
  maxM: number,
): { max: number; mean: number; over50: number } {
  const { width, height, samples } = decoded;
  let max = 0;
  let sum = 0;
  let over50 = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const fx = ((grid.lon[cell]! + Math.PI) / (2 * Math.PI)) * width - 0.5;
    const fy = ((Math.PI / 2 - grid.lat[cell]!) / Math.PI) * height - 0.5;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = fx - x0;
    const ty = fy - y0;
    const sample = (x: number, y: number): number => {
      const cx = ((x % width) + width) % width;
      const cy = Math.max(0, Math.min(height - 1, y));
      return samples[cy * width + cx]!;
    };
    const value =
      (sample(x0, y0) * (1 - tx) + sample(x0 + 1, y0) * tx) * (1 - ty) +
      (sample(x0, y0 + 1) * (1 - tx) + sample(x0 + 1, y0 + 1) * tx) * ty;
    const back = minM + (value / 65535) * (maxM - minM);
    const error = Math.abs(back - elevationM[cell]!);
    if (error > max) max = error;
    sum += error;
    if (error > 50) over50 += 1;
  }
  return { max, mean: sum / grid.cellCount, over50 };
}

describe('16-bit PNG heightmap (9.7e)', () => {
  it('round-trip error within 50 m at n=7, 4096x2048 (smooth terrain)', async () => {
    const grid = createSphereGrid(7);
    const elevation = smoothElevation(grid);
    const { png, metadata } = await exportHeightmapPng16(
      grid,
      makeSnapshot(grid, elevation),
      { width: 4096, height: 2048 },
    );
    expect(metadata.elevationMinM).toBe(-11000);
    expect(metadata.elevationMaxM).toBe(9000);
    const decoded = decodePng16(png);
    expect(decoded.width).toBe(4096);
    expect(decoded.height).toBe(2048);
    const errors = roundTripErrors(grid, elevation, decoded, -11000, 9000);
    console.log(
      `PNG16 smooth round trip: max ${errors.max.toFixed(2)} m, mean ${errors.mean.toFixed(3)} m`,
    );
    expect(errors.max).toBeLessThanOrEqual(50);
  }, 180_000);

  it('generated initial terrain round trip is measured and reported', async () => {
    const grid = createSphereGrid(7);
    const initial = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      1,
    );
    const { png } = await exportHeightmapPng16(
      grid,
      makeSnapshot(grid, initial.elevationM),
      { width: 4096, height: 2048 },
    );
    const errors = roundTripErrors(
      grid,
      initial.elevationM,
      decodePng16(png),
      -11000,
      9000,
    );
    console.log(
      `PNG16 generated-terrain round trip: max ${errors.max.toFixed(2)} m, mean ${errors.mean.toFixed(3)} m, cells over 50 m: ${errors.over50}/${grid.cellCount}`,
    );
    // Spec 9.7e states the 50 m target for smooth
    // terrain; generated terrain is reported above and
    // held to the same bound here as a regression guard.
    expect(errors.max).toBeLessThanOrEqual(50);
  }, 180_000);
});

describe('RAW and colour exports', () => {
  it('writes Int16 and Float32 RAW with metadata', async () => {
    const grid = createSphereGrid(5);
    const snapshot = makeSnapshot(grid, smoothElevation(grid));
    const int16 = await exportHeightmapRaw(grid, snapshot, {
      width: 512,
      height: 256,
      dataType: 'int16',
    });
    expect(int16.raw.byteLength).toBe(512 * 256 * 2);
    expect(int16.metadata.dataType).toBe('int16');
    expect(int16.metadata.byteOrder).toBe('little-endian');
    const float32 = await exportHeightmapRaw(grid, snapshot, {
      width: 512,
      height: 256,
      dataType: 'float32',
    });
    expect(float32.raw.byteLength).toBe(512 * 256 * 4);
    const view = new DataView(
      float32.raw.buffer,
      float32.raw.byteOffset,
      float32.raw.byteLength,
    );
    expect(Number.isFinite(view.getFloat32(0, true))).toBe(true);
  });

  it('renders every layer and projection as a colour image', async () => {
    const grid = createSphereGrid(5);
    const snapshot = makeSnapshot(grid, smoothElevation(grid));
    for (const projection of [
      'equirectangular',
      'robinson',
      'mollweide',
      'orthographic',
    ] as const) {
      const { rgba, png } = await exportColorImage(grid, snapshot, {
        width: 256,
        height: 128,
        layer: 'thickness',
        projection,
      });
      expect([...png.subarray(1, 4)]).toEqual([80, 78, 71]); // PNG
      const centre = (64 * 256 + 128) * 4;
      expect(rgba[centre + 3]).toBe(255);
      if (projection === 'orthographic') {
        expect(rgba[3]).toBe(0); // corner outside the disc
      }
    }
    for (const layer of [
      'elevation',
      'plateId',
      'crustType',
      'age',
      'boundaryType',
      'volcanic',
      'sediment',
    ] as const) {
      const { rgba } = await exportColorImage(grid, snapshot, {
        width: 64,
        height: 32,
        layer,
      });
      expect(rgba.length).toBe(64 * 32 * 4);
    }
  });
});

describe('mesh exports (9.7f)', () => {
  it('GLB vertex count equals cell count and Three.js loads it', async () => {
    const grid = createSphereGrid(5);
    const snapshot = makeSnapshot(grid, smoothElevation(grid));
    const glb = await exportGlb(grid, snapshot, { exaggeration: 30 });
    expect(new DataView(glb.buffer, glb.byteOffset).getUint32(0, true)).toBe(
      0x46546c67,
    );
    const loader = new GLTFLoader();
    const parsed = await loader.parseAsync(
      glb.buffer.slice(
        glb.byteOffset,
        glb.byteOffset + glb.byteLength,
      ) as ArrayBuffer,
      '',
    );
    let vertexCount = -1;
    let indexCount = -1;
    let hasColor = false;
    parsed.scene.traverse((object) => {
      const mesh = object as {
        isMesh?: boolean;
        geometry?: {
          attributes: Record<string, { count: number }>;
          index: { count: number } | null;
        };
      };
      if (mesh.isMesh && mesh.geometry) {
        vertexCount = mesh.geometry.attributes.position!.count;
        indexCount = mesh.geometry.index?.count ?? -1;
        hasColor = mesh.geometry.attributes.color !== undefined;
      }
    });
    expect(vertexCount).toBe(grid.cellCount);
    expect(indexCount).toBe(grid.triangles.length);
    expect(hasColor).toBe(true);
  });

  it('OBJ has one vertex per cell and one face per triangle', async () => {
    const grid = createSphereGrid(5);
    const obj = await exportObj(
      grid,
      makeSnapshot(grid, smoothElevation(grid)),
      { exaggeration: 30 },
    );
    const lines = obj.split('\n');
    expect(lines.filter((line) => line.startsWith('v '))).toHaveLength(
      grid.cellCount,
    );
    expect(lines.filter((line) => line.startsWith('vn '))).toHaveLength(
      grid.cellCount,
    );
    expect(lines.filter((line) => line.startsWith('f '))).toHaveLength(
      grid.triangles.length / 3,
    );
  });
});

describe('cell and plate data exports', () => {
  it('CSV and JSON carry every cell', async () => {
    const grid = createSphereGrid(5);
    const snapshot = makeSnapshot(grid, smoothElevation(grid));
    const csv = await exportCellsCsv(grid, snapshot);
    const rows = csv.trimEnd().split('\n');
    expect(rows[0]).toContain('latitudeDeg');
    expect(rows).toHaveLength(grid.cellCount + 1);
    const json = JSON.parse(await exportCellsJson(grid, snapshot)) as {
      metadata: { step: number };
      cells: Record<string, unknown>[];
    };
    expect(json.metadata.step).toBe(12);
    expect(json.cells).toHaveLength(grid.cellCount);
    expect(json.cells[0]).toHaveProperty('thicknessKm');
    expect(json.cells[0]).toHaveProperty('ageMyr');
  });

  it('plate info carries per-frame omega/pole/area and events', async () => {
    const grid = createSphereGrid(5);
    const snapshot = makeSnapshot(grid, smoothElevation(grid));
    const frame: PlaybackFrame = {
      step: 0,
      timeMyr: 0,
      seaLevelM: 0,
      elevationM: new Int16Array(grid.cellCount),
      plateIndex: new Uint8Array(grid.cellCount),
      packedTypes: new Uint8Array(grid.cellCount),
      plateIds: new Uint16Array([0]),
      plateActive: new Uint8Array([1]),
      omega: new Float32Array([0, 0, 0.01]),
      quaternion: new Float32Array([0, 0, 0, 1]),
      forceByType: new Float32Array(9),
    };
    const document = JSON.parse(
      await exportPlateInfoJson(grid, snapshot, [frame], snapshot.events),
    ) as {
      history: {
        plates: {
          poleLatitudeDeg: number;
          areaFraction: number;
          maxSurfaceSpeedCmYr: number;
        }[];
      }[];
      exportStep: { plates: unknown[] };
      events: unknown[];
    };
    expect(document.history).toHaveLength(1);
    expect(document.history[0]!.plates[0]!.poleLatitudeDeg).toBeCloseTo(90);
    expect(document.history[0]!.plates[0]!.areaFraction).toBeCloseTo(1, 5);
    expect(document.history[0]!.plates[0]!.maxSurfaceSpeedCmYr).toBeCloseTo(
      (0.01 * 6371) / 10,
    );
    expect(document.exportStep.plates).toHaveLength(3);
    expect(document.events).toHaveLength(1);
  });
});

describe('export progress and cancellation', () => {
  it('reports progress and aborts between chunks when cancelled', async () => {
    const grid = createSphereGrid(6);
    const snapshot = makeSnapshot(grid, smoothElevation(grid));
    const fractions: number[] = [];
    const signal = { cancelled: false };
    await expect(
      exportHeightmapPng16(
        grid,
        snapshot,
        { width: 1024, height: 512 },
        {
          signal,
          onProgress: (fraction) => {
            fractions.push(fraction);
            signal.cancelled = true;
          },
        },
      ),
    ).rejects.toBeInstanceOf(ExportCancelledError);
    expect(fractions.length).toBeGreaterThan(0);
  });
});
