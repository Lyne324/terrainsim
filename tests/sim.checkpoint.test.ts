// M6 stage B checkpoint tests (spec 7.3/7.8b): resuming
// from a serialized checkpoint must reproduce the through
// run bit for bit (full-state hash), across intervals that
// contain collision locking, small-plate merge and
// continental rift, from several resume points so any
// unsaved cross-step state shows up as a mismatch. The
// checkpoint inventory is documented in
// src/core/sim/checkpoint.ts and docs/ARCHITECTURE.md.

import { describe, expect, it } from 'vitest';
import { PLAYBACK_DEFAULTS } from '../src/config/defaults.ts';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  EVENT_COLLISION_LOCK,
  EVENT_CONTINENTAL_RIFT,
  EVENT_SMALL_PLATE_MERGE,
  captureCheckpoint,
  checkpointSerializedByteLength,
  createSimState,
  deserializeCheckpoint,
  hashCheckpoint,
  hashSimState,
  restoreCheckpoint,
  serializeCheckpoint,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';
import {
  CheckpointStore,
  chooseCheckpointIntervalSteps,
  estimateCheckpointBytes,
  retainedCheckpointCount,
} from '../src/playback/checkpoint.ts';

function makeState(subdivision: number, seed: number): SimState {
  const grid = createSphereGrid(subdivision);
  return createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed),
    grid,
    {},
    seed,
  );
}

function eventCount(state: SimState, type: number): number {
  let count = 0;
  for (let index = 0; index < state.eventLog.count; index += 1) {
    if (state.eventLog.type[index] === type) count += 1;
  }
  return count;
}

function resumeMatches(
  subdivision: number,
  seed: number,
  totalSteps: number,
  resumePoints: number[],
): SimState {
  const through = makeState(subdivision, seed);
  const checkpoints = new Map<number, ReturnType<typeof captureCheckpoint>>();
  if (resumePoints.includes(0)) {
    checkpoints.set(0, captureCheckpoint(through));
  }
  for (let step = 1; step <= totalSteps; step += 1) {
    stepSimulation(through);
    if (resumePoints.includes(step)) {
      checkpoints.set(step, captureCheckpoint(through));
    }
  }
  const finalHash = hashSimState(through);
  for (const point of resumePoints) {
    const data = checkpoints.get(point)!;
    expect(data.byteLength).toBe(checkpointSerializedByteLength(data));
    const buffer = serializeCheckpoint(data);
    expect(buffer.byteLength).toBe(data.byteLength);
    const restored = deserializeCheckpoint(buffer);
    expect(hashCheckpoint(restored)).toBe(hashCheckpoint(data));
    // Restore into a dirty state that ran past the point, so
    // stale buffers cannot accidentally match.
    const state = makeState(subdivision, seed);
    const dirtySteps = Math.min(totalSteps, point + 30);
    for (let step = 0; step < dirtySteps; step += 1) {
      stepSimulation(state);
    }
    restoreCheckpoint(state, restored);
    expect(state.step).toBe(point);
    for (let step = point; step < totalSteps; step += 1) {
      stepSimulation(state);
    }
    expect(hashSimState(state)).toBe(finalHash);
  }
  return through;
}

describe('checkpoint resume identity (spec 7.8b)', () => {
  // Scenario seed moved 3 -> 5 on 2026-12-28 with the
  // initial plate-boundary collapse fix: seed 3's 260 steps
  // no longer contain a continental rift, seed 5 contains
  // lock, merge and rift (see sim.golden-events.test.ts).
  // Moved again 5 -> 28 the same day when the elevation
  // transition smoothing was removed (smooth0): seed 5 then
  // has no rift, seed 28 has lock, merge and rift.
  // Moved 28 -> 10 on 2026-12-29 with the trial motion
  // defaults (adopt-motion commit 1): seed 28 then has no
  // small-plate merge, seed 10 has lock, merge and rift
  // (see sim.golden-events.test.ts).
  it('n=5 seed=10 260 steps, many resume points, lock/merge/rift', () => {
    const through = resumeMatches(
      5,
      10,
      260,
      [0, 1, 7, 50, 51, 100, 137, 200, 259],
    );
    expect(eventCount(through, EVENT_COLLISION_LOCK)).toBeGreaterThanOrEqual(1);
    expect(eventCount(through, EVENT_SMALL_PLATE_MERGE)).toBeGreaterThanOrEqual(
      1,
    );
    expect(eventCount(through, EVENT_CONTINENTAL_RIFT)).toBeGreaterThanOrEqual(
      1,
    );
  }, 900_000);

  it('n=7 seed=2 160 steps, resume across the locking interval', () => {
    const through = resumeMatches(7, 2, 160, [50, 100]);
    expect(eventCount(through, EVENT_COLLISION_LOCK)).toBeGreaterThanOrEqual(1);
  }, 2_400_000);

  it('rejects foreign buffers and mismatched grids', () => {
    expect(() => deserializeCheckpoint(new ArrayBuffer(0))).toThrow(RangeError);
    expect(() => deserializeCheckpoint(new ArrayBuffer(64))).toThrow(
      RangeError,
    );
    const state = makeState(5, 1);
    const data = captureCheckpoint(state);
    const other = makeState(6, 1);
    expect(() => restoreCheckpoint(other, data)).toThrow(RangeError);
  }, 60_000);
});

describe('checkpoint interval and retention (spec 7.3)', () => {
  it('keeps 50 steps when the estimate fits, widens otherwise', () => {
    const budget = PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes;
    expect(chooseCheckpointIntervalSteps(500, 1_000_000, budget)).toBe(50);
    // 11 checkpoints of 30 MB exceed 200 MB; 6 at 100 steps fit.
    expect(chooseCheckpointIntervalSteps(500, 30_000_000, budget)).toBe(100);
    expect(retainedCheckpointCount(500, 50)).toBe(11);
    expect(retainedCheckpointCount(500, 100)).toBe(6);
    expect(retainedCheckpointCount(260, 50)).toBe(7);
    expect(estimateCheckpointBytes(10242, 20000, 128, 4096)).toBeGreaterThan(0);
  });

  it('thins retained checkpoints to the budget, keeping first/latest', () => {
    const state = makeState(5, 1);
    const data = captureCheckpoint(state);
    const store = new CheckpointStore(data.byteLength * 3);
    store.clear(50);
    for (let step = 0; step <= 250; step += 50) {
      store.add({ ...data, step, timeMyr: step });
    }
    expect(store.byteLength).toBeLessThanOrEqual(data.byteLength * 3);
    const steps = store.steps();
    expect(steps[0]).toBe(0);
    expect(steps[steps.length - 1]).toBe(250);
    expect(store.atOrBefore(249)?.step).toBe(steps[steps.length - 2]);
    store.truncateAfter(100);
    expect(store.steps().every((step) => step <= 100)).toBe(true);
  }, 60_000);
});
