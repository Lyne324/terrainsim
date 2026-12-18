import { createRng } from './rng.ts';

export interface NoiseGenerator {
  noise3(x: number, y: number, z: number): number;
  fbm(
    x: number,
    y: number,
    z: number,
    octaves: number,
    frequency: number,
    gain: number,
  ): number;
}

const GRADIENTS = new Int8Array([
  1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1, 0, 1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0,
  -1, 0, 1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1,
]);
const F3 = 1 / 3;
const G3 = 1 / 6;

export function createNoise(seed: number): NoiseGenerator {
  const rng = createRng(seed);
  const source = new Uint8Array(256);
  const permutation = new Uint8Array(512);
  for (let index = 0; index < 256; index += 1) {
    source[index] = index;
  }
  for (let index = 255; index > 0; index -= 1) {
    const swapIndex = rng.nextInt(index + 1);
    const value = source[index]!;
    source[index] = source[swapIndex]!;
    source[swapIndex] = value;
  }
  for (let index = 0; index < 512; index += 1) {
    permutation[index] = source[index & 255]!;
  }

  const noise3 = (x: number, y: number, z: number): number => {
    const skew = (x + y + z) * F3;
    const i = Math.floor(x + skew);
    const j = Math.floor(y + skew);
    const k = Math.floor(z + skew);
    const unskew = (i + j + k) * G3;
    const x0 = x - (i - unskew);
    const y0 = y - (j - unskew);
    const z0 = z - (k - unskew);

    let i1: number;
    let j1: number;
    let k1: number;
    let i2: number;
    let j2: number;
    let k2: number;
    if (x0 >= y0) {
      if (y0 >= z0) {
        i1 = 1;
        j1 = 0;
        k1 = 0;
        i2 = 1;
        j2 = 1;
        k2 = 0;
      } else if (x0 >= z0) {
        i1 = 1;
        j1 = 0;
        k1 = 0;
        i2 = 1;
        j2 = 0;
        k2 = 1;
      } else {
        i1 = 0;
        j1 = 0;
        k1 = 1;
        i2 = 1;
        j2 = 0;
        k2 = 1;
      }
    } else if (y0 < z0) {
      i1 = 0;
      j1 = 0;
      k1 = 1;
      i2 = 0;
      j2 = 1;
      k2 = 1;
    } else if (x0 < z0) {
      i1 = 0;
      j1 = 1;
      k1 = 0;
      i2 = 0;
      j2 = 1;
      k2 = 1;
    } else {
      i1 = 0;
      j1 = 1;
      k1 = 0;
      i2 = 1;
      j2 = 1;
      k2 = 0;
    }

    const x1 = x0 - i1 + G3;
    const y1 = y0 - j1 + G3;
    const z1 = z0 - k1 + G3;
    const x2 = x0 - i2 + 2 * G3;
    const y2 = y0 - j2 + 2 * G3;
    const z2 = z0 - k2 + 2 * G3;
    const x3 = x0 - 1 + 3 * G3;
    const y3 = y0 - 1 + 3 * G3;
    const z3 = z0 - 1 + 3 * G3;
    const ii = i & 255;
    const jj = j & 255;
    const kk = k & 255;
    const hash0 = permutation[jj + permutation[kk]!]!;
    const hash1 = permutation[jj + j1 + permutation[kk + k1]!]!;
    const hash2 = permutation[jj + j2 + permutation[kk + k2]!]!;
    const hash3 = permutation[jj + 1 + permutation[kk + 1]!]!;
    const gi0 = (permutation[ii + hash0]! % 12) * 3;
    const gi1 = (permutation[ii + i1 + hash1]! % 12) * 3;
    const gi2 = (permutation[ii + i2 + hash2]! % 12) * 3;
    const gi3 = (permutation[ii + 1 + hash3]! % 12) * 3;

    let t0 = 0.6 - x0 * x0 - y0 * y0 - z0 * z0;
    let t1 = 0.6 - x1 * x1 - y1 * y1 - z1 * z1;
    let t2 = 0.6 - x2 * x2 - y2 * y2 - z2 * z2;
    let t3 = 0.6 - x3 * x3 - y3 * y3 - z3 * z3;
    let contribution = 0;
    if (t0 > 0) {
      t0 *= t0;
      contribution +=
        t0 *
        t0 *
        (GRADIENTS[gi0]! * x0 +
          GRADIENTS[gi0 + 1]! * y0 +
          GRADIENTS[gi0 + 2]! * z0);
    }
    if (t1 > 0) {
      t1 *= t1;
      contribution +=
        t1 *
        t1 *
        (GRADIENTS[gi1]! * x1 +
          GRADIENTS[gi1 + 1]! * y1 +
          GRADIENTS[gi1 + 2]! * z1);
    }
    if (t2 > 0) {
      t2 *= t2;
      contribution +=
        t2 *
        t2 *
        (GRADIENTS[gi2]! * x2 +
          GRADIENTS[gi2 + 1]! * y2 +
          GRADIENTS[gi2 + 2]! * z2);
    }
    if (t3 > 0) {
      t3 *= t3;
      contribution +=
        t3 *
        t3 *
        (GRADIENTS[gi3]! * x3 +
          GRADIENTS[gi3 + 1]! * y3 +
          GRADIENTS[gi3 + 2]! * z3);
    }
    return 32 * contribution;
  };

  return {
    noise3,
    fbm(x, y, z, octaves, frequency, gain): number {
      if (!Number.isInteger(octaves) || octaves < 0) {
        throw new RangeError('Octaves must be a non-negative integer');
      }
      if (!Number.isFinite(frequency) || frequency < 0) {
        throw new RangeError('Frequency must be a finite non-negative number');
      }
      if (!Number.isFinite(gain)) {
        throw new RangeError('Gain must be finite');
      }
      let amplitude = 1;
      let amplitudeTotal = 0;
      let sampleTotal = 0;
      let sampleFrequency = frequency;
      for (let octave = 0; octave < octaves; octave += 1) {
        sampleTotal +=
          noise3(
            x * sampleFrequency,
            y * sampleFrequency,
            z * sampleFrequency,
          ) * amplitude;
        amplitudeTotal += amplitude;
        amplitude *= gain;
        sampleFrequency *= 2;
      }
      return amplitudeTotal === 0 ? 0 : sampleTotal / amplitudeTotal;
    },
  };
}
