// Sea level (M5 stage (7)): fixed at config.seaLevelM, or
// keepLandFraction, which moves sea level each step (before
// erosion, at most seaLevelMaxStepM per step, clamped to
// +/-seaLevelLimitM) so the land area fraction stays at its
// step-0 value. Internal elevation is unchanged; every
// sea-level reference goes through heightAboveSeaLevel /
// isLand here (the future climate module uses the same).

import { type SimState } from './state.ts';

export type SeaLevelMode = 'fixed' | 'keepLandFraction';

export function heightAboveSeaLevel(
  state: SimState,
  elevationM: number,
): number {
  return elevationM - state.seaLevelM;
}

export function isLand(state: SimState, elevationM: number): boolean {
  return heightAboveSeaLevel(state, elevationM) > 0;
}

export function landAreaFraction(state: SimState): number {
  const { grid, fields } = state;
  let land = 0;
  let total = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const area = grid.areas[cell]!;
    total += area;
    if (isLand(state, fields.elevation[cell]!)) land += area;
  }
  return total > 0 ? land / total : 0;
}

/**
 * Move sea level toward the histogram quantile that makes the
 * land fraction equal state.targetLandFraction. Histogram
 * buffer is preallocated in work (no step allocation).
 */
export function updateSeaLevel(state: SimState): void {
  const { config, grid, fields, work, diagnostics } = state;
  if (config.seaLevelMode === 'fixed') {
    state.seaLevelM = config.seaLevelM;
    return;
  }
  const binM = config.seaLevelHistogramBinM;
  const minM = config.seaLevelHistogramMinM;
  const bins = work.seaLevelHistogram;
  bins.fill(0);
  let total = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const area = grid.areas[cell]!;
    total += area;
    let index = Math.floor((fields.elevation[cell]! - minM) / binM);
    if (index < 0) index = 0;
    if (index >= bins.length) index = bins.length - 1;
    bins[index] = bins[index]! + area;
  }
  // Area above the threshold should be targetLandFraction.
  let remaining = state.targetLandFraction * total;
  let desired = minM;
  for (let index = bins.length - 1; index >= 0; index -= 1) {
    if (remaining <= bins[index]!) {
      const fraction = bins[index]! > 0 ? remaining / bins[index]! : 0;
      desired = minM + (index + 1 - fraction) * binM;
      break;
    }
    remaining -= bins[index]!;
    desired = minM + index * binM;
  }
  const limit = config.seaLevelLimitM;
  let next = Math.max(-limit, Math.min(limit, desired));
  if (next !== desired) diagnostics.seaLevelClampedCount += 1;
  const maxStep = config.seaLevelMaxStepM;
  const delta = next - state.seaLevelM;
  if (delta > maxStep) next = state.seaLevelM + maxStep;
  if (delta < -maxStep) next = state.seaLevelM - maxStep;
  state.seaLevelM = next;
}
