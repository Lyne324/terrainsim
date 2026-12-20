// M5 stage (2) calibration (spec 5.6a): on the reference
// configuration, evaluate omega_eq at t = 0 with kappa = 1 and
// scale kappa so the fastest plate's equilibrium maximum
// surface speed is 10 cm/yr (omega_eq is proportional to
// kappa). Then check the continent-carrying plates
// (continental area fraction >= 35%) against 1-3 cm/yr,
// sweeping the continental resistance mu slope over 1..6 if
// needed, and run the chosen combination for 100 steps.
// Also compares raw vs smoothed segment normals for the
// torque at t = 0, and (with --diagnostics) tabulates torque
// by kind, resistance magnitude and flagged convergent
// segment counts every 100 steps for the reference layout and
// a random seed-1 world, to identify why speeds decay.
// Usage:
//   npx tsx bench/calibrate.ts [--n 6] [--seed 1] [--diagnostics]

import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  REFERENCE_PLATES,
  generateInitialState,
  generateReferenceInitialState,
  referenceProcessConfig,
} from '../src/core/init/index.ts';
import {
  BOUNDARY_CONVERGENT,
  CONVERGENCE_CONTINENTAL_CONTINENTAL,
  computeForces,
  createSimState,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';

const TARGET_FASTEST_CM_YR = 10;
const CONTINENT_SPEED_RANGE: readonly [number, number] = [1, 3];
const CONTINENT_FRACTION_THRESHOLD = 0.35;

interface Options {
  n: number;
  seed: number;
  diagnostics: boolean;
}

function readOptions(args: string[]): Options {
  const options: Options = { n: 6, seed: 1, diagnostics: false };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index]!;
    if (key === '--diagnostics') {
      options.diagnostics = true;
      continue;
    }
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

function omegaSpeedCmYr(
  values: Float64Array,
  plate: number,
  radiusKm: number,
): number {
  const offset = plate * 3;
  return (
    (Math.hypot(values[offset]!, values[offset + 1]!, values[offset + 2]!) *
      radiusKm) /
    10
  );
}

function plateSpeeds(state: SimState): number[] {
  return Array.from({ length: state.plates.count }, (_, plate) =>
    omegaSpeedCmYr(state.plates.omega, plate, state.config.radiusKm),
  );
}

function equilibriumSpeeds(state: SimState): number[] {
  return Array.from({ length: state.plates.count }, (_, plate) =>
    omegaSpeedCmYr(state.work.plateOmegaEq, plate, state.config.radiusKm),
  );
}

function continentalFractions(state: SimState): number[] {
  const areas = new Float64Array(state.plates.count);
  const continental = new Float64Array(state.plates.count);
  for (let cell = 0; cell < state.grid.cellCount; cell += 1) {
    const plate = state.fields.plateId[cell]!;
    if (plate >= state.plates.count) continue;
    areas[plate] = areas[plate]! + state.grid.areas[cell]!;
    if (state.fields.crustType[cell] === 1) {
      continental[plate] = continental[plate]! + state.grid.areas[cell]!;
    }
  }
  return Array.from({ length: state.plates.count }, (_, plate) =>
    areas[plate]! > 0 ? continental[plate]! / areas[plate]! : 0,
  );
}

function formatRow(cells: (string | number)[]): string {
  return `| ${cells.join(' | ')} |`;
}

interface Calibration {
  slope: number;
  kappa: number;
  equilibriumAtKappa: number[];
  score: number;
}

function calibrate(state: SimState, continentCarrying: boolean[]): Calibration {
  const rows: Calibration[] = [];
  for (let slope = 1; slope <= 6.001; slope += 0.25) {
    state.config.resistanceMuContinentalThicknessCoefficient = slope;
    state.config.forceBalanceKappa = 1;
    computeForces(state);
    const eqAtOne = equilibriumSpeeds(state);
    const kappa = TARGET_FASTEST_CM_YR / Math.max(...eqAtOne);
    const eq = eqAtOne.map((speed) => speed * kappa);
    // Penalty: log-distance outside 1-3 cm/yr for
    // continent-carrying plates, plus a small pull toward
    // 2 cm/yr so ties prefer centred speeds.
    let score = 0;
    eq.forEach((speed, plate) => {
      if (!continentCarrying[plate]) return;
      const [low, high] = CONTINENT_SPEED_RANGE;
      if (speed < low) score += Math.log(low / speed);
      else if (speed > high) score += Math.log(speed / high);
      score += 0.1 * Math.abs(Math.log(speed / 2));
    });
    rows.push({ slope, kappa, equilibriumAtKappa: eq, score });
  }
  console.log('## mu slope sweep (t = 0, kappa scaled to fastest = 10)');
  console.log(
    formatRow(['slope', 'kappa', 'continent-carrying eq speeds', 'score']),
  );
  console.log(formatRow(['---:', '---:', '---', '---:']));
  for (const row of rows) {
    const speeds = row.equilibriumAtKappa
      .filter((_, plate) => continentCarrying[plate])
      .map((speed) => speed.toFixed(2))
      .join(', ');
    console.log(
      formatRow([
        row.slope.toFixed(2),
        row.kappa.toFixed(2),
        speeds,
        row.score.toFixed(3),
      ]),
    );
  }
  return rows.reduce((best, row) => (row.score < best.score ? row : best));
}

function compareNormals(state: SimState): void {
  // Forces use the smoothed normals; temporarily substitute the
  // raw normals to measure the difference.
  const savedSmoothed = Float32Array.from(state.work.segmentSmoothedNormal);
  state.work.segmentSmoothedNormal.set(state.work.segmentNormal);
  computeForces(state);
  const rawTorque = Float64Array.from(state.work.plateTorqueDrive);
  const rawEq = equilibriumSpeeds(state);
  state.work.segmentSmoothedNormal.set(savedSmoothed);
  computeForces(state);
  const smoothedEq = equilibriumSpeeds(state);
  console.log('## Raw vs smoothed segment normal (t = 0 torque)');
  console.log(
    formatRow([
      'plate',
      '|tau raw|',
      '|tau smoothed|',
      'rel. diff',
      'eq raw',
      'eq smoothed',
    ]),
  );
  console.log(formatRow(['---', '---:', '---:', '---:', '---:', '---:']));
  let maxRelative = 0;
  for (let plate = 0; plate < state.plates.count; plate += 1) {
    const offset = plate * 3;
    const raw = Math.hypot(
      rawTorque[offset]!,
      rawTorque[offset + 1]!,
      rawTorque[offset + 2]!,
    );
    const smoothed = Math.hypot(
      state.work.plateTorqueDrive[offset]!,
      state.work.plateTorqueDrive[offset + 1]!,
      state.work.plateTorqueDrive[offset + 2]!,
    );
    const difference = Math.hypot(
      state.work.plateTorqueDrive[offset]! - rawTorque[offset]!,
      state.work.plateTorqueDrive[offset + 1]! - rawTorque[offset + 1]!,
      state.work.plateTorqueDrive[offset + 2]! - rawTorque[offset + 2]!,
    );
    const relative = raw > 0 ? difference / raw : 0;
    maxRelative = Math.max(maxRelative, relative);
    console.log(
      formatRow([
        REFERENCE_PLATES[plate]?.name ?? `P${plate}`,
        raw.toExponential(3),
        smoothed.toExponential(3),
        `${(relative * 100).toFixed(1)}%`,
        rawEq[plate]!.toFixed(3),
        smoothedEq[plate]!.toFixed(3),
      ]),
    );
  }
  console.log(
    `max relative torque difference: ${(maxRelative * 100).toFixed(1)}%`,
  );
  computeForces(state);
}

function flaggedPairCounts(state: SimState): Map<string, number> {
  const counts = new Map<string, number>();
  const capacity = state.plates.capacity;
  for (let segment = 0; segment < state.work.segmentCount; segment += 1) {
    if (state.work.segmentType[segment] !== BOUNDARY_CONVERGENT) continue;
    if (
      state.work.segmentKind[segment] === CONVERGENCE_CONTINENTAL_CONTINENTAL
    ) {
      continue;
    }
    const subducting = state.work.segmentSubductingPlate[segment]!;
    const upper = state.work.segmentUpperPlate[segment]!;
    if (subducting < 0 || upper < 0) continue;
    if (state.subductionFlags[subducting * capacity + upper] !== 1) continue;
    const key = `${subducting}->${upper}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function diagnosticSnapshot(
  state: SimState,
  names: readonly string[],
  step: number,
): void {
  computeForces(state);
  const speeds = plateSpeeds(state);
  const eq = equilibriumSpeeds(state);
  const pairs = flaggedPairCounts(state);
  const flaggedBySubducting = new Array<number>(state.plates.count).fill(0);
  for (const [key, count] of pairs) {
    flaggedBySubducting[Number(key.split('->')[0])]! += count;
  }
  console.log(`### step ${step}`);
  console.log(
    formatRow([
      'plate',
      'speed',
      'eq speed',
      '|tau slab| 1e7',
      '|tau ridge| 1e7',
      '|tau collision| 1e7',
      '|M|_F/R^3',
      'flagged conv. segs (subducting)',
    ]),
  );
  console.log(
    formatRow(['---', '---:', '---:', '---:', '---:', '---:', '---:', '---:']),
  );
  const radiusCubed = state.config.radiusKm ** 3;
  for (let plate = 0; plate < state.plates.count; plate += 1) {
    const torqueMagnitudes = [0, 1, 2].map((kind) => {
      const offset = plate * 9 + kind * 3;
      return (
        Math.hypot(
          state.work.plateTorqueByType[offset]!,
          state.work.plateTorqueByType[offset + 1]!,
          state.work.plateTorqueByType[offset + 2]!,
        ) / 1e7
      );
    });
    let resistanceSquared = 0;
    const m = plate * 9;
    // Upper triangle stored; Frobenius norm counts off-diagonals twice.
    for (const [index, weight] of [
      [0, 1],
      [1, 2],
      [2, 2],
      [4, 1],
      [5, 2],
      [8, 1],
    ] as const) {
      resistanceSquared += weight * state.work.plateResistance[m + index]! ** 2;
    }
    console.log(
      formatRow([
        names[plate] ?? `P${plate}`,
        speeds[plate]!.toFixed(2),
        eq[plate]!.toFixed(2),
        torqueMagnitudes[0]!.toFixed(2),
        torqueMagnitudes[1]!.toFixed(2),
        torqueMagnitudes[2]!.toFixed(2),
        (Math.sqrt(resistanceSquared) / radiusCubed).toFixed(3),
        flaggedBySubducting[plate]!,
      ]),
    );
  }
  const pairText = [...pairs.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key, count]) => `${key}: ${count}`)
    .join(', ');
  console.log(`flagged convergent segments by pair: ${pairText || '(none)'}`);
  console.log(
    `total flagged convergent segments: ${[...pairs.values()].reduce((sum, count) => sum + count, 0)}`,
  );
}

function main(): void {
  const options = readOptions(process.argv.slice(2));
  const grid = createSphereGrid(options.n);
  const initial = generateReferenceInitialState(grid, options.seed);
  const state = createSimState(
    initial,
    grid,
    { ...referenceProcessConfig(), forceBalanceKappa: 1 },
    options.seed,
  );
  const fractions = continentalFractions(state);
  const continentCarrying = fractions.map(
    (fraction) => fraction >= CONTINENT_FRACTION_THRESHOLD,
  );
  console.log(`# Reference calibration (n=${options.n}, seed=${options.seed})`);
  console.log(
    `continental area fractions: ${REFERENCE_PLATES.map(
      (plate, index) =>
        `${plate.name} ${(fractions[index]! * 100).toFixed(1)}%`,
    ).join(', ')}`,
  );
  const chosen = calibrate(state, continentCarrying);
  console.log(
    `chosen: kappa=${chosen.kappa.toFixed(4)}, mu slope=${chosen.slope.toFixed(2)}, score=${chosen.score.toFixed(3)}`,
  );
  console.log(
    `t=0 equilibrium speeds at chosen kappa: ${chosen.equilibriumAtKappa
      .map(
        (speed, plate) =>
          `${REFERENCE_PLATES[plate]!.name} ${speed.toFixed(2)}`,
      )
      .join(', ')}`,
  );

  state.config.forceBalanceKappa = chosen.kappa;
  state.config.resistanceMuContinentalThicknessCoefficient = chosen.slope;
  compareNormals(state);

  const names = REFERENCE_PLATES.map((plate) => plate.name);
  const speedTable = new Map<number, number[]>();
  speedTable.set(0, plateSpeeds(state));
  if (options.diagnostics) {
    console.log('## Diagnostics: reference layout');
    diagnosticSnapshot(state, names, 0);
  }
  const totalSteps = options.diagnostics ? 300 : 100;
  for (let step = 1; step <= totalSteps; step += 1) {
    stepSimulation(state);
    if (step === 20 || step === 50 || step === 100) {
      speedTable.set(step, plateSpeeds(state));
    }
    if (options.diagnostics && step % 100 === 0) {
      diagnosticSnapshot(state, names, step);
    }
  }
  console.log('## Reference speeds (alpha = 1, chosen kappa/slope)');
  console.log(formatRow(['step', ...names]));
  console.log(formatRow(['---:', ...names.map(() => '---:')]));
  for (const [step, speeds] of speedTable) {
    console.log(formatRow([step, ...speeds.map((speed) => speed.toFixed(2))]));
  }

  if (options.diagnostics) {
    console.log('## Diagnostics: random layout (seed 1)');
    const randomInitial = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      1,
    );
    const randomState = createSimState(
      randomInitial,
      grid,
      {
        motionAlpha: 1,
        forceBalanceKappa: chosen.kappa,
        resistanceMuContinentalThicknessCoefficient: chosen.slope,
      },
      1,
    );
    const randomNames = Array.from(
      { length: randomState.plates.count },
      (_, plate) => `P${plate}`,
    );
    diagnosticSnapshot(randomState, randomNames, 0);
    for (let step = 1; step <= 300; step += 1) {
      stepSimulation(randomState);
      if (step % 100 === 0) diagnosticSnapshot(randomState, randomNames, step);
    }
  }
}

main();
