// M5 stage (1) motion diagnostics: run generated worlds with
// the force balance on (alpha = 1, no events yet) and report
// per-plate maximum surface speeds over time, velocity-change
// limiter activations, singular resistance matrices, non-finite
// values, and the forces profiler section average.
// Usage:
//   npx tsx bench/m5-motion-diagnostics.ts [--n 6] [--steps 300]
//     [--seeds 1,2,3] [--alpha 1]
// Output is Markdown tables plus one summary line per seed.

import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import { createSimState, stepSimulation } from '../src/core/sim.ts';

interface Options {
  n: number;
  steps: number;
  seeds: number[];
  alpha: number;
}

function readOptions(args: string[]): Options {
  const options: Options = { n: 6, steps: 300, seeds: [1, 2, 3], alpha: 1 };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    const value = args[index + 1];
    if (value === undefined) {
      throw new Error(`Missing value for ${key}`);
    }
    if (key === '--n') options.n = Number(value);
    else if (key === '--steps') options.steps = Number(value);
    else if (key === '--alpha') options.alpha = Number(value);
    else if (key === '--seeds') {
      options.seeds = value.split(',').map((part) => Number(part));
    } else {
      throw new Error(`Unknown argument: ${key}`);
    }
    index += 1;
  }
  if (
    !Number.isInteger(options.n) ||
    !Number.isInteger(options.steps) ||
    options.steps < 1 ||
    options.seeds.some((seed) => !Number.isInteger(seed)) ||
    !(options.alpha >= 0 && options.alpha <= 1)
  ) {
    throw new RangeError('Invalid options');
  }
  return options;
}

const options = readOptions(process.argv.slice(2));
const grid = createSphereGrid(options.n);

for (const seed of options.seeds) {
  const initial = generateInitialState(
    grid,
    DEFAULT_INITIAL_GENERATION_CONFIG,
    seed,
  );
  const state = createSimState(
    initial,
    grid,
    { motionAlpha: options.alpha },
    seed,
  );
  const plateCount = state.plates.count;
  const speedCmYr = (plate: number): number => {
    const offset = plate * 3;
    const norm = Math.hypot(
      state.plates.omega[offset]!,
      state.plates.omega[offset + 1]!,
      state.plates.omega[offset + 2]!,
    );
    return (norm * state.config.radiusKm) / state.config.kmPerMyrPerCmYr;
  };
  const rows: string[] = [];
  const record = (step: number): void => {
    const speeds: string[] = [];
    for (let plate = 0; plate < plateCount; plate += 1) {
      speeds.push(speedCmYr(plate).toFixed(2));
    }
    rows.push(`| ${step} | ${speeds.join(' | ')} |`);
  };
  record(0);
  let limitedTotal = 0;
  let cappedTotal = 0;
  let singularTotal = 0;
  let nonFinite = 0;
  let maxSpeed = 0;
  for (let step = 1; step <= options.steps; step += 1) {
    stepSimulation(state);
    limitedTotal += state.diagnostics.motionVelocityChangeLimitedCount;
    cappedTotal += state.diagnostics.motionVelocityTargetCappedCount;
    singularTotal += state.diagnostics.motionSingularResistanceCount;
    for (let plate = 0; plate < plateCount; plate += 1) {
      const speed = speedCmYr(plate);
      if (!Number.isFinite(speed)) {
        nonFinite += 1;
      } else {
        maxSpeed = Math.max(maxSpeed, speed);
      }
    }
    if (step % 100 === 0 || step === options.steps) {
      record(step);
    }
  }
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (
      !Number.isFinite(state.fields.elevation[cell]!) ||
      !Number.isFinite(state.fields.thickness[cell]!) ||
      !Number.isFinite(state.fields.volcanic[cell]!) ||
      !Number.isFinite(state.fields.sediment[cell]!)
    ) {
      nonFinite += 1;
    }
  }
  // Final plate areas and equilibrium speeds: a plate whose
  // omega_eq is far above its current speed is being driven
  // hard relative to its basal-drag resistance (small or
  // elongated plates), which the per-step limiter only slows.
  const areaFraction = new Float64Array(plateCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = state.fields.plateId[cell]!;
    if (plate < plateCount) {
      areaFraction[plate] =
        areaFraction[plate]! + grid.areas[cell]! / (4 * Math.PI);
    }
  }
  const eqSpeeds: string[] = [];
  const areas: string[] = [];
  for (let plate = 0; plate < plateCount; plate += 1) {
    const offset = plate * 3;
    const eqNorm = Math.hypot(
      state.work.plateOmegaEq[offset]!,
      state.work.plateOmegaEq[offset + 1]!,
      state.work.plateOmegaEq[offset + 2]!,
    );
    eqSpeeds.push(
      ((eqNorm * state.config.radiusKm) / state.config.kmPerMyrPerCmYr).toFixed(
        2,
      ),
    );
    areas.push((areaFraction[plate]! * 100).toFixed(2));
  }
  const forces = state.profiler
    .report()
    .find((entry) => entry.name === 'forces');
  const header = Array.from(
    { length: plateCount },
    (_unused, plate) => `P${plate}`,
  ).join(' | ');
  console.log(
    `## seed ${seed} (n=${options.n}, alpha=${options.alpha}, plates=${plateCount})`,
  );
  console.log('');
  console.log(`| step | ${header} |`);
  console.log(`| ---: | ${'---: | '.repeat(plateCount)}`);
  for (const row of rows) {
    console.log(row);
  }
  console.log('');
  console.log(
    `seed ${seed}: limited=${limitedTotal} plate-steps, ` +
      `targetCapped=${cappedTotal} plate-steps, ` +
      `singular=${singularTotal}, nonFinite=${nonFinite}, ` +
      `maxSpeed=${maxSpeed.toFixed(2)} cm/yr, ` +
      `forces=${forces ? forces.averageMs.toFixed(3) : 'n/a'} ms/step ` +
      `(max ${forces ? forces.maxMs.toFixed(3) : 'n/a'})`,
  );
  console.log(`final area %: ${areas.join(' | ')}`);
  console.log(`final omega_eq cm/yr: ${eqSpeeds.join(' | ')}`);
  console.log('');
}
