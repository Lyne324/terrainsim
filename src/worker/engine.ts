// Simulation worker engine (spec 7.4/10.4, M6 stage A). Owns
// the grid, initial state and SimState; the main thread never
// holds calculation state. The engine is transport-free: the
// worker entry point wires it to postMessage, and tests drive
// it directly with a synchronous scheduler to prove the
// worker path reproduces the direct path bit for bit.
//
// Computation runs in short scheduled chunks and yields to
// the message loop between them, so pause/cancel/edit are
// received and applied at a step boundary (spec 10.4).

import { PLAYBACK_DEFAULTS } from '../config/defaults.ts';
import { createSphereGrid } from '../core/grid.ts';
import { generateInitialState } from '../core/init/index.ts';
import {
  computeForces,
  createSimState,
  initializeHotspots,
  stepSimulation,
  type SimState,
} from '../core/sim.ts';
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
  private totalSteps = 0;
  private frameIntervalSteps = 1;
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
        case 'loadCheckpoint':
          throw new Error(`${command.type} requires checkpoints (M6 stage B)`);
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
    this.status = 'ready';

    const metadata: WorkerMetadata = {
      seed: command.seed,
      subdivision: command.subdivision,
      cellCount: grid.cellCount,
      dtMyr: sim.config.dtMyr,
      durationMyr: this.totalSteps * sim.config.dtMyr,
      totalSteps: this.totalSteps,
      frameIntervalSteps: this.frameIntervalSteps,
      plateCapacity: sim.plates.capacity,
      hotspots: captureHotspots(sim),
    };
    const frame = captureFrame(sim);
    this.post(
      { type: 'ready', requestId: this.requestId, metadata, frame },
      frameTransferables(frame),
    );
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

  private postMetadata(): void {
    this.post({
      type: 'metadata',
      requestId: this.requestId,
      hotspots: captureHotspots(this.sim!),
      frameIntervalSteps: this.frameIntervalSteps,
    });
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
