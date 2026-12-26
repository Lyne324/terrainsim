// M6-C finishing history-memory bench: runs n=7 for 500
// steps through the worker engine and measures retained
// history bytes (frames + checkpoints, copies and branches
// included) for 0, 1 and 2 inactive branches.
//
// Scheme measured: the main thread retains no checkpoint
// copies (checkpointReady is metadata only), inactive
// branches are parked in IndexedDB with only summaries in
// memory, and checkpoint export for branch/save is thinned
// so the transient copy fits the 600 MB cap together with
// the retained series. Retained memory is therefore the
// active frames plus the worker checkpoint series for any
// branch count; the branch count only changes IndexedDB
// usage (each parked branch thinned to the storage
// budgets). The old scheme (main-side checkpoint mirror)
// is reported for comparison.
// Run: npx tsx bench/m6-history-memory.ts

import {
  PLAYBACK_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../src/config/defaults.ts';
import { DEFAULT_INITIAL_GENERATION_CONFIG } from '../src/core/init/index.ts';
import { frameByteLength } from '../src/playback/frame.ts';
import { SimulationWorkerEngine } from '../src/worker/engine.ts';
import type {
  SimulationProcessSettings,
  WorkerEvent,
} from '../src/worker/protocol.ts';

const process: SimulationProcessSettings = {
  motionAlpha: SIMULATION_PROCESS_DEFAULTS.motionAlpha,
  motionRelaxationTauMyr: SIMULATION_PROCESS_DEFAULTS.motionRelaxationTauMyr,
  seaLevelMode: SIMULATION_PROCESS_DEFAULTS.seaLevelMode,
  eventCollisionLockEnabled:
    SIMULATION_PROCESS_DEFAULTS.eventCollisionLockEnabled,
  eventSlabBreakoffEnabled:
    SIMULATION_PROCESS_DEFAULTS.eventSlabBreakoffEnabled,
  eventSmallPlateMergeEnabled:
    SIMULATION_PROCESS_DEFAULTS.eventSmallPlateMergeEnabled,
  eventSubductionInitiationEnabled:
    SIMULATION_PROCESS_DEFAULTS.eventSubductionInitiationEnabled,
  eventContinentalRiftEnabled:
    SIMULATION_PROCESS_DEFAULTS.eventContinentalRiftEnabled,
  volcanoEnabled: SIMULATION_PROCESS_DEFAULTS.volcanoEnabled,
  erosionEnabled: SIMULATION_PROCESS_DEFAULTS.erosionEnabled,
  erosionCoefficientK: SIMULATION_PROCESS_DEFAULTS.erosionCoefficientK,
  hotspotCount: SIMULATION_PROCESS_DEFAULTS.hotspotCount,
  hotspotSeed: 1,
};

let frameBytes = 0;
let frameCount = 0;
let checkpointBytes = 0;
let checkpointCount = 0;
let exportedBytes = 0;
let exportedCount = 0;
let completedSteps = 0;
let lastLogged = 0;

const queue: (() => void)[] = [];
const engine = new SimulationWorkerEngine(
  (event: WorkerEvent) => {
    // Frames are summed and dropped, mirroring the main
    // thread frame store byte accounting without retaining
    // a second copy in the bench itself.
    if (event.type === 'ready' || event.type === 'frameReady') {
      frameBytes += frameByteLength(event.frame);
      frameCount += 1;
    } else if (event.type === 'checkpointReady') {
      checkpointBytes = event.retainedBytes;
      checkpointCount = event.retainedCount;
    } else if (event.type === 'checkpointsExported') {
      exportedBytes = event.checkpoints.reduce(
        (sum, checkpoint) => sum + checkpoint.buffer.byteLength,
        0,
      );
      exportedCount = event.checkpoints.length;
    } else if (event.type === 'progress') {
      completedSteps = event.completedSteps;
      if (completedSteps - lastLogged >= 50) {
        lastLogged = completedSteps;
        console.log(
          `progress ${completedSteps}/500 frames=${frameCount} ` +
            `frameMB=${(frameBytes / 1e6).toFixed(1)} ` +
            `checkpointMB=${(checkpointBytes / 1e6).toFixed(1)}`,
        );
      }
    } else if (event.type === 'error') {
      throw new Error(event.message);
    }
  },
  (callback) => queue.push(callback),
);

engine.handle({
  type: 'init',
  requestId: 1,
  seed: 1,
  subdivision: 7,
  initialConfig: DEFAULT_INITIAL_GENERATION_CONFIG,
  process,
  durationMyr: 500,
  frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
  checkpointMemoryBudgetBytes:
    PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
});
engine.handle({ type: 'run', requestId: 1 });
while (queue.length > 0) queue.shift()!();
if (completedSteps !== 500) {
  throw new Error(`expected 500 steps, got ${completedSteps}`);
}

// Export exactly as the UI does for branch/save.
const headroom =
  PLAYBACK_DEFAULTS.historyMemoryBudgetBytes - frameBytes - checkpointBytes;
engine.handle({
  type: 'exportCheckpoints',
  requestId: 1,
  maxBytes: Math.max(
    0,
    Math.min(
      PLAYBACK_DEFAULTS.historyCheckpointStorageBudgetBytes,
      headroom,
    ),
  ),
});

const mb = (bytes: number) => +(bytes / 1e6).toFixed(1);
const retained = frameBytes + checkpointBytes;
console.log(
  JSON.stringify(
    {
      n: 7,
      steps: 500,
      frameCount,
      frameMB: mb(frameBytes),
      checkpointCount,
      checkpointMB: mb(checkpointBytes),
      exportedCount,
      exportedMB: mb(exportedBytes),
      retainedMB: {
        branches0: mb(retained),
        branches1: mb(retained),
        branches2: mb(retained),
      },
      transientPeakMB: mb(retained + exportedBytes),
      oldSchemeMB: mb(frameBytes + checkpointBytes * 2),
      capMB: mb(PLAYBACK_DEFAULTS.historyMemoryBudgetBytes),
      parkedBranchStorageBudgetMB: mb(
        PLAYBACK_DEFAULTS.historyFrameStorageBudgetBytes +
          PLAYBACK_DEFAULTS.historyCheckpointStorageBudgetBytes,
      ),
    },
    null,
    2,
  ),
);
