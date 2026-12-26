// Playback measurements for spec 7.8 (M6 stage A): frame
// capture cost, seek decode cost at n=6/n=7, and the frame
// memory estimate/interval for the default 500 Myr run.
// Usage: npx tsx bench/playback.ts [--n 6,7] [--iterations 200]
// Renderer paint time is not included; this measures the
// main-thread work playback itself adds (store lookup plus
// frame decode into preallocated display buffers).

import {
  PLAYBACK_DEFAULTS,
  SIMULATION_DEFAULTS,
} from '../src/config/defaults.ts';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import { createSimState, stepSimulation } from '../src/core/sim.ts';
import {
  FrameStore,
  captureFrame,
  captureHotspots,
  chooseFrameIntervalSteps,
  createDisplayBuffers,
  decodeFrame,
  estimateFrameBytes,
  retainedFrameCount,
  type PlaybackFrame,
} from '../src/playback/frame.ts';

function readOptions(args: string[]): {
  subdivisions: number[];
  iterations: number;
} {
  let subdivisions = [6, 7];
  let iterations = 200;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--n') {
      subdivisions = args[index + 1]!.split(',').map(Number);
      index += 1;
    } else if (args[index] === '--iterations') {
      iterations = Number(args[index + 1]);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${args[index]}`);
    }
  }
  return { subdivisions, iterations };
}

const options = readOptions(process.argv.slice(2));
const totalSteps = Math.round(
  SIMULATION_DEFAULTS.durationMyr / SIMULATION_DEFAULTS.dtMyr,
);

const results = options.subdivisions.map((n) => {
  const grid = createSphereGrid(n);
  const initial = generateInitialState(
    grid,
    DEFAULT_INITIAL_GENERATION_CONFIG,
    1,
  );
  const state = createSimState(initial, grid, {}, 1);
  stepSimulation(state);

  const captureStart = performance.now();
  let frame: PlaybackFrame | null = null;
  const captureIterations = 20;
  for (let index = 0; index < captureIterations; index += 1) {
    frame = captureFrame(state);
  }
  const captureMs = (performance.now() - captureStart) / captureIterations;

  // A full 500-frame history sharing one frame's arrays: seek
  // timing depends on lookup + decode, not on distinct data.
  const store = new FrameStore(Number.MAX_SAFE_INTEGER);
  for (let step = 0; step <= totalSteps; step += 1) {
    store.add({ ...frame!, step, timeMyr: step * SIMULATION_DEFAULTS.dtMyr });
  }
  const display = createDisplayBuffers(
    grid.cellCount,
    state.plates.capacity,
    captureHotspots(state),
  );
  // Deterministic pseudo-random seek positions (no Math.random
  // in project code; a simple LCG is enough for timing).
  let seed = 123456789;
  const nextPosition = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return (seed / 2147483648) * SIMULATION_DEFAULTS.durationMyr;
  };
  const seekStart = performance.now();
  for (let index = 0; index < options.iterations; index += 1) {
    const position = nextPosition();
    const frameIndex = store.indexAtOrBefore(position);
    const base = store.frameAt(frameIndex)!;
    const next = store.frameAt(frameIndex + 1);
    const alpha =
      next === null
        ? 0
        : (position - base.timeMyr) / (next.timeMyr - base.timeMyr);
    decodeFrame(base, next, alpha, display);
  }
  const seekDecodeMs = (performance.now() - seekStart) / options.iterations;

  const interval = chooseFrameIntervalSteps(
    totalSteps,
    grid.cellCount,
    state.plates.capacity,
    PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
  );
  const estimatedBytes =
    retainedFrameCount(totalSteps, interval) *
    estimateFrameBytes(grid.cellCount, state.plates.capacity);

  return {
    n,
    cellCount: grid.cellCount,
    frameBytes: estimateFrameBytes(grid.cellCount, frame!.plateIds.length),
    frameIntervalSteps: interval,
    retainedFrames: retainedFrameCount(totalSteps, interval),
    estimatedHistoryMb: estimatedBytes / PLAYBACK_DEFAULTS.bytesPerMegabyte,
    budgetMb:
      PLAYBACK_DEFAULTS.frameMemoryBudgetBytes /
      PLAYBACK_DEFAULTS.bytesPerMegabyte,
    captureMsPerFrame: captureMs,
    seekDecodeMs,
    decodeUpdatesPerSecond: 1000 / seekDecodeMs,
  };
});

console.log(JSON.stringify({ totalSteps, results }, null, 2));
