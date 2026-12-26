// M5 stage (5) B-d (spec 5.6d): 10 seeds, n=6, 1000 Myr.
// Per seed: supercontinent assembly (largest landmass >=
// 60% of all land) and later breakup, rift and
// collision-lock counts, and how far rift eligibility got
// (continental fraction > 40%, speed < 1 cm/yr while so,
// stagnation timer reaching 100 Myr).
// Usage: npx tsx bench/m5-supercontinent.ts \
//   [--min-contact-km 2000] [--seed-from 1] [--seed-to 10]

import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  CRUST_CONTINENTAL,
  EVENT_COLLISION_LOCK,
  EVENT_CONTINENTAL_RIFT,
  createSimState,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';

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

let minContactKm = 0;
let seedFrom = 1;
let seedTo = 10;
for (let index = 2; index < process.argv.length; index += 1) {
  const key = process.argv[index]!;
  const value = Number(process.argv[index + 1]);
  if (key === '--min-contact-km') minContactKm = value;
  else if (key === '--seed-from') seedFrom = value;
  else if (key === '--seed-to') seedTo = value;
  else throw new Error(`Unknown argument: ${key}`);
  index += 1;
}

const grid = createSphereGrid(6);
console.log(
  `# M5 5.6d supercontinent cycle (n=6, 1000 Myr, alpha=1, ` +
    `collisionLockMinContactKm=${minContactKm})`,
);
console.log(
  '| seed | initial >=60% | assembled (step) | breakup after (step) | rifts | locks | plates>40% cont | +speed<1 | timer>=100 | plates end | land% end | clamp steps |',
);
console.log(
  '| ---: | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
);
let cycles = 0;
for (let seed = seedFrom; seed <= seedTo; seed += 1) {
  const state = createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed),
    grid,
    { motionAlpha: 1, collisionLockMinContactKm: minContactKm },
    seed,
  );
  const initialAssembled = largestLandmassFraction(state) >= 0.6;
  let assembledStep = initialAssembled ? 0 : -1;
  let breakupStep = -1;
  const everContinentRich = new Set<number>();
  const everSlowRich = new Set<number>();
  const everTimerFull = new Set<number>();
  for (let step = 1; step <= 1000; step += 1) {
    stepSimulation(state);
    // Rift eligibility tracking (every step).
    const { fields, plates, config } = state;
    const areas = new Float64Array(plates.capacity);
    const continental = new Float64Array(plates.capacity);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const plate = fields.plateId[cell]!;
      areas[plate] = areas[plate]! + grid.areas[cell]!;
      if (fields.crustType[cell] === CRUST_CONTINENTAL) {
        continental[plate] = continental[plate]! + grid.areas[cell]!;
      }
    }
    for (let plate = 0; plate < plates.count; plate += 1) {
      if (plates.active[plate] !== 1 || areas[plate] === 0) continue;
      const fraction = continental[plate]! / areas[plate]!;
      if (fraction > config.riftContinentalAreaFractionMin) {
        everContinentRich.add(plate);
        const offset = plate * 3;
        const speed =
          (Math.hypot(
            plates.omega[offset]!,
            plates.omega[offset + 1]!,
            plates.omega[offset + 2]!,
          ) *
            config.radiusKm) /
          config.kmPerMyrPerCmYr;
        if (speed < config.riftMaxSpeedCmYr) everSlowRich.add(plate);
      }
      if (state.riftStagnationMyr[plate]! >= config.riftStagnationDurationMyr) {
        everTimerFull.add(plate);
      }
    }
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
  if (assembledStep > 0 && breakupStep > assembledStep) cycles += 1;
  let landArea = 0;
  let totalArea = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    totalArea += grid.areas[cell]!;
    if (state.fields.elevation[cell]! > state.seaLevelM) {
      landArea += grid.areas[cell]!;
    }
  }
  console.log(
    `| ${seed} | ${initialAssembled ? 'yes' : 'no'} | ${assembledStep >= 0 ? assembledStep : '-'} | ${breakupStep >= 0 ? breakupStep : '-'} | ${rifts} | ${locks} | ${everContinentRich.size} | ${everSlowRich.size} | ${everTimerFull.size} | ${state.plates.activeCount} | ${((landArea / totalArea) * 100).toFixed(2)} | ${state.diagnostics.seaLevelClampedCount} |`,
  );
}
console.log(
  `\nassembly+breakup cycles (excluding initial): ${cycles}/${seedTo - seedFrom + 1}`,
);
