// Worker message protocol (spec 10.4, M6 stage A). Commands
// flow main -> worker, events worker -> main, both as
// discriminated unions. The worker owns the whole simulation
// state; the main thread receives only frames and metadata,
// with frame buffers transferred rather than copied.
//
// seek / loadCheckpoint / checkpointReady are part of the
// spec 10.4 vocabulary but belong to stage B (checkpoints);
// in stage A the worker answers them with an error. Playback
// seeking within retained frames is a main-thread operation
// and needs no worker command.

import type { InitialGenerationConfig } from '../core/init/types.ts';
import type { HotspotSnapshot, PlaybackFrame } from '../playback/frame.ts';

/**
 * Process settings the UI can change. They are applied by the
 * worker at a step boundary and affect subsequently computed
 * steps; already retained frames are history and do not
 * change. (The edit log that records such changes for
 * reproducibility is stage C.)
 */
export interface SimulationProcessSettings {
  motionAlpha: number;
  motionRelaxationTauMyr: number;
  seaLevelMode: 'fixed' | 'keepLandFraction';
  eventCollisionLockEnabled: boolean;
  eventSlabBreakoffEnabled: boolean;
  eventSmallPlateMergeEnabled: boolean;
  eventSubductionInitiationEnabled: boolean;
  eventContinentalRiftEnabled: boolean;
  volcanoEnabled: boolean;
  erosionEnabled: boolean;
  erosionCoefficientK: number;
  hotspotCount: number;
  hotspotSeed: number;
}

export type WorkerEdit =
  | { kind: 'process'; settings: SimulationProcessSettings }
  | { kind: 'frameInterval'; intervalSteps: number };

export type WorkerCommand =
  | {
      type: 'init';
      requestId: number;
      seed: number;
      subdivision: number;
      initialConfig: InitialGenerationConfig;
      process: SimulationProcessSettings;
      durationMyr: number;
      frameMemoryBudgetBytes: number;
    }
  | { type: 'run'; requestId: number }
  | { type: 'pause'; requestId: number }
  | { type: 'cancel'; requestId: number }
  | { type: 'edit'; requestId: number; edit: WorkerEdit }
  | { type: 'seek'; requestId: number; timeMyr: number }
  | { type: 'loadCheckpoint'; requestId: number; checkpoint: ArrayBuffer };

export type ComputeStatus =
  'ready' | 'running' | 'paused' | 'cancelled' | 'complete';

export interface WorkerMetadata {
  seed: number;
  subdivision: number;
  cellCount: number;
  dtMyr: number;
  durationMyr: number;
  totalSteps: number;
  frameIntervalSteps: number;
  plateCapacity: number;
  hotspots: HotspotSnapshot;
}

export type WorkerEvent =
  | {
      type: 'ready';
      requestId: number;
      metadata: WorkerMetadata;
      frame: PlaybackFrame;
    }
  | {
      type: 'metadata';
      requestId: number;
      hotspots: HotspotSnapshot;
      frameIntervalSteps: number;
    }
  | {
      type: 'progress';
      requestId: number;
      status: ComputeStatus;
      completedSteps: number;
      totalSteps: number;
      computedTimeMyr: number;
    }
  | { type: 'frameReady'; requestId: number; frame: PlaybackFrame }
  | { type: 'checkpointReady'; requestId: number; checkpoint: ArrayBuffer }
  | { type: 'error'; requestId: number; message: string };
