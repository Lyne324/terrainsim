// M6 stage B checkpoint measurements (spec 7.3/7.8b):
// serialized checkpoint sizes at n=5/6/7, the interval the
// 200 MB budget chooses for a 500-step run, and resume
// hash checks crossing locking/merge/rift at n=5 and n=7.
// Prints progress per phase; run detached with a log.

import { PLAYBACK_DEFAULTS } from '../src/config/defaults.ts';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  EVENT_COLLISION_LOCK,
  EVENT_CONTINENTAL_RIFT,
  EVENT_SMALL_PLATE_MERGE,
  captureCheckpoint,
  createSimState,
  deserializeCheckpoint,
  hashSimState,
  restoreCheckpoint,
  serializeCheckpoint,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';
import {
  chooseCheckpointIntervalSteps,
  estimateCheckpointBytes,
  retainedCheckpointCount,
} from '../src/playback/checkpoint.ts';

const startedAt = Date.now();
function log(message: string): void {
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`[${elapsed}s] ${message}`);
}

function makeState(subdivision: number, seed: number): SimState {
  const grid = createSphereGrid(subdivision);
  return createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed),
    grid,
    {},
    seed,
  );
}

function eventSummary(state: SimState): string {
  const kinds: [number, string][] = [
    [EVENT_COLLISION_LOCK, 'lock'],
    [EVENT_SMALL_PLATE_MERGE, 'smallMerge'],
    [EVENT_CONTINENTAL_RIFT, 'rift'],
  ];
  return kinds
    .map(([type, name]) => {
      const steps: number[] = [];
      for (let index = 0; index < state.eventLog.count; index += 1) {
        if (state.eventLog.type[index] === type) {
          steps.push(Math.round(state.eventLog.timeMyr[index]!));
        }
      }
      return `${name}=${steps.length}[${steps.join(',')}]`;
    })
    .join(' ');
}

function resumeCheck(
  subdivision: number,
  seed: number,
  totalSteps: number,
  resumePoints: number[],
): boolean {
  log(
    `n=${subdivision} seed=${seed} through-run ${totalSteps} steps, ` +
      `resume points ${resumePoints.join('/')}`,
  );
  const through = makeState(subdivision, seed);
  const checkpoints = new Map<number, ReturnType<typeof captureCheckpoint>>();
  if (resumePoints.includes(0)) {
    checkpoints.set(0, captureCheckpoint(through));
  }
  for (let step = 1; step <= totalSteps; step += 1) {
    stepSimulation(through);
    if (resumePoints.includes(step)) {
      checkpoints.set(step, captureCheckpoint(through));
    }
    if (step % 50 === 0) log(`  through step ${step}/${totalSteps}`);
  }
  const finalHash = hashSimState(through);
  log(`  final hash ${finalHash} events ${eventSummary(through)}`);
  let ok = true;
  for (const point of resumePoints) {
    const data = checkpoints.get(point)!;
    const restored = deserializeCheckpoint(serializeCheckpoint(data));
    const state = makeState(subdivision, seed);
    const dirtySteps = Math.min(totalSteps, point + 30);
    for (let step = 0; step < dirtySteps; step += 1) {
      stepSimulation(state);
    }
    restoreCheckpoint(state, restored);
    for (let step = point; step < totalSteps; step += 1) {
      stepSimulation(state);
    }
    const hash = hashSimState(state);
    const match = hash === finalHash;
    ok &&= match;
    log(
      `  resume@${point} bytes=${data.byteLength} ` +
        `final=${hash} match=${match}`,
    );
  }
  return ok;
}

function sizeCheck(subdivision: number): void {
  const state = makeState(subdivision, 1);
  const atZero = captureCheckpoint(state);
  for (let step = 0; step < 50; step += 1) stepSimulation(state);
  const atFifty = captureCheckpoint(state);
  const estimate = estimateCheckpointBytes(
    state.grid.cellCount,
    state.samples.capacity,
    state.plates.capacity,
    state.eventLog.capacity,
  );
  const budget = PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes;
  const interval = chooseCheckpointIntervalSteps(500, estimate, budget);
  const retained = retainedCheckpointCount(500, interval);
  log(
    `n=${subdivision} cells=${state.grid.cellCount} ` +
      `bytes@0=${atZero.byteLength} bytes@50=${atFifty.byteLength} ` +
      `estimate=${estimate} interval500=${interval} ` +
      `retained=${retained} retainedBytes~=${retained * atFifty.byteLength} ` +
      `budget=${budget}`,
  );
}

let ok = true;
sizeCheck(5);
sizeCheck(6);
ok &&= resumeCheck(5, 3, 260, [0, 1, 7, 50, 51, 100, 137, 200, 259]);
sizeCheck(7);
ok &&= resumeCheck(7, 2, 160, [50, 100]);
log(ok ? 'ALL MATCH' : 'MISMATCH');
process.exit(ok ? 0 : 1);
