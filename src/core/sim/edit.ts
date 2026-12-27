// Hand-drawing and image-import crust edits (spec 4.3, 7.7,
// 8.4, 9.5; M7 stage B).
//
// Reflection target (stage B policy): edits are applied to
// crust samples, not to world-grid fields. Fields are the
// per-cell representative values rebuilt from samples by
// assign every step, so a field-only paint would vanish at
// the next step; samples carry crust type / thickness / age
// with their plate, so painted terrain persists and moves
// with the plate. After modifying samples the fields are
// refreshed through the same assign -> boundary ->
// convergence -> elevation path a step uses (without
// advancing time or consuming RNG), so the frame at the
// edited step shows the paint.
//
// Elevation -> crust inference follows spec 4.3 exactly:
// above -1000 m continental with thickness
// 35 + (e_km - 0.1) / 0.1515 km (clamped 20-70 km); at or
// below -1000 m oceanic with age from depth clamped to
// 2.5-5.4 km. Painting blends the sample's current surface
// elevation toward the target by strength * falloff and
// re-derives the crust, so partial strength is gradual and
// the type flips only when the blended elevation crosses
// -1000 m. Volcanic body and sediment blend toward zero by
// the same factor (painted terrain replaces them).
//
// Sea level (stage B policy): a crust edit re-baselines
// targetLandFraction to the post-edit land area fraction at
// the current sea level, both at step 0 and mid-run. At
// step 0 that is just the definition of the initial land
// fraction. Mid-run, keeping the old target would make
// keepLandFraction move sea level (up to the +/-500 m
// clamp) to undo the paint; re-baselining keeps the painted
// land/sea as the new reference while later natural change
// is still compensated relative to it.

import {
  EDIT_DEFAULTS,
  INITIAL_GENERATION_DEFAULTS,
  PARAMETER_RANGES,
} from '../../config/defaults.ts';
import { updateSampleCells, buildBuckets, assignCells } from './assign.ts';
import { classifyBoundary } from './boundary.ts';
import { buildConvergenceDistance } from './converge.ts';
import { computeElevation } from './fields.ts';
import { computeForces } from './forces.ts';
import { landAreaFraction } from './sea.ts';
import {
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  type SimState,
} from './state.ts';

const ISOSTASY = INITIAL_GENERATION_DEFAULTS.isostasy;

/** One brush stamp (spec 4.3). Centre is a unit vector. */
export interface BrushCrustEdit {
  type: 'brush';
  attribute: 'elevation' | 'crustType';
  /** Unit vector [x, y, z], z north. */
  center: [number, number, number];
  /** Geodesic brush radius, km. */
  radiusKm: number;
  /** 0..1, multiplied by a cosine falloff to the rim. */
  strength: number;
  /** Elevation target, m above the sea level at edit time. */
  elevationM?: number;
  /** Crust-type target (0 oceanic, 1 continental). */
  crustType?: number;
}

/**
 * Whole-globe image import (spec 9.5): one value per cell,
 * stored in the edit log as a deflate+base64 layer (the
 * worker decodes it before applying). Elevation values are
 * absolute metres (sea-level-relative import values plus
 * the sea level at import time, resolved by the UI), so
 * replay does not depend on later sea-level edits. Mask
 * values are 1 = land, 0 = sea.
 */
export interface ImageCrustEdit {
  type: 'image';
  attribute: 'elevation' | 'landSeaMask';
  layer: {
    type: 'int16' | 'uint8';
    length: number;
    encoding: 'deflate+base64';
    data: string;
  };
}

export type CrustEditPayload = BrushCrustEdit | ImageCrustEdit;

export interface DerivedCrust {
  crustType: number;
  thicknessKm: number;
  ageMyr: number;
}

/** Spec 4.3 elevation (absolute m) -> crust inference. */
export function deriveCrustFromElevation(elevationM: number): DerivedCrust {
  if (elevationM > EDIT_DEFAULTS.paintCrustThresholdM) {
    const thicknessKm =
      ISOSTASY.continentalReferenceThicknessKm +
      (elevationM / ISOSTASY.metersPerKilometer -
        ISOSTASY.continentalReferenceElevationKm) /
        ISOSTASY.continentalSlope;
    return {
      crustType: CRUST_CONTINENTAL,
      thicknessKm: Math.min(
        EDIT_DEFAULTS.paintContinentalThicknessMaxKm,
        Math.max(EDIT_DEFAULTS.paintContinentalThicknessMinKm, thicknessKm),
      ),
      ageMyr: 0,
    };
  }
  const depthKm = Math.min(
    EDIT_DEFAULTS.paintOceanicDepthMaxKm,
    Math.max(
      EDIT_DEFAULTS.paintOceanicDepthMinKm,
      -elevationM / ISOSTASY.metersPerKilometer,
    ),
  );
  const ageMyr = ((depthKm - ISOSTASY.oceanicReferenceDepthKm) /
    ISOSTASY.oceanicAgeSlopeKmPerSqrtMyr) ** 2;
  return {
    crustType: CRUST_OCEANIC,
    thicknessKm: INITIAL_GENERATION_DEFAULTS.continent.oceanicThicknessKm,
    ageMyr,
  };
}

/** Base (isostasy) elevation of one sample's crust, m. */
export function sampleBaseElevationM(
  crustType: number,
  thicknessKm: number,
  ageMyr: number,
): number {
  if (crustType === CRUST_CONTINENTAL) {
    return (
      ISOSTASY.metersPerKilometer *
      (ISOSTASY.continentalSlope *
        (thicknessKm - ISOSTASY.continentalReferenceThicknessKm) +
        ISOSTASY.continentalReferenceElevationKm)
    );
  }
  return (
    -ISOSTASY.metersPerKilometer *
    (ISOSTASY.oceanicReferenceDepthKm +
      ISOSTASY.oceanicAgeSlopeKmPerSqrtMyr *
        Math.sqrt(Math.min(ageMyr, ISOSTASY.oceanicAgeLimitMyr)))
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Rebuilds world fields from samples after an edit, through
 * the same path a step uses, and recomputes force arrows so
 * the edited frame matches what recompute replay produces.
 * Does not advance time, consume RNG, or touch diagnostics
 * beyond what assign/boundary classification record (they
 * are reset at the next step).
 */
export function refreshFieldsAfterCrustEdit(state: SimState): void {
  updateSampleCells(state);
  buildBuckets(state);
  assignCells(state);
  classifyBoundary(state);
  buildConvergenceDistance(state);
  computeElevation(state);
  computeForces(state);
}

function finishCrustEdit(state: SimState): void {
  refreshFieldsAfterCrustEdit(state);
  // Re-baseline the keepLandFraction target to the painted
  // terrain (see the policy note at the top of this file).
  state.targetLandFraction = landAreaFraction(state);
}

function paintSample(
  state: SimState,
  sample: number,
  targetElevationM: number,
  amount: number,
): void {
  const samples = state.samples;
  const currentElevationM =
    sampleBaseElevationM(
      samples.crustType[sample]!,
      samples.thickness[sample]!,
      samples.age[sample]!,
    ) +
    state.config.metersPerKilometer * samples.volcanic[sample]! +
    state.config.sedimentElevationMPerKm * samples.sediment[sample]!;
  const blended =
    currentElevationM + amount * (targetElevationM - currentElevationM);
  const derived = deriveCrustFromElevation(blended);
  samples.crustType[sample] = derived.crustType;
  samples.thickness[sample] = derived.thicknessKm;
  samples.age[sample] = derived.ageMyr;
  samples.volcanic[sample] = samples.volcanic[sample]! * (1 - amount);
  samples.sediment[sample] = samples.sediment[sample]! * (1 - amount);
}

/**
 * Applies one brush stamp to alive samples whose world
 * position lies within the geodesic radius of the centre.
 * Samples are selected by world position (not by cell), so
 * the brush is the same size in km at any latitude
 * (spec 8.8b) and painted samples move with their plate.
 * Returns the number of samples painted.
 */
export function applyBrushCrustEdit(
  state: SimState,
  edit: BrushCrustEdit,
): number {
  const [cx, cy, cz] = edit.center;
  const centerLength = Math.hypot(cx, cy, cz);
  if (!(centerLength > 0) || !Number.isFinite(centerLength)) {
    throw new RangeError('Brush centre must be a finite non-zero vector');
  }
  const radiusKm = clamp(
    edit.radiusKm,
    PARAMETER_RANGES.brushRadiusKm.min,
    PARAMETER_RANGES.brushRadiusKm.max,
  );
  const strength = clamp(edit.strength, 0, 1);
  if (!Number.isFinite(radiusKm) || !Number.isFinite(strength)) {
    throw new RangeError('Brush radius/strength must be finite');
  }
  const targetElevationM =
    edit.attribute === 'elevation'
      ? state.seaLevelM +
        clamp(
          edit.elevationM ?? EDIT_DEFAULTS.brushElevationM,
          PARAMETER_RANGES.brushElevationM.min,
          PARAMETER_RANGES.brushElevationM.max,
        )
      : state.seaLevelM +
        (edit.crustType === CRUST_CONTINENTAL
          ? EDIT_DEFAULTS.continentalPaintElevationM
          : EDIT_DEFAULTS.oceanicPaintElevationM);
  const ux = cx / centerLength;
  const uy = cy / centerLength;
  const uz = cz / centerLength;
  const angularRadius = radiusKm / state.config.radiusKm;
  const cosRadius = Math.cos(angularRadius);
  const samples = state.samples;
  let painted = 0;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    const offset = sample * 3;
    const dot =
      samples.world[offset]! * ux +
      samples.world[offset + 1]! * uy +
      samples.world[offset + 2]! * uz;
    if (dot < cosRadius) continue;
    const distanceKm =
      Math.acos(clamp(dot, -1, 1)) * state.config.radiusKm;
    const falloff =
      0.5 * (1 + Math.cos((Math.PI * distanceKm) / radiusKm));
    const amount = strength * falloff;
    if (amount <= 0) continue;
    paintSample(state, sample, targetElevationM, amount);
    painted += 1;
  }
  finishCrustEdit(state);
  return painted;
}

/**
 * Applies a whole-globe per-cell image import to samples:
 * each alive sample takes the value of its current cell
 * (the UI bilinearly sampled the equirectangular image at
 * cell centres, spec 9.5). Full strength: imported terrain
 * replaces crust type/thickness/age and clears volcanic
 * body and sediment. Returns the number of samples set.
 */
export function applyImageCrustEdit(
  state: SimState,
  attribute: 'elevation' | 'landSeaMask',
  values: Int16Array | Uint8Array,
): number {
  if (values.length !== state.grid.cellCount) {
    throw new RangeError(
      `Image import has ${values.length} cell values, grid has ${state.grid.cellCount} cells`,
    );
  }
  // Sample cells must be current before the per-cell lookup.
  updateSampleCells(state);
  const samples = state.samples;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    const value = values[samples.cell[sample]!]!;
    const targetElevationM =
      attribute === 'elevation'
        ? value
        : state.seaLevelM +
          (value === 1
            ? EDIT_DEFAULTS.continentalPaintElevationM
            : EDIT_DEFAULTS.oceanicPaintElevationM);
    paintSample(state, sample, targetElevationM, 1);
  }
  finishCrustEdit(state);
  return samples.aliveCount;
}
