// Pure playback-position arithmetic (spec 7.4/7.5, M6 stage
// A). The UI feeds real elapsed time in; this decides where
// the playback position lands, including waiting at the
// computed tip while the worker is still running and looping
// or stopping at the ends. Kept DOM-free so it is unit-tested
// without a browser.

import { PLAYBACK_DEFAULTS } from '../config/defaults.ts';

export interface PlaybackAdvanceInput {
  positionMyr: number;
  elapsedSeconds: number;
  /** Speed multiplier; 1x = baseMyrPerSecond. */
  speed: number;
  direction: 1 | -1;
  /** Latest computed time available for display. */
  computedTimeMyr: number;
  durationMyr: number;
  loop: boolean;
  computeComplete: boolean;
}

export interface PlaybackAdvanceResult {
  positionMyr: number;
  /** Playing forward but caught up with the computed tip. */
  waitingForCompute: boolean;
  /** Reached an end and playback should stop. */
  ended: boolean;
}

export function clampPlaybackSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1;
  return Math.min(
    PLAYBACK_DEFAULTS.speedMax,
    Math.max(PLAYBACK_DEFAULTS.speedMin, speed),
  );
}

export function advancePlayback(
  input: PlaybackAdvanceInput,
): PlaybackAdvanceResult {
  const {
    positionMyr,
    elapsedSeconds,
    direction,
    computedTimeMyr,
    durationMyr,
    loop,
    computeComplete,
  } = input;
  const speed = clampPlaybackSpeed(input.speed);
  const delta =
    direction *
    speed *
    PLAYBACK_DEFAULTS.baseMyrPerSecond *
    Math.max(0, elapsedSeconds);
  const target = positionMyr + delta;

  if (direction > 0) {
    const limit = computeComplete ? durationMyr : computedTimeMyr;
    if (target < limit) {
      return { positionMyr: target, waitingForCompute: false, ended: false };
    }
    if (computeComplete && loop && durationMyr > 0) {
      return {
        positionMyr: target % durationMyr,
        waitingForCompute: false,
        ended: false,
      };
    }
    if (computeComplete) {
      return {
        positionMyr: durationMyr,
        waitingForCompute: false,
        ended: true,
      };
    }
    // Caught up with the worker: hold at the tip and resume
    // automatically as new frames arrive (spec 7.4).
    return {
      positionMyr: limit,
      waitingForCompute: true,
      ended: false,
    };
  }

  if (target > 0) {
    return { positionMyr: target, waitingForCompute: false, ended: false };
  }
  if (loop) {
    const limit = computeComplete ? durationMyr : computedTimeMyr;
    if (limit > 0) {
      return {
        positionMyr: limit + (target % limit),
        waitingForCompute: false,
        ended: false,
      };
    }
  }
  return { positionMyr: 0, waitingForCompute: false, ended: true };
}
