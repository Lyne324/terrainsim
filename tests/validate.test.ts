import { describe, expect, it } from 'vitest';
import { validateProject } from '../src/config/validate.ts';

describe('project validation skeleton', () => {
  it('preserves unknown fields and warns when clamping out-of-range values', () => {
    const input = {
      format: 'tectosim',
      schemaVersion: 1,
      seed: 5,
      meta: { name: 'world' },
      planet: { radiusKm: 50, customPlanetData: 'kept' },
      grid: { subdivision: 9 },
      initial: {},
      simulation: { dtMyr: 1, customParameter: true },
      editLog: [],
      customTopLevel: { retained: true },
    };
    const result = validateProject(input);

    expect(result.errors).toEqual([]);
    expect(result.project?.planet.radiusKm).toBe(1000);
    expect(input.planet.radiusKm).toBe(50);
    expect(result.project?.grid.subdivision).toBe(8);
    expect(result.project?.simulation.customParameter).toBe(true);
    expect(result.project?.customTopLevel).toEqual({ retained: true });
    expect(result.warnings.map((warning) => warning.path)).toEqual([
      '$.planet.radiusKm',
      '$.grid.subdivision',
    ]);
  });

  it('rejects non-object input', () => {
    expect(validateProject(null).errors).toHaveLength(1);
  });
});
