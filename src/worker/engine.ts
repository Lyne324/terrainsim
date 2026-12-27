// Simulation worker engine (spec 7.4/10.4, M6 stages A/B/C).
// Owns the grid, initial state and SimState; the main thread
// never holds calculation state. The engine is
// transport-free: the worker entry point wires it to
// postMessage, and tests drive it directly with a
// synchronous scheduler to prove the worker path reproduces
// the direct path bit for bit.
//
// Computation runs in short scheduled chunks and yields to
// the message loop between them, so pause/cancel/edit are
// received and applied at a step boundary (spec 10.4).
//
// Stage B: a full-state checkpoint is captured at step 0,
// every checkpointIntervalSteps and at the final step, and
// retained within the checkpoint memory budget (the
// interval widens when the estimate would exceed it).
// seek recomputes an unsaved step in a separate scratch
// state restored from the nearest retained checkpoint, so
// the main computation state is never disturbed; stepping
// forward one step at a time reuses the scratch state.
// loadCheckpoint replaces the main state with a serialized
// checkpoint and discards later checkpoints.
//
// Stage C: every applied edit is recorded in an edit log
// with the step at which it landed (spec 7.7); recompute
// replays log entries as the scratch state reaches their
// step, so a run edited midway reproduces exactly.
// Discrete events are reported as eventLog deltas for the
// timeline markers (spec 7.6). seek recompute is chunked
// with seekProgress events and can be cancelled.
// resumeFrom truncates the computed history after a step
// (checkpoints, edit log, event log) and continues from
// the recomputed state there. loadHistory restores a whole
// history (branch switch, IndexedDB restore): the
// checkpoint series and edit log are replaced and the main
// state is recomputed to the history tip, replaying edits.
//
// M7 stage C1: undo/redo and past-step crust edits recompute
// asynchronously in scheduled chunks with recomputeProgress
// events. The recompute runs in a scratch state against the
// post-operation edit log; the main state, checkpoints and
// redo stack are only replaced when it completes, so
// cancelRecompute restores the edit log and state to
// exactly what they were before the operation (Simeji's C1
// decision). Commands arriving during a recompute queue in
// order (brush strokes send one stamp per command) and are
// dropped if the recompute is cancelled.

import { inflateSync } from 'fflate';
import { EDIT_DEFAULTS, PLAYBACK_DEFAULTS } from '../config/defaults.ts';
import { createSphereGrid } from '../core/grid.ts';
import {
  generateInitialState,
  type InitialGenerationConfig,
} from '../core/init/index.ts';
import {
  applyBrushCrustEdit,
  applyEraserCrustEdit,
  applyFillCrustEdit,
  applyImageCrustEdit,
  applySmoothCrustEdit,
  captureCheckpoint,
  computeForces,
  createSimState,
  deriveCrustFromElevation,
  deserializeCheckpoint,
  initializeHotspots,
  restoreCheckpoint,
  serializeCheckpoint,
  stepSimulation,
  type CheckpointData,
  type SimState,
} from '../core/sim.ts';
import { computeBaseElevation } from '../core/isostasy.ts';
import { computeElevation } from '../core/sim/fields.ts';
import {
  CheckpointStore,
  chooseCheckpointIntervalSteps,
  estimateCheckpointBytes,
  thinSeriesToBudget,
} from '../playback/checkpoint.ts';
import {
  captureFrame,
  captureHotspots,
  chooseFrameIntervalSteps,
  frameTransferables,
} from '../playback/frame.ts';
import type {
  ComputeStatus,
  EditLogEntry,
  ExportPlateInfo,
  ExportSnapshot,
  ManualCrustLayer,
  ManualInitialSpec,
  SimEventRecord,
  SimulationProcessSettings,
  WorkerCommand,
  WorkerEdit,
  WorkerEvent,
  WorkerMetadata,
} from './protocol.ts';

/** Initial-generation parameters, kept so undo/recompute can
 * regenerate the step-0 base state when no retained
 * checkpoint precedes an edit (M7 stage B). */
interface EngineInitParams {
  seed: number;
  subdivision: number;
  initialConfig: InitialGenerationConfig;
  process: SimulationProcessSettings;
  durationMyr: number;
  dtMyr?: number;
  radiusKm?: number;
  seaLevelM?: number;
  manualCrustLayer?: ManualCrustLayer;
  manualInitial?: ManualInitialSpec;
}

function cloneManualInitial(
  spec: ManualInitialSpec | undefined,
): ManualInitialSpec | undefined {
  if (spec === undefined) return undefined;
  return {
    plateId: spec.plateId?.slice(),
    lockedPlateId: spec.lockedPlateId?.slice(),
    shapeLockedPlateIds:
      spec.shapeLockedPlateIds === undefined
        ? undefined
        : [...spec.shapeLockedPlateIds],
    velocityLockedPlateIds:
      spec.velocityLockedPlateIds === undefined
        ? undefined
        : [...spec.velocityLockedPlateIds],
    crustLockMask: spec.crustLockMask?.slice(),
    crustLockElevationM: spec.crustLockElevationM?.slice(),
    crustLockApplied: spec.crustLockApplied,
  };
}

export type WorkerPost = (
  event: WorkerEvent,
  transferables?: ArrayBuffer[],
) => void;

export type WorkerSchedule = (callback: () => void) => void;

const defaultSchedule: WorkerSchedule = (callback) => {
  setTimeout(callback, 0);
};

interface RecomputeJob {
  kind: 'seek' | 'export';
  targetStep: number;
  /** Scratch step when the job started (progress origin). */
  startStep: number;
  cancelled: boolean;
}

/** Async undo/redo/past-step-edit recompute (M7 stage C1). */
interface EditRecomputeJob {
  reason: 'edit' | 'undo' | 'redo';
  targetStep: number;
  startStep: number;
  scratch: SimState;
  process: SimulationProcessSettings;
  /** False when scratch is a regenerated base state whose
   * step-0 crust edits still need arrival application. */
  startIncludesCrust: boolean;
  hadCheckpointAtTarget: boolean;
  newEditLog: EditLogEntry[];
  newRedoStack: EditLogEntry[][];
  /** Pre-operation values, restored verbatim on cancel. */
  previousEditLog: EditLogEntry[];
  previousRedoStack: EditLogEntry[][];
  previousUndoFloorIndex: number;
  previousStatus: ComputeStatus;
  cancelled: boolean;
}

function exportSnapshotTransferables(snapshot: ExportSnapshot): ArrayBuffer[] {
  return [
    snapshot.elevationM.buffer as ArrayBuffer,
    ...(snapshot.elevationBaseM !== undefined
      ? [snapshot.elevationBaseM.buffer as ArrayBuffer]
      : []),
    snapshot.plateId.buffer as ArrayBuffer,
    snapshot.crustType.buffer as ArrayBuffer,
    snapshot.thicknessKm.buffer as ArrayBuffer,
    snapshot.ageMyr.buffer as ArrayBuffer,
    snapshot.volcanicKm.buffer as ArrayBuffer,
    snapshot.sedimentKm.buffer as ArrayBuffer,
    snapshot.boundaryType.buffer as ArrayBuffer,
    snapshot.hotspots.position.buffer as ArrayBuffer,
    snapshot.hotspots.strength.buffer as ArrayBuffer,
  ];
}

export class SimulationWorkerEngine {
  private requestId = 0;
  private sim: SimState | null = null;
  private process: SimulationProcessSettings | null = null;
  private initialProcess: SimulationProcessSettings | null = null;
  private seed = 0;
  private subdivision = 0;
  private totalSteps = 0;
  private frameIntervalSteps = 1;
  private checkpoints: CheckpointStore | null = null;
  private checkpointIntervalSteps: number =
    PLAYBACK_DEFAULTS.checkpointIntervalSteps;
  private checkpointBudgetBytes: number =
    PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes;
  private scratch: SimState | null = null;
  private scratchCheckpointStep = -1;
  private editLog: EditLogEntry[] = [];
  /**
   * Index of the first edit-log entry not yet applied in the
   * current timeline. After resumeFrom, entries at/after the
   * resume step are unapplied and replay as computation
   * advances again; a new edit truncates that future.
   */
  private editPointer = 0;
  private emittedEventCount = 0;
  private initParams: EngineInitParams | null = null;
  /** Undone crust-edit groups available for redo (M7-B). */
  private redoStack: EditLogEntry[][] = [];
  /**
   * Edit-log index below which crust edits are no longer
   * undoable (spec 8.4: the most recent 100 hands).
   */
  private undoFloorIndex = 0;
  private editJob: EditRecomputeJob | null = null;
  private commandQueue: WorkerCommand[] = [];
  private seekJob: RecomputeJob | null = null;
  private seekQueue: { kind: 'seek' | 'export'; targetStep: number }[] = [];
  private status: ComputeStatus = 'ready';
  private running = false;
  private scheduled = false;

  constructor(
    private readonly post: WorkerPost,
    private readonly schedule: WorkerSchedule = defaultSchedule,
  ) {}

  /**
   * Direct state access for tests and diagnostics only; the
   * worker entry point never exposes it over the protocol.
   */
  get stateForDiagnostics(): SimState | null {
    return this.sim;
  }

  /** Retained checkpoint steps/bytes/interval, for tests. */
  get checkpointInfoForDiagnostics(): {
    steps: number[];
    byteLength: number;
    intervalSteps: number;
  } | null {
    if (this.checkpoints === null) return null;
    return {
      steps: this.checkpoints.steps(),
      byteLength: this.checkpoints.byteLength,
      intervalSteps: this.checkpointIntervalSteps,
    };
  }

  /** Recorded edit log (copy), for tests and diagnostics. */
  get editLogForDiagnostics(): EditLogEntry[] {
    return this.editLog.map((entry) => ({ ...entry }));
  }

  handle(command: WorkerCommand): void {
    try {
      if (
        this.editJob !== null &&
        command.type !== 'cancelRecompute' &&
        command.type !== 'init'
      ) {
        // Preserve command order across an async edit
        // recompute (brush stamps, undo, run, seek, ...).
        this.commandQueue.push(command);
        return;
      }
      switch (command.type) {
        case 'init':
          this.init(command);
          break;
        case 'run':
          this.requireCurrent(command.requestId);
          this.run();
          break;
        case 'pause':
          this.requireCurrent(command.requestId);
          this.pause();
          break;
        case 'cancel':
          this.requireCurrent(command.requestId);
          this.cancel();
          break;
        case 'edit':
          this.requireCurrent(command.requestId);
          this.edit(command.edit, command.step);
          break;
        case 'editBatch': {
          this.requireCurrent(command.requestId);
          const edits = command.edits.filter(
            (entry): entry is Extract<WorkerEdit, { kind: 'crust' }> =>
              entry.kind === 'crust',
          );
          if (edits.length !== command.edits.length || edits.length === 0) {
            throw new RangeError('editBatch accepts crust edits only');
          }
          this.crustEdits(edits, command.step);
          break;
        }
        case 'undoEdit':
          this.requireCurrent(command.requestId);
          this.undoEdit();
          break;
        case 'redoEdit':
          this.requireCurrent(command.requestId);
          this.redoEdit();
          break;
        case 'cancelRecompute':
          this.requireCurrent(command.requestId);
          this.cancelRecompute();
          break;
        case 'seek':
          this.requireCurrent(command.requestId);
          this.seek(command.timeMyr);
          break;
        case 'cancelSeek':
          this.requireCurrent(command.requestId);
          this.cancelSeek();
          break;
        case 'exportState':
          this.requireCurrent(command.requestId);
          this.exportState(command.step);
          break;
        case 'cancelExport':
          this.requireCurrent(command.requestId);
          this.cancelExport();
          break;
        case 'loadCheckpoint':
          this.requireCurrent(command.requestId);
          this.loadCheckpoint(command.checkpoint);
          break;
        case 'resumeFrom':
          this.requireCurrent(command.requestId);
          this.resumeFrom(command.step);
          break;
        case 'loadHistory':
          this.requireCurrent(command.requestId);
          this.loadHistory(command);
          break;
        case 'exportCheckpoints':
          this.requireCurrent(command.requestId);
          this.exportCheckpoints(command.maxBytes);
          break;
      }
    } catch (caught) {
      this.running = false;
      this.post({
        type: 'error',
        requestId: command.requestId,
        message: caught instanceof Error ? caught.message : String(caught),
      });
    }
  }

  private requireCurrent(requestId: number): void {
    if (this.sim === null) {
      throw new Error('Worker is not initialised');
    }
    if (requestId !== this.requestId) {
      throw new Error('Stale worker request');
    }
  }

  /**
   * Builds the step-0 base state from initial-generation
   * parameters: generated plates/motion, manual crust layer
   * when present (spec 4.3: in manual mode layers are
   * authoritative for crust; generation parameters supply
   * plates/motion only), hotspots and force arrows. Crust
   * edits at step 0 are NOT included; callers apply them on
   * arrival so undo can regenerate the pre-paint base.
   */
  private createBaseState(params: EngineInitParams): SimState {
    const grid = createSphereGrid(params.subdivision);
    const initial = generateInitialState(
      grid,
      params.initialConfig,
      params.seed,
      params.manualInitial,
    );
    const manual = params.manualCrustLayer;
    if (manual?.elevationM !== undefined) {
      if (manual.elevationM.length !== grid.cellCount) {
        throw new RangeError(
          `Manual crust layer has ${manual.elevationM.length} cells, grid has ${grid.cellCount}`,
        );
      }
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        const derived = deriveCrustFromElevation(manual.elevationM[cell]!);
        initial.crustType[cell] = derived.crustType;
        initial.thickness[cell] = derived.thicknessKm;
        initial.age[cell] = derived.ageMyr;
      }
      computeBaseElevation(
        initial.crustType,
        initial.thickness,
        initial.age,
        initial.elevationM,
      );
    } else if (manual?.crustType !== undefined) {
      if (manual.crustType.length !== grid.cellCount) {
        throw new RangeError(
          `Manual crust layer has ${manual.crustType.length} cells, grid has ${grid.cellCount}`,
        );
      }
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        const continental = manual.crustType[cell] === 1;
        initial.crustType[cell] = continental ? 1 : 0;
        initial.thickness[cell] = continental
          ? deriveCrustFromElevation(EDIT_DEFAULTS.continentalPaintElevationM).thicknessKm
          : deriveCrustFromElevation(EDIT_DEFAULTS.oceanicPaintElevationM).thicknessKm;
        initial.age[cell] = continental
          ? 0
          : deriveCrustFromElevation(EDIT_DEFAULTS.oceanicPaintElevationM).ageMyr;
      }
      computeBaseElevation(
        initial.crustType,
        initial.thickness,
        initial.age,
        initial.elevationM,
      );
    }
    // Crust lock wins over a manual crust layer too: the
    // locked region is fixed whatever else was painted.
    const crustLock = params.manualInitial;
    if (
      crustLock?.crustLockMask !== undefined &&
      crustLock.crustLockElevationM !== undefined &&
      crustLock.crustLockApplied !== false &&
      manual !== undefined
    ) {
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        if (crustLock.crustLockMask[cell] !== 1) continue;
        const derived = deriveCrustFromElevation(
          crustLock.crustLockElevationM[cell]!,
        );
        initial.crustType[cell] = derived.crustType;
        initial.thickness[cell] = derived.thicknessKm;
        initial.age[cell] = derived.ageMyr;
      }
      computeBaseElevation(
        initial.crustType,
        initial.thickness,
        initial.age,
        initial.elevationM,
      );
    }
    const process = params.process;
    const sim = createSimState(
      initial,
      grid,
      {
        ...(params.dtMyr !== undefined ? { dtMyr: params.dtMyr } : {}),
        ...(params.radiusKm !== undefined
          ? { radiusKm: params.radiusKm }
          : {}),
        ...(params.seaLevelM !== undefined
          ? { seaLevelM: params.seaLevelM }
          : {}),
        motionAlpha: process.motionAlpha,
        motionRelaxationTauMyr: process.motionRelaxationTauMyr,
        seaLevelMode: process.seaLevelMode,
        eventCollisionLockEnabled: process.eventCollisionLockEnabled,
        eventSlabBreakoffEnabled: process.eventSlabBreakoffEnabled,
        eventSmallPlateMergeEnabled: process.eventSmallPlateMergeEnabled,
        eventSubductionInitiationEnabled:
          process.eventSubductionInitiationEnabled,
        eventContinentalRiftEnabled: process.eventContinentalRiftEnabled,
        volcanoEnabled: process.volcanoEnabled,
        erosionEnabled: process.erosionEnabled,
        erosionCoefficientK: process.erosionCoefficientK,
        hotspotCount: process.hotspotCount,
      },
      params.seed,
    );
    if (process.hotspotSeed !== params.seed) {
      initializeHotspots(sim, process.hotspotSeed);
    }
    // Populate force-by-type for the initial frame's arrows,
    // as the pre-worker UI did. This writes only work buffers
    // that the first step recomputes, so results are unchanged.
    computeForces(sim);
    return sim;
  }

  private init(command: Extract<WorkerCommand, { type: 'init' }>): void {
    this.running = false;
    this.editJob = null;
    this.commandQueue = [];
    this.seekJob = null;
    this.seekQueue = [];
    this.requestId = command.requestId;
    if (!(command.durationMyr > 0)) {
      throw new RangeError('Duration must be positive');
    }
    const params: EngineInitParams = {
      seed: command.seed,
      subdivision: command.subdivision,
      initialConfig: structuredClone(command.initialConfig),
      process: { ...command.process },
      durationMyr: command.durationMyr,
      dtMyr: command.dtMyr,
      radiusKm: command.radiusKm,
      seaLevelM: command.seaLevelM,
      manualCrustLayer: command.manualCrustLayer
        ? {
            elevationM: command.manualCrustLayer.elevationM?.slice(),
            crustType: command.manualCrustLayer.crustType?.slice(),
          }
        : undefined,
      manualInitial: cloneManualInitial(command.manualInitial),
    };
    const sim = this.createBaseState(params);
    const grid = sim.grid;
    const process = command.process;

    this.sim = sim;
    this.initParams = params;
    this.process = { ...process };
    this.initialProcess = { ...process };
    this.seed = command.seed;
    this.subdivision = command.subdivision;
    this.scratch = null;
    this.scratchCheckpointStep = -1;
    this.redoStack = [];
    // Project-file load (spec 9.2): the recorded edit log
    // replays as computation advances (pump), reproducing
    // the original edited run. Entries are copied so the
    // caller's array is never mutated. Crust edits at step 0
    // are part of the step-0 state and apply on arrival,
    // before the first frame/checkpoint are captured.
    this.editLog = (command.editLog ?? []).map((entry) => ({
      step: entry.step,
      edit: structuredClone(entry.edit),
    }));
    this.editPointer = 0;
    this.updateUndoFloor();
    this.process = this.applyArrivalEdits(sim, 0, this.process);
    this.emittedEventCount = 0;
    this.totalSteps = Math.max(
      1,
      Math.round(command.durationMyr / sim.config.dtMyr),
    );
    this.frameIntervalSteps = chooseFrameIntervalSteps(
      this.totalSteps,
      grid.cellCount,
      sim.plates.capacity,
      command.frameMemoryBudgetBytes,
    );
    this.checkpointBudgetBytes = command.checkpointMemoryBudgetBytes;
    this.checkpointIntervalSteps = chooseCheckpointIntervalSteps(
      this.totalSteps,
      estimateCheckpointBytes(
        grid.cellCount,
        sim.samples.capacity,
        sim.plates.capacity,
        sim.eventLog.capacity,
      ),
      this.checkpointBudgetBytes,
    );
    this.checkpoints = new CheckpointStore(this.checkpointBudgetBytes);
    this.checkpoints.clear(this.checkpointIntervalSteps);
    this.status = 'ready';

    const frame = captureFrame(sim);
    this.post(
      {
        type: 'ready',
        requestId: this.requestId,
        metadata: this.metadata(),
        frame,
      },
      frameTransferables(frame),
    );
    this.captureAndEmitCheckpoint();
    this.postEventLog(true);
    this.postProgress();
  }

  private run(): void {
    if (this.status === 'complete') {
      this.postProgress();
      return;
    }
    if (this.running) return;
    this.running = true;
    this.status = 'running';
    this.postProgress();
    this.schedulePump();
  }

  private pause(): void {
    if (this.status === 'running') {
      this.running = false;
      this.status = 'paused';
    }
    this.postProgress();
  }

  private cancel(): void {
    if (this.status !== 'complete') {
      this.running = false;
      this.status = 'cancelled';
    }
    this.postProgress();
  }

  /** Decodes an image-import layer (deflate+base64). */
  private decodeImageLayer(layer: {
    type: 'int16' | 'uint8';
    length: number;
    encoding: 'deflate+base64';
    data: string;
  }): Int16Array | Uint8Array {
    if (layer.encoding !== 'deflate+base64') {
      throw new RangeError(`Unsupported image layer encoding ${layer.encoding}`);
    }
    const binary = atob(layer.data);
    const compressed = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      compressed[index] = binary.charCodeAt(index);
    }
    const inflated = inflateSync(compressed);
    const bytesPerElement = layer.type === 'int16' ? 2 : 1;
    if (inflated.byteLength !== layer.length * bytesPerElement) {
      throw new RangeError(
        `Image layer length mismatch: expected ${layer.length * bytesPerElement} bytes, got ${inflated.byteLength}`,
      );
    }
    const copy = new Uint8Array(inflated);
    if (layer.type === 'uint8') return copy;
    const values = new Int16Array(layer.length);
    new Uint8Array(values.buffer).set(copy);
    return values;
  }

  /**
   * Index of the last crust entry at `step`, or -1. Crust
   * edits are part of the state at their step, so on arrival
   * at a step the entries up to and including the last crust
   * entry are applied in log order (a process edit recorded
   * before the paint at the same step was already in force
   * when the user painted); later process entries at the
   * step stay pending for the transition to the next step.
   */
  private lastCrustIndexAtStep(step: number): number {
    let result = -1;
    for (let index = 0; index < this.editLog.length; index += 1) {
      const entry = this.editLog[index]!;
      if (entry.step === step && entry.edit.kind === 'crust') {
        result = index;
      }
    }
    return result;
  }

  /** Applies arrival entries at `step` (see above). */
  private applyArrivalEdits(
    sim: SimState,
    step: number,
    process: SimulationProcessSettings,
  ): SimulationProcessSettings {
    const lastCrust = this.lastCrustIndexAtStep(step);
    if (lastCrust < 0) return process;
    let current = process;
    for (let index = 0; index <= lastCrust; index += 1) {
      const entry = this.editLog[index]!;
      if (entry.step !== step) continue;
      current = this.applyEdit(sim, entry.edit, current);
    }
    return current;
  }

  /**
   * Applies one edit to a state. `previousProcess` is the
   * process settings in force before the edit, needed to
   * decide whether hotspots must be regenerated. Returns
   * the process settings in force after the edit. Pure with
   * respect to the engine: the same function drives the
   * main state and recompute replay, which is what makes
   * edited runs reproduce exactly.
   */
  private applyEdit(
    sim: SimState,
    edit: WorkerEdit,
    previousProcess: SimulationProcessSettings,
  ): SimulationProcessSettings {
    if (edit.kind === 'unknown') {
      // Preserved from a project file; not applied.
      return previousProcess;
    }
    if (edit.kind === 'crust') {
      const crust = edit.crust;
      if (crust.type === 'brush') {
        applyBrushCrustEdit(sim, crust);
      } else if (crust.type === 'eraser') {
        applyEraserCrustEdit(sim, crust);
      } else if (crust.type === 'fill') {
        applyFillCrustEdit(sim, crust);
      } else if (crust.type === 'smooth') {
        applySmoothCrustEdit(sim, crust);
      } else {
        applyImageCrustEdit(
          sim,
          crust.attribute,
          this.decodeImageLayer(crust.layer),
        );
      }
      return previousProcess;
    }
    if (edit.kind === 'frameInterval') {
      // Display-only: no simulation state changes.
      return previousProcess;
    }
    if (edit.kind === 'velocityLock') {
      const slot = sim.plates.id.indexOf(edit.plateId);
      // A plate that has merged away by this step has no
      // motion to lock; the entry stays in the log and
      // replays as the same no-op.
      if (slot >= 0 && sim.plates.active[slot] === 1) {
        sim.plates.velocityLocked[slot] = edit.locked ? 1 : 0;
      }
      return previousProcess;
    }
    if (edit.kind === 'plateOmega') {
      const slot = sim.plates.id.indexOf(edit.plateId);
      if (slot < 0 || sim.plates.active[slot] !== 1) {
        throw new RangeError(`Plate ${edit.plateId} is not active`);
      }
      if (!edit.omega.every((value) => Number.isFinite(value))) {
        throw new RangeError('Plate omega must be finite');
      }
      sim.plates.omega[slot * 3] = edit.omega[0];
      sim.plates.omega[slot * 3 + 1] = edit.omega[1];
      sim.plates.omega[slot * 3 + 2] = edit.omega[2];
      return previousProcess;
    }
    const settings = edit.settings;
    sim.config.motionAlpha = settings.motionAlpha;
    sim.config.motionRelaxationTauMyr = settings.motionRelaxationTauMyr;
    sim.config.seaLevelMode = settings.seaLevelMode;
    if (settings.seaLevelMode === 'fixed') {
      sim.seaLevelM = sim.config.seaLevelM;
    }
    sim.config.eventCollisionLockEnabled = settings.eventCollisionLockEnabled;
    sim.config.eventSlabBreakoffEnabled = settings.eventSlabBreakoffEnabled;
    sim.config.eventSmallPlateMergeEnabled =
      settings.eventSmallPlateMergeEnabled;
    sim.config.eventSubductionInitiationEnabled =
      settings.eventSubductionInitiationEnabled;
    sim.config.eventContinentalRiftEnabled =
      settings.eventContinentalRiftEnabled;
    sim.config.volcanoEnabled = settings.volcanoEnabled;
    sim.config.erosionEnabled = settings.erosionEnabled;
    sim.config.erosionCoefficientK = settings.erosionCoefficientK;
    if (
      settings.hotspotCount !== previousProcess.hotspotCount ||
      settings.hotspotSeed !== previousProcess.hotspotSeed
    ) {
      sim.config.hotspotCount = settings.hotspotCount;
      sim.config.hotspots = null;
      initializeHotspots(sim, settings.hotspotSeed);
    }
    return { ...settings };
  }

  private edit(edit: WorkerEdit, step?: number): void {
    const sim = this.sim!;
    if (edit.kind === 'crust') {
      this.crustEdits([edit], step ?? sim.step);
      return;
    }
    if (step !== undefined && step !== sim.step) {
      throw new RangeError(
        'Only crust edits can be applied at a past step',
      );
    }
    if (edit.kind === 'frameInterval') {
      if (!Number.isInteger(edit.intervalSteps) || edit.intervalSteps < 1) {
        throw new RangeError('Frame interval must be a positive integer');
      }
      this.frameIntervalSteps = edit.intervalSteps;
      this.postMetadata();
    } else {
      const previous = this.process!;
      this.process = this.applyEdit(sim, edit, previous);
      if (
        edit.kind === 'process' &&
        (edit.settings.hotspotCount !== previous.hotspotCount ||
          edit.settings.hotspotSeed !== previous.hotspotSeed)
      ) {
        this.postMetadata();
      }
    }
    // A new edit supersedes any not-yet-replayed future
    // entries left over from before a resume, and any redo
    // history.
    this.editLog = this.editLog.filter(
      (existing, index) => index < this.editPointer || existing.step < sim.step,
    );
    this.redoStack = [];
    const entry: EditLogEntry = { step: sim.step, edit };
    this.editLog.push(entry);
    this.editPointer = this.editLog.length;
    this.post({ type: 'editApplied', requestId: this.requestId, entry });
  }

  /** Crust-edit groups in the log, as [start, end) ranges. */
  private crustGroups(): { start: number; end: number; step: number }[] {
    const groups: { start: number; end: number; step: number }[] = [];
    let index = 0;
    while (index < this.editLog.length) {
      const entry = this.editLog[index]!;
      if (entry.edit.kind !== 'crust') {
        index += 1;
        continue;
      }
      const strokeId = entry.edit.strokeId;
      let end = index + 1;
      if (strokeId !== undefined) {
        while (end < this.editLog.length) {
          const next = this.editLog[end]!;
          if (
            next.edit.kind !== 'crust' ||
            next.edit.strokeId !== strokeId ||
            next.step !== entry.step
          ) {
            break;
          }
          end += 1;
        }
      }
      groups.push({ start: index, end, step: entry.step });
      index = end;
    }
    return groups;
  }

  /** Keeps only the most recent undoMaxGroups hands undoable. */
  private updateUndoFloor(): void {
    const groups = this.crustGroups();
    this.undoFloorIndex =
      groups.length > EDIT_DEFAULTS.undoMaxGroups
        ? groups[groups.length - EDIT_DEFAULTS.undoMaxGroups]!.start
        : 0;
  }

  private canUndo(): boolean {
    const last = this.editLog[this.editLog.length - 1];
    if (last === undefined || last.edit.kind !== 'crust') return false;
    const groups = this.crustGroups();
    const group = groups[groups.length - 1]!;
    return group.start >= this.undoFloorIndex;
  }

  private postCheckpointInfo(): void {
    const store = this.checkpoints!;
    this.post({
      type: 'checkpointInfo',
      requestId: this.requestId,
      retainedCount: store.length,
      retainedBytes: store.byteLength,
      intervalSteps: this.checkpointIntervalSteps,
    });
  }

  /**
   * Moves the main state to `targetStep`, recomputing from
   * the nearest retained checkpoint (or the regenerated
   * step-0 base when none precedes the target, e.g. undoing
   * a step-0 paint) and replaying the edit log with arrival
   * semantics for crust edits. Checkpoints after the target
   * are discarded; with discardCheckpointAtTarget the
   * checkpoint at the target is discarded too (it contains
   * the edit being undone/redone). Returns whether a
   * checkpoint existed at the target.
   */
  private recomputeMainToStep(
    targetStep: number,
    discardCheckpointAtTarget: boolean,
  ): boolean {
    const sim = this.sim!;
    const hadCheckpointAtTarget = this.checkpoints!
      .steps()
      .includes(targetStep);
    const checkpoint = this.checkpoints!.atOrBefore(
      discardCheckpointAtTarget ? targetStep - 1 : targetStep,
    );
    let scratch: SimState;
    let process: SimulationProcessSettings;
    let startIncludesCrust: boolean;
    if (checkpoint !== null) {
      scratch = this.createScratchState(checkpoint);
      restoreCheckpoint(scratch, checkpoint);
      process = this.processBeforeStep(checkpoint.step);
      startIncludesCrust = true;
    } else {
      if (this.initParams === null) {
        throw new RangeError(
          'No retained checkpoint before the edit and no initial parameters to regenerate from',
        );
      }
      scratch = this.createBaseState(this.initParams);
      process = { ...this.initialProcess! };
      startIncludesCrust = false;
    }
    this.stepWithEditLog(scratch, targetStep, process, startIncludesCrust);
    restoreCheckpoint(sim, captureCheckpoint(scratch));
    this.scratch = null;
    this.scratchCheckpointStep = -1;
    this.checkpoints!.truncateAfter(
      discardCheckpointAtTarget ? targetStep - 1 : targetStep,
    );
    this.editPointer = this.editLog.findIndex(
      (entry) => entry.step >= targetStep,
    );
    if (this.editPointer < 0) this.editPointer = this.editLog.length;
    this.process = this.processBeforeStep(targetStep);
    this.syncProcessFromConfig();
    this.status = targetStep >= this.totalSteps ? 'complete' : 'paused';
    return hadCheckpointAtTarget;
  }

  /** Recaptures the checkpoint at the current step when one
   * belongs there, else just reports the retained series. */
  private recaptureCheckpointIfDue(hadCheckpointAtStep: boolean): void {
    const step = this.sim!.step;
    if (
      hadCheckpointAtStep ||
      step % this.checkpointIntervalSteps === 0 ||
      step === this.totalSteps
    ) {
      this.captureAndEmitCheckpoint();
    } else {
      this.postCheckpointInfo();
    }
  }

  private postHistoryReplaced(
    reason: 'edit' | 'undo' | 'redo',
  ): void {
    const sim = this.sim!;
    const frame = captureFrame(sim);
    this.post(
      {
        type: 'historyReplaced',
        requestId: this.requestId,
        reason,
        metadata: this.metadata(),
        frame,
        completedSteps: sim.step,
        editLog: structuredClone(this.editLog),
        canUndo: this.canUndo(),
        canRedo: this.redoStack.length > 0,
      },
      frameTransferables(frame),
    );
    this.postEventLog(true);
    this.postProgress();
  }

  /**
   * Applies a crust edit at `step` (the displayed step,
   * possibly before the computation tip): history after the
   * step is invalidated (checkpoints and, on the main
   * thread, frames), the edit is applied to the samples of
   * the state at the step, and the frame/checkpoint at the
   * step are replaced with the painted state. At the tip
   * this is immediate; at a past step it recomputes
   * asynchronously with progress/cancel (M7 stage C1).
   */
  private crustEdits(
    edits: Extract<WorkerEdit, { kind: 'crust' }>[],
    step: number,
  ): void {
    const sim = this.sim!;
    if (!Number.isInteger(step) || step < 0 || step > sim.step) {
      throw new RangeError(
        `Cannot edit crust at step ${step} (computed to step ${sim.step})`,
      );
    }
    if (step < sim.step) {
      // The new timeline supersedes future edit-log entries
      // and any redo history. Replaying the post-edit log to
      // `step` applies the new entry on arrival, exactly as
      // the old synchronous path applied it after recompute.
      // One stroke = one recompute (M7-C2 item 4): every
      // stamp of the batch is already in the log when the
      // single recompute starts.
      const newEditLog = this.editLog.filter((entry) => entry.step <= step);
      for (const edit of edits) {
        newEditLog.push({ step, edit: structuredClone(edit) });
      }
      this.startEditRecompute('edit', step, newEditLog, []);
      return;
    }
    this.running = false;
    this.seekJob = null;
    this.seekQueue = [];
    const hadCheckpointAtStep = this.checkpoints!.steps().includes(step);
    this.editLog = this.editLog.filter((entry) => entry.step <= step);
    this.redoStack = [];
    for (const edit of edits) {
      this.process = this.applyEdit(sim, edit, this.process!);
      this.editLog.push({ step, edit: structuredClone(edit) });
    }
    this.editPointer = this.editLog.length;
    this.updateUndoFloor();
    this.status = step >= this.totalSteps ? 'complete' : 'paused';
    this.postHistoryReplaced('edit');
    this.recaptureCheckpointIfDue(hadCheckpointAtStep);
  }

  /**
   * Undoes the most recent crust-edit group (one brush
   * stroke, tool stroke or image import) by removing it
   * from the log and recomputing the state at its step,
   * asynchronously with progress/cancel (M7 stage C1). No
   * sample/frame/checkpoint copies are kept for undo: the
   * group entries move to the redo stack, so retained
   * memory beyond the edit log itself does not grow
   * (600 MB budget intact).
   */
  private undoEdit(): void {
    if (!this.canUndo()) {
      throw new RangeError('取り消せる手描き・取り込み編集がありません');
    }
    const groups = this.crustGroups();
    const group = groups[groups.length - 1]!;
    const newEditLog = [...this.editLog];
    const removed = newEditLog.splice(group.start, group.end - group.start);
    const newRedoStack = [...this.redoStack, removed];
    // Cap redo memory: oldest groups drop first.
    const redoBytes = () =>
      newRedoStack.reduce(
        (sum, entries) => sum + JSON.stringify(entries).length,
        0,
      );
    while (
      newRedoStack.length > EDIT_DEFAULTS.undoMaxGroups ||
      redoBytes() > EDIT_DEFAULTS.redoMemoryBudgetBytes
    ) {
      newRedoStack.shift();
    }
    this.startEditRecompute('undo', group.step, newEditLog, newRedoStack);
  }

  /** Redoes the most recently undone crust-edit group. */
  private redoEdit(): void {
    const group = this.redoStack[this.redoStack.length - 1];
    if (group === undefined) {
      throw new RangeError('やり直せる編集がありません');
    }
    const step = group[0]!.step;
    this.startEditRecompute(
      'redo',
      step,
      [...this.editLog, ...group],
      this.redoStack.slice(0, -1),
    );
  }

  /**
   * Starts an async recompute to `targetStep` replaying
   * `newEditLog`, in a scratch state. The main state,
   * checkpoints and redo stack are untouched until the
   * recompute completes and commits; cancelling (or an
   * error) restores the pre-operation edit log and state
   * exactly. The checkpoint at the target is never used as
   * the start (it contains the pre-operation timeline at
   * that step); replay starts from the nearest checkpoint
   * before it, or the regenerated step-0 base.
   */
  private startEditRecompute(
    reason: 'edit' | 'undo' | 'redo',
    targetStep: number,
    newEditLog: EditLogEntry[],
    newRedoStack: EditLogEntry[][],
  ): void {
    const hadCheckpointAtTarget = this.checkpoints!
      .steps()
      .includes(targetStep);
    const checkpoint = this.checkpoints!.atOrBefore(targetStep - 1);
    if (checkpoint === null && this.initParams === null) {
      throw new RangeError(
        'No retained checkpoint before the edit and no initial parameters to regenerate from',
      );
    }
    const previousEditLog = this.editLog;
    const previousRedoStack = this.redoStack;
    const previousUndoFloorIndex = this.undoFloorIndex;
    const previousStatus = this.status;
    // Replay helpers read this.editLog; swap in the
    // post-operation log for the duration of the job. The
    // pre-operation log is restored verbatim on cancel.
    this.editLog = newEditLog;
    let scratch: SimState;
    let process: SimulationProcessSettings;
    let startIncludesCrust: boolean;
    try {
      if (checkpoint !== null) {
        scratch = this.createScratchState(checkpoint);
        restoreCheckpoint(scratch, checkpoint);
        process = this.processBeforeStep(checkpoint.step);
        startIncludesCrust = true;
      } else {
        scratch = this.createBaseState(this.initParams!);
        process = { ...this.initialProcess! };
        startIncludesCrust = false;
      }
    } catch (caught) {
      this.editLog = previousEditLog;
      throw caught;
    }
    this.running = false;
    this.seekJob = null;
    this.seekQueue = [];
    this.scratch = null;
    this.scratchCheckpointStep = -1;
    const job: EditRecomputeJob = {
      reason,
      targetStep,
      startStep: scratch.step,
      scratch,
      process,
      startIncludesCrust,
      hadCheckpointAtTarget,
      newEditLog,
      newRedoStack,
      previousEditLog,
      previousRedoStack,
      previousUndoFloorIndex,
      previousStatus,
      cancelled: false,
    };
    this.editJob = job;
    this.postEditRecomputeProgress(job);
    this.scheduleEditRecomputeChunk(job);
  }

  private postEditRecomputeProgress(job: EditRecomputeJob): void {
    this.post({
      type: 'recomputeProgress',
      requestId: this.requestId,
      reason: job.reason,
      targetStep: job.targetStep,
      recomputedSteps: job.scratch.step - job.startStep,
      totalRecomputeSteps: job.targetStep - job.startStep,
    });
  }

  private cancelRecompute(): void {
    if (this.editJob !== null) {
      this.editJob.cancelled = true;
    }
  }

  /** Restores the pre-operation log/state after cancel. */
  private rollbackEditRecompute(job: EditRecomputeJob): void {
    this.editLog = job.previousEditLog;
    this.redoStack = job.previousRedoStack;
    this.undoFloorIndex = job.previousUndoFloorIndex;
    this.status = job.previousStatus;
    this.editJob = null;
    // Queued commands were issued against the operation
    // being cancelled (e.g. later stamps of the same
    // stroke); dropping them keeps cancel atomic.
    this.commandQueue = [];
    this.post({
      type: 'recomputeCancelled',
      requestId: this.requestId,
      reason: job.reason,
      targetStep: job.targetStep,
    });
    this.postProgress();
  }

  private scheduleEditRecomputeChunk(job: EditRecomputeJob): void {
    const requestId = this.requestId;
    this.schedule(() => {
      if (requestId !== this.requestId || this.editJob !== job) return;
      if (job.cancelled) {
        this.rollbackEditRecompute(job);
        return;
      }
      try {
        const scratch = job.scratch;
        if (!job.startIncludesCrust && scratch.step >= job.targetStep) {
          // Regenerated base at the target (step 0): crust
          // edits there are part of the state and apply on
          // arrival. When stepping forward instead, the
          // first stepWithEditLog call applies them in log
          // order before the transition, as recomputeMainToStep
          // does.
          job.process = this.applyArrivalEdits(
            scratch,
            scratch.step,
            job.process,
          );
          job.startIncludesCrust = true;
        }
        const startedAt = performance.now();
        while (scratch.step < job.targetStep) {
          job.process = this.stepWithEditLog(
            scratch,
            scratch.step + 1,
            job.process,
            job.startIncludesCrust,
          );
          job.startIncludesCrust = true;
          if (
            performance.now() - startedAt >=
            PLAYBACK_DEFAULTS.workerYieldIntervalMs
          ) {
            break;
          }
        }
      } catch (caught) {
        const message =
          caught instanceof Error ? caught.message : String(caught);
        this.rollbackEditRecompute(job);
        this.post({
          type: 'error',
          requestId: this.requestId,
          message,
        });
        return;
      }
      this.postEditRecomputeProgress(job);
      if (job.scratch.step >= job.targetStep) {
        this.commitEditRecompute(job);
        return;
      }
      this.scheduleEditRecomputeChunk(job);
    });
  }

  /** Commits a finished edit recompute to the main state. */
  private commitEditRecompute(job: EditRecomputeJob): void {
    const sim = this.sim!;
    this.editLog = job.newEditLog;
    this.redoStack = job.newRedoStack;
    this.updateUndoFloor();
    restoreCheckpoint(sim, captureCheckpoint(job.scratch));
    this.scratch = null;
    this.scratchCheckpointStep = -1;
    this.checkpoints!.truncateAfter(job.targetStep - 1);
    this.editPointer = this.editLog.findIndex(
      (entry) => entry.step >= job.targetStep,
    );
    if (this.editPointer < 0) this.editPointer = this.editLog.length;
    this.process = this.processBeforeStep(job.targetStep);
    this.syncProcessFromConfig();
    this.status =
      job.targetStep >= this.totalSteps ? 'complete' : 'paused';
    this.editJob = null;
    this.postHistoryReplaced(job.reason);
    this.recaptureCheckpointIfDue(job.hadCheckpointAtTarget);
    // Drain commands queued during the recompute, in order.
    while (this.commandQueue.length > 0 && this.editJob === null) {
      this.handle(this.commandQueue.shift()!);
    }
  }

  /**
   * Process settings in force just before `step`, derived
   * from the initial settings and the edit log. Recompute
   * starting at a checkpoint uses this to replay later
   * process edits (hotspot regeneration depends on it).
   */
  private processBeforeStep(step: number): SimulationProcessSettings {
    let process = { ...this.initialProcess! };
    for (const entry of this.editLog) {
      if (entry.step >= step) break;
      if (entry.edit.kind === 'process') {
        process = { ...entry.edit.settings };
      }
    }
    return process;
  }

  /**
   * Steps a scratch/main state forward to targetStep,
   * replaying edit-log entries as their step is reached.
   * Entries before the state's current step are already
   * reflected in a restored checkpoint and are skipped.
   */
  private stepWithEditLog(
    sim: SimState,
    targetStep: number,
    process: SimulationProcessSettings,
    startIncludesCrust = true,
  ): SimulationProcessSettings {
    let current = process;
    const startStep = sim.step;
    while (sim.step < targetStep) {
      for (const entry of this.editLog) {
        if (entry.step !== sim.step) continue;
        // A restored checkpoint already includes crust edits
        // at its step; a regenerated base state does not.
        if (
          entry.edit.kind === 'crust' &&
          sim.step === startStep &&
          startIncludesCrust
        ) {
          continue;
        }
        current = this.applyEdit(sim, entry.edit, current);
      }
      stepSimulation(sim);
    }
    if (targetStep > startStep || !startIncludesCrust) {
      current = this.applyArrivalEdits(sim, targetStep, current);
    }
    return current;
  }

  private metadata(): WorkerMetadata {
    const sim = this.sim!;
    return {
      seed: this.seed,
      subdivision: this.subdivision,
      cellCount: sim.grid.cellCount,
      dtMyr: sim.config.dtMyr,
      durationMyr: this.totalSteps * sim.config.dtMyr,
      totalSteps: this.totalSteps,
      frameIntervalSteps: this.frameIntervalSteps,
      checkpointIntervalSteps: this.checkpointIntervalSteps,
      checkpointBudgetBytes: this.checkpointBudgetBytes,
      plateCapacity: sim.plates.capacity,
      hotspots: captureHotspots(sim),
    };
  }

  private postMetadata(): void {
    this.post({
      type: 'metadata',
      requestId: this.requestId,
      hotspots: captureHotspots(this.sim!),
      frameIntervalSteps: this.frameIntervalSteps,
      checkpointIntervalSteps: this.checkpointIntervalSteps,
    });
  }

  private captureAndEmitCheckpoint(): void {
    const sim = this.sim!;
    const store = this.checkpoints!;
    const data = captureCheckpoint(sim);
    const result = store.add(data);
    this.checkpointIntervalSteps = result.suggestedIntervalSteps;
    // Metadata only: the main thread retains no checkpoint
    // copies (memory cap); see exportCheckpoints.
    this.post({
      type: 'checkpointReady',
      requestId: this.requestId,
      step: data.step,
      timeMyr: data.timeMyr,
      byteLength: data.byteLength,
      retainedCount: store.length,
      retainedBytes: store.byteLength,
      intervalSteps: this.checkpointIntervalSteps,
    });
  }

  /** Serializes the retained checkpoint series, thinned to
   * maxBytes, for branch/save. The worker's own series is
   * untouched; the exported copy is transient on the main
   * thread (persisted to IndexedDB, then released). */
  private exportCheckpoints(maxBytes: number): void {
    const store = this.checkpoints!;
    const { items } = thinSeriesToBudget(
      store.entries(),
      (data) => data.byteLength,
      maxBytes,
    );
    const checkpoints = items.map((data) => ({
      step: data.step,
      buffer: serializeCheckpoint(data),
    }));
    this.post(
      {
        type: 'checkpointsExported',
        requestId: this.requestId,
        checkpoints,
        retainedCount: store.length,
        retainedBytes: store.byteLength,
      },
      checkpoints.map((checkpoint) => checkpoint.buffer),
    );
  }

  /** Reports discrete events not yet sent (spec 7.6). */
  private postEventLog(reset: boolean): void {
    const log = this.sim!.eventLog;
    const from = reset ? 0 : this.emittedEventCount;
    const events: SimEventRecord[] = [];
    for (let index = from; index < log.count; index += 1) {
      events.push({
        type: log.type[index]!,
        timeMyr: log.timeMyr[index]!,
        position: [
          log.position[index * 3]!,
          log.position[index * 3 + 1]!,
          log.position[index * 3 + 2]!,
        ],
        plateA: log.plateA[index]!,
        plateB: log.plateB[index]!,
        plateNew: log.plateNew[index]!,
      });
    }
    this.emittedEventCount = log.count;
    if (reset || events.length > 0) {
      this.post({
        type: 'eventLog',
        requestId: this.requestId,
        reset,
        events,
      });
    }
  }

  /**
   * Recomputes the frame at an already-computed step from
   * the nearest retained checkpoint, in a scratch state,
   * replaying the edit log. The main computation state is
   * not touched. Runs in scheduled chunks with progress;
   * cancelSeek stops it between chunks.
   */
  private seek(timeMyr: number): void {
    const sim = this.sim!;
    const targetStep = Math.min(
      this.totalSteps,
      Math.max(0, Math.round(timeMyr / sim.config.dtMyr)),
    );
    if (targetStep > sim.step) {
      throw new RangeError(
        `Step ${targetStep} has not been computed yet ` +
          `(computed to step ${sim.step})`,
      );
    }
    if (targetStep === sim.step && this.seekJob === null) {
      const frame = captureFrame(sim);
      this.post(
        { type: 'seekFrame', requestId: this.requestId, frame },
        frameTransferables(frame),
      );
      return;
    }
    // Seeks run one at a time through the shared scratch
    // state; consecutive 1-step seeks queue in order.
    this.seekQueue.push({ kind: 'seek', targetStep });
    this.startNextSeek();
  }

  private startNextSeek(): void {
    if (this.seekJob !== null || this.seekQueue.length === 0) return;
    const { kind, targetStep } = this.seekQueue.shift()!;
    const sim = this.sim!;
    if (kind === 'seek' && targetStep === sim.step) {
      const frame = captureFrame(sim);
      this.post(
        { type: 'seekFrame', requestId: this.requestId, frame },
        frameTransferables(frame),
      );
      this.startNextSeek();
      return;
    }
    const checkpoint = this.checkpoints!.atOrBefore(targetStep);
    if (checkpoint === null) {
      this.post({
        type: 'error',
        requestId: this.requestId,
        message: `No retained checkpoint at or before step ${targetStep}`,
      });
      this.startNextSeek();
      return;
    }
    if (
      this.scratch === null ||
      this.scratchCheckpointStep !== checkpoint.step ||
      this.scratch.step > targetStep
    ) {
      this.scratch = this.createScratchState(checkpoint);
      restoreCheckpoint(this.scratch, checkpoint);
      this.scratchCheckpointStep = checkpoint.step;
    }
    const job: RecomputeJob = {
      kind,
      targetStep,
      startStep: this.scratch.step,
      cancelled: false,
    };
    this.seekJob = job;
    this.postSeekProgress(job);
    this.scheduleSeekChunk(job);
  }

  private postSeekProgress(job: RecomputeJob): void {
    this.post({
      type: job.kind === 'export' ? 'exportProgress' : 'seekProgress',
      requestId: this.requestId,
      targetStep: job.targetStep,
      recomputedSteps: this.scratch!.step - job.startStep,
      totalRecomputeSteps: job.targetStep - job.startStep,
    });
  }

  private scheduleSeekChunk(job: RecomputeJob): void {
    const requestId = this.requestId;
    this.schedule(() => {
      if (requestId !== this.requestId || this.seekJob !== job) return;
      if (job.cancelled) {
        this.seekJob = null;
        this.post({
          type: job.kind === 'export' ? 'exportCancelled' : 'seekCancelled',
          requestId: this.requestId,
          targetStep: job.targetStep,
        });
        this.startNextSeek();
        return;
      }
      try {
        const scratch = this.scratch!;
        const startedAt = performance.now();
        // Replay edits whose step the scratch state reaches,
        // exactly as the original computation applied them.
        let process = this.processBeforeStep(scratch.step);
        while (scratch.step < job.targetStep) {
          process = this.stepWithEditLog(scratch, scratch.step + 1, process);
          if (
            performance.now() - startedAt >=
            PLAYBACK_DEFAULTS.workerYieldIntervalMs
          ) {
            break;
          }
        }
      } catch (caught) {
        this.seekJob = null;
        this.post({
          type: 'error',
          requestId: this.requestId,
          message: caught instanceof Error ? caught.message : String(caught),
        });
        this.startNextSeek();
        return;
      }
      this.postSeekProgress(job);
      if (this.scratch!.step >= job.targetStep) {
        this.seekJob = null;
        if (job.kind === 'export') {
          const snapshot = this.captureExportSnapshot(this.scratch!);
          this.post(
            { type: 'exportReady', requestId: this.requestId, snapshot },
            exportSnapshotTransferables(snapshot),
          );
        } else {
          const frame = captureFrame(this.scratch!);
          this.post(
            { type: 'seekFrame', requestId: this.requestId, frame },
            frameTransferables(frame),
          );
        }
        this.startNextSeek();
        return;
      }
      this.scheduleSeekChunk(job);
    });
  }

  private cancelSeek(): void {
    this.seekQueue = this.seekQueue.filter((job) => job.kind !== 'seek');
    if (this.seekJob !== null && this.seekJob.kind === 'seek') {
      this.seekJob.cancelled = true;
    }
  }

  /**
   * Export state at a computed step (spec 9.4, M7 stage
   * A): recomputed from the nearest checkpoint in the
   * scratch state, replaying the edit log, exactly like
   * seek, because frames do not retain thickness/age/etc.
   * Always recomputes (even at the computation tip) so an
   * edit applied at the export step itself is not included,
   * matching the retained frame at that step. The main
   * computation state is never touched.
   */
  private exportState(step: number): void {
    const sim = this.sim!;
    if (!Number.isInteger(step) || step < 0 || step > sim.step) {
      throw new RangeError(
        `Step ${step} has not been computed yet (computed to step ${sim.step})`,
      );
    }
    this.seekQueue.push({ kind: 'export', targetStep: step });
    this.startNextSeek();
  }

  private cancelExport(): void {
    this.seekQueue = this.seekQueue.filter((job) => job.kind !== 'export');
    if (this.seekJob !== null && this.seekJob.kind === 'export') {
      this.seekJob.cancelled = true;
    }
  }

  private captureExportSnapshot(sim: SimState): ExportSnapshot {
    const { grid, fields, plates } = sim;
    // Refresh elevation composition so work.elevationBase
    // holds e_base for the current fields (the re-import
    // heightmap trial, M7-C1). computeElevation is a pure
    // function of fields/boundary state, so the smoothed
    // fields.elevation is reproduced unchanged.
    computeElevation(sim);
    const radiusSquared = sim.config.radiusKm * sim.config.radiusKm;
    const areaByPlate = new Float64Array(plates.capacity);
    const continentByPlate = new Float64Array(plates.capacity);
    const cellsByPlate = new Uint32Array(plates.capacity);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const plate = fields.plateId[cell]!;
      if (plate >= plates.capacity) continue;
      const area = grid.areas[cell]! * radiusSquared;
      areaByPlate[plate] = areaByPlate[plate]! + area;
      if (fields.crustType[cell] === 1) {
        continentByPlate[plate] = continentByPlate[plate]! + area;
      }
      cellsByPlate[plate] = cellsByPlate[plate]! + 1;
    }
    const plateInfos: ExportPlateInfo[] = [];
    for (let plate = 0; plate < plates.count; plate += 1) {
      if (plates.active[plate] !== 1 && cellsByPlate[plate] === 0) continue;
      const areaKm2 = areaByPlate[plate]!;
      plateInfos.push({
        plateId: plate,
        active: plates.active[plate] === 1,
        omega: [
          plates.omega[plate * 3]!,
          plates.omega[plate * 3 + 1]!,
          plates.omega[plate * 3 + 2]!,
        ],
        quaternion: [
          plates.quaternion[plate * 4]!,
          plates.quaternion[plate * 4 + 1]!,
          plates.quaternion[plate * 4 + 2]!,
          plates.quaternion[plate * 4 + 3]!,
        ],
        areaFraction: areaKm2 / (4 * Math.PI * radiusSquared),
        areaKm2,
        continentFraction: areaKm2 > 0 ? continentByPlate[plate]! / areaKm2 : 0,
        cellCount: cellsByPlate[plate]!,
      });
    }
    const events: SimEventRecord[] = [];
    const log = sim.eventLog;
    for (let index = 0; index < log.count; index += 1) {
      events.push({
        type: log.type[index]!,
        timeMyr: log.timeMyr[index]!,
        position: [
          log.position[index * 3]!,
          log.position[index * 3 + 1]!,
          log.position[index * 3 + 2]!,
        ],
        plateA: log.plateA[index]!,
        plateB: log.plateB[index]!,
        plateNew: log.plateNew[index]!,
      });
    }
    return {
      step: sim.step,
      timeMyr: sim.timeMyr,
      seaLevelM: sim.seaLevelM,
      radiusKm: sim.config.radiusKm,
      subdivision: this.subdivision,
      elevationM: fields.elevation.slice(),
      elevationBaseM: sim.work.elevationBase.slice(),
      plateId: fields.plateId.slice(),
      crustType: fields.crustType.slice(),
      thicknessKm: fields.thickness.slice(),
      ageMyr: fields.age.slice(),
      volcanicKm: fields.volcanic.slice(),
      sedimentKm: fields.sediment.slice(),
      boundaryType: fields.boundaryType.slice(),
      plates: plateInfos,
      events,
      hotspots: captureHotspots(sim),
    };
  }

  private createScratchState(checkpoint: CheckpointData): SimState {
    const sim = this.sim!;
    if (
      this.scratch !== null &&
      this.scratch.samples.capacity === checkpoint.sampleCapacity &&
      this.scratch.plates.capacity === checkpoint.plateCapacity &&
      this.scratch.eventLog.capacity === checkpoint.eventLogCapacity &&
      this.scratch.work.seaLevelHistogram.length ===
        checkpoint.config.seaLevelHistogramBins
    ) {
      return this.scratch;
    }
    // Shell state with the checkpoint's structural config;
    // restoreCheckpoint overwrites every saved value.
    return createSimState(
      {
        crustType: checkpoint.fieldCrustType.slice(),
        thickness: checkpoint.fieldThickness.slice(),
        age: checkpoint.fieldAge.slice(),
        plateId: checkpoint.fieldPlateId.slice(),
        plateCount: checkpoint.plateCount,
        omega0: checkpoint.plateOmega0.slice(),
        elevationM: checkpoint.fieldElevation.slice(),
        boundaryType: checkpoint.fieldBoundaryType.slice(),
      },
      sim.grid,
      checkpoint.config,
      this.seed,
    );
  }

  /**
   * Replaces the main computation state with a serialized
   * checkpoint, discards later checkpoints, and answers
   * with ready so the main thread rebuilds its history.
   */
  private loadCheckpoint(buffer: ArrayBuffer): void {
    const sim = this.sim!;
    const data = deserializeCheckpoint(buffer);
    this.running = false;
    this.seekJob = null;
    this.seekQueue = [];
    restoreCheckpoint(sim, data);
    const store = this.checkpoints!;
    store.truncateAfter(data.step);
    const result = store.add(data);
    this.checkpointIntervalSteps = result.suggestedIntervalSteps;
    this.scratch = null;
    this.scratchCheckpointStep = -1;
    // Crust edits at the checkpoint step are included in
    // the checkpoint state and stay in the log for replay
    // from earlier checkpoints; process edits at the step
    // were not yet in force and are dropped.
    this.editLog = this.editLog.filter(
      (entry) =>
        entry.step < data.step ||
        (entry.step === data.step && entry.edit.kind === 'crust'),
    );
    this.editPointer = this.editLog.length;
    this.redoStack = [];
    this.updateUndoFloor();
    this.status = data.step >= this.totalSteps ? 'complete' : 'paused';
    this.syncProcessFromConfig();
    const frame = captureFrame(sim);
    this.post(
      {
        type: 'ready',
        requestId: this.requestId,
        metadata: this.metadata(),
        frame,
      },
      frameTransferables(frame),
    );
    this.postEventLog(true);
    this.postProgress();
  }

  private syncProcessFromConfig(): void {
    const sim = this.sim!;
    if (this.process !== null) {
      this.process = {
        ...this.process,
        motionAlpha: sim.config.motionAlpha,
        motionRelaxationTauMyr: sim.config.motionRelaxationTauMyr,
        seaLevelMode: sim.config.seaLevelMode,
        eventCollisionLockEnabled: sim.config.eventCollisionLockEnabled,
        eventSlabBreakoffEnabled: sim.config.eventSlabBreakoffEnabled,
        eventSmallPlateMergeEnabled: sim.config.eventSmallPlateMergeEnabled,
        eventSubductionInitiationEnabled:
          sim.config.eventSubductionInitiationEnabled,
        eventContinentalRiftEnabled: sim.config.eventContinentalRiftEnabled,
        volcanoEnabled: sim.config.volcanoEnabled,
        erosionEnabled: sim.config.erosionEnabled,
        erosionCoefficientK: sim.config.erosionCoefficientK,
        hotspotCount: sim.config.hotspotCount,
      };
    }
  }

  /**
   * "Resume from here" (spec 7.7): the main state is moved
   * back to an already-computed step (recomputed from the
   * nearest checkpoint, replaying edits before that step),
   * and later checkpoints and event-log entries are
   * discarded. Edit-log entries at/after the step are kept
   * as unapplied future: advancing again replays them, so
   * resume + recompute reproduces the edited run exactly,
   * while a new edit truncates that future instead.
   */
  private resumeFrom(step: number): void {
    const sim = this.sim!;
    if (!Number.isInteger(step) || step < 0 || step > sim.step) {
      throw new RangeError(
        `Cannot resume from step ${step} (computed to step ${sim.step})`,
      );
    }
    this.running = false;
    this.seekJob = null;
    this.seekQueue = [];
    if (step < sim.step) {
      this.recomputeMainToStep(step, false);
    } else {
      this.checkpoints!.truncateAfter(step);
      this.editPointer = this.editLog.findIndex(
        (entry) => entry.step >= step,
      );
      if (this.editPointer < 0) this.editPointer = this.editLog.length;
      this.process = this.processBeforeStep(step);
      this.syncProcessFromConfig();
      this.status = step >= this.totalSteps ? 'complete' : 'paused';
    }
    const frame = captureFrame(sim);
    this.post(
      {
        type: 'historyReplaced',
        requestId: this.requestId,
        reason: 'resume',
        metadata: this.metadata(),
        frame,
        completedSteps: sim.step,
        canUndo: this.canUndo(),
        canRedo: this.redoStack.length > 0,
      },
      frameTransferables(frame),
    );
    this.postCheckpointInfo();
    this.postEventLog(true);
    this.postProgress();
  }

  /**
   * Restores a whole history (branch switch / persistence
   * restore): replaces the checkpoint series and edit log,
   * recomputes the main state to the history tip replaying
   * edits, and answers with historyReplaced. The caller
   * (main thread) keeps the frames; only computation state
   * is restored here. A corrupt checkpoint buffer throws
   * before anything is replaced.
   */
  private loadHistory(
    command: Extract<WorkerCommand, { type: 'loadHistory' }>,
  ): void {
    const sim = this.sim!;
    if (command.checkpoints.length === 0) {
      throw new RangeError('History has no checkpoints');
    }
    // Deserialize everything first: corrupt data must not
    // disturb the running state.
    const datas = command.checkpoints.map((buffer) =>
      deserializeCheckpoint(buffer),
    );
    for (let index = 1; index < datas.length; index += 1) {
      if (datas[index]!.step <= datas[index - 1]!.step) {
        throw new RangeError('History checkpoints are not ascending');
      }
    }
    const nearest = [...datas]
      .reverse()
      .find((data) => data.step <= command.targetStep);
    if (nearest === undefined) {
      throw new RangeError(
        `No checkpoint at or before step ${command.targetStep}`,
      );
    }
    this.running = false;
    this.seekJob = null;
    this.seekQueue = [];
    this.totalSteps = command.totalSteps;
    this.frameIntervalSteps = command.frameIntervalSteps;
    if (command.initParams !== undefined) {
      this.initParams = {
        seed: command.initParams.seed,
        subdivision: command.initParams.subdivision,
        initialConfig: structuredClone(command.initParams.initialConfig),
        process: { ...command.process },
        durationMyr: command.totalSteps * sim.config.dtMyr,
        dtMyr: command.initParams.dtMyr,
        radiusKm: command.initParams.radiusKm,
        seaLevelM: command.initParams.seaLevelM,
        manualCrustLayer: command.initParams.manualCrustLayer
          ? {
              elevationM:
                command.initParams.manualCrustLayer.elevationM?.slice(),
              crustType:
                command.initParams.manualCrustLayer.crustType?.slice(),
            }
          : undefined,
        manualInitial: cloneManualInitial(command.initParams.manualInitial),
      };
      this.seed = command.initParams.seed;
      this.subdivision = command.initParams.subdivision;
    }
    this.redoStack = [];
    this.editLog = command.editLog.map((entry) => ({
      step: entry.step,
      edit: structuredClone(entry.edit),
    }));
    this.updateUndoFloor();
    this.editPointer = this.editLog.findIndex(
      (entry) => entry.step >= command.targetStep,
    );
    if (this.editPointer < 0) this.editPointer = this.editLog.length;
    this.initialProcess = { ...command.process };
    const store = new CheckpointStore(this.checkpointBudgetBytes);
    store.clear(this.checkpointIntervalSteps);
    for (const data of datas) {
      if (data.step <= command.targetStep) {
        const result = store.add(data);
        this.checkpointIntervalSteps = result.suggestedIntervalSteps;
      }
    }
    this.checkpoints = store;
    restoreCheckpoint(sim, nearest);
    this.process = this.stepWithEditLog(
      sim,
      command.targetStep,
      this.processBeforeStep(nearest.step),
    );
    this.scratch = null;
    this.scratchCheckpointStep = -1;
    this.status = command.targetStep >= this.totalSteps ? 'complete' : 'paused';
    const frame = captureFrame(sim);
    this.post(
      {
        type: 'historyReplaced',
        requestId: this.requestId,
        reason: 'load',
        metadata: this.metadata(),
        frame,
        completedSteps: sim.step,
      },
      frameTransferables(frame),
    );
    this.postEventLog(true);
    this.postProgress();
  }

  private postProgress(): void {
    const sim = this.sim!;
    this.post({
      type: 'progress',
      requestId: this.requestId,
      status: this.status,
      completedSteps: sim.step,
      totalSteps: this.totalSteps,
      computedTimeMyr: sim.timeMyr,
    });
  }

  private schedulePump(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    const requestId = this.requestId;
    this.schedule(() => {
      this.scheduled = false;
      // A newer init supersedes chunks scheduled for the old run.
      if (requestId !== this.requestId) return;
      this.pump();
    });
  }

  private pump(): void {
    if (!this.running || this.sim === null) return;
    const sim = this.sim;
    const startedAt = performance.now();
    try {
      while (this.running && sim.step < this.totalSteps) {
        // Replay unapplied edit-log entries (after a resume)
        // exactly as they were originally applied.
        while (
          this.editPointer < this.editLog.length &&
          this.editLog[this.editPointer]!.step === sim.step
        ) {
          const entry = this.editLog[this.editPointer]!;
          this.editPointer += 1;
          // Crust edits at the current step are already part
          // of the state (applied on arrival / at edit time).
          if (entry.edit.kind === 'crust') continue;
          const previous = this.process!;
          this.process = this.applyEdit(sim, entry.edit, previous);
          if (entry.edit.kind === 'frameInterval') {
            this.frameIntervalSteps = entry.edit.intervalSteps;
          }
        }
        stepSimulation(sim);
        // Arrival at the new step: crust edits recorded at
        // this step (project load replay) become part of the
        // state before its frame/checkpoint are captured.
        {
          const lastCrust = this.lastCrustIndexAtStep(sim.step);
          if (lastCrust >= this.editPointer) {
            while (this.editPointer <= lastCrust) {
              const entry = this.editLog[this.editPointer]!;
              this.editPointer += 1;
              if (entry.step !== sim.step) continue;
              const previous = this.process!;
              this.process = this.applyEdit(sim, entry.edit, previous);
              if (entry.edit.kind === 'frameInterval') {
                this.frameIntervalSteps = entry.edit.intervalSteps;
              }
            }
          }
        }
        if (
          sim.step % this.frameIntervalSteps === 0 ||
          sim.step === this.totalSteps
        ) {
          const frame = captureFrame(sim);
          this.post(
            { type: 'frameReady', requestId: this.requestId, frame },
            frameTransferables(frame),
          );
        }
        if (
          sim.step % this.checkpointIntervalSteps === 0 ||
          sim.step === this.totalSteps
        ) {
          this.captureAndEmitCheckpoint();
        }
        this.postEventLog(false);
        if (
          sim.step % PLAYBACK_DEFAULTS.progressIntervalSteps === 0 ||
          sim.step === this.totalSteps
        ) {
          this.postProgress();
        }
        if (
          performance.now() - startedAt >=
          PLAYBACK_DEFAULTS.workerYieldIntervalMs
        ) {
          break;
        }
      }
    } catch (caught) {
      this.running = false;
      this.status = 'paused';
      this.post({
        type: 'error',
        requestId: this.requestId,
        message: caught instanceof Error ? caught.message : String(caught),
      });
      return;
    }
    if (sim.step >= this.totalSteps) {
      this.running = false;
      this.status = 'complete';
      this.postProgress();
      return;
    }
    if (this.running) this.schedulePump();
  }
}
