import { describe, expect, it } from 'vitest';
import { createProfiler } from '../src/core/perf.ts';

describe('profiler', () => {
  it('reports measurements for completed intervals', () => {
    const profiler = createProfiler(true);
    profiler.begin('step');
    profiler.end('step');
    const [entry] = profiler.report();
    expect(entry).toMatchObject({ name: 'step', count: 1 });
    expect(entry?.totalMs).toBeGreaterThanOrEqual(0);
    expect(entry?.maxMs).toBeGreaterThanOrEqual(0);
  });

  it('does not report intervals when disabled', () => {
    const profiler = createProfiler(false);
    profiler.begin('step');
    profiler.end('step');
    expect(profiler.report()).toEqual([]);
  });
});
