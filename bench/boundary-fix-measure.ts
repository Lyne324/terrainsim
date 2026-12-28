// Before/after measurement for the initial plate-boundary fix
// (G1 landmass-move fill guard + rebalance safety valve).
// Usage:
//   npx tsx bench/boundary-fix-measure.ts <label> <out.json> [imageDir]
// Measures, at the default configuration, n=6 and n=7 seeds
// 1-100: boundary-cell fraction, max boundary complexity,
// max plate-area deviation, internal continental boundary
// pairs (default and integrity 0, for the integrity effect),
// and generateInitialState wall time (default config only).
// With imageDir, also renders n=7 seed 1/17/18 plate maps as
// n7-seed<seed>-<label>.png (same rendering as
// bench/diag-boundary.ts). Also hashes a manual-ID-layer
// regeneration so before/after runs can prove manual layers
// are unchanged.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zlibSync } from 'fflate';
import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
  type GeneratedInitialState,
  type InitialGenerationConfig,
} from '../src/core/init/index.ts';

const label = process.argv[2] ?? 'run';
const outPath = process.argv[3] ?? 'boundary-fix-measure.json';
const imageDir = process.argv[4];

const CONFIG = DEFAULT_INITIAL_GENERATION_CONFIG;
const ZERO_CONFIG: InitialGenerationConfig = {
  ...CONFIG,
  initial: {
    ...CONFIG.initial,
    plates: { ...CONFIG.initial.plates, continentIntegrity: 0 },
  },
};

interface Row {
  n: number;
  seed: number;
  plateCount: number;
  boundaryFraction: number;
  maxComplexity: number;
  maxAreaDeviation: number;
  internalPairs: number;
  internalPairsZero: number;
  generationMs: number;
}

function metrics(
  grid: SphereGrid,
  state: GeneratedInitialState,
): {
  boundaryFraction: number;
  maxComplexity: number;
  maxAreaDeviation: number;
  internalPairs: number;
} {
  const plateCells = new Float64Array(state.plateCount);
  const plateBoundary = new Float64Array(state.plateCount);
  const plateAreas = new Float64Array(state.plateCount);
  let totalArea = 0;
  let boundaryCells = 0;
  let internalPairs = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = state.plateId[cell]!;
    plateCells[plate] = plateCells[plate]! + 1;
    plateAreas[plate] = plateAreas[plate]! + grid.areas[cell]!;
    totalArea += grid.areas[cell]!;
    let boundary = false;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbor = grid.neighborIndices[edge]!;
      if (state.plateId[neighbor] !== plate) {
        boundary = true;
        if (
          neighbor > cell &&
          state.crustType[cell] === 1 &&
          state.crustType[neighbor] === 1
        ) {
          internalPairs += 1;
        }
      }
    }
    if (boundary) {
      plateBoundary[plate] = plateBoundary[plate]! + 1;
      boundaryCells += 1;
    }
  }
  let maxComplexity = 0;
  let maxAreaDeviation = 0;
  for (let plate = 0; plate < state.plateCount; plate += 1) {
    maxComplexity = Math.max(
      maxComplexity,
      plateBoundary[plate]! / Math.sqrt(plateCells[plate]!),
    );
    const deviation =
      Math.abs(plateAreas[plate]! / totalArea - state.targetFractions[plate]!) /
      state.targetFractions[plate]!;
    maxAreaDeviation = Math.max(maxAreaDeviation, deviation);
  }
  return {
    boundaryFraction: boundaryCells / grid.cellCount,
    maxComplexity,
    maxAreaDeviation,
    internalPairs,
  };
}

// ---- PNG rendering (copied from bench/diag-boundary.ts) ----

const PALETTE: [number, number, number][] = [
  [230, 25, 75], [60, 180, 75], [255, 225, 25], [0, 130, 200],
  [245, 130, 48], [145, 30, 180], [70, 240, 240], [240, 50, 230],
  [210, 245, 60], [250, 190, 212], [0, 128, 128], [220, 190, 255],
  [170, 110, 40], [255, 250, 200], [128, 0, 0], [170, 255, 195],
  [128, 128, 0], [255, 215, 180], [0, 0, 128], [128, 128, 128],
];

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC_TABLE[index] = value >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  for (let index = 0; index < 4; index += 1) {
    chunk[4 + index] = type.charCodeAt(index);
  }
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

function renderPlateMap(
  grid: SphereGrid,
  state: GeneratedInitialState,
): Uint8Array {
  const width = 1440;
  const height = 720;
  const pixels = new Uint8Array(width * height * 3);
  const plot = (px: number, py: number, r: number, g: number, b: number): void => {
    const x = ((px % width) + width) % width;
    if (py < 0 || py >= height) return;
    const offset = (py * width + x) * 3;
    pixels[offset] = r;
    pixels[offset + 1] = g;
    pixels[offset + 2] = b;
  };
  const toPixel = (lat: number, lon: number): [number, number] => [
    Math.floor(((lon + Math.PI) / (2 * Math.PI)) * width),
    Math.floor(((Math.PI / 2 - lat) / Math.PI) * height),
  ];
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const [cx, cy] = toPixel(grid.lat[cell]!, grid.lon[cell]!);
    const color = PALETTE[state.plateId[cell]! % PALETTE.length]!;
    const scale = state.crustType[cell] === 1 ? 1 : 0.42;
    const halfWidth = Math.min(
      8,
      Math.max(1, Math.ceil(1 / Math.max(0.15, Math.cos(grid.lat[cell]!)))),
    );
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -halfWidth; dx <= halfWidth; dx += 1) {
        plot(
          cx + dx,
          cy + dy,
          Math.round(color[0] * scale),
          Math.round(color[1] * scale),
          Math.round(color[2] * scale),
        );
      }
    }
  }
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    let boundary = false;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      if (state.plateId[grid.neighborIndices[edge]!] !== state.plateId[cell]) {
        boundary = true;
        break;
      }
    }
    if (!boundary) continue;
    const [cx, cy] = toPixel(grid.lat[cell]!, grid.lon[cell]!);
    plot(cx, cy, 10, 10, 10);
  }
  for (let plate = 0; plate < state.plateCount; plate += 1) {
    const x = state.seedPositions[plate * 3]!;
    const y = state.seedPositions[plate * 3 + 1]!;
    const z = state.seedPositions[plate * 3 + 2]!;
    const [cx, cy] = toPixel(Math.asin(z), Math.atan2(y, x));
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        if (Math.abs(dx) + Math.abs(dy) <= 2) plot(cx + dx, cy + dy, 255, 255, 255);
      }
    }
  }
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let row = 0; row < height; row += 1) {
    raw.set(
      pixels.subarray(row * width * 3, (row + 1) * width * 3),
      row * (1 + width * 3) + 1,
    );
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlibSync(raw, { level: 6 })),
    pngChunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}

// FNV-1a 64-bit over plateId/crustType/thickness/omega0 bytes.
function hashState(state: GeneratedInitialState): string {
  let hash = 14695981039346656037n;
  const prime = 1099511628211n;
  const mask = (1n << 64n) - 1n;
  for (const array of [
    state.plateId,
    state.crustType,
    state.thickness,
    state.omega0,
  ]) {
    const bytes = new Uint8Array(
      array.buffer,
      array.byteOffset,
      array.byteLength,
    );
    for (let index = 0; index < bytes.length; index += 1) {
      hash = ((hash ^ BigInt(bytes[index]!)) * prime) & mask;
    }
  }
  return hash.toString(16).padStart(16, '0');
}

const startedAt = Date.now();
const rows: Row[] = [];
for (const n of [6, 7]) {
  const grid = createSphereGrid(n);
  // Warmup so generation times are not first-call JIT costs.
  generateInitialState(grid, CONFIG, 999);
  for (let seed = 1; seed <= 100; seed += 1) {
    const t0 = performance.now();
    const state = generateInitialState(grid, CONFIG, seed);
    const generationMs = performance.now() - t0;
    const m = metrics(grid, state);
    const zero = generateInitialState(grid, ZERO_CONFIG, seed);
    const mz = metrics(grid, zero);
    rows.push({
      n,
      seed,
      plateCount: state.plateCount,
      boundaryFraction: m.boundaryFraction,
      maxComplexity: m.maxComplexity,
      maxAreaDeviation: m.maxAreaDeviation,
      internalPairs: m.internalPairs,
      internalPairsZero: mz.internalPairs,
      generationMs,
    });
    if (seed % 20 === 0) {
      console.log(
        `progress label=${label} n=${n} seed=${seed}/100 elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`,
      );
    }
  }
}

// Manual ID layer: take a fixed layer (n=6 seed 1 integrity 0
// shapes, which the fix must not change) and regenerate with
// it as the authoritative manual layer under default config.
const grid6 = createSphereGrid(6);
const layerSource = generateInitialState(grid6, ZERO_CONFIG, 1);
const manualState = generateInitialState(grid6, CONFIG, 1, {
  plateId: new Uint16Array(layerSource.plateId),
});
const manualHash = hashState(manualState);
let manualDiffCells = 0;
for (let cell = 0; cell < grid6.cellCount; cell += 1) {
  if (manualState.plateId[cell] !== layerSource.plateId[cell]) {
    manualDiffCells += 1;
  }
}
console.log(
  `manual layer hash=${manualHash} diffCellsVsLayer=${manualDiffCells}`,
);

if (imageDir !== undefined) {
  mkdirSync(imageDir, { recursive: true });
  const grid7 = createSphereGrid(7);
  for (const seed of [1, 17, 18]) {
    const state = generateInitialState(grid7, CONFIG, seed);
    const file = `n7-seed${seed}-${label}.png`;
    writeFileSync(join(imageDir, file), renderPlateMap(grid7, state));
    const m = metrics(grid7, state);
    console.log(
      `image ${file} boundary%=${(m.boundaryFraction * 100).toFixed(2)} maxComplexity=${m.maxComplexity.toFixed(2)} maxAreaDev=${m.maxAreaDeviation.toFixed(3)}`,
    );
  }
}

writeFileSync(
  outPath,
  JSON.stringify({ label, manualHash, manualDiffCells, rows }, null, 1),
);
console.log(
  `done label=${label} rows=${rows.length} elapsed=${Math.round((Date.now() - startedAt) / 1000)}s out=${outPath}`,
);
