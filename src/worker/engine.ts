// Simulation worker engine (spec 7.4/10.4, M6 stages A/B).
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
// Recompute uses the checkpoint's saved config, so it is
// exact unless a process edit landed inside the recomputed
// interval (recording edits for exact replay is stage C).
// loadCheckpoint replaces the main state with a serialized
// checkpoint and discards later checkpoints.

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
} from '../playback/checkpoint.ts';
import {
  captureFrame,
  captureHotspots,
  chooseFrameIntervalSteps,
  frameTransferables,
} from '../playback/frame.ts';
import type {
  ComputeStatus,
  SimulationProcessSettings,
  WorkerCommand,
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

export class SimulationWorkerEngine {
  private requestId = 0;
  private sim: SimState | null = null;
  private process: SimulationProcessSettings | null = null;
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
        case 'loadCheckpoint':
          this.requireCurrent(command.requestId);
          this.loadCheckpoint(command.checkpoint);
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
    this.seed = command.seed;
    this.subdivision = command.subdivision;
    this.scratch = null;
    this.scratchCheckpointStep = -1;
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

  private edit(edit: Extract<WorkerCommand, { type: 'edit' }>['edit']): void {
    const sim = this.sim!;
    if (edit.kind === 'frameInterval') {
      if (!Number.isInteger(edit.intervalSteps) || edit.intervalSteps < 1) {
        throw new RangeError('Frame interval must be a positive integer');
      }
      this.frameIntervalSteps = edit.intervalSteps;
      this.postMetadata();
      return;
    }
    const settings = edit.settings;
    const previous = this.process!;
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
      settings.hotspotCount !== previous.hotspotCount ||
      settings.hotspotSeed !== previous.hotspotSeed
    ) {
      sim.config.hotspotCount = settings.hotspotCount;
      sim.config.hotspots = null;
      initializeHotspots(sim, settings.hotspotSeed);
      this.postMetadata();
    }
    this.process = { ...settings };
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
    const buffer = serializeCheckpoint(data);
    this.post(
      {
        type: 'checkpointReady',
        requestId: this.requestId,
        step: data.step,
        timeMyr: data.timeMyr,
        byteLength: data.byteLength,
        retainedCount: store.length,
        retainedBytes: store.byteLength,
        intervalSteps: this.checkpointIntervalSteps,
        checkpoint: buffer,
      },
      [buffer],
    );
  }

  /**
   * Recomputes the frame at an already-computed step from
   * the nearest retained checkpoint, in a scratch state.
   * The main computation state is not touched.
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
    const frame =
      targetStep === sim.step
        ? captureFrame(sim)
        : this.recomputeFrame(targetStep);
    this.post(
      { type: 'seekFrame', requestId: this.requestId, frame },
      frameTransferables(frame),
    );
  }

  private recomputeFrame(targetStep: number) {
    const sim = this.sim!;
    const checkpoint = this.checkpoints!.atOrBefore(targetStep);
    if (checkpoint === null) {
      throw new RangeError(
        `No retained checkpoint at or before step ${targetStep}`,
      );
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
    while (this.scratch.step < targetStep) {
      stepSimulation(this.scratch);
    }
    void sim;
    return captureFrame(this.scratch);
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
    restoreCheckpoint(sim, data);
    const store = this.checkpoints!;
    store.truncateAfter(data.step);
    const result = store.add(data);
    this.checkpointIntervalSteps = result.suggestedIntervalSteps;
    this.scratch = null;
    this.scratchCheckpointStep = -1;
    this.status = data.step >= this.totalSteps ? 'complete' : 'paused';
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
