// collisionLockMinContactKm (M6 contact-length survey):
// while the continental-continental contact length of a
// pair (CC convergent segments x mean spacing x radius) is
// below the minimum, the locking timer does not advance
// and resets to 0. The default is 1000 km since M6
// (2026-12-26); 0 reproduces the original behaviour in
// which any contact length can lock.
//
// n=6 seed 8 locks at step 27 at 0 (and still locks with a
// 100 km minimum); at step 20 the locking timer is already
// at 8 Myr, which the reset test below relies on. The
// fixture seed moved 3 -> 2 on 2026-12-28 (the initial
// plate-boundary collapse fix changed seed 3's initial
// shapes and it no longer locks within 40 steps), then
// 2 -> 8 on 2026-12-30: adopting the motion defaults
// tau 40 / C_cr 0.3 stopped seed 2 locking within 40 steps,
// while seed 8 keeps the same timing shape.

import { describe, expect, it } from 'vitest';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  EVENT_COLLISION_LOCK,
  createSimState,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';

function makeState(minContactKm: number): SimState {
  const grid = createSphereGrid(6);
  return createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 8),
    grid,
    { collisionLockMinContactKm: minContactKm },
    8,
  );
}

function lockCount(state: SimState): number {
  let count = 0;
  for (let index = 0; index < state.eventLog.count; index += 1) {
    if (state.eventLog.type[index] === EVENT_COLLISION_LOCK) count += 1;
  }
  return count;
}

function maxLockTimer(state: SimState): number {
  let maximum = 0;
  for (const value of state.collisionLockDurationMyr) {
    if (value > maximum) maximum = value;
  }
  return maximum;
}

describe('collisionLockMinContactKm', () => {
  it('locks through a short contact at 0', () => {
    const state = makeState(0);
    for (let step = 0; step < 40; step += 1) stepSimulation(state);
    expect(lockCount(state)).toBeGreaterThanOrEqual(1);
  }, 120_000);

  it('never advances the timer below the minimum contact', () => {
    const state = makeState(100_000);
    for (let step = 0; step < 60; step += 1) {
      stepSimulation(state);
      expect(maxLockTimer(state)).toBe(0);
    }
    expect(lockCount(state)).toBe(0);
  }, 120_000);

  it('resets a running timer below the minimum contact', () => {
    const state = makeState(0);
    for (let step = 0; step < 20; step += 1) stepSimulation(state);
    // The step-27 lock pair's timer is already running.
    expect(maxLockTimer(state)).toBeGreaterThan(0);
    state.config.collisionLockMinContactKm = 100_000;
    stepSimulation(state);
    expect(maxLockTimer(state)).toBe(0);
    for (let step = 0; step < 20; step += 1) stepSimulation(state);
    expect(lockCount(state)).toBe(0);
  }, 120_000);

  it('still locks when the minimum is below the contact length', () => {
    const state = makeState(100);
    for (let step = 0; step < 40; step += 1) stepSimulation(state);
    expect(lockCount(state)).toBeGreaterThanOrEqual(1);
  }, 120_000);
});
