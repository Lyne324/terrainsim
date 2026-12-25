// M5 stage (7): spin factor 0.2 default + keepLandFraction
// sea level. Land fraction / sea level / spin / max speed /
// continental area, plus 5.6a reference speeds and the new
// default golden hash (n=5 seed 1, 50 steps, all defaults).
import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
  generateReferenceInitialState,
  referenceProcessConfig,
} from '../src/core/init/index.ts';
import {
  CRUST_CONTINENTAL,
  computeForces,
  createSimState,
  isLand,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';

function stats(state: SimState): {
  landPct: number;
  contPct: number;
  maxSpeed: number;
  spinEdge: number;
  transEdge: number;
} {
  const { grid, fields, plates, config } = state;
  let land = 0;
  let cont = 0;
  let total = 0;
  const centre = new Float64Array(plates.capacity * 3);
  const area = new Float64Array(plates.capacity);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const a = grid.areas[cell]!;
    total += a;
    if (isLand(state, fields.elevation[cell]!)) land += a;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) cont += a;
    const plate = fields.plateId[cell]!;
    area[plate] = area[plate]! + a;
    const s = cell * 3;
    const t = plate * 3;
    centre[t] = centre[t]! + grid.positions[s]! * a;
    centre[t + 1] = centre[t + 1]! + grid.positions[s + 1]! * a;
    centre[t + 2] = centre[t + 2]! + grid.positions[s + 2]! * a;
  }
  const toCmYr = config.radiusKm / config.kmPerMyrPerCmYr;
  let maxSpeed = 0;
  let spinWeighted = 0;
  let transWeighted = 0;
  for (let plate = 0; plate < plates.count; plate += 1) {
    if (plates.active[plate] !== 1 || area[plate] === 0) continue;
    const t = plate * 3;
    const len = Math.hypot(centre[t]!, centre[t + 1]!, centre[t + 2]!);
    const cx = centre[t]! / len;
    const cy = centre[t + 1]! / len;
    const cz = centre[t + 2]! / len;
    const wx = plates.omega[t]!;
    const wy = plates.omega[t + 1]!;
    const wz = plates.omega[t + 2]!;
    const speed = Math.hypot(wx, wy, wz) * toCmYr;
    if (speed > maxSpeed) maxSpeed = speed;
    const spin = wx * cx + wy * cy + wz * cz;
    let sSum = 0;
    let tSum = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (fields.plateId[cell] !== plate) continue;
      const s = cell * 3;
      const x = grid.positions[s]!;
      const y = grid.positions[s + 1]!;
      const z = grid.positions[s + 2]!;
      const a = grid.areas[cell]!;
      const svx = spin * (cy * z - cz * y);
      const svy = spin * (cz * x - cx * z);
      const svz = spin * (cx * y - cy * x);
      const tx = wx - spin * cx;
      const ty = wy - spin * cy;
      const tz = wz - spin * cz;
      const tvx = ty * z - tz * y;
      const tvy = tz * x - tx * z;
      const tvz = tx * y - ty * x;
      sSum += a * (svx * svx + svy * svy + svz * svz);
      tSum += a * (tvx * tvx + tvy * tvy + tvz * tvz);
    }
    spinWeighted += area[plate]! * Math.sqrt(sSum / area[plate]!) * toCmYr;
    transWeighted += area[plate]! * Math.sqrt(tSum / area[plate]!) * toCmYr;
  }
  return {
    landPct: (land / total) * 100,
    contPct: (cont / total) * 100,
    maxSpeed,
    spinEdge: spinWeighted / total,
    transEdge: transWeighted / total,
  };
}

function run(grid: SphereGrid, seed: number, label: string): void {
  const state = createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed),
    grid,
    { motionAlpha: 1 },
    seed,
  );
  console.log(`\n### ${label} (target land ${(state.targetLandFraction * 100).toFixed(2)}%)`);
  console.log('| step | land% | sea level m | spin edge | trans edge | max speed | continental% |');
  console.log('| ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  let s = stats(state);
  console.log(`| 0 | ${s.landPct.toFixed(2)} | ${state.seaLevelM.toFixed(0)} | ${s.spinEdge.toFixed(2)} | ${s.transEdge.toFixed(2)} | ${s.maxSpeed.toFixed(2)} | ${s.contPct.toFixed(2)} |`);
  for (let step = 1; step <= 300; step += 1) {
    stepSimulation(state);
    if (step % 50 === 0) {
      s = stats(state);
      console.log(`| ${step} | ${s.landPct.toFixed(2)} | ${state.seaLevelM.toFixed(0)} | ${s.spinEdge.toFixed(2)} | ${s.transEdge.toFixed(2)} | ${s.maxSpeed.toFixed(2)} | ${s.contPct.toFixed(2)} |`);
    }
  }
  console.log(`sea-level clamped steps: ${state.diagnostics.seaLevelClampedCount}`);
}

console.log('# M5 stage (7)');
const grid6 = createSphereGrid(6);
run(grid6, 1771396682, 'n=6 seed 1771396682');
run(grid6, 1, 'n=6 seed 1');
run(createSphereGrid(7), 1771396682, 'n=7 seed 1771396682');

// 5.6a reference speeds with new defaults.
const ref = createSimState(
  generateReferenceInitialState(grid6),
  grid6,
  referenceProcessConfig(),
  1,
);
console.log('\n### 5.6a reference (spin 0.2, keepLandFraction)');
for (let step = 0; step <= 300; step += 1) {
  if ([0, 20, 50, 100, 200, 300].includes(step)) {
    const { grid, fields, plates, config } = ref;
    const area = new Float64Array(plates.capacity);
    const cont = new Float64Array(plates.capacity);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const plate = fields.plateId[cell]!;
      area[plate] = area[plate]! + grid.areas[cell]!;
      if (fields.crustType[cell] === CRUST_CONTINENTAL) {
        cont[plate] = cont[plate]! + grid.areas[cell]!;
      }
    }
    const toCmYr = config.radiusKm / config.kmPerMyrPerCmYr;
    let contMax = 0;
    let oceanMax = 0;
    for (let plate = 0; plate < plates.count; plate += 1) {
      if (plates.active[plate] !== 1 || area[plate] === 0) continue;
      const t = plate * 3;
      const speed =
        Math.hypot(
          plates.omega[t]!,
          plates.omega[t + 1]!,
          plates.omega[t + 2]!,
        ) * toCmYr;
      if (cont[plate]! / area[plate]! >= 0.35) contMax = Math.max(contMax, speed);
      else oceanMax = Math.max(oceanMax, speed);
    }
    console.log(`step ${step}: continent-carrying max ${contMax.toFixed(2)}, oceanic max ${oceanMax.toFixed(2)} cm/yr, sea level ${ref.seaLevelM.toFixed(0)} m`);
  }
  if (step < 300) stepSimulation(ref);
}

// New default golden hash.
const grid5 = createSphereGrid(5);
const state = createSimState(
  generateInitialState(grid5, DEFAULT_INITIAL_GENERATION_CONFIG, 1),
  grid5,
  {},
  1,
);
computeForces(state);
for (let step = 0; step < 50; step += 1) stepSimulation(state);
const FNV_OFFSET = 14695981039346656037n;
const FNV_PRIME = 1099511628211n;
const MASK_64 = (1n << 64n) - 1n;
function hashBytes(hash: bigint, bytes: Uint8Array): bigint {
  let result = hash;
  for (let i = 0; i < bytes.length; i += 1) {
    result ^= BigInt(bytes[i]!);
    result = (result * FNV_PRIME) & MASK_64;
  }
  return result;
}
function hashArray(hash: bigint, array: ArrayBufferView): bigint {
  return hashBytes(hash, new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
}
const scratch = new DataView(new ArrayBuffer(8));
function hashUint32(hash: bigint, value: number): bigint {
  scratch.setUint32(0, value);
  return hashBytes(hash, new Uint8Array(scratch.buffer, 0, 4));
}
function hashFloat32(hash: bigint, value: number): bigint {
  scratch.setFloat32(0, value);
  return hashBytes(hash, new Uint8Array(scratch.buffer, 0, 4));
}
const { fields, samples } = state;
let hash = FNV_OFFSET;
hash = hashArray(hash, fields.elevation);
hash = hashArray(hash, fields.plateId);
hash = hashArray(hash, fields.crustType);
hash = hashArray(hash, fields.thickness);
hash = hashArray(hash, fields.age);
hash = hashArray(hash, fields.volcanic);
hash = hashArray(hash, fields.sediment);
hash = hashArray(hash, fields.boundaryType);
hash = hashUint32(hash, samples.aliveCount);
for (let index = 0; index < samples.aliveCount; index += 1) {
  const sample = samples.aliveList[index]!;
  hash = hashArray(hash, samples.local.subarray(sample * 3, sample * 3 + 3));
  hash = hashUint32(hash, samples.plate[sample]!);
  hash = hashUint32(hash, samples.crustType[sample]!);
  hash = hashFloat32(hash, samples.thickness[sample]!);
  hash = hashFloat32(hash, samples.age[sample]!);
}
console.log(`\nnew default hash (n=5 seed1 50 steps): ${hash.toString(16).padStart(16, '0')}`);
