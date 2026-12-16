import { describe, expect, it } from 'vitest';
import { computeBaseElevation } from '../src/core/isostasy.ts';

describe('base elevation', () => {
  it('applies only the continental and oceanic reference equations', () => {
    const elevation = new Float32Array(4);
    computeBaseElevation(
      new Uint8Array([1, 1, 0, 0]),
      new Float32Array([35, 70, 7, 7]),
      new Float32Array([0, 0, 0, 70]),
      elevation,
    );
    expect(elevation[0]).toBeCloseTo(100, 4);
    expect(elevation[1]).toBeCloseTo(5402.5, 1);
    expect(elevation[2]).toBe(-2500);
    expect(elevation[3]).toBeCloseTo(-5428.3, 1);
  });

  it('rejects mismatched array lengths', () => {
    expect(() =>
      computeBaseElevation(
        new Uint8Array(1),
        new Float32Array(2),
        new Float32Array(1),
        new Float32Array(1),
      ),
    ).toThrow(RangeError);
  });
});
