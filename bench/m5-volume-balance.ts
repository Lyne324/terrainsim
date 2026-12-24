// M5 stage (5) C: continental volume balance by step
// section. Before/after each section, the world-field
// continental volume (continental cells: thickness x area)
// is measured and the difference attributed to that
// section, so samples are never double-counted and the
// section contributions sum to the actual change.
// Usage: npx tsx bench/m5-volume-balance.ts

import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  CRUST_CONTINENTAL,
  createSimState,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';

function continentalVolumeKm3(state: SimState): number {
  const { grid, fields, config } = state;
  let volume = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      volume +=
        fields.thickness[cell]! * grid.areas[cell]! * config.radiusKm ** 2;
    }
  }
  return volume;
}

const grid = createSphereGrid(6);
console.log('# M5 stage (5) continental volume balance by section');
console.log('n=6, 300 steps, alpha=1, events on; % of initial volume');
for (const seed of [1, 2, 3]) {
  const state = createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed),
    grid,
    { motionAlpha: 1 },
    seed,
  );
  const initialVolume = continentalVolumeKm3(state);
  let previous = initialVolume;
  const contributions = new Map<string, number>();
  state.sectionObserver = (observed, section) => {
    const volume = continentalVolumeKm3(observed);
    contributions.set(
      section,
      (contributions.get(section) ?? 0) + (volume - previous),
    );
    previous = volume;
  };
  for (let step = 0; step < 300; step += 1) stepSimulation(state);
  state.sectionObserver = null;
  const finalVolume = continentalVolumeKm3(state);
  let sum = 0;
  for (const value of contributions.values()) sum += value;
  const actual = finalVolume - initialVolume;
  console.log(`\n## seed ${seed}`);
  console.log('| section | % of initial |');
  console.log('| --- | ---: |');
  for (const [section, value] of [...contributions.entries()].sort(
    (a, b) => b[1] - a[1],
  )) {
    console.log(
      `| ${section} | ${((value / initialVolume) * 100).toFixed(2)} |`,
    );
  }
  console.log(
    `| **sum of sections** | **${((sum / initialVolume) * 100).toFixed(2)}** |`,
  );
  console.log(
    `| **actual change** | **${((actual / initialVolume) * 100).toFixed(2)}** |`,
  );
  console.log(
    `closure error: ${(((sum - actual) / initialVolume) * 100).toFixed(4)}% of initial`,
  );
}
