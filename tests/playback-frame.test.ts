// M6 stage A frame format, memory budget and decode tests
// (spec 7.2/7.8f).

import { describe, expect, it } from 'vitest';
import { PLAYBACK_DEFAULTS } from '../src/config/defaults.ts';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import { createSimState, stepSimulation } from '../src/core/sim.ts';
import {
  FrameStore,
  captureFrame,
  chooseFrameIntervalSteps,
  createDisplayBuffers,
  decodeFrame,
  estimateFrameBytes,
  frameByteLength,
  retainedFrameCount,
  type PlaybackFrame,
} from '../src/playback/frame.ts';

function syntheticFrame(step: number, cellCount = 10): PlaybackFrame {
  return {
    step,
    timeMyr: step,
    seaLevelM: step * 10,
    elevationM: new Int16Array(cellCount).fill(step * 100),
    plateIndex: new Uint8Array(cellCount),
    packedTypes: new Uint8Array(cellCount),
    plateIds: new Uint16Array([0]),
    plateActive: new Uint8Array([1]),
    omega: new Float32Array(3),
    quaternion: new Float32Array([0, 0, 0, 1]),
    forceByType: new Float32Array(9),
  };
}

describe('frame interval choice (spec 7.2)', () => {
  it('keeps every step at n=7 for 500 Myr within 400 MB', () => {
    const interval = chooseFrameIntervalSteps(
      500,
      163_842,
      128,
      PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    );
    expect(interval).toBe(1);
    const bytes =
      retainedFrameCount(500, interval) * estimateFrameBytes(163_842, 128);
    expect(bytes).toBeLessThanOrEqual(PLAYBACK_DEFAULTS.frameMemoryBudgetBytes);
  });

  it('widens to 4 steps at n=8 for 500 Myr', () => {
    expect(
      chooseFrameIntervalSteps(
        500,
        655_362,
        128,
        PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
      ),
    ).toBe(4);
  });

  it('counts the final frame when the interval does not divide', () => {
    expect(retainedFrameCount(10, 4)).toBe(4); // 0, 4, 8, 10
    expect(retainedFrameCount(10, 5)).toBe(3); // 0, 5, 10
  });
});

describe('frame capture and decode', () => {
  it('round-trips elevation, plate, types, sea level and omega', () => {
    const grid = createSphereGrid(4);
    const initial = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      1,
    );
    const state = createSimState(initial, grid, {}, 1);
    stepSimulation(state);
    const frame = captureFrame(state);
    expect(frame.step).toBe(state.step);
    expect(frame.timeMyr).toBe(state.timeMyr);
    expect(frame.seaLevelM).toBe(state.seaLevelM);
    expect(frameByteLength(frame)).toBe(
      estimateFrameBytes(grid.cellCount, frame.plateIds.length),
    );

    const display = createDisplayBuffers(
      grid.cellCount,
      state.plates.capacity,
      {
        count: 0,
        position: new Float64Array(0),
        strength: new Float64Array(0),
      },
    );
    decodeFrame(frame, null, 0, display);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      expect(display.elevationM[cell]).toBe(
        Math.max(
          -32768,
          Math.min(32767, Math.round(state.fields.elevation[cell]!)),
        ),
      );
      expect(display.plateId[cell]).toBe(state.fields.plateId[cell]);
      expect(display.crustType[cell]).toBe(state.fields.crustType[cell]);
      expect(display.boundaryType[cell]).toBe(state.fields.boundaryType[cell]);
    }
    expect(display.seaLevelM).toBe(state.seaLevelM);
    for (let index = 0; index < frame.plateIds.length; index += 1) {
      const plate = frame.plateIds[index]!;
      expect(display.plateActive![plate]).toBe(frame.plateActive[index]);
      for (let axis = 0; axis < 3; axis += 1) {
        expect(display.omega0[plate * 3 + axis]).toBeCloseTo(
          state.plates.omega[plate * 3 + axis]!,
          6,
        );
      }
    }
  });

  it('interpolates elevation only, keeping base-frame types', () => {
    const first = syntheticFrame(0);
    const second = syntheticFrame(2);
    second.plateIds = new Uint16Array([7]);
    second.packedTypes.fill(1 | (2 << 1));
    const display = createDisplayBuffers(10, 16, {
      count: 0,
      position: new Float64Array(0),
      strength: new Float64Array(0),
    });
    decodeFrame(first, second, 0.5, display);
    expect(display.elevationM[0]).toBe(100);
    expect(display.plateId[0]).toBe(0);
    expect(display.crustType[0]).toBe(0);
    expect(display.boundaryType[0]).toBe(0);
    expect(display.seaLevelM).toBe(first.seaLevelM);
  });
});

describe('frame store budget (spec 7.8f)', () => {
  it('thins retained frames and reports a wider interval', () => {
    const frameBytes = frameByteLength(syntheticFrame(0));
    const store = new FrameStore(frameBytes * 3);
    store.clear(1);
    let thinned = false;
    let suggested = 1;
    for (let step = 0; step <= 6; step += 1) {
      const result = store.add(syntheticFrame(step));
      thinned = thinned || result.thinned;
      suggested = result.suggestedIntervalSteps;
      expect(store.byteLength).toBeLessThanOrEqual(frameBytes * 3);
    }
    expect(thinned).toBe(true);
    expect(suggested).toBeGreaterThan(1);
    expect(store.first!.step).toBe(0);
    expect(store.latest!.step).toBe(6);
  });

  it('finds frames by time and adjacent frame times', () => {
    const store = new FrameStore(1_000_000);
    for (const step of [0, 2, 4, 7]) store.add(syntheticFrame(step));
    expect(store.indexAtOrBefore(3)).toBe(1);
    expect(store.indexAtOrBefore(7)).toBe(3);
    expect(store.indexAtOrBefore(-1)).toBe(-1);
    expect(store.adjacentFrameTime(2, 1)).toBe(4);
    expect(store.adjacentFrameTime(2, -1)).toBe(0);
    expect(store.adjacentFrameTime(7, 1)).toBeNull();
    expect(store.adjacentFrameTime(0, -1)).toBeNull();
  });

  it('rejects out-of-order frames and a frame over budget', () => {
    const store = new FrameStore(1_000_000);
    store.add(syntheticFrame(2));
    expect(() => store.add(syntheticFrame(1))).toThrow(/step order/);
    const tiny = new FrameStore(10);
    expect(() => tiny.add(syntheticFrame(0))).toThrow(/exceeds/);
  });
});
