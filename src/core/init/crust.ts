import { INITIAL_GENERATION_DEFAULTS } from '../../config/defaults.ts';
import { createNoise } from '../noise.ts';
import type { Rng } from '../rng.ts';
import type { SphereGrid } from '../grid.ts';
import { latLonToUnitVector } from './geo.ts';
import type { CrustGenerationParams } from './types.ts';

const CRUST = INITIAL_GENERATION_DEFAULTS;
const DISTANCE_LOOKUP_SIZE = 65_536;
const distanceLookup = new Float32Array(DISTANCE_LOOKUP_SIZE);
for (let index = 0; index < DISTANCE_LOOKUP_SIZE; index += 1) {
  const dot = (index / (DISTANCE_LOOKUP_SIZE - 1)) * 2 - 1;
  distanceLookup[index] = Math.acos(Math.max(-1, Math.min(1, dot)));
}

function assertParams(params: CrustGenerationParams): void {
  if (
    !Number.isFinite(params.landFraction) ||
    params.landFraction < 0 ||
    params.landFraction > 1 ||
    !Number.isInteger(params.continentCount) ||
    params.continentCount < 1 ||
    !Number.isFinite(params.sizeVariation) ||
    params.sizeVariation < 0 ||
    !Number.isFinite(params.coastRoughness) ||
    params.coastRoughness < 0 ||
    !Number.isFinite(params.radiusKm) ||
    params.radiusKm <= 0
  ) {
    throw new RangeError('Invalid crust generation parameters');
  }
}

function placeCenters(
  count: number,
  sizeVariation: number,
  rng: Rng,
): { positions: Float64Array; weights: Float32Array } {
  const positions = new Float64Array(count * 3);
  const weights = new Float32Array(count);
  let minimumSpacing =
    (INITIAL_GENERATION_DEFAULTS.continent.minimumCenterSpacingDeg *
      Math.PI) /
    180;
  const attemptsPerRelaxation =
    INITIAL_GENERATION_DEFAULTS.continent.centerPlacementAttempts;

  for (let center = 0; center < count; center += 1) {
    let placed = false;
    let attempts = 0;
    while (!placed) {
      const z = rng.nextRange(-1, 1);
      const longitude = rng.nextRange(-Math.PI, Math.PI);
      const radial = Math.sqrt(1 - z * z);
      const x = radial * Math.cos(longitude);
      const y = radial * Math.sin(longitude);
      placed = true;
      for (let previous = 0; previous < center; previous += 1) {
        const offset = previous * 3;
        const dot =
          x * positions[offset]! +
          y * positions[offset + 1]! +
          z * positions[offset + 2]!;
        if (dot > Math.cos(minimumSpacing)) {
          placed = false;
          break;
        }
      }
      if (placed) {
        const offset = center * 3;
        positions[offset] = x;
        positions[offset + 1] = y;
        positions[offset + 2] = z;
        weights[center] = Math.exp(
          sizeVariation * rng.nextGaussian() -
            (sizeVariation * sizeVariation) / 2,
        );
        break;
      }
      attempts += 1;
      if (attempts >= attemptsPerRelaxation) {
        minimumSpacing *=
          INITIAL_GENERATION_DEFAULTS.continent.centerSpacingRelaxation;
        attempts = 0;
      }
    }
  }
  return { positions, weights };
}

function manualCenters(
  manual: readonly { latDeg: number; lonDeg: number; size: number }[],
): { positions: Float64Array; weights: Float32Array } {
  if (manual.length < 1) {
    throw new RangeError('manualCenters must not be empty');
  }
  const positions = new Float64Array(manual.length * 3);
  const weights = new Float32Array(manual.length);
  manual.forEach((center, index) => {
    if (!Number.isFinite(center.size) || center.size <= 0) {
      throw new RangeError('Manual continent size must be positive');
    }
    positions.set(
      latLonToUnitVector(center.latDeg, center.lonDeg),
      index * 3,
    );
    weights[index] = center.size;
  });
  return { positions, weights };
}

export function findThresholdByArea(
  scores: Float32Array,
  areas: Float32Array,
  fraction: number,
): number {
  if (
    scores.length === 0 ||
    scores.length !== areas.length ||
    !Number.isFinite(fraction) ||
    fraction < 0 ||
    fraction > 1
  ) {
    throw new RangeError('Invalid scores, areas, or area fraction');
  }
  let minimum = Infinity;
  let maximum = -Infinity;
  let totalArea = 0;
  for (let index = 0; index < scores.length; index += 1) {
    const score = scores[index]!;
    const area = areas[index]!;
    if (!Number.isFinite(score) || !Number.isFinite(area) || area < 0) {
      throw new RangeError('Scores and areas must be finite; areas non-negative');
    }
    minimum = Math.min(minimum, score);
    maximum = Math.max(maximum, score);
    totalArea += area;
  }
  if (totalArea <= 0) {
    throw new RangeError('Total area must be positive');
  }

  let lower = minimum;
  let upper = maximum;
  for (
    let iteration = 0;
    iteration < INITIAL_GENERATION_DEFAULTS.continent.areaThresholdIterations;
    iteration += 1
  ) {
    const threshold = (lower + upper) / 2;
    let landArea = 0;
    for (let index = 0; index < scores.length; index += 1) {
      if (scores[index]! >= threshold) landArea += areas[index]!;
    }
    if (landArea / totalArea > fraction) lower = threshold;
    else upper = threshold;
  }
  return (lower + upper) / 2;
}

export function generateCrust(
  grid: SphereGrid,
  params: CrustGenerationParams,
  rng: Rng,
): { crustType: Uint8Array; thickness: Float32Array; age: Float32Array } {
  assertParams(params);
  const count = params.manualCenters?.length ?? params.continentCount;
  const centers =
    params.manualCenters === undefined
      ? placeCenters(count, params.sizeVariation, rng)
      : manualCenters(params.manualCenters);
  const noise = createNoise(rng.nextU32());
  const scores = new Float32Array(grid.cellCount);
  const crustType = new Uint8Array(grid.cellCount);
  const thickness = new Float32Array(grid.cellCount);
  const age = new Float32Array(grid.cellCount);
  const proximityScale = CRUST.continent.proximityScaleRad;
  const lookupScale = (DISTANCE_LOOKUP_SIZE - 1) / 2;

  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const offset = cell * 3;
    const x = grid.positions[offset]!;
    const y = grid.positions[offset + 1]!;
    const z = grid.positions[offset + 2]!;
    let proximity = 0;
    for (let center = 0; center < count; center += 1) {
      const centerOffset = center * 3;
      const dot = Math.max(
        -1,
        Math.min(
          1,
          x * centers.positions[centerOffset]! +
            y * centers.positions[centerOffset + 1]! +
            z * centers.positions[centerOffset + 2]!,
        ),
      );
      const lookupIndex = Math.round((dot + 1) * lookupScale);
      const distance = distanceLookup[lookupIndex]!;
      const candidate =
        centers.weights[center]! *
        Math.exp(-((distance / proximityScale) * (distance / proximityScale)));
      proximity = Math.max(proximity, candidate);
    }
    scores[cell] =
      proximity +
      noise.fbm(
        x,
        y,
        z,
        CRUST.continent.coastNoiseOctaves,
        CRUST.continent.coastNoiseFrequency,
        CRUST.continent.coastNoiseGain,
      ) *
        params.coastRoughness;
  }

  const threshold = findThresholdByArea(scores, grid.areas, params.landFraction);
  const distanceToCoast = new Float32Array(grid.cellCount);
  distanceToCoast.fill(Infinity);
  const queue = new Uint32Array(grid.cellCount);
  let head = 0;
  let tail = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (scores[cell]! >= threshold) {
      crustType[cell] = 1;
      let touchesOcean = false;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        if (scores[grid.neighborIndices[edge]!]! < threshold) {
          touchesOcean = true;
          break;
        }
      }
      if (touchesOcean) {
        distanceToCoast[cell] = 0;
        queue[tail] = cell;
        tail += 1;
      }
    }
  }

  const nominalThickness = new Float32Array(grid.cellCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const offset = cell * 3;
    const x = grid.positions[offset]!;
    const y = grid.positions[offset + 1]!;
    const z = grid.positions[offset + 2]!;
    const thicknessNoise = noise.fbm(
      x,
      y,
      z,
      CRUST.continent.thicknessNoiseOctaves,
      CRUST.continent.thicknessNoiseFrequency,
      CRUST.continent.thicknessNoiseGain,
    );
    nominalThickness[cell] =
      CRUST.continent.continentalThicknessKm +
      thicknessNoise * CRUST.continent.continentalThicknessVariationKm;
    const ageNoise = noise.fbm(
      x,
      y,
      z,
      CRUST.continent.ageNoiseOctaves,
      CRUST.continent.ageNoiseFrequency,
      CRUST.continent.ageNoiseGain,
    );
    age[cell] =
      Math.max(0, Math.min(1, (ageNoise + 1) / 2)) *
      CRUST.continent.oceanicAgeMaxMyr;
  }

  const averageEdgeKm = grid.meanSpacing * params.radiusKm;
  while (head < tail) {
    const cell = queue[head]!;
    head += 1;
    const nextDistance = distanceToCoast[cell]! + averageEdgeKm;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbor = grid.neighborIndices[edge]!;
      if (
        crustType[neighbor] === 1 &&
        distanceToCoast[neighbor]! > nextDistance
      ) {
        distanceToCoast[neighbor] = nextDistance;
        queue[tail] = neighbor;
        tail += 1;
      }
    }
  }

  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (crustType[cell] === 1) {
      // Continental age is unused (spec 3.2) and stays 0; the age
      // noise above is oceanic age only. (M3 final repair: the
      // noise was previously left on continental cells too, so
      // continental samples carried oceanic ages.)
      age[cell] = 0;
      const shelfFraction = Math.min(
        1,
        distanceToCoast[cell]! / CRUST.continent.coastShelfWidthKm,
      );
      thickness[cell] =
        CRUST.continent.continentalThicknessMinKm +
        (nominalThickness[cell]! -
          CRUST.continent.continentalThicknessMinKm) *
          shelfFraction;
    } else {
      thickness[cell] = CRUST.continent.oceanicThicknessKm;
    }
  }

  return { crustType, thickness, age };
}
