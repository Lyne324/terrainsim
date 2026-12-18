import { describe, expect, it } from 'vitest';
import { createNoise } from '../src/core/noise.ts';

describe('seeded simplex noise', () => {
  it('is deterministic for a seed and distinct across seeds', () => {
    const first = createNoise(4);
    const same = createNoise(4);
    const different = createNoise(5);
    expect(first.noise3(0.12, -0.5, 1.7)).toBe(same.noise3(0.12, -0.5, 1.7));
    expect(first.noise3(0.12, -0.5, 1.7)).not.toBe(
      different.noise3(0.12, -0.5, 1.7),
    );
  });

  it('returns normalized fBm values and handles zero octaves', () => {
    const noise = createNoise(123);
    const sample = noise.fbm(0.3, 0.6, -0.1, 5, 2, 0.5);
    expect(Number.isFinite(sample)).toBe(true);
    expect(sample).toBeGreaterThanOrEqual(-1);
    expect(sample).toBeLessThanOrEqual(1);
    expect(noise.fbm(0, 0, 0, 0, 1, 0.5)).toBe(0);
  });
});
