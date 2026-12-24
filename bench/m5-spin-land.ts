// M5 stage (6): plate spin and land-loss diagnostics.
// Spin: omega split at the plate centroid c into spin
// (omega.c)c and translation; area-weighted RMS edge speeds.
// Land: land / continental area, mean continental thickness,
// submerged continental fraction under 4 conditions.
// Usage: npx tsx bench/m5-spin-land.ts [--quick]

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
  stepSimulation,
  type SimState,
  type SimulationProcessConfig,
} from '../src/core/sim.ts';

const SEEDS = [1771396682, 1];
const quick = process.argv.includes('--quick');

interface PlateSnap {
  plate: number;
  areaPct: number;
  contPct: number;
  spinEdge: number;
  transEdge: number;
  speed: number;
  torqueSpin: [number, number, number];
}
interface Track {
  first: [number, number, number];
  last: [number, number, number];
  pathRad: number;
  headingRad: number;
  prevHeading: [number, number, number] | null;
  prevCentroid: [number, number, number] | null;
}

function centroids(state: SimState): {
  centre: Float64Array;
  area: Float64Array;
  contArea: Float64Array;
} {
  const { grid, fields, plates } = state;
  const centre = new Float64Array(plates.capacity * 3);
  const area = new Float64Array(plates.capacity);
  const contArea = new Float64Array(plates.capacity);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = fields.plateId[cell]!;
    const a = grid.areas[cell]!;
    area[plate] = area[plate]! + a;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      contArea[plate] = contArea[plate]! + a;
    }
    const s = cell * 3;
    const t = plate * 3;
    centre[t] = centre[t]! + grid.positions[s]! * a;
    centre[t + 1] = centre[t + 1]! + grid.positions[s + 1]! * a;
    centre[t + 2] = centre[t + 2]! + grid.positions[s + 2]! * a;
  }
  for (let plate = 0; plate < plates.capacity; plate += 1) {
    const t = plate * 3;
    const len = Math.hypot(centre[t]!, centre[t + 1]!, centre[t + 2]!);
    if (len > 0) {
      centre[t] = centre[t]! / len;
      centre[t + 1] = centre[t + 1]! / len;
      centre[t + 2] = centre[t + 2]! / len;
    }
  }
  return { centre, area, contArea };
}

function snapshot(state: SimState): PlateSnap[] {
  const { grid, fields, plates, config, work } = state;
  const { centre, area, contArea } = centroids(state);
  const spinSq = new Float64Array(plates.capacity);
  const transSq = new Float64Array(plates.capacity);
  const totalArea = grid.areas.reduce((a, b) => a + b, 0);
  for (let plate = 0; plate < plates.count; plate += 1) {
    if (plates.active[plate] !== 1 || area[plate] === 0) continue;
    const t = plate * 3;
    const cx = centre[t]!;
    const cy = centre[t + 1]!;
    const cz = centre[t + 2]!;
    const wx = plates.omega[t]!;
    const wy = plates.omega[t + 1]!;
    const wz = plates.omega[t + 2]!;
    const spin = wx * cx + wy * cy + wz * cz;
    const sx = spin * cx;
    const sy = spin * cy;
    const sz = spin * cz;
    const tx = wx - sx;
    const ty = wy - sy;
    const tz = wz - sz;
    let sSum = 0;
    let tSum = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (fields.plateId[cell] !== plate) continue;
      const s = cell * 3;
      const x = grid.positions[s]!;
      const y = grid.positions[s + 1]!;
      const z = grid.positions[s + 2]!;
      const a = grid.areas[cell]!;
      const svx = sy * z - sz * y;
      const svy = sz * x - sx * z;
      const svz = sx * y - sy * x;
      const tvx = ty * z - tz * y;
      const tvy = tz * x - tx * z;
      const tvz = tx * y - ty * x;
      sSum += a * (svx * svx + svy * svy + svz * svz);
      tSum += a * (tvx * tvx + tvy * tvy + tvz * tvz);
    }
    spinSq[plate] = sSum / area[plate]!;
    transSq[plate] = tSum / area[plate]!;
  }
  const toCmYr = config.radiusKm / config.kmPerMyrPerCmYr;
  const snaps: PlateSnap[] = [];
  for (let plate = 0; plate < plates.count; plate += 1) {
    if (plates.active[plate] !== 1 || area[plate] === 0) continue;
    const t = plate * 3;
    const torqueSpin: [number, number, number] = [0, 0, 0];
    for (let type = 0; type < 3; type += 1) {
      const o = plate * 9 + type * 3;
      torqueSpin[type] =
        work.plateTorqueByType[o]! * centre[t]! +
        work.plateTorqueByType[o + 1]! * centre[t + 1]! +
        work.plateTorqueByType[o + 2]! * centre[t + 2]!;
    }
    snaps.push({
      plate,
      areaPct: (area[plate]! / totalArea) * 100,
      contPct: (contArea[plate]! / area[plate]!) * 100,
      spinEdge: Math.sqrt(spinSq[plate]!) * toCmYr,
      transEdge: Math.sqrt(transSq[plate]!) * toCmYr,
      speed:
        Math.hypot(
          plates.omega[t]!,
          plates.omega[t + 1]!,
          plates.omega[t + 2]!,
        ) * toCmYr,
      torqueSpin,
    });
  }
  return snaps;
}

function landStats(state: SimState): {
  landPct: number;
  contPct: number;
  meanThick: number;
  submergedPct: number;
} {
  const { grid, fields } = state;
  let total = 0;
  let land = 0;
  let cont = 0;
  let thick = 0;
  let submerged = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const a = grid.areas[cell]!;
    total += a;
    if (fields.elevation[cell]! > 0) land += a;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      cont += a;
      thick += fields.thickness[cell]! * a;
      if (fields.elevation[cell]! <= 0) submerged += a;
    }
  }
  return {
    landPct: (land / total) * 100,
    contPct: (cont / total) * 100,
    meanThick: cont > 0 ? thick / cont : 0,
    submergedPct: cont > 0 ? (submerged / cont) * 100 : 0,
  };
}

interface RunResult {
  snaps: Map<number, PlateSnap[]>;
  tracks: Map<number, Track>;
  land: Map<number, ReturnType<typeof landStats>>;
  maxSpeed: number;
  contAreaEnd: number;
}

function run(
  grid: SphereGrid,
  seed: number,
  config: Partial<SimulationProcessConfig>,
  steps = 300,
): RunResult {
  const state = createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed),
    grid,
    config,
    seed,
  );
  const snaps = new Map<number, PlateSnap[]>();
  const land = new Map<number, ReturnType<typeof landStats>>();
  const tracks = new Map<number, Track>();
  let maxSpeed = 0;
  const recordTrack = (): void => {
    const { centre, area } = centroids(state);
    for (let plate = 0; plate < state.plates.count; plate += 1) {
      if (state.plates.active[plate] !== 1 || area[plate] === 0) continue;
      const t = plate * 3;
      const c: [number, number, number] = [
        centre[t]!,
        centre[t + 1]!,
        centre[t + 2]!,
      ];
      let track = tracks.get(plate);
      if (track === undefined) {
        track = {
          first: c,
          last: c,
          pathRad: 0,
          headingRad: 0,
          prevHeading: null,
          prevCentroid: null,
        };
        tracks.set(plate, track);
      }
      if (track.prevCentroid !== null && state.step % 10 === 0) {
        const p = track.prevCentroid;
        const dot = Math.max(
          -1,
          Math.min(1, p[0] * c[0] + p[1] * c[1] + p[2] * c[2]),
        );
        track.pathRad += Math.acos(dot);
        // Heading: tangent direction of centroid motion.
        let hx = c[0] - dot * p[0];
        let hy = c[1] - dot * p[1];
        let hz = c[2] - dot * p[2];
        const hLen = Math.hypot(hx, hy, hz);
        if (hLen > 1e-9) {
          hx /= hLen;
          hy /= hLen;
          hz /= hLen;
          if (track.prevHeading !== null) {
            const q = track.prevHeading;
            const crossDot =
              (q[1] * hz - q[2] * hy) * c[0] +
              (q[2] * hx - q[0] * hz) * c[1] +
              (q[0] * hy - q[1] * hx) * c[2];
            const headDot = Math.max(
              -1,
              Math.min(1, q[0] * hx + q[1] * hy + q[2] * hz),
            );
            track.headingRad += Math.atan2(crossDot, headDot);
          }
          track.prevHeading = [hx, hy, hz];
        }
        track.prevCentroid = c;
      } else if (track.prevCentroid === null) {
        track.prevCentroid = c;
      }
      track.last = c;
    }
  };
  computeForces(state);
  snaps.set(0, snapshot(state));
  land.set(0, landStats(state));
  recordTrack();
  for (let step = 1; step <= steps; step += 1) {
    stepSimulation(state);
    recordTrack();
    if (step % 50 === 0) {
      snaps.set(step, snapshot(state));
      land.set(step, landStats(state));
    }
    for (const snap of snapshotSpeeds(state)) {
      if (snap > maxSpeed) maxSpeed = snap;
    }
  }
  return {
    snaps,
    tracks,
    land,
    maxSpeed,
    contAreaEnd: land.get(steps)!.contPct,
  };
}

function snapshotSpeeds(state: SimState): number[] {
  const speeds: number[] = [];
  const toCmYr = state.config.radiusKm / state.config.kmPerMyrPerCmYr;
  for (let plate = 0; plate < state.plates.count; plate += 1) {
    if (state.plates.active[plate] !== 1) continue;
    const t = plate * 3;
    speeds.push(
      Math.hypot(
        state.plates.omega[t]!,
        state.plates.omega[t + 1]!,
        state.plates.omega[t + 2]!,
      ) * toCmYr,
    );
  }
  return speeds;
}

function printRun(label: string, result: RunResult): void {
  console.log(`\n### ${label}`);
  for (const [step, snaps] of result.snaps) {
    const torqueAbs = [0, 0, 0];
    for (const snap of snaps) {
      for (let type = 0; type < 3; type += 1) {
        torqueAbs[type] = torqueAbs[type]! + Math.abs(snap.torqueSpin[type]!);
      }
    }
    const torqueTotal = torqueAbs[0]! + torqueAbs[1]! + torqueAbs[2]!;
    console.log(
      `step ${step}: plates ${snaps.length}, ` +
        `spin-torque share slab/ridge/collision = ` +
        torqueAbs
          .map((v) => (torqueTotal > 0 ? (v / torqueTotal) * 100 : 0).toFixed(0))
          .join('/') +
        '%',
    );
    console.log(
      '| plate | area% | cont% | spin edge | trans edge | speed |',
    );
    console.log('| ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const snap of snaps) {
      console.log(
        `| ${snap.plate} | ${snap.areaPct.toFixed(1)} | ${snap.contPct.toFixed(0)} | ${snap.spinEdge.toFixed(2)} | ${snap.transEdge.toFixed(2)} | ${snap.speed.toFixed(2)} |`,
      );
    }
  }
  console.log('centroid tracks (initial plates still tracked by id):');
  console.log('| plate | net/path | heading rotation deg |');
  console.log('| ---: | ---: | ---: |');
  for (const [plate, track] of [...result.tracks.entries()].sort(
    (a, b) => a[0] - b[0],
  )) {
    const dot = Math.max(
      -1,
      Math.min(
        1,
        track.first[0] * track.last[0] +
          track.first[1] * track.last[1] +
          track.first[2] * track.last[2],
      ),
    );
    const net = Math.acos(dot);
    console.log(
      `| ${plate} | ${track.pathRad > 0 ? (net / track.pathRad).toFixed(2) : '-'} | ${((track.headingRad * 180) / Math.PI).toFixed(0)} |`,
    );
  }
  console.log(
    `max speed ${result.maxSpeed.toFixed(2)} cm/yr, continental area end ${result.contAreaEnd.toFixed(2)}%`,
  );
}

function recalibratedKappa(ridgePush: number): number {
  const grid = createSphereGrid(6);
  const state = createSimState(
    generateReferenceInitialState(grid),
    grid,
    {
      ...referenceProcessConfig(),
      ridgePushCoefficient: ridgePush,
      forceBalanceKappa: 1,
    },
    1,
  );
  computeForces(state);
  let maxEq = 0;
  const toCmYr = state.config.radiusKm / state.config.kmPerMyrPerCmYr;
  for (let plate = 0; plate < state.plates.count; plate += 1) {
    const t = plate * 3;
    const speed =
      Math.hypot(
        state.work.plateOmegaEq[t]!,
        state.work.plateOmegaEq[t + 1]!,
        state.work.plateOmegaEq[t + 2]!,
      ) * toCmYr;
    if (speed > maxEq) maxEq = speed;
  }
  return 10 / maxEq;
}

const steps = quick ? 50 : 300;
console.log('# M5 stage (6) spin and land diagnostics');
const kappa03 = recalibratedKappa(0.3);
console.log(`C_rp=0.3 recalibrated kappa (reference, fastest eq=10): ${kappa03}`);

const grid6 = createSphereGrid(6);
const baselines = new Map<string, RunResult>();
for (const seed of SEEDS) {
  const result = run(grid6, seed, { motionAlpha: 1 }, steps);
  baselines.set(`n6-${seed}`, result);
  printRun(`baseline n=6 seed ${seed}`, result);
}
if (!quick) {
  const grid7 = createSphereGrid(7);
  for (const seed of SEEDS) {
    printRun(`baseline n=7 seed ${seed}`, run(grid7, seed, { motionAlpha: 1 }));
  }
}
const variants: [string, Partial<SimulationProcessConfig>][] = [
  ['spin x0.5', { motionAlpha: 1, motionSpinFactor: 0.5 }],
  ['spin x0.2', { motionAlpha: 1, motionSpinFactor: 0.2 }],
  ['spin x0', { motionAlpha: 1, motionSpinFactor: 0 }],
  [
    'C_rp=0.3',
    { motionAlpha: 1, ridgePushCoefficient: 0.3, forceBalanceKappa: kappa03 },
  ],
];
for (const [label, config] of variants) {
  for (const seed of SEEDS) {
    printRun(`${label} n=6 seed ${seed}`, run(grid6, seed, config, steps));
  }
}

console.log('\n## land diagnostics (n=6)');
const landConditions: [string, Partial<SimulationProcessConfig>][] = [
  ['default', { motionAlpha: 1 }],
  ['erosion OFF', { motionAlpha: 1, erosionEnabled: false }],
  ['K=100', { motionAlpha: 1, erosionCoefficientK: 100 }],
  ['alpha=0', { motionAlpha: 0 }],
];
for (const seed of SEEDS) {
  for (const [label, config] of landConditions) {
    const result =
      label === 'default'
        ? baselines.get(`n6-${seed}`)!
        : run(grid6, seed, config, steps);
    console.log(`\n### seed ${seed} ${label}`);
    console.log(
      '| step | land% | continental% | mean thickness km | submerged continental% |',
    );
    console.log('| ---: | ---: | ---: | ---: | ---: |');
    for (const [step, stats] of result.land) {
      console.log(
        `| ${step} | ${stats.landPct.toFixed(2)} | ${stats.contPct.toFixed(2)} | ${stats.meanThick.toFixed(1)} | ${stats.submergedPct.toFixed(1)} |`,
      );
    }
  }
}
