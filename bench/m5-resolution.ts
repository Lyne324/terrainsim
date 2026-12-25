// M5 stage (8): n=6 vs n=7 resolution dependence.
// Area-weighted mean speed, torque by type, resistance trace,
// boundary length, continental mean thickness and per-section
// thickness contributions (section observer).
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  CRUST_CONTINENTAL,
  computeForces,
  createSimState,
  isLand,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';

function meanContThickness(state: SimState): number {
  const { grid, fields } = state;
  let sum = 0;
  let area = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.crustType[cell] !== CRUST_CONTINENTAL) continue;
    sum += fields.thickness[cell]! * grid.areas[cell]!;
    area += grid.areas[cell]!;
  }
  return area > 0 ? sum / area : 0;
}

function run(n: number, seed: number): void {
  const grid = createSphereGrid(n);
  const state = createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed),
    grid,
    { motionAlpha: 1 },
    seed,
  );
  const contributions = new Map<string, number>();
  let previous = meanContThickness(state);
  state.sectionObserver = (s, section) => {
    const current = meanContThickness(s);
    contributions.set(
      section,
      (contributions.get(section) ?? 0) + (current - previous),
    );
    previous = current;
  };
  console.log(`\n### n=${n} seed ${seed} (spacing ${(grid.meanSpacing * state.config.radiusKm).toFixed(0)} km)`);
  console.log('| step | mean speed | torque slab/ridge/coll (1e7) | resistance trace (1e7) | boundary km | cont thick km | land% | sea m |');
  console.log('| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |');
  const snapshot = (step: number): void => {
    computeForces(state);
    const { fields, plates, config, work } = state;
    const toCmYr = config.radiusKm / config.kmPerMyrPerCmYr;
    let speedSum = 0;
    let land = 0;
    let total = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const a = grid.areas[cell]!;
      total += a;
      if (isLand(state, fields.elevation[cell]!)) land += a;
      const plate = fields.plateId[cell]!;
      const t = plate * 3;
      const s = cell * 3;
      const x = grid.positions[s]!;
      const y = grid.positions[s + 1]!;
      const z = grid.positions[s + 2]!;
      const vx = plates.omega[t + 1]! * z - plates.omega[t + 2]! * y;
      const vy = plates.omega[t + 2]! * x - plates.omega[t]! * z;
      const vz = plates.omega[t]! * y - plates.omega[t + 1]! * x;
      speedSum += a * Math.hypot(vx, vy, vz) * toCmYr;
    }
    const torque = [0, 0, 0];
    let resistance = 0;
    for (let plate = 0; plate < plates.count; plate += 1) {
      if (plates.active[plate] !== 1) continue;
      for (let type = 0; type < 3; type += 1) {
        const o = plate * 9 + type * 3;
        torque[type] =
          torque[type]! +
          Math.hypot(
            work.plateTorqueByType[o]!,
            work.plateTorqueByType[o + 1]!,
            work.plateTorqueByType[o + 2]!,
          );
      }
      const r = plate * 9;
      resistance +=
        work.plateResistance[r]! +
        work.plateResistance[r + 4]! +
        work.plateResistance[r + 8]!;
    }
    console.log(
      `| ${step} | ${(speedSum / total).toFixed(2)} | ${torque.map((v) => (v / 1e7).toFixed(1)).join('/')} | ${(resistance / 1e7).toFixed(1)} | ${(work.segmentCount * grid.meanSpacing * config.radiusKm).toFixed(0)} | ${meanContThickness(state).toFixed(2)} | ${((land / total) * 100).toFixed(2)} | ${state.seaLevelM.toFixed(0)} |`,
    );
  };
  snapshot(0);
  for (let step = 1; step <= 300; step += 1) {
    stepSimulation(state);
    if (step % 50 === 0) snapshot(step);
  }
  console.log(`sea clamped steps: ${state.diagnostics.seaLevelClampedCount}`);
  console.log('mean continental thickness contributions by section (km, cumulative):');
  for (const [section, value] of [...contributions.entries()].sort(
    (a, b) => a[1] - b[1],
  )) {
    console.log(`- ${section}: ${value.toFixed(3)}`);
  }
}

console.log('# M5 stage (8) resolution diagnostics');
for (const seed of [1771396682, 1]) {
  run(6, seed);
  run(7, seed);
}
