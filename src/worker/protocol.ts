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

import type {
  InitialGenerationConfig,
  ManualInitialSpec,
} from '../core/init/types.ts';
import type { CrustEditPayload } from '../core/sim/edit.ts';

export type {
  BrushCrustEdit,
  CrustEditPayload,
  EraserCrustEdit,
  FillCrustEdit,
  ImageCrustEdit,
  SmoothCrustEdit,
} from '../core/sim/edit.ts';

/**
 * Manual crust layer from a project file (spec 4.3/9.2):
 * when initial.crust.mode is 'manual', these per-cell
 * arrays are authoritative for the initial crust and the
 * generation parameters only supply plates/motion. In
 * 'auto' mode layers are a snapshot and are not applied.
 */
export type { ManualInitialSpec };

export interface ManualCrustLayer {
  /** Absolute elevation per cell, m. */
  elevationM?: Int16Array;
  /** Crust type per cell (0 oceanic, 1 continental). */
  crustType?: Uint8Array;
}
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
      /**
       * Motion-lock toggle (M7 finishing): applied at the
       * computation tip without regenerating the initial
       * state, so computed history and the edit log survive.
       * From the next step the plate's omega is held at
       * omega0 (locked) or follows force balance again.
       * The initial lock specification stays in
       * manualInitial.velocityLockedPlateIds; this entry
       * records the mid-run change so recompute, resume,
       * branch and project load replay it at the same step.
       */
      kind: 'velocityLock';
      plateId: number;
      locked: boolean;
    }
  | {
      kind: 'plateOmega';
      plateId: number;
      /** Angular velocity, world frame, rad/Myr. */
      omega: [number, number, number];
    }
  | {
      kind: 'crust';
      crust: CrustEditPayload;
      /**
       * Brush-stroke grouping for undo: consecutive crust
       * entries with the same strokeId undo/redo as one
       * hand. Absent for image imports (one hand each).
       */
      strokeId?: string;
    }
  | {
      /**
       * An edit kind this version does not understand,
       * preserved verbatim from a project file so a
       * load -> save round trip does not lose it (spec 9.2
       * unknown-field preservation). Applying it is a no-op.
       */
      kind: 'unknown';
      raw: Record<string, unknown>;
    };

/**
 * One recorded edit (spec 7.7). `step` is the computation
 * step at which the edit was applied. Process/omega edits
 * affect the transition from `step` to `step + 1`; crust
 * edits (hand-drawing / image import, M7 stage B) are part
 * of the state at `step` itself, so the frame and any
 * checkpoint at `step` already include them and recompute
 * applies them on arrival at `step`. Recompute from a
 * checkpoint at or before `step` replays the entry when
 * the scratch state reaches `step`.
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
  /**
   * Base elevation (e_base, m, absolute) before transition
   * smoothing, trench deepening and volcanic/sediment
   * composition. The re-import heightmap export (M7-C1
   * trial) writes this instead of the smoothed elevation.
   * Optional for snapshots constructed outside the worker;
   * the worker always supplies it.
   */
  elevationBaseM?: Float32Array;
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
      /** Manual initial crust (project layers, mode manual). */
      manualCrustLayer?: ManualCrustLayer;
      /** Manual plate shape / locks (M7-C2). */
      manualInitial?: ManualInitialSpec;
    }
  | { type: 'run'; requestId: number }
  | { type: 'pause'; requestId: number }
  | { type: 'cancel'; requestId: number }
  | {
      type: 'edit';
      requestId: number;
      edit: WorkerEdit;
      /**
       * Step the edit applies at (crust edits at a past
       * displayed step). History after the step is
       * invalidated. Defaults to the computation tip.
       */
      step?: number;
    }
  | {
      /**
       * One hand-drawn stroke (M7-C2 item 4): all stamps
       * of a stroke at a past step append to the edit log
       * together and trigger exactly one recompute.
       * Progress/cancel semantics match a single edit.
       */
      type: 'editBatch';
      requestId: number;
      step: number;
      edits: WorkerEdit[];
    }
  | { type: 'undoEdit'; requestId: number }
  | { type: 'redoEdit'; requestId: number }
  /**
   * Cancels a running undo/redo/past-step-edit recompute
   * (M7-C1). The edit log and computation state return to
   * exactly what they were before the operation started;
   * queued edit commands are dropped with it.
   */
  | { type: 'cancelRecompute'; requestId: number }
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
      /**
       * Initial-generation parameters of this history, so
       * undo/recompute can regenerate the step-0 base state
       * when no retained checkpoint precedes the edit.
       */
      initParams?: {
        seed: number;
        subdivision: number;
        initialConfig: InitialGenerationConfig;
        dtMyr?: number;
        radiusKm?: number;
        seaLevelM?: number;
        manualCrustLayer?: ManualCrustLayer;
        manualInitial?: ManualInitialSpec;
      };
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
      /** Progress of an undo/redo/past-step-edit recompute. */
      type: 'recomputeProgress';
      requestId: number;
      reason: 'edit' | 'undo' | 'redo';
      targetStep: number;
      recomputedSteps: number;
      totalRecomputeSteps: number;
    }
  | {
      type: 'recomputeCancelled';
      requestId: number;
      reason: 'edit' | 'undo' | 'redo';
      targetStep: number;
    }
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
      reason: 'resume' | 'load' | 'edit' | 'undo' | 'redo';
      metadata: WorkerMetadata;
      frame: PlaybackFrame;
      completedSteps: number;
      /** Full edit log after the change (edit/undo/redo). */
      editLog?: EditLogEntry[];
      canUndo?: boolean;
      canRedo?: boolean;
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
      /** Retained-checkpoint count/bytes after truncation. */
      type: 'checkpointInfo';
      requestId: number;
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
