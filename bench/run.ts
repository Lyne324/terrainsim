import { createProfiler } from '../src/core/perf.ts';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';

interface BenchmarkOptions {
  n: number;
  steps: number;
  seed: number;
}

function readOptions(args: string[]): BenchmarkOptions {
  const options: BenchmarkOptions = { n: 7, steps: 100, seed: 1 };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (key !== '--n' && key !== '--steps' && key !== '--seed') {
      throw new Error(`Unknown benchmark argument: ${key}`);
    }
    const value = Number(args[index + 1]);
    if (!Number.isFinite(value)) {
      throw new Error(`Expected a numeric value after ${key}`);
    }
    if (key === '--n') options.n = value;
    if (key === '--steps') options.steps = value;
    if (key === '--seed') options.seed = value;
    index += 1;
  }
  if (
    !Number.isInteger(options.n) ||
    options.n < 6 ||
    options.n > 8 ||
    !Number.isInteger(options.steps) ||
    options.steps < 0 ||
    !Number.isInteger(options.seed) ||
    options.seed < 0 ||
    options.seed > 0xffff_ffff
  ) {
    throw new RangeError(
      'n, steps, and seed must be valid non-negative integers',
    );
  }
  return options;
}

const options = readOptions(process.argv.slice(2));
const profiler = createProfiler(true);
for (let step = 0; step < options.steps; step += 1) {
  profiler.begin('step');
  profiler.end('step');
}
const gridBenchmarks: { subdivision: number; cellCount: number }[] = [];
profiler.begin(`grid-generation-n${options.n}`);
const targetGrid = createSphereGrid(options.n);
profiler.end(`grid-generation-n${options.n}`);
gridBenchmarks.push({
  subdivision: options.n,
  cellCount: targetGrid.cellCount,
});
profiler.begin(`initial-state-generation-n${options.n}`);
const initialState = generateInitialState(
  targetGrid,
  DEFAULT_INITIAL_GENERATION_CONFIG,
  options.seed,
);
profiler.end(`initial-state-generation-n${options.n}`);
for (let subdivision = 6; subdivision <= 8; subdivision += 1) {
  if (subdivision === options.n) continue;
  profiler.begin(`grid-generation-n${subdivision}`);
  const grid = createSphereGrid(subdivision);
  profiler.end(`grid-generation-n${subdivision}`);
  gridBenchmarks.push({ subdivision, cellCount: grid.cellCount });
}
console.log(
  JSON.stringify(
    {
      ...options,
      gridBenchmarks,
      initialState: {
        plateCount: initialState.plateCount,
        cellCount: initialState.plateId.length,
      },
      profile: profiler.report(),
    },
    null,
    2,
  ),
);
