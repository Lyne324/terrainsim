// Benchmark: fixed seed, simulation steps with per-section timings
// (spec 10.2 / 10.5). Usage:
//   npm run bench -- --n 7 --steps 100 --seed 1 [--warmup 3]
// Output is JSON with section averages, the 10.2 targets and the
// heaviest section. Warmup steps run before measurement so JIT and
// profiler-entry creation do not pollute the averages.

import { PERFORMANCE_BUDGET } from '../src/config/defaults.ts';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import { createProfiler } from '../src/core/perf.ts';
import { createSimState, stepSimulation } from '../src/core/sim.ts';

interface BenchmarkOptions {
  n: number;
  steps: number;
  seed: number;
  warmup: number;
  kernelMode: number | null;
  diffusionKm2PerMyr: number | null;
  continentIntegrity: number | null;
}

function readOptions(args: string[]): BenchmarkOptions {
  const options: BenchmarkOptions = {
    n: 7,
    steps: 100,
    seed: 1,
    warmup: 3,
    kernelMode: null,
    diffusionKm2PerMyr: null,
    continentIntegrity: null,
  };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (key === '--kernel') {
      const value = args[index + 1];
      if (value === 'hop') options.kernelMode = 0;
      else if (value === 'continuous') options.kernelMode = 1;
      else if (value === 'multi') options.kernelMode = 2;
      else throw new Error('Expected hop|continuous|multi after --kernel');
      index += 1;
      continue;
    }
    if (
      key !== '--n' &&
      key !== '--steps' &&
      key !== '--seed' &&
      key !== '--warmup' &&
      key !== '--diffusion' &&
      key !== '--continent-integrity'
    ) {
      throw new Error(`Unknown benchmark argument: ${key}`);
    }
    const value = Number(args[index + 1]);
    if (!Number.isFinite(value)) {
      throw new Error(`Expected a numeric value after ${key}`);
    }
    if (key === '--n') options.n = value;
    if (key === '--steps') options.steps = value;
    if (key === '--seed') options.seed = value;
    if (key === '--warmup') options.warmup = value;
    if (key === '--diffusion') options.diffusionKm2PerMyr = value;
    if (key === '--continent-integrity') options.continentIntegrity = value;
    index += 1;
  }
  if (
    !Number.isInteger(options.n) ||
    options.n < 5 ||
    options.n > 8 ||
    !Number.isInteger(options.steps) ||
    options.steps < 1 ||
    !Number.isInteger(options.warmup) ||
    options.warmup < 0 ||
    !Number.isInteger(options.seed) ||
    options.seed < 0 ||
    options.seed > 0xffff_ffff
  ) {
    throw new RangeError(
      'n must be 5-8; steps, warmup and seed must be valid integers',
    );
  }
  return options;
}

const options = readOptions(process.argv.slice(2));

const gridStart = performance.now();
const grid = createSphereGrid(options.n);
const gridGenerationMs = performance.now() - gridStart;

const initialStart = performance.now();
const initial = generateInitialState(
  grid,
  options.continentIntegrity === null
    ? DEFAULT_INITIAL_GENERATION_CONFIG
    : {
        ...DEFAULT_INITIAL_GENERATION_CONFIG,
        initial: {
          ...DEFAULT_INITIAL_GENERATION_CONFIG.initial,
          plates: {
            ...DEFAULT_INITIAL_GENERATION_CONFIG.initial.plates,
            continentIntegrity: options.continentIntegrity,
          },
        },
      },
  options.seed,
);
const initialGenerationMs = performance.now() - initialStart;

const createStart = performance.now();
const state = createSimState(
  initial,
  grid,
  {
    ...(options.kernelMode !== null
      ? { convergenceKernelMode: options.kernelMode }
      : {}),
    ...(options.diffusionKm2PerMyr !== null
      ? { crustDiffusionKm2PerMyr: options.diffusionKm2PerMyr }
      : {}),
  },
  options.seed,
);
const createSimStateMs = performance.now() - createStart;

for (let step = 0; step < options.warmup; step += 1) {
  stepSimulation(state);
}
// Fresh profiler so warmup steps are excluded from section averages.
state.profiler = createProfiler(true);

const runStart = performance.now();
for (let step = 0; step < options.steps; step += 1) {
  stepSimulation(state);
}
const runMs = performance.now() - runStart;
const totalMsPerStep = runMs / options.steps;

const targets = PERFORMANCE_BUDGET.sectionTargetsMsN7;
const targetBySection: Record<string, number | null> = {
  rotate: targets.rotate,
  assign: targets.assign,
  filter: null,
  boundary: targets.boundary,
  diverge: null,
  converge: null,
  volcano: targets.volcano,
  age: null,
  resample: null,
  diffuse: null,
  isostasy: targets.isostasy,
  erosion: targets.erosion,
  forces: targets.forces,
  elevationAfterErosion: null,
};
const sections = state.profiler.report().map((entry) => {
  const targetMs =
    options.n === 7 ? (targetBySection[entry.name] ?? null) : null;
  return {
    name: entry.name,
    averageMs: entry.averageMs,
    maxMs: entry.maxMs,
    targetMsN7: targetMs,
    ratioToTarget: targetMs === null ? null : entry.averageMs / targetMs,
  };
});
const sectionAverage = (name: string): number =>
  sections.find((section) => section.name === name)?.averageMs ?? 0;
const divergeConvergeMs =
  sectionAverage('diverge') + sectionAverage('converge');
const heaviest = sections.reduce((worst, section) =>
  section.averageMs > worst.averageMs ? section : worst,
);
const totalTargetMs =
  PERFORMANCE_BUDGET.totalTargetMsBySubdivision[
    options.n as keyof typeof PERFORMANCE_BUDGET.totalTargetMsBySubdivision
  ] ?? null;

console.log(
  JSON.stringify(
    {
      ...options,
      cellCount: grid.cellCount,
      plateCount: state.plates.count,
      aliveSamples: state.samples.aliveCount,
      gridGenerationMs,
      initialGenerationMs,
      createSimStateMs,
      totalMsPerStep,
      totalTargetMs,
      totalRatioToTarget:
        totalTargetMs === null ? null : totalMsPerStep / totalTargetMs,
      sections,
      combined: {
        divergeConvergeMs,
        divergeConvergeTargetMsN7:
          options.n === 7 ? targets.divergeConverge : null,
        assignResampleMs: sectionAverage('assign') + sectionAverage('resample'),
      },
      heaviestSection: heaviest.name,
      diagnosticsLastStep: state.diagnostics,
      note:
        'Section targets are the spec 10.2 provisional budget for n=7 ' +
        'on the reference machine; this machine may differ. ' +
        'resample runs every 10 steps, so its average is amortized.',
    },
    null,
    2,
  ),
);
