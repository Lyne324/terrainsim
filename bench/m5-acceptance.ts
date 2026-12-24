// M5 stage (5) B-a: reference-configuration plate speeds
// (alpha=1, events on) with continental fractions, for the
// reinterpreted 5.6a judgement.
// Usage: npx tsx bench/m5-acceptance.ts

import { createSphereGrid } from '../src/core/grid.ts';
import {
  generateReferenceInitialState,
  referenceProcessConfig,
} from '../src/core/init/index.ts';
import {
  CRUST_CONTINENTAL,
  createSimState,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';

function plateStats(state: SimState): { speed: number; fraction: number }[] {
  const { grid, fields, plates, config } = state;
  const areas = new Float64Array(plates.capacity);
  const continental = new Float64Array(plates.capacity);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = fields.plateId[cell]!;
    areas[plate] = areas[plate]! + grid.areas[cell]!;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      continental[plate] = continental[plate]! + grid.areas[cell]!;
    }
  }
  const stats: { speed: number; fraction: number }[] = [];
  for (let plate = 0; plate < plates.count; plate += 1) {
    if (plates.active[plate] !== 1) continue;
    const offset = plate * 3;
    const speed =
      (Math.hypot(
        plates.omega[offset]!,
        plates.omega[offset + 1]!,
        plates.omega[offset + 2]!,
      ) *
        config.radiusKm) /
      config.kmPerMyrPerCmYr;
    stats.push({
      speed,
      fraction: areas[plate]! > 0 ? continental[plate]! / areas[plate]! : 0,
    });
  }
  return stats;
}

const grid = createSphereGrid(6);
const state = createSimState(
  generateReferenceInitialState(grid),
  grid,
  referenceProcessConfig(),
  1,
);
console.log('# M5 5.6a reference speeds (cm/yr), alpha=1, events on');
console.log('continent-carrying = continental fraction >= 35% at that step');
for (const target of [0, 20, 50, 100, 200, 300]) {
  while (state.step < target) stepSimulation(state);
  const stats = plateStats(state);
  const names = [
    'Pacific',
    'North America',
    'South America',
    'Eurasia',
    'Africa',
    'India-Australia',
    'Antarctica',
    'Nazca',
  ];
  console.log(`\nstep ${target}:`);
  console.log('| plate | continental % | speed cm/yr |');
  console.log('| --- | ---: | ---: |');
  stats.forEach((entry, index) => {
    console.log(
      `| ${names[index] ?? `plate${index}`} | ${(entry.fraction * 100).toFixed(1)} | ${entry.speed.toFixed(2)} |`,
    );
  });
  const carrying = stats.filter((entry) => entry.fraction >= 0.35);
  const oceanic = stats.filter((entry) => entry.fraction < 0.35);
  console.log(
    `continent-carrying max: ${Math.max(...carrying.map((e) => e.speed), 0).toFixed(2)}, ` +
      `oceanic max: ${Math.max(...oceanic.map((e) => e.speed), 0).toFixed(2)}`,
  );
}
