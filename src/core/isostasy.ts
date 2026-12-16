import { INITIAL_GENERATION_DEFAULTS } from '../config/defaults.ts';

const ISOSTASY = INITIAL_GENERATION_DEFAULTS.isostasy;

export function computeBaseElevation(
  crustType: Uint8Array,
  thickness: Float32Array,
  age: Float32Array,
  out: Float32Array,
): void {
  if (
    crustType.length !== thickness.length ||
    crustType.length !== age.length ||
    crustType.length !== out.length
  ) {
    throw new RangeError('Isostasy input arrays must have matching lengths');
  }
  for (let cell = 0; cell < crustType.length; cell += 1) {
    if (crustType[cell] === 1) {
      out[cell] =
        ISOSTASY.metersPerKilometer *
        (ISOSTASY.continentalSlope *
          (thickness[cell]! - ISOSTASY.continentalReferenceThicknessKm) +
          ISOSTASY.continentalReferenceElevationKm);
    } else if (crustType[cell] === 0) {
      out[cell] =
        -ISOSTASY.metersPerKilometer *
        (ISOSTASY.oceanicReferenceDepthKm +
          ISOSTASY.oceanicAgeSlopeKmPerSqrtMyr *
            Math.sqrt(
              Math.min(age[cell]!, ISOSTASY.oceanicAgeLimitMyr),
            ));
    } else {
      throw new RangeError(`Unknown crust type at cell ${cell}`);
    }
  }
}
