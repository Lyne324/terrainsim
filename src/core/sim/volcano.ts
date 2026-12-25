// Volcanoes and hotspots (spec 6.7, M4): hotspot volcanic bodies
// fixed in the mantle frame (plates move over them, forming age-
// ordered trails), arc volcanoes in the 150-300 km band on the
// upper plate of a subduction boundary (reusing the convergence
// distance field built by converge.ts), and exponential decay of
// existing volcanic bodies. Samples are authoritative; world
// fields are updated in parallel with the same rule so this
// step's elevation (spec 6.8) reflects the change, exactly as
// converge() does for arc thickening. Fields are re-derived from
// samples at the next assign phase, so nothing double-counts.

import { createRng, deriveSeed } from '../rng.ts';
import {
  CONVERGENCE_OCEANIC_CONTINENTAL,
  CONVERGENCE_OCEANIC_OCEANIC,
  CRUST_CONTINENTAL,
  type SimState,
} from './state.ts';

/**
 * Fills state.hotspots from the config: a manual array when
 * config.hotspots is given (positions are normalised), otherwise
 * config.hotspotCount hotspots generated uniformly on the sphere
 * with strengths in [hotspotStrengthMin, hotspotStrengthMax],
 * seeded by deriveSeed(seed, 'hotspots') so the same seed and
 * count reproduce the same hotspots. Called by the public
 * createSimState; the UI regeneration control (M4 step 4) can
 * call it again with a new seed after changing the config.
 */
export function initializeHotspots(state: SimState, seed: number): void {
  const { config, hotspots } = state;
  if (config.hotspots !== null) {
    hotspots.count = config.hotspots.length;
    for (let index = 0; index < config.hotspots.length; index += 1) {
      const input = config.hotspots[index]!;
      const [x, y, z] = input.position;
      const inverseLength = 1 / Math.sqrt(x * x + y * y + z * z);
      hotspots.position[index * 3] = x * inverseLength;
      hotspots.position[index * 3 + 1] = y * inverseLength;
      hotspots.position[index * 3 + 2] = z * inverseLength;
      hotspots.strength[index] = input.strength;
    }
    precomputeHotspotField(state);
    return;
  }
  const rng = createRng(deriveSeed(seed, 'hotspots'));
  hotspots.count = config.hotspotCount;
  for (let index = 0; index < config.hotspotCount; index += 1) {
    // Uniform on the sphere: z uniform in [-1, 1), azimuth uniform.
    const z = 2 * rng.nextFloat() - 1;
    const azimuth = 2 * Math.PI * rng.nextFloat();
    const ringRadius = Math.sqrt(Math.max(0, 1 - z * z));
    hotspots.position[index * 3] = ringRadius * Math.cos(azimuth);
    hotspots.position[index * 3 + 1] = ringRadius * Math.sin(azimuth);
    hotspots.position[index * 3 + 2] = z;
    hotspots.strength[index] = rng.nextRange(
      config.hotspotStrengthMin,
      config.hotspotStrengthMax,
    );
  }
  precomputeHotspotField(state);
}

/**
 * Precomputes the per-cell hotspot addition for the field
 * loop and flags cells near a hotspot (M5.5). Hotspots are
 * fixed in the mantle frame and the grid is static, so the
 * field addition is the same every step; the values use the
 * exact expressions and hotspot order the field loop used
 * inline. A sample whose cell is not flagged cannot be
 * within hotspot reach: its distance to its cell centre is
 * at most the grid covering radius, so by the triangle
 * inequality the centre is within radius + covering radius
 * of the hotspot (one spacing of margin covers float
 * rounding). Recomputed whenever hotspots are
 * re-initialised; hotspot config parameters must not change
 * without re-initialising, as with the positions themselves.
 */
function precomputeHotspotField(state: SimState): void {
  const { grid, hotspots, work, config } = state;
  const addition = work.hotspotFieldAdditionKm;
  const nearCell = work.hotspotNearCell;
  addition.fill(0);
  nearCell.fill(0);
  if (hotspots.count === 0) {
    return;
  }
  const reachChord = config.hotspotRadiusKm / config.radiusKm;
  const dotMinimum = 1 - (reachChord * reachChord) / 2;
  const hotspotRate = config.hotspotVolcanicRateKmPerMyr * config.dtMyr;
  const sigmaKm = config.hotspotGaussianSigmaKm;
  const nearDistanceKm =
    config.hotspotRadiusKm +
    grid.coveringRadiusChord * config.radiusKm +
    grid.meanSpacing * config.radiusKm;
  const positions = grid.positions;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const offset = cell * 3;
    const x = positions[offset]!;
    const y = positions[offset + 1]!;
    const z = positions[offset + 2]!;
    let sum = 0;
    let near = 0;
    for (let hotspot = 0; hotspot < hotspots.count; hotspot += 1) {
      const hotspotOffset = hotspot * 3;
      const dot =
        x * hotspots.position[hotspotOffset]! +
        y * hotspots.position[hotspotOffset + 1]! +
        z * hotspots.position[hotspotOffset + 2]!;
      const distanceKm =
        config.radiusKm * Math.sqrt(Math.max(0, 2 - 2 * dot));
      if (distanceKm <= nearDistanceKm) {
        near = 1;
      }
      if (dot < dotMinimum) {
        continue;
      }
      const scaled = distanceKm / sigmaKm;
      sum +=
        hotspotRate * hotspots.strength[hotspot]! * Math.exp(-scaled * scaled);
    }
    addition[cell] = sum;
    nearCell[cell] = near;
  }
}

// Precomputes the arc-volcano addition per cell into
// work.arcVolcanicDeltaKm / arcVolcanicUpperPlate. The band is
// the convergence distance field's 150-300 km
// (arcInnerKm..arcOuterKm) on the upper plate; the convergence
// rate v_n comes from the nearest convergent segment. Cells
// outside the band get delta 0. Sample/field loops then only
// check the delta and that their plate is the upper plate.
function buildArcVolcanicDelta(state: SimState): void {
  const { work, config } = state;
  const delta = work.arcVolcanicDeltaKm;
  const upperPlate = work.arcVolcanicUpperPlate;
  const rate =
    (config.arcVolcanicRateKmPerMyr * config.dtMyr) /
    config.arcVolcanicReferenceVnCmYr;
  delta.fill(0);
  upperPlate.fill(-1);
  const stampedCount = work.convergenceStampedCount;
  for (let index = 0; index < stampedCount; index += 1) {
    const cell = work.convergenceCells[index]!;
    const distanceKm = work.boundaryDistanceKm[cell]!;
    if (distanceKm < config.arcInnerKm || distanceKm > config.arcOuterKm) {
      continue;
    }
    const segment = work.nearestConvergentSegment[cell]!;
    if (segment < 0) {
      continue;
    }
    const kind = work.segmentKind[segment]!;
    if (
      kind !== CONVERGENCE_OCEANIC_CONTINENTAL &&
      kind !== CONVERGENCE_OCEANIC_OCEANIC
    ) {
      continue;
    }
    const vnCmYr = work.segmentVnCmYr[segment]!;
    if (vnCmYr <= 0) {
      continue;
    }
    delta[cell] = rate * vnCmYr;
    upperPlate[cell] = work.segmentUpperPlate[segment]!;
  }
}

/**
 * One volcano step (spec 6.1 step 6, 6.7). No-op when
 * config.volcanoEnabled is false, so the M3 golden hashes are
 * reproduced exactly with volcano (and erosion) off.
 *
 * Order follows spec 6.7's listing: hotspot and arc additions
 * first (each capped: hotspot bodies at hotspotVolcanicMaxKm,
 * arc bodies at arcVolcanicMaxKm; a process cap never lowers an
 * existing body built by the other process), then decay of the
 * whole volcanic body by exp(-dt / volcanicDecayTauMyr).
 *
 * M5 stage (0): on continental crust the total volcanic body is
 * additionally capped at volcanicMaxKmContinental (2.5 km). The
 * effective addition cap is the smaller of the process cap and
 * the continental cap, and an existing continental body above
 * the cap (e.g. an island arc that just continentalised in
 * converge()) is truncated to it before decay. Oceanic crust
 * keeps the process caps unchanged.
 */
export function applyVolcano(state: SimState): void {
  const { grid, samples, fields, hotspots, work, config, diagnostics } = state;
  if (!config.volcanoEnabled) {
    return;
  }
  buildArcVolcanicDelta(state);
  const arcDelta = work.arcVolcanicDeltaKm;
  const arcUpperPlate = work.arcVolcanicUpperPlate;
  const decayFactor = Math.exp(-config.dtMyr / config.volcanicDecayTauMyr);
  // Hotspot reach as a dot-product threshold: chord length
  // sqrt(2 - 2*dot) * radiusKm <= hotspotRadiusKm. No trig in
  // the hot loop (spec 10.3); exp is only evaluated inside reach.
  const reachChord = config.hotspotRadiusKm / config.radiusKm;
  const dotMinimum = 1 - (reachChord * reachChord) / 2;
  const hotspotRate = config.hotspotVolcanicRateKmPerMyr * config.dtMyr;
  const sigmaKm = config.hotspotGaussianSigmaKm;

  let maxVolcanicKm = 0;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    let volcanic = samples.volcanic[sample]!;
    const continental = samples.crustType[sample]! === CRUST_CONTINENTAL;
    const hotspotCapKm = continental
      ? Math.min(config.hotspotVolcanicMaxKm, config.volcanicMaxKmContinental)
      : config.hotspotVolcanicMaxKm;
    const arcCapKm = continental
      ? Math.min(config.arcVolcanicMaxKm, config.volcanicMaxKmContinental)
      : config.arcVolcanicMaxKm;
    const sampleCell = samples.cell[sample]!;
    if (hotspots.count > 0 && work.hotspotNearCell[sampleCell] === 1) {
      const offset = sample * 3;
      const x = samples.world[offset]!;
      const y = samples.world[offset + 1]!;
      const z = samples.world[offset + 2]!;
      let addition = 0;
      for (let hotspot = 0; hotspot < hotspots.count; hotspot += 1) {
        const hotspotOffset = hotspot * 3;
        const dot =
          x * hotspots.position[hotspotOffset]! +
          y * hotspots.position[hotspotOffset + 1]! +
          z * hotspots.position[hotspotOffset + 2]!;
        if (dot < dotMinimum) {
          continue;
        }
        const distanceKm =
          config.radiusKm * Math.sqrt(Math.max(0, 2 - 2 * dot));
        const scaled = distanceKm / sigmaKm;
        addition +=
          hotspotRate *
          hotspots.strength[hotspot]! *
          Math.exp(-scaled * scaled);
      }
      if (addition > 0) {
        const capped = Math.min(hotspotCapKm, volcanic + addition);
        const applied = Math.max(0, capped - volcanic);
        volcanic += applied;
        diagnostics.hotspotVolcanicAddedKm += applied;
      }
    }
    const arcAddition =
      arcUpperPlate[sampleCell] === samples.plate[sample]!
        ? arcDelta[sampleCell]!
        : 0;
    if (volcanic === 0 && arcAddition <= 0) {
      continue;
    }
    if (arcAddition > 0) {
      const capped = Math.min(arcCapKm, volcanic + arcAddition);
      const applied = Math.max(0, capped - volcanic);
      volcanic += applied;
      diagnostics.arcVolcanicAddedKm += applied;
    }
    if (continental && volcanic > config.volcanicMaxKmContinental) {
      volcanic = config.volcanicMaxKmContinental;
    }
    volcanic *= decayFactor;
    samples.volcanic[sample] = volcanic;
    if (volcanic > maxVolcanicKm) {
      maxVolcanicKm = volcanic;
    }
  }
  diagnostics.maxVolcanicKm = maxVolcanicKm;

  // Parallel field update for this step's elevation/display.
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    let volcanic = fields.volcanic[cell]!;
    const continental = fields.crustType[cell]! === CRUST_CONTINENTAL;
    const hotspotCapKm = continental
      ? Math.min(config.hotspotVolcanicMaxKm, config.volcanicMaxKmContinental)
      : config.hotspotVolcanicMaxKm;
    const arcCapKm = continental
      ? Math.min(config.arcVolcanicMaxKm, config.volcanicMaxKmContinental)
      : config.arcVolcanicMaxKm;
    if (hotspots.count > 0) {
      const addition = work.hotspotFieldAdditionKm[cell]!;
      if (addition > 0) {
        volcanic = Math.max(
          volcanic,
          Math.min(hotspotCapKm, volcanic + addition),
        );
      }
    }
    const arcAddition =
      arcUpperPlate[cell] === fields.plateId[cell]! ? arcDelta[cell]! : 0;
    if (volcanic === 0 && arcAddition <= 0) {
      continue;
    }
    if (arcAddition > 0) {
      volcanic = Math.max(volcanic, Math.min(arcCapKm, volcanic + arcAddition));
    }
    if (continental && volcanic > config.volcanicMaxKmContinental) {
      volcanic = config.volcanicMaxKmContinental;
    }
    fields.volcanic[cell] = volcanic * decayFactor;
  }
}
