// World-field updates: crust ageing, lateral diffusion of
// continental thickness, and elevation from isostasy
// (spec 6.5, 6.8).

import { computeBaseElevation } from '../isostasy.ts';
import {
  CONVERGENCE_OCEANIC_CONTINENTAL,
  CONVERGENCE_OCEANIC_OCEANIC,
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  type SimState,
} from './state.ts';

// (h) Oceanic ageing, samples and fields in parallel.
export function ageCrust(state: SimState): void {
  const { grid, samples, fields, config } = state;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    if (samples.crustType[sample] === CRUST_OCEANIC) {
      samples.age[sample] = samples.age[sample]! + config.dtMyr;
    }
  }
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.crustType[cell] === CRUST_OCEANIC) {
      fields.age[cell] = fields.age[cell]! + config.dtMyr;
    }
  }
}

// Effective explicit-diffusion coefficient alpha = D_eff * dt / h^2
// with D_eff capped so alpha <= crustDiffusionStabilityLimit
// (h = mean cell spacing in km). Exported for tests/diagnosis.
export function crustDiffusionAlpha(state: SimState): number {
  const { grid, config } = state;
  const spacingKm = grid.meanSpacing * config.radiusKm;
  const alpha =
    (config.crustDiffusionKm2PerMyr * config.dtMyr) / (spacingKm * spacingKm);
  return Math.min(alpha, config.crustDiffusionStabilityLimit);
}

// Gravity-driven lateral diffusion of continental thickness within
// a plate (M3 finishing). Pairwise exchange over each undirected
// edge between continental cells of the same plate: the volume
// transferred is alpha * sqrt(Ai * Aj) * (Tj - Ti) (A in sr), so
// sum(thickness * area) over continental field cells is conserved
// exactly (up to float rounding), whatever the cell areas. With
// equal areas this is Ti += alpha * (Tj - Ti) per neighbour; alpha
// <= 0.15 and degree <= 6 keeps the update a convex combination,
// so thickness stays inside the neighbours' range and the 70 km
// cap is never crossed by diffusion. The diffusion delta is added
// to same-plate continental samples in the cell (adding, not
// setting to the field value, so this step's transfer thickening
// survives); protected continental samples of other plates in the
// cell are untouched. Exported for tests.
export function diffuseContinentalCrust(state: SimState): void {
  const { grid, fields, samples, work, config, diagnostics } = state;
  const alpha = crustDiffusionAlpha(state);
  if (alpha <= 0) {
    return;
  }
  const delta = work.diffusionDeltaKm;
  delta.fill(0);
  const radiusSq = config.radiusKm * config.radiusKm;
  let volumeBeforeKm3 = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.crustType[cell] !== CRUST_CONTINENTAL) continue;
    volumeBeforeKm3 += fields.thickness[cell]! * grid.areas[cell]! * radiusSq;
    const plate = fields.plateId[cell]!;
    const thickness = fields.thickness[cell]!;
    const area = grid.areas[cell]!;
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      const neighbor = grid.neighborIndices[edge]!;
      if (neighbor <= cell) continue;
      if (
        fields.crustType[neighbor] !== CRUST_CONTINENTAL ||
        fields.plateId[neighbor] !== plate
      ) {
        continue;
      }
      const neighborArea = grid.areas[neighbor]!;
      const transfer =
        alpha *
        Math.sqrt(area * neighborArea) *
        (fields.thickness[neighbor]! - thickness);
      delta[cell] = delta[cell]! + transfer / area;
      delta[neighbor] = delta[neighbor]! - transfer / neighborArea;
    }
  }
  let volumeAfterKm3 = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.crustType[cell] !== CRUST_CONTINENTAL) continue;
    fields.thickness[cell] = fields.thickness[cell]! + delta[cell]!;
    volumeAfterKm3 += fields.thickness[cell]! * grid.areas[cell]! * radiusSq;
  }
  diagnostics.diffusionVolumeDeltaKm3 += volumeAfterKm3 - volumeBeforeKm3;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    if (samples.crustType[sample] !== CRUST_CONTINENTAL) continue;
    const cell = samples.cell[sample]!;
    if (
      fields.crustType[cell] === CRUST_CONTINENTAL &&
      fields.plateId[cell] === samples.plate[sample]
    ) {
      // Add the diffusion delta and relax toward the diffused
      // field value. Pure setting would erase this step's
      // overlap-transfer thickening (the field was derived at
      // assign time, before the transfer); delta-only write-back
      // lets sample outliers persist. See defaults for the
      // calibrated relaxation fraction.
      const relaxed =
        samples.thickness[sample]! +
        delta[cell]! +
        config.crustDiffusionWritebackRelaxation *
          (fields.thickness[cell]! -
            (samples.thickness[sample]! + delta[cell]!));
      samples.thickness[sample] = relaxed;
    }
  }
}

// (j) Elevation from e_base (6.5) with trench deepening and one
// smoothing pass over crust-transition cells, composed as
// e_base + 1000 * volcanic + sedimentElevationMPerKm * sediment
// (spec 6.8; 300 m/km since the M4 final fix, from
// SEDIMENT_ELEVATION_M_PER_KM in defaults, the same constant the
// deposition accommodation capacity derives from).
export function computeElevation(state: SimState): void {
  const { grid, fields, work, config } = state;
  computeBaseElevation(
    fields.crustType,
    fields.thickness,
    fields.age,
    work.elevationBase,
  );
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    let elevation =
      work.elevationBase[cell]! +
      config.metersPerKilometer * fields.volcanic[cell]! +
      config.sedimentElevationMPerKm * fields.sediment[cell]!;
    const segment =
      work.convergenceStamp[cell] === work.convergenceGeneration
        ? work.nearestConvergentSegment[cell]!
        : -1;
    if (
      segment >= 0 &&
      (work.segmentKind[segment] === CONVERGENCE_OCEANIC_CONTINENTAL ||
        work.segmentKind[segment] === CONVERGENCE_OCEANIC_OCEANIC) &&
      fields.plateId[cell] === work.segmentSubductingPlate[segment]! &&
      fields.crustType[cell] === CRUST_OCEANIC &&
      work.boundaryDistanceKm[cell]! < config.trenchWidthKm
    ) {
      elevation -=
        config.trenchDepthKm *
        config.metersPerKilometer *
        (1 - work.boundaryDistanceKm[cell]! / config.trenchWidthKm);
    }
    fields.elevation[cell] = elevation;
  }
  work.elevationSmooth.set(fields.elevation);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    let transition = false;
    for (let edge = start; edge < end; edge += 1) {
      if (
        fields.crustType[grid.neighborIndices[edge]!] !== fields.crustType[cell]
      ) {
        transition = true;
        break;
      }
    }
    if (!transition) {
      continue;
    }
    let sum = work.elevationSmooth[cell]!;
    for (let edge = start; edge < end; edge += 1) {
      sum += work.elevationSmooth[grid.neighborIndices[edge]!]!;
    }
    fields.elevation[cell] = sum / (1 + (end - start));
  }
}
