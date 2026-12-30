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
  const aliveList = samples.aliveList;
  const sampleCrustType = samples.crustType;
  const sampleAge = samples.age;
  const dtMyr = config.dtMyr;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = aliveList[index]!;
    if (sampleCrustType[sample] === CRUST_OCEANIC) {
      sampleAge[sample] = sampleAge[sample]! + dtMyr;
    }
  }
  const fieldCrustType = fields.crustType;
  const fieldAge = fields.age;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fieldCrustType[cell] === CRUST_OCEANIC) {
      fieldAge[cell] = fieldAge[cell]! + dtMyr;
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
  const crustType = fields.crustType;
  const plateId = fields.plateId;
  const thickness = fields.thickness;
  const areas = grid.areas;
  let volumeBeforeKm3 = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (crustType[cell] !== CRUST_CONTINENTAL) continue;
    volumeBeforeKm3 += thickness[cell]! * areas[cell]! * radiusSq;
  }
  // Undirected edge list in the same (cell, neighbour) order
  // as the old neighbour scan, with sqrt(area_i * area_j)
  // precomputed: delta accumulation order is unchanged.
  const edgeCellI = grid.edgeCellI;
  const edgeCellJ = grid.edgeCellJ;
  const edgeSqrtAreaProduct = grid.edgeSqrtAreaProduct;
  for (let edge = 0; edge < edgeCellI.length; edge += 1) {
    const cell = edgeCellI[edge]!;
    if (crustType[cell] !== CRUST_CONTINENTAL) continue;
    const neighbor = edgeCellJ[edge]!;
    if (
      crustType[neighbor] !== CRUST_CONTINENTAL ||
      plateId[neighbor] !== plateId[cell]
    ) {
      continue;
    }
    const transfer =
      alpha * edgeSqrtAreaProduct[edge]! * (thickness[neighbor]! - thickness[cell]!);
    delta[cell] = delta[cell]! + transfer / areas[cell]!;
    delta[neighbor] = delta[neighbor]! - transfer / areas[neighbor]!;
  }
  let volumeAfterKm3 = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (crustType[cell] !== CRUST_CONTINENTAL) continue;
    thickness[cell] = thickness[cell]! + delta[cell]!;
    volumeAfterKm3 += thickness[cell]! * areas[cell]! * radiusSq;
  }
  diagnostics.diffusionVolumeDeltaKm3 += volumeAfterKm3 - volumeBeforeKm3;
  const aliveList = samples.aliveList;
  const sampleCrustType = samples.crustType;
  const sampleCell = samples.cell;
  const samplePlate = samples.plate;
  const sampleThickness = samples.thickness;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = aliveList[index]!;
    if (sampleCrustType[sample] !== CRUST_CONTINENTAL) continue;
    const cell = sampleCell[sample]!;
    if (
      crustType[cell] === CRUST_CONTINENTAL &&
      plateId[cell] === samplePlate[sample]
    ) {
      // Add the diffusion delta and relax toward the diffused
      // field value. Pure setting would erase this step's
      // overlap-transfer thickening (the field was derived at
      // assign time, before the transfer); delta-only write-back
      // lets sample outliers persist. See defaults for the
      // calibrated relaxation fraction.
      const relaxed =
        sampleThickness[sample]! +
        delta[cell]! +
        config.crustDiffusionWritebackRelaxation *
          (thickness[cell]! - (sampleThickness[sample]! + delta[cell]!));
      // Clamp at the crust cap: a sample already at the cap
      // receiving a positive diffusion delta exceeds it when
      // the write-back relaxation is small (at relaxation 0
      // the full delta is added). The field update itself is
      // a convex combination and never crosses the cap; only
      // this sample write-back could. The truncated amount
      // is not counted as cap-truncation diagnostics: the
      // delta is redistribution inflow whose volume the
      // field update already conserved, so counting it would
      // double-count in the volume-plus-cap accounting.
      sampleThickness[sample] = Math.min(config.maxThicknessKm, relaxed);
    }
  }
}

// (j) Elevation from e_base (6.5) with trench deepening, composed
// as e_base + 1000 * volcanic + sedimentElevationMPerKm * sediment
// (spec 6.8; 300 m/km since the M4 final fix, from
// SEDIMENT_ELEVATION_M_PER_KM in defaults, the same constant the
// deposition accommodation capacity derives from). No transition
// smoothing: the M3-era pass that averaged crust-transition cells
// with their neighbours erased the continental shelf (-500..0 m)
// that initial generation builds, which pinned keepLandFraction
// sea level at the -500 m clamp from step 1 (diag-shelf,
// 2026-12-28). Spec 6.8 has no smoothing term.
export function computeElevation(state: SimState): void {
  const { grid, fields, work, config } = state;
  computeBaseElevation(
    fields.crustType,
    fields.thickness,
    fields.age,
    work.elevationBase,
  );
  const elevationBase = work.elevationBase;
  const volcanic = fields.volcanic;
  const sediment = fields.sediment;
  const elevation = fields.elevation;
  const convergenceStamp = work.convergenceStamp;
  const convergenceGeneration = work.convergenceGeneration;
  const nearestConvergentSegment = work.nearestConvergentSegment;
  const segmentKind = work.segmentKind;
  const segmentSubductingPlate = work.segmentSubductingPlate;
  const boundaryDistanceKm = work.boundaryDistanceKm;
  const plateId = fields.plateId;
  const crustType = fields.crustType;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    let composed =
      elevationBase[cell]! +
      config.metersPerKilometer * volcanic[cell]! +
      config.sedimentElevationMPerKm * sediment[cell]!;
    const segment =
      convergenceStamp[cell] === convergenceGeneration
        ? nearestConvergentSegment[cell]!
        : -1;
    if (
      segment >= 0 &&
      (segmentKind[segment] === CONVERGENCE_OCEANIC_CONTINENTAL ||
        segmentKind[segment] === CONVERGENCE_OCEANIC_OCEANIC) &&
      plateId[cell] === segmentSubductingPlate[segment]! &&
      crustType[cell] === CRUST_OCEANIC &&
      boundaryDistanceKm[cell]! < config.trenchWidthKm
    ) {
      composed -=
        config.trenchDepthKm *
        config.metersPerKilometer *
        (1 - boundaryDistanceKm[cell]! / config.trenchWidthKm);
    }
    elevation[cell] = composed;
  }
}
