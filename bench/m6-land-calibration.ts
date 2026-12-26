// M6 diagnostic (no behaviour change, defaults untouched):
// one-round calibration of land-loss parameters.
//
// Compares combinations of three existing config values,
// passed as per-run overrides only:
//   crustDiffusionWritebackRelaxation (--relax)
//   continentalThicknessTransferFraction (--transfer)
//   erosionCoefficientK (--k)
//
// Modes:
//   run     one simulation (initial/final land %, mean
//           continental thickness, continental volume,
//           sea level, clamp steps, plate count), with
//           optional --reference (M5 reference layout) and
//           --image <png> final equirectangular map.
//   orogen  spec 6.9f scenario, identical setup to
//           tests/erosion.test.ts: n=5, 60 km continental
//           cap on one stationary plate, volcanoes off,
//           200 steps; reports max elevation ratio.
//   super   spec 5.6d supercontinent cycle for one seed
//           (n=6, 1000 steps, motionAlpha=1), same
//           definitions as bench/m5-supercontinent.ts.
//
// collisionLockMinContactKm stays at the current default
// (1000) in every mode; sea-level limit and arc
// thickening are not touched.
//
// Usage:
//   npx tsx bench/m6-land-calibration.ts run --n 6 \
//     --seed 1 --steps 500 --relax 0 --transfer 1 \
//     --k 100 [--reference] [--image map.png] \
//     --out result.json
//   npx tsx bench/m6-land-calibration.ts orogen \
//     --relax 0 --transfer 1 --k 100 --out result.json
//   npx tsx bench/m6-land-calibration.ts super \
//     --seed 1 --relax 0 --transfer 1 --k 100 \
//     --out result.json

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
  generateReferenceInitialState,
  referenceProcessConfig,
} from '../src/core/init/index.ts';
import {
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  EVENT_COLLISION_LOCK,
  EVENT_CONTINENTAL_RIFT,
  createSimState,
  stepSimulation,
  type SimInitInput,
  type SimState,
  type SimulationProcessConfig,
} from '../src/core/sim.ts';

const args = process.argv.slice(2);
const mode = args[0] ?? 'run';

function argValue(name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1]! : null;
}
function argNumber(name: string, fallback: number): number {
  const value = argValue(name);
  return value === null ? fallback : Number(value);
}

const relax = argNumber('--relax', 0.75);
const transfer = argNumber('--transfer', 0.25);
const erosionK = argNumber('--k', 300);
const seed = argNumber('--seed', 1);
const out = argValue('--out');

const overrides: Partial<SimulationProcessConfig> = {
  crustDiffusionWritebackRelaxation: relax,
  continentalThicknessTransferFraction: transfer,
  erosionCoefficientK: erosionK,
  collisionLockMinContactKm: 1000,
};

interface Metrics {
  landPct: number;
  contAreaPct: number;
  contMeanThicknessKm: number;
  contVolumeKm3: number;
  seaLevelM: number;
  maxElevationM: number;
  activePlates: number;
}

function metrics(state: SimState): Metrics {
  const { grid, fields, config } = state;
  const radiusSq = config.radiusKm * config.radiusKm;
  let totalArea = 0;
  let landArea = 0;
  let contArea = 0;
  let contVolume = 0;
  let maxElevationM = -Infinity;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const area = grid.areas[cell]!;
    totalArea += area;
    const elevation = fields.elevation[cell]!;
    if (elevation > state.seaLevelM) landArea += area;
    if (elevation > maxElevationM) maxElevationM = elevation;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      contArea += area;
      contVolume += fields.thickness[cell]! * area * radiusSq;
    }
  }
  return {
    landPct: (landArea / totalArea) * 100,
    contAreaPct: (contArea / totalArea) * 100,
    contMeanThicknessKm:
      contArea > 0 ? contVolume / (contArea * radiusSq) : 0,
    contVolumeKm3: contVolume,
    seaLevelM: state.seaLevelM,
    maxElevationM,
    activePlates: state.plates.activeCount,
  };
}

function writeResult(result: Record<string, unknown>, summary: string): void {
  console.log(summary);
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
    console.log(`wrote ${out}`);
  } else {
    console.log(JSON.stringify(result, null, 1));
  }
}

// --- Minimal PNG writer + equirectangular map (diagnostic) ---

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c;
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function writeMapPng(path: string, state: SimState): void {
  const width = 1440;
  const height = 720;
  const splatRadius = state.grid.cellCount > 100000 ? 1 : 2;
  const { grid, fields } = state;
  const rgb = new Uint8Array(width * height * 3);
  for (let index = 0; index < width * height; index += 1) {
    rgb[index * 3] = 10;
    rgb[index * 3 + 1] = 32;
    rgb[index * 3 + 2] = 58;
  }
  const draw = (cell: number, r: number, g: number, b: number): void => {
    const offset = cell * 3;
    const x = grid.positions[offset]!;
    const y = grid.positions[offset + 1]!;
    const z = grid.positions[offset + 2]!;
    const lon = Math.atan2(y, x);
    const lat = Math.asin(Math.min(1, Math.max(-1, z)));
    const px = Math.floor(((lon + Math.PI) / (2 * Math.PI)) * width);
    const py = Math.floor(((Math.PI / 2 - lat) / Math.PI) * height);
    for (let dy = -splatRadius; dy <= splatRadius; dy += 1) {
      const yy = py + dy;
      if (yy < 0 || yy >= height) continue;
      for (let dx = -splatRadius; dx <= splatRadius; dx += 1) {
        if (dx * dx + dy * dy > splatRadius * splatRadius) continue;
        const xx = (px + dx + width) % width;
        const target = (yy * width + xx) * 3;
        rgb[target] = r;
        rgb[target + 1] = g;
        rgb[target + 2] = b;
      }
    }
  };
  for (let pass = 0; pass < 3; pass += 1) {
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const continental = fields.crustType[cell] === CRUST_CONTINENTAL;
      const elevation = fields.elevation[cell]!;
      const land = elevation > state.seaLevelM;
      if (pass === 0 && continental) continue;
      if (pass === 1 && !continental) continue;
      if (pass === 2 && fields.boundaryType[cell] === 0) continue;
      if (pass === 2) {
        draw(cell, 180, 60, 60);
      } else if (!continental) {
        const depth = Math.min(1, Math.max(0, -elevation / 6000));
        draw(
          cell,
          Math.round(42 - 24 * depth),
          Math.round(110 - 62 * depth),
          Math.round(165 - 72 * depth),
        );
      } else if (land) {
        const high = Math.min(1, Math.max(0, elevation / 3000));
        draw(
          cell,
          Math.round(74 + 127 * high),
          Math.round(154 + 26 * high),
          Math.round(79 - 25 * high),
        );
      } else {
        draw(cell, 138, 122, 74);
      }
    }
  }
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    raw[y * (1 + width * 3)] = 0;
    raw.set(
      rgb.subarray(y * width * 3, (y + 1) * width * 3),
      y * (1 + width * 3) + 1,
    );
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, png);
}

// --- Modes ---

function runMode(): void {
  const n = argNumber('--n', 6);
  const steps = argNumber('--steps', 500);
  const reference = args.includes('--reference');
  const image = argValue('--image');
  const grid = createSphereGrid(n);
  const initial = reference
    ? generateReferenceInitialState(grid)
    : generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed);
  const state = createSimState(
    initial,
    grid,
    { ...(reference ? referenceProcessConfig() : {}), ...overrides },
    seed,
  );
  const initialMetrics = metrics(state);
  const startedAt = new Date().toISOString();
  for (let step = 1; step <= steps; step += 1) {
    stepSimulation(state);
  }
  const final = metrics(state);
  if (image) writeMapPng(image, state);
  const volumeChangePct =
    ((final.contVolumeKm3 - initialMetrics.contVolumeKm3) /
      initialMetrics.contVolumeKm3) *
    100;
  writeResult(
    {
      mode,
      n,
      seed,
      steps,
      reference,
      relax,
      transfer,
      erosionK,
      startedAt,
      finishedAt: new Date().toISOString(),
      seaLevelClampedSteps: state.diagnostics.seaLevelClampedCount,
      initial: initialMetrics,
      final,
      landDeltaPoints: final.landPct - initialMetrics.landPct,
      volumeChangePct,
      image,
    },
    `run n=${n} seed=${seed} steps=${steps} ref=${reference} ` +
      `relax=${relax} transfer=${transfer} K=${erosionK} ` +
      `land ${initialMetrics.landPct.toFixed(2)} -> ` +
      `${final.landPct.toFixed(2)}% ` +
      `thick ${final.contMeanThicknessKm.toFixed(2)} km ` +
      `vol ${volumeChangePct.toFixed(2)}% ` +
      `sea ${final.seaLevelM.toFixed(0)} m ` +
      `clamped ${state.diagnostics.seaLevelClampedCount} ` +
      `plates ${final.activePlates}`,
  );
}

function orogenMode(): void {
  // Identical scenario to tests/erosion.test.ts 6.9f test,
  // with the three calibration parameters overridden.
  const grid: SphereGrid = createSphereGrid(5);
  const crustType = new Uint8Array(grid.cellCount);
  const thickness = new Float32Array(grid.cellCount);
  const age = new Float32Array(grid.cellCount);
  const plateId = new Uint16Array(grid.cellCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const x = grid.positions[cell * 3]!;
    plateId[cell] = 0;
    crustType[cell] = x > 0.2 ? CRUST_CONTINENTAL : CRUST_OCEANIC;
    thickness[cell] =
      x <= 0.2 ? 7 : 34 + ((x - 0.2) / 0.8) ** 1.5 * 26;
    age[cell] = 50;
  }
  const init: SimInitInput = {
    crustType,
    thickness,
    age,
    plateId,
    plateCount: 1,
    omega0: new Float64Array(3),
    elevationM: new Float32Array(grid.cellCount),
    boundaryType: new Uint8Array(grid.cellCount),
  };
  const state = createSimState(
    init,
    grid,
    { volcanoEnabled: false, hotspotCount: 0, ...overrides },
    1,
  );
  const initialMaxM = metrics(state).maxElevationM;
  for (let step = 0; step < 200; step += 1) {
    stepSimulation(state);
  }
  const finalMaxM = metrics(state).maxElevationM;
  const ratio = finalMaxM / initialMaxM;
  writeResult(
    {
      mode,
      relax,
      transfer,
      erosionK,
      initialMaxM,
      finalMaxM,
      ratio,
      pass: ratio <= 0.5,
    },
    `orogen relax=${relax} transfer=${transfer} K=${erosionK} ` +
      `max ${initialMaxM.toFixed(0)} -> ${finalMaxM.toFixed(0)} m ` +
      `ratio ${ratio.toFixed(3)} pass=${ratio <= 0.5}`,
  );
}

function largestLandmassFraction(state: SimState): number {
  const { grid, fields } = state;
  const seen = new Uint8Array(grid.cellCount);
  const queue = new Uint32Array(grid.cellCount);
  let totalLand = 0;
  let largest = 0;
  for (let start = 0; start < grid.cellCount; start += 1) {
    if (fields.elevation[start]! <= 0 || seen[start] === 1) continue;
    let head = 0;
    let tail = 0;
    let area = 0;
    queue[tail] = start;
    tail += 1;
    seen[start] = 1;
    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      area += grid.areas[cell]!;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbour = grid.neighborIndices[edge]!;
        if (seen[neighbour] === 0 && fields.elevation[neighbour]! > 0) {
          seen[neighbour] = 1;
          queue[tail] = neighbour;
          tail += 1;
        }
      }
    }
    totalLand += area;
    if (area > largest) largest = area;
  }
  return totalLand > 0 ? largest / totalLand : 0;
}

function superMode(): void {
  const grid = createSphereGrid(6);
  const state = createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed),
    grid,
    { motionAlpha: 1, ...overrides },
    seed,
  );
  const initialAssembled = largestLandmassFraction(state) >= 0.6;
  let assembledStep = initialAssembled ? 0 : -1;
  let breakupStep = -1;
  for (let step = 1; step <= 1000; step += 1) {
    stepSimulation(state);
    if (step % 10 === 0) {
      const assembled = largestLandmassFraction(state) >= 0.6;
      if (assembled && assembledStep < 0) assembledStep = step;
      if (!assembled && assembledStep >= 0 && breakupStep < 0) {
        breakupStep = step;
      }
    }
  }
  let rifts = 0;
  let locks = 0;
  for (let index = 0; index < state.eventLog.count; index += 1) {
    if (state.eventLog.type[index] === EVENT_CONTINENTAL_RIFT) rifts += 1;
    if (state.eventLog.type[index] === EVENT_COLLISION_LOCK) locks += 1;
  }
  const final = metrics(state);
  const cycle = assembledStep > 0 && breakupStep > assembledStep;
  writeResult(
    {
      mode,
      seed,
      relax,
      transfer,
      erosionK,
      initialAssembled,
      assembledStep,
      breakupStep,
      cycle,
      rifts,
      locks,
      final,
      seaLevelClampedSteps: state.diagnostics.seaLevelClampedCount,
    },
    `super seed=${seed} relax=${relax} transfer=${transfer} ` +
      `K=${erosionK} initial=${initialAssembled} ` +
      `assembled=${assembledStep} breakup=${breakupStep} ` +
      `cycle=${cycle} rifts=${rifts} locks=${locks} ` +
      `land ${final.landPct.toFixed(2)}% plates ${final.activePlates} ` +
      `clamped ${state.diagnostics.seaLevelClampedCount}`,
  );
}

if (mode === 'run') runMode();
else if (mode === 'orogen') orogenMode();
else if (mode === 'super') superMode();
else throw new Error(`unknown mode ${mode}; expected run|orogen|super`);
