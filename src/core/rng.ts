export interface RngState {
  state: [number, number, number, number];
  gaussianSpare: number | null;
}

export interface Rng {
  nextU32(): number;
  nextFloat(): number;
  nextRange(a: number, b: number): number;
  nextInt(n: number): number;
  nextGaussian(): number;
  getState(): RngState;
  setState(state: RngState): void;
}

const UINT32_RANGE = 0x1_0000_0000;
const UINT32_MAX = 0xffff_ffff;

function isValidSeed(seed: number): boolean {
  return Number.isInteger(seed) && seed >= 0 && seed <= UINT32_MAX;
}

function splitMix32(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x9e37_79b9) >>> 0;
    let mixed = value;
    mixed = Math.imul(mixed ^ (mixed >>> 16), 0x21f0_aaad);
    mixed = Math.imul(mixed ^ (mixed >>> 15), 0x735a_2d97);
    return (mixed ^ (mixed >>> 15)) >>> 0;
  };
}

function rotateLeft(value: number, shift: number): number {
  return (value << shift) | (value >>> (32 - shift));
}

export function createRng(seed: number): Rng {
  if (!isValidSeed(seed)) {
    throw new RangeError('Seed must be a 32-bit unsigned integer');
  }

  const seedNext = splitMix32(seed);
  const state = new Uint32Array([
    seedNext(),
    seedNext(),
    seedNext(),
    seedNext(),
  ]);
  if (state.every((value) => value === 0)) {
    state[0] = 1;
  }
  let gaussianSpare: number | null = null;

  const rng: Rng = {
    nextU32(): number {
      const result = Math.imul(rotateLeft(Math.imul(state[1]!, 5), 7), 9);
      const temporary = state[1]! << 9;
      state[2] = state[2]! ^ state[0]!;
      state[3] = state[3]! ^ state[1]!;
      state[1] = state[1]! ^ state[2]!;
      state[0] = state[0]! ^ state[3]!;
      state[2] = state[2]! ^ temporary;
      state[3] = rotateLeft(state[3]!, 11);
      return result >>> 0;
    },
    nextFloat(): number {
      return rng.nextU32() / UINT32_RANGE;
    },
    nextRange(a: number, b: number): number {
      if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) {
        throw new RangeError('Range endpoints must be finite and ordered');
      }
      return a + (b - a) * rng.nextFloat();
    },
    nextInt(n: number): number {
      if (!Number.isSafeInteger(n) || n < 1 || n > UINT32_RANGE) {
        throw new RangeError('n must be an integer between 1 and 2^32');
      }
      if (n === UINT32_RANGE) {
        return rng.nextU32();
      }
      const limit = UINT32_RANGE - (UINT32_RANGE % n);
      let value = rng.nextU32();
      while (value >= limit) {
        value = rng.nextU32();
      }
      return value % n;
    },
    nextGaussian(): number {
      if (gaussianSpare !== null) {
        const value = gaussianSpare;
        gaussianSpare = null;
        return value;
      }
      const radius = Math.sqrt(-2 * Math.log(1 - rng.nextFloat()));
      const angle = 2 * Math.PI * rng.nextFloat();
      gaussianSpare = radius * Math.sin(angle);
      return radius * Math.cos(angle);
    },
    getState(): RngState {
      return {
        state: [state[0]!, state[1]!, state[2]!, state[3]!],
        gaussianSpare,
      };
    },
    setState(nextState: RngState): void {
      if (
        nextState.state.length !== 4 ||
        nextState.state.every((value) => value === 0) ||
        nextState.state.some(
          (value) =>
            !Number.isInteger(value) || value < 0 || value > UINT32_MAX,
        ) ||
        (nextState.gaussianSpare !== null &&
          !Number.isFinite(nextState.gaussianSpare))
      ) {
        throw new RangeError('Invalid RNG state');
      }
      state.set(nextState.state);
      gaussianSpare = nextState.gaussianSpare;
    },
  };

  return rng;
}

export function deriveSeed(seed: number, name: string): number {
  if (!isValidSeed(seed)) {
    throw new RangeError('Seed must be a 32-bit unsigned integer');
  }
  let hash = (seed >>> 0) ^ 0x811c_9dc5;
  for (let index = 0; index < name.length; index += 1) {
    hash ^= name.charCodeAt(index);
    hash = Math.imul(hash, 0x0100_0193);
    hash ^= hash >>> 13;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85eb_ca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2_ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}
