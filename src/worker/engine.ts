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

import { PLAYBACK_DEFAULTS } from '../config/defaults.ts';
import { createSphereGrid } from '../core/grid.ts';
import { generateInitialState } from '../core/init/index.ts';
import {
  captureCheckpoint,
  computeForces,
  createSimState,
  deserializeCheckpoint,
  initializeHotspots,
  restoreCheckpoint,
  serializeCheckpoint,
  stepSimulation,
  type CheckpointData,
  type SimState,
} from '../core/sim.ts';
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
  SimEventRecord,
  SimulationProcessSettings,
  WorkerCommand,
  WorkerEdit,
  WorkerEvent,
  WorkerMetadata,
} from './protocol.ts';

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

function exportSnapshotTransferables(snapshot: ExportSnapshot): ArrayBuffer[] {
  return [
    snapshot.elevationM.buffer as ArrayBuffer,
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
          this.edit(command.edit);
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

  private init(command: Extract<WorkerCommand, { type: 'init' }>): void {
    this.running = false;
    this.seekJob = null;
    this.seekQueue = [];
    this.requestId = command.requestId;
    if (!(command.durationMyr > 0)) {
      throw new RangeError('Duration must be positive');
    }
    const grid = createSphereGrid(command.subdivision);
    const initial = generateInitialState(
      grid,
      command.initialConfig,
      command.seed,
    );
    const process = command.process;
    const sim = createSimState(
      initial,
      grid,
      {
        ...(command.dtMyr !== undefined ? { dtMyr: command.dtMyr } : {}),
        ...(command.radiusKm !== undefined
          ? { radiusKm: command.radiusKm }
          : {}),
        ...(command.seaLevelM !== undefined
          ? { seaLevelM: command.seaLevelM }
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
      command.seed,
    );
    if (process.hotspotSeed !== command.seed) {
      initializeHotspots(sim, process.hotspotSeed);
    }
    // Populate force-by-type for the initial frame's arrows,
    // as the pre-worker UI did. This writes only work buffers
    // that the first step recomputes, so results are unchanged.
    computeForces(sim);

    this.sim = sim;
    this.process = { ...process };
    this.initialProcess = { ...process };
    this.seed = command.seed;
    this.subdivision = command.subdivision;
    this.scratch = null;
    this.scratchCheckpointStep = -1;
    // Project-file load (spec 9.2): the recorded edit log
    // replays as computation advances (pump), reproducing
    // the original edited run. Entries are copied so the
    // caller's array is never mutated.
    this.editLog = (command.editLog ?? []).map((entry) => ({
      step: entry.step,
      edit: structuredClone(entry.edit),
    }));
    this.editPointer = 0;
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
    if (edit.kind === 'frameInterval') {
      // Display-only: no simulation state changes.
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

  private edit(edit: WorkerEdit): void {
    const sim = this.sim!;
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
    // entries left over from before a resume.
    this.editLog = this.editLog.filter(
      (existing, index) => index < this.editPointer || existing.step < sim.step,
    );
    const entry: EditLogEntry = { step: sim.step, edit };
    this.editLog.push(entry);
    this.editPointer = this.editLog.length;
    this.post({ type: 'editApplied', requestId: this.requestId, entry });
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
  ): SimulationProcessSettings {
    let current = process;
    while (sim.step < targetStep) {
      for (const entry of this.editLog) {
        if (entry.step === sim.step) {
          current = this.applyEdit(sim, entry.edit, current);
        }
      }
      stepSimulation(sim);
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
    this.editLog = this.editLog.filter((entry) => entry.step < data.step);
    this.editPointer = this.editLog.length;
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
      const checkpoint = this.checkpoints!.atOrBefore(step);
      if (checkpoint === null) {
        throw new RangeError(
          `No retained checkpoint at or before step ${step}`,
        );
      }
      const scratch = this.createScratchState(checkpoint);
      restoreCheckpoint(scratch, checkpoint);
      this.stepWithEditLog(
        scratch,
        step,
        this.processBeforeStep(checkpoint.step),
      );
      // Move the recomputed state into the main state via a
      // checkpoint round-trip (exact, all cross-step state).
      restoreCheckpoint(sim, captureCheckpoint(scratch));
      this.scratch = null;
      this.scratchCheckpointStep = -1;
    }
    this.checkpoints!.truncateAfter(step);
    this.editPointer = this.editLog.findIndex((entry) => entry.step >= step);
    if (this.editPointer < 0) this.editPointer = this.editLog.length;
    this.process = this.processBeforeStep(step);
    this.syncProcessFromConfig();
    this.status = step >= this.totalSteps ? 'complete' : 'paused';
    const frame = captureFrame(sim);
    this.post(
      {
        type: 'historyReplaced',
        requestId: this.requestId,
        reason: 'resume',
        metadata: this.metadata(),
        frame,
        completedSteps: sim.step,
      },
      frameTransferables(frame),
    );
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
    this.editLog = command.editLog.map((entry) => ({ ...entry }));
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
          const previous = this.process!;
          this.process = this.applyEdit(sim, entry.edit, previous);
          if (entry.edit.kind === 'frameInterval') {
            this.frameIntervalSteps = entry.edit.intervalSteps;
          }
          this.editPointer += 1;
        }
        stepSimulation(sim);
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
