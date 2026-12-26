// M6 stage C persistence sizing bench: measures frame and
// checkpoint sizes and restore cost at n=6/n=7 to decide
// what IndexedDB storage keeps (src/io/history.ts).
// Run: npx tsx bench/m6-persistence.ts

import { performance } from 'node:perf_hooks';
import { PLAYBACK_DEFAULTS } from '../src/config/defaults.ts';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  captureCheckpoint,
  createSimState,
  deserializeCheckpoint,
  restoreCheckpoint,
  serializeCheckpoint,
  stepSimulation,
} from '../src/core/sim.ts';
import {
  chooseCheckpointIntervalSteps,
  retainedCheckpointCount,
} from '../src/playback/checkpoint.ts';
import {
  decodeFrame,
  createDisplayBuffers,
  captureFrame,
  frameByteLength,
} from '../src/playback/frame.ts';

for (const n of [6, 7]) {
  const grid = createSphereGrid(n);
  const state = createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 1),
    grid,
    {},
    1,
  );
  for (let step = 0; step < 50; step += 1) stepSimulation(state);
  const frame = captureFrame(state);
  const checkpoint = captureCheckpoint(state);
  const buffer = serializeCheckpoint(checkpoint);

  const deserializeStart = performance.now();
  const data = deserializeCheckpoint(buffer.slice(0));
  const deserializeMs = performance.now() - deserializeStart;
  const restoreStart = performance.now();
  restoreCheckpoint(state, data);
  const restoreMs = performance.now() - restoreStart;
  const display = createDisplayBuffers(grid.cellCount, state.plates.capacity, {
    count: 0,
    position: new Float64Array(0),
    strength: new Float64Array(0),
  });
  const decodeStart = performance.now();
  decodeFrame(frame, null, 0, display);
  const decodeMs = performance.now() - decodeStart;

  const frames500 = frameByteLength(frame) * 501;
  const checkpointInterval = chooseCheckpointIntervalSteps(
    500,
    buffer.byteLength,
    PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
  );
  const checkpoints500 =
    buffer.byteLength * retainedCheckpointCount(500, checkpointInterval);
  console.log(
    JSON.stringify({
      n,
      cells: grid.cellCount,
      frameBytes: frameByteLength(frame),
      checkpointBytes: buffer.byteLength,
      frames500MB: +(frames500 / 1e6).toFixed(1),
      checkpoints500MB: +(checkpoints500 / 1e6).toFixed(1),
      checkpointIntervalSteps: checkpointInterval,
      frameStorageBudgetMB:
        PLAYBACK_DEFAULTS.historyFrameStorageBudgetBytes / 1e6,
      checkpointStorageBudgetMB:
        PLAYBACK_DEFAULTS.historyCheckpointStorageBudgetBytes / 1e6,
      deserializeMs: +deserializeMs.toFixed(2),
      restoreMs: +restoreMs.toFixed(2),
      frameDecodeMs: +decodeMs.toFixed(2),
    }),
  );
}
