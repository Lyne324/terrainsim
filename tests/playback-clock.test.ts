// M6 stage A playback clock tests (spec 7.4/7.5/7.8c/d).

import { describe, expect, it } from 'vitest';
import { advancePlayback, clampPlaybackSpeed } from '../src/playback/clock.ts';

const base = {
  positionMyr: 0,
  elapsedSeconds: 1,
  speed: 1,
  direction: 1 as const,
  computedTimeMyr: 500,
  durationMyr: 500,
  loop: false,
  computeComplete: true,
};

describe('playback clock', () => {
  it('advances 10 Myr per second at 1x, scaled by speed', () => {
    expect(advancePlayback(base).positionMyr).toBe(10);
    expect(advancePlayback({ ...base, speed: 0.1 }).positionMyr).toBe(1);
    expect(advancePlayback({ ...base, speed: 50 }).positionMyr).toBe(500);
  });

  it('clamps speed to the 0.1-50 range', () => {
    expect(clampPlaybackSpeed(0.01)).toBe(0.1);
    expect(clampPlaybackSpeed(100)).toBe(50);
    expect(clampPlaybackSpeed(Number.NaN)).toBe(1);
  });

  it('waits at the computed tip while computation runs', () => {
    const result = advancePlayback({
      ...base,
      positionMyr: 95,
      computedTimeMyr: 100,
      computeComplete: false,
    });
    expect(result.positionMyr).toBe(100);
    expect(result.waitingForCompute).toBe(true);
    expect(result.ended).toBe(false);
    // Once more is computed, the same position advances again.
    const resumed = advancePlayback({
      ...base,
      positionMyr: result.positionMyr,
      computedTimeMyr: 200,
      computeComplete: false,
    });
    expect(resumed.positionMyr).toBe(110);
    expect(resumed.waitingForCompute).toBe(false);
  });

  it('stops or loops at the end', () => {
    const stopped = advancePlayback({ ...base, positionMyr: 495 });
    expect(stopped.positionMyr).toBe(500);
    expect(stopped.ended).toBe(true);
    const looped = advancePlayback({
      ...base,
      positionMyr: 495,
      loop: true,
    });
    expect(looped.positionMyr).toBe(5);
    expect(looped.ended).toBe(false);
  });

  it('plays in reverse and stops or loops at zero', () => {
    const reversed = advancePlayback({
      ...base,
      positionMyr: 100,
      direction: -1,
    });
    expect(reversed.positionMyr).toBe(90);
    const stopped = advancePlayback({
      ...base,
      positionMyr: 5,
      direction: -1,
    });
    expect(stopped.positionMyr).toBe(0);
    expect(stopped.ended).toBe(true);
    const looped = advancePlayback({
      ...base,
      positionMyr: 5,
      direction: -1,
      loop: true,
    });
    expect(looped.positionMyr).toBe(495);
  });
});
