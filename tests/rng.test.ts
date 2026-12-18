import { describe, expect, it } from 'vitest';
import { createRng, deriveSeed } from '../src/core/rng.ts';

describe('seeded RNG', () => {
  it('produces the same sequence for the same seed', () => {
    const first = createRng(42);
    const second = createRng(42);
    expect(Array.from({ length: 20 }, () => first.nextU32())).toEqual(
      Array.from({ length: 20 }, () => second.nextU32()),
    );
  });

  it('derives distinct sequences for different module names', () => {
    const first = createRng(deriveSeed(42, 'plates'));
    const second = createRng(deriveSeed(42, 'climate'));
    expect(first.nextU32()).not.toBe(second.nextU32());
  });

  it('rejects seeds outside the unsigned 32-bit range', () => {
    expect(() => createRng(-1)).toThrow(RangeError);
    expect(() => deriveSeed(1.5, 'plates')).toThrow(RangeError);
  });

  it('restores the stream including its cached Gaussian value', () => {
    const rng = createRng(123);
    rng.nextGaussian();
    const saved = rng.getState();
    const expected = [rng.nextGaussian(), rng.nextU32(), rng.nextFloat()];
    rng.setState(saved);
    expect([rng.nextGaussian(), rng.nextU32(), rng.nextFloat()]).toEqual(
      expected,
    );
  });

  it('has a nextFloat mean close to one half over one million samples', () => {
    const rng = createRng(2025);
    let sum = 0;
    for (let index = 0; index < 1_000_000; index += 1) {
      sum += rng.nextFloat();
    }
    expect(sum / 1_000_000).toBeCloseTo(0.5, 2);
  });
});
