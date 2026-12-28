// Regression test for the deposition distribution infinite
// loop (2026-12-28 diagnosis, bench/diag-slow.ts on diag-slow):
// on the reference layout (n=6, seed 1) step 410, a river-mouth
// source whose recipient cells were all filled to their
// accommodation cap kept a floating-point residue of capacity
// (5.9e-18 km) on the source cell. That cell still counted as
// having capacity and weight, but each distribution pass moved
// a negligible volume, so the remaining volume never shrank
// and the loop never terminated. The fix breaks out when a
// pass makes negligible progress (and caps iterations as a
// safety valve), sending the remainder to the existing
// overflow (bypass/outflow) path; see
// DEPOSITION_PROGRESS_TOLERANCE_RELATIVE in
// src/config/defaults.ts.

import { describe, expect, it } from 'vitest';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  generateReferenceInitialState,
  referenceProcessConfig,
} from '../src/core/init/index.ts';
import { createSimState, stepSimulation } from '../src/core/sim.ts';

describe('deposition distribution loop (infinite-loop regression)', () => {
  it('reference layout passes step 410 and the sediment balance closes every step', () => {
    const grid = createSphereGrid(6);
    const state = createSimState(
      generateReferenceInitialState(grid, 1),
      grid,
      referenceProcessConfig(),
      1,
    );
    // 410 steps at n=6 takes about a minute on the development
    // Mac; the timeout only guards against the loop regressing
    // into a hang (which would never finish at all).
    for (let step = 1; step <= 410; step += 1) {
      stepSimulation(state);
      const d = state.diagnostics;
      expect(Number.isFinite(d.erosionErodedVolumeKm3)).toBe(true);
      if (d.erosionErodedVolumeKm3 > 0) {
        // Balance including the overflow path: net deposited +
        // consolidated + far-ocean outflow, and gross deposited
        // + outflow, both reproduce the eroded volume. Measured
        // worst relative error over 500 steps was ~1e-14; the
        // 1e-9 bound leaves float-rounding headroom while still
        // catching any volume dropped by the progress break.
        const accounted =
          d.erosionDepositedVolumeKm3 +
          d.sedimentConsolidatedVolumeKm3 +
          d.depositionOutflowVolumeKm3;
        expect(
          Math.abs(accounted - d.erosionErodedVolumeKm3) /
            d.erosionErodedVolumeKm3,
        ).toBeLessThan(1e-9);
        expect(
          Math.abs(
            d.erosionDepositedGrossVolumeKm3 +
              d.depositionOutflowVolumeKm3 -
              d.erosionErodedVolumeKm3,
          ) / d.erosionErodedVolumeKm3,
        ).toBeLessThan(1e-9);
      }
    }
    expect(state.step).toBe(410);
  }, 300_000);
});
