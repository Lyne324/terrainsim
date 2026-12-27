// History snapshots (spec 7.7, M6 stage C): everything the
// main thread needs to keep a computed history while
// another branch is active, and to persist it to IndexedDB
// (src/io/history.ts). A snapshot holds the retained frames
// and serialized checkpoints the worker emitted, the edit
// log and event log, and the settings the history was
// created with. Branches are independent because each
// snapshot owns its frames/checkpoints/log copies; switching
// branches hands the snapshot's checkpoints and edit log
// back to the worker (loadHistory), which recomputes the
// tip state exactly.
//
// Memory (M6-C finishing): snapshots are transient. The
// main thread does not retain checkpoint copies of the
// active history (the worker exports a thinned series on
// demand for branch/save), and inactive branches are kept
// in IndexedDB with only a summary in memory, so retained
// history memory is the active frames plus the worker's
// checkpoint series regardless of branch count.

import type {
  InitialGenerationConfig,
  ManualInitialSpec,
} from '../core/init/types.ts';
import type {
  EditLogEntry,
  ManualCrustLayer,
  SimEventRecord,
  SimulationProcessSettings,
} from '../worker/protocol.ts';
import type { PlaybackFrame } from './frame.ts';

export interface HistoryCheckpoint {
  step: number;
  /** Serialized checkpoint (core/sim/checkpoint.ts format). */
  buffer: ArrayBuffer;
}

export interface HistorySnapshot {
  id: string;
  name: string;
  /** 'branch' snapshots are inactive branches parked in
   * IndexedDB; 'saved' are explicit user saves. */
  kind?: 'branch' | 'saved';
  seed: number;
  subdivision: number;
  initialConfig: InitialGenerationConfig;
  /** Process settings the history started with. */
  initialProcess: SimulationProcessSettings;
  /** Process settings in force at the computed tip. */
  process: SimulationProcessSettings;
  durationMyr: number;
  totalSteps: number;
  dtMyr: number;
  frameIntervalSteps: number;
  plateCapacity: number;
  frameBudgetBytes: number;
  checkpointBudgetBytes: number;
  /** Planet radius / fixed sea level (project planet). */
  radiusKm?: number;
  seaLevelM?: number;
  /** Initial crust mode and manual layer (M7 stage B). */
  crustMode?: 'auto' | 'manual';
  manualCrustLayer?: ManualCrustLayer;
  /** Manual plate shape / locks (M7-C2). */
  manualInitial?: ManualInitialSpec;
  /** Step computation had reached when snapshotted. */
  completedSteps: number;
  positionMyr: number;
  editLog: EditLogEntry[];
  events: SimEventRecord[];
  frames: PlaybackFrame[];
  checkpoints: HistoryCheckpoint[];
}

/** Deep-copies the mutable log/settings parts of a snapshot. */
export function cloneHistorySnapshot(
  snapshot: HistorySnapshot,
): HistorySnapshot {
  return {
    ...snapshot,
    initialConfig: structuredClone(snapshot.initialConfig),
    initialProcess: { ...snapshot.initialProcess },
    process: { ...snapshot.process },
    editLog: structuredClone(snapshot.editLog),
    events: structuredClone(snapshot.events),
    manualInitial: snapshot.manualInitial
      ? {
          plateId: snapshot.manualInitial.plateId?.slice(),
          lockedPlateId: snapshot.manualInitial.lockedPlateId?.slice(),
          shapeLockedPlateIds:
            snapshot.manualInitial.shapeLockedPlateIds === undefined
              ? undefined
              : [...snapshot.manualInitial.shapeLockedPlateIds],
          velocityLockedPlateIds:
            snapshot.manualInitial.velocityLockedPlateIds === undefined
              ? undefined
              : [...snapshot.manualInitial.velocityLockedPlateIds],
          crustLockMask: snapshot.manualInitial.crustLockMask?.slice(),
          crustLockElevationM:
            snapshot.manualInitial.crustLockElevationM?.slice(),
          crustLockApplied: snapshot.manualInitial.crustLockApplied,
        }
      : undefined,
    manualCrustLayer: snapshot.manualCrustLayer
      ? {
          elevationM: snapshot.manualCrustLayer.elevationM?.slice(),
          crustType: snapshot.manualCrustLayer.crustType?.slice(),
        }
      : undefined,
    // Frames and checkpoint buffers are treated as immutable
    // once emitted; sharing them between snapshots is safe
    // because neither the worker nor the UI mutates them.
    frames: [...snapshot.frames],
    checkpoints: [...snapshot.checkpoints],
  };
}
