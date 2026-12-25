// M5 stage (2)/(2b) calibration (spec 5.6a) on the reference
// configuration (n=6, seed 1 by default).
//
// Stage (2b) flow:
// 1. Before/after continent-snap diagnostics at t = 0:
//    (a) each continent's area split across plates,
//    (b) continental-continental convergent segment counts
//        per plate pair,
//    (c) collision-resistance torque contribution per pair.
// 2. Coefficient search over C_rp x C_cr x mu slope. For each
//    combination kappa is chosen to minimise the target-speed
//    metric at t = 0 (omega_eq is proportional to kappa):
//    mean over plates of (log(speed / geometric centre of the
//    target range))^2, with the term 0 inside the range.
//    The top 3 combinations are then run at alpha = 1 for 50
//    steps and re-scored on the actual speeds; the best is
//    adopted (reflect it in defaults manually).
// 3. Speed table of the adopted combination at
//    t = 0, 20, 50, 100, 200, 300 steps.
//
// Usage: npx tsx bench/calibrate.ts [--n 6] [--seed 1]

import { createSphereGrid } from '../src/core/grid.ts';
import {
  REFERENCE_CONTINENT_NAMES,
  REFERENCE_PLATES,
  generateReferenceInitialState,
  referenceContinentIndex,
  referenceProcessConfig,
} from '../src/core/init/index.ts';
import {
  BOUNDARY_CONVERGENT,
  CONVERGENCE_CONTINENTAL_CONTINENTAL,
  computeForces,
  createSimState,
  stepSimulation,
  type SimState,
  type SimulationProcessConfig,
} from '../src/core/sim.ts';

/** Target speed ranges, cm/yr (rough terrestrial values). */
const TARGET_RANGES: readonly (readonly [number, number])[] = [
  [6, 9], // Pacific
  [1, 2.5], // North America
  [1.5, 3], // South America
  [0.5, 2], // Eurasia
  [1, 3], // Africa
  [5, 7], // India-Australia
  [0.5, 1.5], // Antarctica
  [5, 8], // Nazca
];

const SEARCH_RIDGE_PUSH = [0.2, 0.4, 0.6, 0.8, 1.0];
const SEARCH_COLLISION = [0.1, 0.25, 0.5];
const SEARCH_MU_SLOPE = [1, 2, 3];

interface Options {
  n: number;
  seed: number;
}

function readOptions(args: string[]): Options {
  const options: Options = { n: 6, seed: 1 };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index]!;
    const value = args[index + 1];
    if (value === undefined) throw new Error(`Missing value for ${key}`);
    if (key === '--n') options.n = Number(value);
    else if (key === '--seed') options.seed = Number(value);
    else throw new Error(`Unknown argument: ${key}`);
    index += 1;
  }
  if (!Number.isInteger(options.n) || !Number.isInteger(options.seed)) {
    throw new RangeError('Invalid options');
  }
  return options;
}

function formatRow(cells: (string | number)[]): string {
  return `| ${cells.join(' | ')} |`;
}

function omegaSpeeds(values: Float64Array, state: SimState): number[] {
  return Array.from({ length: state.plates.count }, (_, plate) => {
    const offset = plate * 3;
    return (
      (Math.hypot(values[offset]!, values[offset + 1]!, values[offset + 2]!) *
        state.config.radiusKm) /
      state.config.kmPerMyrPerCmYr
    );
  });
}

function plateSpeeds(state: SimState): number[] {
  return omegaSpeeds(state.plates.omega, state);
}

function equilibriumSpeeds(state: SimState): number[] {
  return omegaSpeeds(state.work.plateOmegaEq, state);
}

/** Target metric: mean squared log error, 0 inside the range. */
function targetMetric(speeds: readonly number[]): number {
  let sum = 0;
  speeds.forEach((speed, plate) => {
    const [low, high] = TARGET_RANGES[plate]!;
    if (speed >= low && speed <= high) return;
    const centre = Math.sqrt(low * high);
    const error = Math.log(Math.max(speed, 1e-9) / centre);
    sum += error * error;
  });
  return sum / speeds.length;
}

function targetHits(speeds: readonly number[]): number {
  return speeds.filter((speed, plate) => {
    const [low, high] = TARGET_RANGES[plate]!;
    return speed >= low && speed <= high;
  }).length;
}

/** Kappa minimising the metric for equilibrium speeds at kappa=1. */
function optimalKappa(speedsAtKappaOne: readonly number[]): {
  kappa: number;
  metric: number;
} {
  // Metric is convex in log(kappa); ternary search.
  let low = Math.log(0.01);
  let high = Math.log(1000);
  const metricAt = (logKappa: number): number =>
    targetMetric(speedsAtKappaOne.map((speed) => speed * Math.exp(logKappa)));
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const third = (high - low) / 3;
    if (metricAt(low + third) < metricAt(high - third)) {
      high -= third;
    } else {
      low += third;
    }
  }
  const kappa = Math.exp((low + high) / 2);
  return { kappa, metric: metricAt(Math.log(kappa)) };
}

function referenceState(
  grid: ReturnType<typeof createSphereGrid>,
  seed: number,
  continentSnap: boolean,
  process: Partial<SimulationProcessConfig>,
): SimState {
  const initial = generateReferenceInitialState(grid, seed, continentSnap);
  return createSimState(
    initial,
    grid,
    { ...referenceProcessConfig(), ...process },
    seed,
  );
}

function snapDiagnostics(
  grid: ReturnType<typeof createSphereGrid>,
  seed: number,
  continentSnap: boolean,
): void {
  // Stage (2) coefficients, fixed for the before/after
  // comparison regardless of the adopted defaults.
  const state = referenceState(grid, seed, continentSnap, {
    forceBalanceKappa: 18.48,
    ridgePushCoefficient: 0.2,
    collisionResistanceCoefficient: 0.5,
    resistanceMuContinentalThicknessCoefficient: 1,
  });
  computeForces(state);
  const label = continentSnap ? 'after snap' : 'before snap';
  console.log(`## Continent snap diagnostics (${label}, t = 0)`);

  // (a) Continent area split across plates.
  const membership = referenceContinentIndex(grid, state.fields.crustType);
  const split = REFERENCE_CONTINENT_NAMES.map(
    () => new Float64Array(state.plates.count),
  );
  const continentArea = new Float64Array(REFERENCE_CONTINENT_NAMES.length);
  const plateArea = new Float64Array(state.plates.count);
  const plateContinental = new Float64Array(state.plates.count);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = state.fields.plateId[cell]!;
    plateArea[plate] = plateArea[plate]! + grid.areas[cell]!;
    const continent = membership[cell]!;
    if (continent >= 0) {
      split[continent]![plate] = split[continent]![plate]! + grid.areas[cell]!;
      continentArea[continent] = continentArea[continent]! + grid.areas[cell]!;
      plateContinental[plate] = plateContinental[plate]! + grid.areas[cell]!;
    }
  }
  console.log('### (a) continent area by plate (% of the continent)');
  console.log(
    formatRow(['continent', ...REFERENCE_PLATES.map((plate) => plate.name)]),
  );
  console.log(formatRow(['---', ...REFERENCE_PLATES.map(() => '---:')]));
  REFERENCE_CONTINENT_NAMES.forEach((name, continent) => {
    console.log(
      formatRow([
        name,
        ...REFERENCE_PLATES.map((_, plate) => {
          const fraction =
            split[continent]![plate]! / continentArea[continent]!;
          return fraction < 0.001 ? '-' : `${(fraction * 100).toFixed(1)}%`;
        }),
      ]),
    );
  });
  console.log(
    `continental area fraction by plate: ${REFERENCE_PLATES.map(
      (plate, index) =>
        `${plate.name} ${((plateContinental[index]! / plateArea[index]!) * 100).toFixed(1)}%`,
    ).join(', ')}`,
  );

  // (b)+(c) Continental-continental convergent segments and
  // their collision torque, per unordered plate pair.
  interface PairStats {
    segments: number;
    torque: Map<number, [number, number, number]>;
  }
  const pairs = new Map<string, PairStats>();
  const segmentLengthKm = grid.meanSpacing * state.config.radiusKm;
  for (let segment = 0; segment < state.work.segmentCount; segment += 1) {
    if (state.work.segmentType[segment] !== BOUNDARY_CONVERGENT) continue;
    if (
      state.work.segmentKind[segment] !== CONVERGENCE_CONTINENTAL_CONTINENTAL
    ) {
      continue;
    }
    const plateI = state.work.segmentPlateI[segment]!;
    const plateJ = state.work.segmentPlateJ[segment]!;
    const key = `${Math.min(plateI, plateJ)}-${Math.max(plateI, plateJ)}`;
    let stats = pairs.get(key);
    if (stats === undefined) {
      stats = { segments: 0, torque: new Map() };
      pairs.set(key, stats);
    }
    stats.segments += 1;
    const offset = segment * 3;
    const mx = state.work.segmentMidpoint[offset]!;
    const my = state.work.segmentMidpoint[offset + 1]!;
    const mz = state.work.segmentMidpoint[offset + 2]!;
    const nx = state.work.segmentSmoothedNormal[offset]!;
    const ny = state.work.segmentSmoothedNormal[offset + 1]!;
    const nz = state.work.segmentSmoothedNormal[offset + 2]!;
    const vn = Math.max(0, state.work.segmentVnCmYr[segment]!);
    const base = state.config.collisionResistanceCoefficient * vn;
    const sides: [number, number, number][] = [
      [
        plateI,
        -(
          (base * state.fields.thickness[state.work.segmentCellI[segment]!]!) /
          state.config.collisionReferenceThicknessKm
        ),
        -1,
      ],
      [
        plateJ,
        (base * state.fields.thickness[state.work.segmentCellJ[segment]!]!) /
          state.config.collisionReferenceThicknessKm,
        1,
      ],
    ];
    for (const [plate, magnitude] of sides) {
      const fx = magnitude * nx * segmentLengthKm;
      const fy = magnitude * ny * segmentLengthKm;
      const fz = magnitude * nz * segmentLengthKm;
      const radius = state.config.radiusKm;
      const torque: [number, number, number] = [
        radius * (my * fz - mz * fy),
        radius * (mz * fx - mx * fz),
        radius * (mx * fy - my * fx),
      ];
      const accumulated = stats.torque.get(plate) ?? [0, 0, 0];
      accumulated[0] += torque[0];
      accumulated[1] += torque[1];
      accumulated[2] += torque[2];
      stats.torque.set(plate, accumulated);
    }
  }
  console.log(
    '### (b)(c) continental-continental convergent segments and collision torque by pair',
  );
  console.log(
    formatRow(['pair', 'segments', '|tau collision| on each plate (1e7)']),
  );
  console.log(formatRow(['---', '---:', '---']));
  const sortedPairs = [...pairs.entries()].sort(
    (a, b) => b[1].segments - a[1].segments,
  );
  for (const [key, stats] of sortedPairs) {
    const [a, b] = key.split('-').map(Number);
    const torqueText = [a!, b!]
      .map((plate) => {
        const torque = stats.torque.get(plate) ?? [0, 0, 0];
        return `${REFERENCE_PLATES[plate]!.name} ${(
          Math.hypot(torque[0], torque[1], torque[2]) / 1e7
        ).toFixed(2)}`;
      })
      .join(', ');
    console.log(
      formatRow([
        `${REFERENCE_PLATES[a!]!.name} - ${REFERENCE_PLATES[b!]!.name}`,
        stats.segments,
        torqueText,
      ]),
    );
  }
  const totalSegments = sortedPairs.reduce(
    (sum, [, stats]) => sum + stats.segments,
    0,
  );
  console.log(
    `total continental-continental convergent segments: ${totalSegments}`,
  );
  const eq = equilibriumSpeeds(state);
  console.log(
    `t=0 equilibrium speeds (stage (2) coefficients): ${eq
      .map(
        (speed, plate) =>
          `${REFERENCE_PLATES[plate]!.name} ${speed.toFixed(2)}`,
      )
      .join(', ')}`,
  );
  console.log('');
}

interface Candidate {
  ridgePush: number;
  collision: number;
  muSlope: number;
  kappa: number;
  metricT0: number;
  equilibriumT0: number[];
  metricStep50?: number;
  speedsStep50?: number[];
}

function main(): void {
  const options = readOptions(process.argv.slice(2));
  const grid = createSphereGrid(options.n);
  console.log(
    `# Reference calibration stage (2b) (n=${options.n}, seed=${options.seed})`,
  );
  snapDiagnostics(grid, options.seed, false);
  snapDiagnostics(grid, options.seed, true);

  // Coefficient search at t = 0.
  const searchState = referenceState(grid, options.seed, true, {
    forceBalanceKappa: 1,
  });
  const candidates: Candidate[] = [];
  for (const ridgePush of SEARCH_RIDGE_PUSH) {
    for (const collision of SEARCH_COLLISION) {
      for (const muSlope of SEARCH_MU_SLOPE) {
        searchState.config.ridgePushCoefficient = ridgePush;
        searchState.config.collisionResistanceCoefficient = collision;
        searchState.config.resistanceMuContinentalThicknessCoefficient =
          muSlope;
        searchState.config.forceBalanceKappa = 1;
        computeForces(searchState);
        const eqAtOne = equilibriumSpeeds(searchState);
        const { kappa, metric } = optimalKappa(eqAtOne);
        candidates.push({
          ridgePush,
          collision,
          muSlope,
          kappa,
          metricT0: metric,
          equilibriumT0: eqAtOne.map((speed) => speed * kappa),
        });
      }
    }
  }
  candidates.sort((a, b) => a.metricT0 - b.metricT0);
  console.log('## Coefficient search (t = 0 equilibrium, top 10 of 45)');
  console.log(
    formatRow([
      'C_rp',
      'C_cr',
      'mu slope',
      'kappa',
      'metric t0',
      'hits t0',
      'eq speeds t0',
    ]),
  );
  console.log(
    formatRow(['---:', '---:', '---:', '---:', '---:', '---:', '---']),
  );
  for (const candidate of candidates.slice(0, 10)) {
    console.log(
      formatRow([
        candidate.ridgePush,
        candidate.collision,
        candidate.muSlope,
        candidate.kappa.toFixed(2),
        candidate.metricT0.toFixed(4),
        `${targetHits(candidate.equilibriumT0)}/8`,
        candidate.equilibriumT0.map((speed) => speed.toFixed(2)).join(', '),
      ]),
    );
  }

  // Top 3 run for 50 steps at alpha = 1.
  const finalists = candidates.slice(0, 3);
  for (const candidate of finalists) {
    const state = referenceState(grid, options.seed, true, {
      forceBalanceKappa: candidate.kappa,
      ridgePushCoefficient: candidate.ridgePush,
      collisionResistanceCoefficient: candidate.collision,
      resistanceMuContinentalThicknessCoefficient: candidate.muSlope,
    });
    for (let step = 0; step < 50; step += 1) stepSimulation(state);
    candidate.speedsStep50 = plateSpeeds(state);
    candidate.metricStep50 = targetMetric(candidate.speedsStep50);
  }
  console.log('## Top 3 after 50 steps (alpha = 1)');
  console.log(
    formatRow([
      'C_rp',
      'C_cr',
      'mu slope',
      'kappa',
      'metric step50',
      'hits step50',
      'speeds step50',
    ]),
  );
  console.log(
    formatRow(['---:', '---:', '---:', '---:', '---:', '---:', '---']),
  );
  for (const candidate of finalists) {
    console.log(
      formatRow([
        candidate.ridgePush,
        candidate.collision,
        candidate.muSlope,
        candidate.kappa.toFixed(2),
        candidate.metricStep50!.toFixed(4),
        `${targetHits(candidate.speedsStep50!)}/8`,
        candidate.speedsStep50!.map((speed) => speed.toFixed(2)).join(', '),
      ]),
    );
  }
  const adopted = finalists.reduce((best, candidate) =>
    candidate.metricStep50! < best.metricStep50! ? candidate : best,
  );
  console.log(
    `adopted: C_rp=${adopted.ridgePush}, C_cr=${adopted.collision}, ` +
      `mu slope=${adopted.muSlope}, kappa=${adopted.kappa.toFixed(6)}`,
  );

  // Adopted combination speed table to 300 steps.
  const state = referenceState(grid, options.seed, true, {
    forceBalanceKappa: adopted.kappa,
    ridgePushCoefficient: adopted.ridgePush,
    collisionResistanceCoefficient: adopted.collision,
    resistanceMuContinentalThicknessCoefficient: adopted.muSlope,
  });
  const checkpoints = [0, 20, 50, 100, 200, 300];
  const rows = new Map<number, number[]>();
  rows.set(0, plateSpeeds(state));
  for (let step = 1; step <= 300; step += 1) {
    stepSimulation(state);
    if (checkpoints.includes(step)) rows.set(step, plateSpeeds(state));
  }
  console.log('## Adopted combination speeds (alpha = 1)');
  console.log(
    formatRow(['step', ...REFERENCE_PLATES.map((plate) => plate.name), 'hits']),
  );
  console.log(
    formatRow(['---:', ...REFERENCE_PLATES.map(() => '---:'), '---:']),
  );
  for (const step of checkpoints) {
    const speeds = rows.get(step)!;
    console.log(
      formatRow([
        step,
        ...speeds.map((speed) => speed.toFixed(2)),
        `${targetHits(speeds)}/8`,
      ]),
    );
  }
  console.log(
    `target ranges: ${REFERENCE_PLATES.map(
      (plate, index) =>
        `${plate.name} ${TARGET_RANGES[index]![0]}-${TARGET_RANGES[index]![1]}`,
    ).join(', ')}`,
  );
}

main();
