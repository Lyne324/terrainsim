// Checkpoint retention for time management (spec 7.3, M6
// stage B). The worker captures a full-state checkpoint
// every checkpointIntervalSteps (default 50) and retains the
// series within a memory budget (default 200 MB); when the
// estimate says the series would exceed the budget the
// interval doubles (50, 100, 200, ...), and as a guarantee
// the store thins retained checkpoints if actual bytes ever
// exceed the budget anyway. Recomputing an unsaved step
// restores the nearest retained checkpoint at or before it
// into a scratch state and steps forward, so the main
// computation state is never disturbed.

import { PLAYBACK_DEFAULTS } from '../config/defaults.ts';
import type { CheckpointData } from '../core/sim.ts';

/**
 * Estimated serialized bytes of one checkpoint. Alive
 * samples are estimated at 1.35 per cell (density target
 * 1.25 plus slack, capped by capacity), stamped convergence
 * cells at 0.4 per cell and boundary segments at 0.1 per
 * cell; the store's thinning covers underestimates. The
 * per-item byte counts mirror captureCheckpoint's slices.
 */
export function estimateCheckpointBytes(
  cellCount: number,
  sampleCapacity: number,
  plateCapacity: number,
  eventLogCapacity: number,
): number {
  const aliveEstimate = Math.min(sampleCapacity, Math.ceil(cellCount * 1.35));
  const stampedEstimate = Math.ceil(cellCount * 0.4);
  const segmentEstimate = Math.ceil(cellCount * 0.1);
  const samples =
    aliveEstimate * 51 + // local/world/plate/crust/thickness/age/...
    aliveEstimate * 4 + // aliveList
    (sampleCapacity - aliveEstimate) * 4; // freeList
  const fields = cellCount * 24;
  const convergence =
    cellCount * 41 + // delta/kind/upper/candidates/distSq (full)
    stampedEstimate * 16; // cells/distance/nearest/parent
  const segments = segmentEstimate * 115; // + sparse adjacency
  const hotspots = cellCount * 9; // field addition + near flag
  const platesAndTimers =
    plateCapacity * plateCapacity * 11 +
    plateCapacity * 400 +
    eventLogCapacity * 33;
  const header = 8192;
  return (
    samples +
    fields +
    convergence +
    segments +
    hotspots +
    platesAndTimers +
    header
  );
}

/** Checkpoints retained for a run at a given interval. */
export function retainedCheckpointCount(
  totalSteps: number,
  intervalSteps: number,
): number {
  const regular = Math.floor(totalSteps / intervalSteps) + 1;
  return totalSteps % intervalSteps === 0 ? regular : regular + 1;
}

/**
 * Smallest interval of the form base * 2^k whose estimated
 * retained series fits the memory budget (spec 7.3).
 */
export function chooseCheckpointIntervalSteps(
  totalSteps: number,
  estimatedCheckpointBytes: number,
  memoryBudgetBytes: number,
  baseIntervalSteps: number = PLAYBACK_DEFAULTS.checkpointIntervalSteps,
): number {
  if (!Number.isInteger(totalSteps) || totalSteps < 0) {
    throw new RangeError('totalSteps must be a non-negative integer');
  }
  if (!(estimatedCheckpointBytes > 0)) {
    throw new RangeError('estimatedCheckpointBytes must be positive');
  }
  if (!(memoryBudgetBytes > 0)) {
    throw new RangeError('memoryBudgetBytes must be positive');
  }
  if (!Number.isInteger(baseIntervalSteps) || baseIntervalSteps < 1) {
    throw new RangeError('baseIntervalSteps must be a positive integer');
  }
  let interval = baseIntervalSteps;
  while (
    retainedCheckpointCount(totalSteps, interval) * estimatedCheckpointBytes >
      memoryBudgetBytes &&
    interval <= totalSteps
  ) {
    interval *= 2;
  }
  return interval;
}

/** Thins a series (every second entry dropped, first and
 * latest kept) until it fits a byte budget. Used for
 * checkpoint export and IndexedDB storage; thinning only
 * widens spacing, it never changes results. Stops at two
 * entries even if they alone exceed the budget. */
export function thinSeriesToBudget<T>(
  items: readonly T[],
  byteLength: (item: T) => number,
  budgetBytes: number,
): { items: T[]; thinned: boolean } {
  let kept = [...items];
  let thinned = false;
  const total = () => kept.reduce((sum, item) => sum + byteLength(item), 0);
  while (kept.length > 2 && total() > budgetBytes) {
    const next: T[] = [];
    for (let index = 0; index < kept.length; index += 2) {
      next.push(kept[index]!);
    }
    const latest = kept[kept.length - 1]!;
    if (next[next.length - 1] !== latest) next.push(latest);
    kept = next;
    thinned = true;
  }
  return { items: kept, thinned };
}

export interface CheckpointStoreAddResult {
  /** True when retained checkpoints were thinned to fit. */
  thinned: boolean;
  /** Capture interval to use from now on. */
  suggestedIntervalSteps: number;
}

/**
 * Retained checkpoint series with a hard memory budget,
 * mirroring FrameStore: if actual bytes exceed the budget,
 * every second checkpoint is dropped (keeping the first and
 * the latest) and the suggested capture interval doubles.
 */
export class CheckpointStore {
  private checkpoints: CheckpointData[] = [];
  private bytes = 0;
  private thinningCount = 0;
  private nominalIntervalSteps: number =
    PLAYBACK_DEFAULTS.checkpointIntervalSteps;

  constructor(private readonly memoryBudgetBytes: number) {
    if (!(memoryBudgetBytes > 0)) {
      throw new RangeError('Checkpoint memory budget must be positive');
    }
  }

  clear(nominalIntervalSteps: number): void {
    this.checkpoints = [];
    this.bytes = 0;
    this.thinningCount = 0;
    this.nominalIntervalSteps = nominalIntervalSteps;
  }

  get length(): number {
    return this.checkpoints.length;
  }

  get byteLength(): number {
    return this.bytes;
  }

  get budgetBytes(): number {
    return this.memoryBudgetBytes;
  }

  get suggestedIntervalSteps(): number {
    return this.nominalIntervalSteps * 2 ** this.thinningCount;
  }

  get latest(): CheckpointData | null {
    return this.checkpoints[this.checkpoints.length - 1] ?? null;
  }

  /** Retained checkpoints, ascending by step (copy). */
  entries(): CheckpointData[] {
    return [...this.checkpoints];
  }

  /** Steps of the retained checkpoints, ascending. */
  steps(): number[] {
    return this.checkpoints.map((checkpoint) => checkpoint.step);
  }

  add(checkpoint: CheckpointData): CheckpointStoreAddResult {
    const latest = this.latest;
    if (latest !== null && checkpoint.step < latest.step) {
      throw new RangeError('Checkpoints must arrive in step order');
    }
    if (latest !== null && checkpoint.step === latest.step) {
      this.bytes += checkpoint.byteLength - latest.byteLength;
      this.checkpoints[this.checkpoints.length - 1] = checkpoint;
    } else {
      this.checkpoints.push(checkpoint);
      this.bytes += checkpoint.byteLength;
    }
    let thinned = false;
    while (this.bytes > this.memoryBudgetBytes && this.checkpoints.length > 2) {
      this.thinOnce();
      thinned = true;
    }
    if (this.bytes > this.memoryBudgetBytes && this.checkpoints.length === 2) {
      // Only reachable with a budget under two checkpoints
      // (e.g. n=8): keeping the latest honours the budget;
      // early steps can then no longer be recomputed.
      this.bytes -= this.checkpoints[0]!.byteLength;
      this.checkpoints.shift();
      thinned = true;
    }
    return { thinned, suggestedIntervalSteps: this.suggestedIntervalSteps };
  }

  /** Drops checkpoints after step (loadCheckpoint / resume). */
  truncateAfter(step: number): void {
    while (this.checkpoints.length > 0 && this.latest!.step > step) {
      this.bytes -= this.latest!.byteLength;
      this.checkpoints.pop();
    }
  }

  /** Nearest retained checkpoint at or before step, if any. */
  atOrBefore(step: number): CheckpointData | null {
    let result: CheckpointData | null = null;
    for (const checkpoint of this.checkpoints) {
      if (checkpoint.step > step) break;
      result = checkpoint;
    }
    return result;
  }

  private thinOnce(): void {
    const kept: CheckpointData[] = [];
    for (let index = 0; index < this.checkpoints.length; index += 2) {
      kept.push(this.checkpoints[index]!);
    }
    const latest = this.latest!;
    if (kept[kept.length - 1] !== latest) kept.push(latest);
    this.checkpoints = kept;
    this.bytes = kept.reduce(
      (sum, checkpoint) => sum + checkpoint.byteLength,
      0,
    );
    this.thinningCount += 1;
  }
}
