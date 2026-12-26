// M7 stage A autosave (spec 9.3): 2 s debounce, most
// recent 10 versions kept. The IndexedDB store is
// replaced with an in-memory store; the debounce/prune
// logic under test is the production code.

import { describe, expect, it, vi } from 'vitest';
import {
  PLAYBACK_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../src/config/defaults.ts';
import { DEFAULT_INITIAL_GENERATION_CONFIG } from '../src/core/init/index.ts';
import {
  DebouncedAutosaver,
  listAutosaves,
  loadAutosave,
  saveAutosave,
  type AutosaveRecord,
  type AutosaveStore,
} from '../src/io/autosave.ts';
import { buildProject } from '../src/io/project.ts';
import type { SimulationProcessSettings } from '../src/worker/protocol.ts';

function memoryStore(): AutosaveStore & {
  records: Map<string, AutosaveRecord>;
} {
  const records = new Map<string, AutosaveRecord>();
  return {
    records,
    put: async (record) => {
      records.set(record.id, record);
    },
    getAll: async () => [...records.values()],
    delete: async (id) => {
      records.delete(id);
    },
  };
}

function projectNamed(name: string) {
  const process: SimulationProcessSettings = {
    motionAlpha: SIMULATION_PROCESS_DEFAULTS.motionAlpha,
    motionRelaxationTauMyr: SIMULATION_PROCESS_DEFAULTS.motionRelaxationTauMyr,
    seaLevelMode: SIMULATION_PROCESS_DEFAULTS.seaLevelMode,
    eventCollisionLockEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventCollisionLockEnabled,
    eventSlabBreakoffEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSlabBreakoffEnabled,
    eventSmallPlateMergeEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSmallPlateMergeEnabled,
    eventSubductionInitiationEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSubductionInitiationEnabled,
    eventContinentalRiftEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventContinentalRiftEnabled,
    volcanoEnabled: SIMULATION_PROCESS_DEFAULTS.volcanoEnabled,
    erosionEnabled: SIMULATION_PROCESS_DEFAULTS.erosionEnabled,
    erosionCoefficientK: SIMULATION_PROCESS_DEFAULTS.erosionCoefficientK,
    hotspotCount: SIMULATION_PROCESS_DEFAULTS.hotspotCount,
    hotspotSeed: 1,
  };
  return buildProject({
    name,
    seed: 1,
    subdivision: 6,
    initialConfig: structuredClone(DEFAULT_INITIAL_GENERATION_CONFIG),
    initialProcess: process,
    durationMyr: 100,
    dtMyr: 1,
    radiusKm: 6371,
    seaLevelM: 0,
    frameMemoryBudgetBytes: PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    checkpointMemoryBudgetBytes: PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
    editLog: [],
    positionMyr: 0,
    completedSteps: 0,
    view: {},
  });
}

describe('autosave versions', () => {
  it('keeps only the most recent 10 versions', async () => {
    const store = memoryStore();
    for (let version = 0; version < 12; version += 1) {
      await saveAutosave(
        projectNamed(`world-${version}`),
        store,
        1_000_000 + version * 1000,
      );
    }
    const summaries = await listAutosaves(store);
    expect(summaries).toHaveLength(10);
    expect(summaries[0]!.name).toBe('world-11');
    expect(summaries[9]!.name).toBe('world-2');
    const loaded = await loadAutosave(summaries[0]!.id, store);
    expect(loaded.meta.name).toBe('world-11');
  });

  it('debounces a burst of edits into one version', async () => {
    vi.useFakeTimers();
    try {
      const store = memoryStore();
      const saved: AutosaveRecord[] = [];
      const autosaver = new DebouncedAutosaver({
        debounceMs: 2000,
        store,
        onSaved: (record) => saved.push(record),
      });
      autosaver.schedule(() => projectNamed('first'));
      await vi.advanceTimersByTimeAsync(1000);
      autosaver.schedule(() => projectNamed('second'));
      await vi.advanceTimersByTimeAsync(1999);
      expect(saved).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(saved).toHaveLength(1);
      expect(saved[0]!.name).toBe('second');
      expect(store.records.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports store errors instead of throwing into the edit path', async () => {
    const errors: Error[] = [];
    const autosaver = new DebouncedAutosaver({
      debounceMs: 1,
      store: {
        put: async () => {
          throw new Error('quota');
        },
        getAll: async () => [],
        delete: async () => {},
      },
      onError: (error) => errors.push(error),
    });
    autosaver.schedule(() => projectNamed('x'));
    await autosaver.flush();
    expect(errors.map((error) => error.message)).toEqual(['quota']);
  });
});
