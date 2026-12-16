export interface ProfileEntry {
  name: string;
  count: number;
  averageMs: number;
  maxMs: number;
  totalMs: number;
}

export interface Profiler {
  begin(name: string): void;
  end(name: string): void;
  report(): ProfileEntry[];
}

interface MutableProfileEntry {
  count: number;
  totalMs: number;
  maxMs: number;
}

interface PerformanceClock {
  now(): number;
}

function now(): number {
  const clock = (
    globalThis as typeof globalThis & { performance: PerformanceClock }
  ).performance;
  return clock.now();
}

export function createProfiler(enabled: boolean): Profiler {
  const starts = new Map<string, number>();
  const entries = new Map<string, MutableProfileEntry>();

  return {
    begin(name: string): void {
      if (enabled) {
        starts.set(name, now());
      }
    },
    end(name: string): void {
      if (!enabled) {
        return;
      }
      const start = starts.get(name);
      if (start === undefined) {
        return;
      }
      starts.delete(name);
      const elapsedMs = now() - start;
      const entry = entries.get(name);
      if (entry === undefined) {
        entries.set(name, { count: 1, totalMs: elapsedMs, maxMs: elapsedMs });
        return;
      }
      entry.count += 1;
      entry.totalMs += elapsedMs;
      entry.maxMs = Math.max(entry.maxMs, elapsedMs);
    },
    report(): ProfileEntry[] {
      return Array.from(entries, ([name, entry]) => ({
        name,
        count: entry.count,
        averageMs: entry.totalMs / entry.count,
        maxMs: entry.maxMs,
        totalMs: entry.totalMs,
      }));
    },
  };
}
