// Worker message protocol (spec 10.4, M6 stages A/B/C).
// Commands flow main -> worker, events worker -> main, both
// as discriminated unions. The worker owns the whole
// simulation state; the main thread receives only frames,
// metadata and checkpoint buffers, transferred rather than
// copied.
//
// Playback seeking within retained frames is a main-thread
// operation. The worker seek command recomputes an unsaved
// step from the nearest retained checkpoint (spec 7.3) and
// answers with a seekFrame event; it never disturbs the
// main computation state. Recompute runs in scheduled
// chunks, reporting seekProgress, and can be cancelled with
// cancelSeek (stage C). loadCheckpoint replaces the main
// computation state with a serialized checkpoint and
// answers with ready (the main thread rebuilds its frame
// history from that step). checkpointReady is emitted for
// every captured checkpoint with metadata only: the main
// thread retains no checkpoint copies (M6-C finishing
// memory cap), and requests a thinned serialized series
// with exportCheckpoints only when branching or saving.
//
// Stage C: every edit the worker applies is recorded in an
// edit log with the step at which it was applied and
// reported back as editApplied; recompute replays the log
// so edited runs reproduce exactly (spec 7.7). Discrete
// events are reported as eventLog deltas for the timeline
// markers (spec 7.6). resumeFrom discards the computed
// history after a step and continues from there;
// loadHistory restores a whole retained history (branch
// switch / IndexedDB restore): checkpoint series, edit log
// and the state recomputed to the history tip.

import type { InitialGenerationConfig } from '../core/init/types.ts';
import type { HotspotSnapshot, PlaybackFrame } from '../playback/frame.ts';

/**
 * Process settings the UI can change. They are applied by the
 * worker at a step boundary and affect subsequently computed
 * steps; already retained frames are history and do not
 * change. Each application is recorded in the edit log
 * (stage C) so recompute can replay it.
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
  | { kind: 'frameInterval'; intervalSteps: number }
  | {
      kind: 'plateOmega';
      plateId: number;
      /** Angular velocity, world frame, rad/Myr. */
      omega: [number, number, number];
    };

/**
 * One recorded edit (spec 7.7). `step` is the computation
 * step at which the edit was applied: it affects the
 * transition from `step` to `step + 1` and later steps.
 * Recompute from a checkpoint at or before `step` replays
 * the entry when the scratch state reaches `step`.
 */
export interface EditLogEntry {
  step: number;
  edit: WorkerEdit;
}

/** One discrete event for the timeline markers (spec 7.6). */
export interface SimEventRecord {
  /** EVENT_* type (core/sim/events.ts). */
  type: number;
  timeMyr: number;
  /** Unit-vector position [x, y, z], z north. */
  position: [number, number, number];
  plateA: number;
  plateB: number;
  plateNew: number;
}

/**
 * Full cell/plate state at one computed step, for exports
 * (spec 9.4, M7 stage A). Frames do not retain thickness,
 * age, volcanic body or sediment, so the worker recomputes
 * the requested step from the nearest checkpoint (replaying
 * the edit log, exactly like seek) and transfers these
 * field copies; the main thread encodes files from them in
 * chunks so the UI stays operable. Elevation is absolute
 * (m); display/export heights are elevation - seaLevelM.
 */
export interface ExportPlateInfo {
  plateId: number;
  active: boolean;
  /** Angular velocity, world frame, rad/Myr. */
  omega: [number, number, number];
  /** Cumulative rotation [x, y, z, w], local -> world. */
  quaternion: [number, number, number, number];
  /** Cell-area share of the globe, 0..1. */
  areaFraction: number;
  areaKm2: number;
  /** Continental share of this plate's area, 0..1. */
  continentFraction: number;
  cellCount: number;
}

export interface ExportSnapshot {
  step: number;
  timeMyr: number;
  seaLevelM: number;
  radiusKm: number;
  subdivision: number;
  elevationM: Float32Array;
  plateId: Uint16Array;
  crustType: Uint8Array;
  thicknessKm: Float32Array;
  ageMyr: Float32Array;
  volcanicKm: Float32Array;
  sedimentKm: Float32Array;
  boundaryType: Uint8Array;
  plates: ExportPlateInfo[];
  /** Discrete events up to this step (spec 7.6). */
  events: SimEventRecord[];
  hotspots: HotspotSnapshot;
}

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
      checkpointMemoryBudgetBytes: number;
      /**
       * Edit log to replay as computation advances (project
       * file load, spec 9.2/7.7). Entries apply when the
       * computation reaches their step, exactly as they were
       * originally applied.
       */
      editLog?: EditLogEntry[];
      /** Step length, Myr (project simulation.dtMyr). */
      dtMyr?: number;
      /** Planet radius / fixed sea level (project planet). */
      radiusKm?: number;
      seaLevelM?: number;
    }
  | { type: 'run'; requestId: number }
  | { type: 'pause'; requestId: number }
  | { type: 'cancel'; requestId: number }
  | { type: 'edit'; requestId: number; edit: WorkerEdit }
  | { type: 'seek'; requestId: number; timeMyr: number }
  | { type: 'cancelSeek'; requestId: number }
  | {
      type: 'exportState';
      requestId: number;
      /** Computed step to export (spec 9.4). */
      step: number;
    }
  | { type: 'cancelExport'; requestId: number }
  | { type: 'loadCheckpoint'; requestId: number; checkpoint: ArrayBuffer }
  | { type: 'resumeFrom'; requestId: number; step: number }
  | {
      type: 'exportCheckpoints';
      requestId: number;
      /** Thin the exported series to at most this many bytes
       * (first and latest always kept). */
      maxBytes: number;
    }
  | {
      type: 'loadHistory';
      requestId: number;
      /** Serialized checkpoints, ascending by step. */
      checkpoints: ArrayBuffer[];
      editLog: EditLogEntry[];
      /** Step the history had computed to (its tip). */
      targetStep: number;
      totalSteps: number;
      frameIntervalSteps: number;
      process: SimulationProcessSettings;
    };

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
  checkpointIntervalSteps: number;
  checkpointBudgetBytes: number;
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
      checkpointIntervalSteps: number;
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
  | { type: 'seekFrame'; requestId: number; frame: PlaybackFrame }
  | {
      type: 'seekProgress';
      requestId: number;
      targetStep: number;
      /** Steps recomputed so far in this seek. */
      recomputedSteps: number;
      /** Steps this seek has to recompute in total. */
      totalRecomputeSteps: number;
    }
  | { type: 'seekCancelled'; requestId: number; targetStep: number }
  | {
      type: 'exportProgress';
      requestId: number;
      targetStep: number;
      recomputedSteps: number;
      totalRecomputeSteps: number;
    }
  | { type: 'exportReady'; requestId: number; snapshot: ExportSnapshot }
  | { type: 'exportCancelled'; requestId: number; targetStep: number }
  | { type: 'editApplied'; requestId: number; entry: EditLogEntry }
  | {
      type: 'eventLog';
      requestId: number;
      /** True: replace the whole list. False: append. */
      reset: boolean;
      events: SimEventRecord[];
    }
  | {
      type: 'historyReplaced';
      requestId: number;
      reason: 'resume' | 'load';
      metadata: WorkerMetadata;
      frame: PlaybackFrame;
      completedSteps: number;
    }
  | {
      type: 'checkpointReady';
      requestId: number;
      step: number;
      timeMyr: number;
      byteLength: number;
      retainedCount: number;
      retainedBytes: number;
      intervalSteps: number;
    }
  | {
      type: 'checkpointsExported';
      requestId: number;
      checkpoints: { step: number; buffer: ArrayBuffer }[];
      retainedCount: number;
      retainedBytes: number;
    }
  | { type: 'error'; requestId: number; message: string };
