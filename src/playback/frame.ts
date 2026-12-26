// Display frames for time management and playback (spec 7.2,
// M6 stage A). A frame is the only simulation history the main
// thread retains: 4 bytes per cell (Int16 elevation, Uint8
// plate index, one packed byte for crust/boundary type) plus
// per-plate values for the velocity/force arrows. The worker
// captures frames from SimState and transfers their buffers;
// the main thread stores and decodes them into preallocated
// display buffers for the existing renderers.
//
// Frames deliberately do not retain thickness, age, volcanic
// body or sediment fields: those layers cannot be shown for a
// historical frame in stage A (the UI offers only the layers a
// frame carries). Checkpoints (stage B) are the full-state
// counterpart.

import type { GeneratedInitialState } from '../core/init/types.ts';
import type { SimState } from '../core/sim.ts';

/** One retained display snapshot (spec 7.2). */
export interface PlaybackFrame {
  step: number;
  timeMyr: number;
  /** Sea level at capture time, m. Display heights are relative. */
  seaLevelM: number;
  /** Absolute elevation, m, rounded and clamped to Int16. */
  elevationM: Int16Array;
  /** Per-cell index into plateIds (at most 255 plates). */
  plateIndex: Uint8Array;
  /** bit0 = crust type, bits1-2 = boundary type. */
  packedTypes: Uint8Array;
  /** Correspondence table: plateIndex -> plateId. */
  plateIds: Uint16Array;
  /** Aligned with plateIds: 1 = active plate. */
  plateActive: Uint8Array;
  /** Aligned with plateIds: angular velocity, rad/Myr, 3 each. */
  omega: Float32Array;
  /** Aligned with plateIds: cumulative rotation [x,y,z,w]. */
  quaternion: Float32Array;
  /**
   * Aligned with plateIds: force by type, 9 each
   * (type*3 + axis; slab pull / ridge push / collision
   * resistance). Plate-level only, so retaining the M5 force
   * arrows costs a few KB per frame, not per-cell bytes.
   */
  forceByType: Float32Array;
}

/** Hotspot overlay data; static between edits, sent as metadata. */
export interface HotspotSnapshot {
  count: number;
  position: Float64Array;
  strength: Float64Array;
}

export function captureHotspots(state: SimState): HotspotSnapshot {
  const { hotspots } = state;
  return {
    count: hotspots.count,
    position: hotspots.position.slice(0, hotspots.count * 3),
    strength: hotspots.strength.slice(0, hotspots.count),
  };
}

export function frameByteLength(frame: PlaybackFrame): number {
  return (
    frame.elevationM.byteLength +
    frame.plateIndex.byteLength +
    frame.packedTypes.byteLength +
    frame.plateIds.byteLength +
    frame.plateActive.byteLength +
    frame.omega.byteLength +
    frame.quaternion.byteLength +
    frame.forceByType.byteLength
  );
}

/** Estimated retained bytes for one frame. */
export function estimateFrameBytes(
  cellCount: number,
  plateCount: number,
): number {
  // 4 bytes/cell plus, per plate: id 2 + active 1 + omega 12 +
  // quaternion 16 + forceByType 36 = 67 bytes.
  return cellCount * 4 + plateCount * 67;
}

/**
 * Number of frames retained for a run: step 0, every
 * intervalSteps, and always the final step.
 */
export function retainedFrameCount(
  totalSteps: number,
  intervalSteps: number,
): number {
  const regular = Math.floor(totalSteps / intervalSteps) + 1;
  return totalSteps % intervalSteps === 0 ? regular : regular + 1;
}

/**
 * Smallest power-of-two frame interval (1, 2, 4, ...) whose
 * estimated history fits the memory budget (spec 7.2). The
 * estimate uses the maximum plate count so growth by rifting
 * cannot push the history over budget later.
 */
export function chooseFrameIntervalSteps(
  totalSteps: number,
  cellCount: number,
  maxPlateCount: number,
  memoryBudgetBytes: number,
): number {
  if (!Number.isInteger(totalSteps) || totalSteps < 0) {
    throw new RangeError('totalSteps must be a non-negative integer');
  }
  if (!(memoryBudgetBytes > 0)) {
    throw new RangeError('Frame memory budget must be positive');
  }
  const frameBytes = estimateFrameBytes(cellCount, maxPlateCount);
  let interval = 1;
  while (
    retainedFrameCount(totalSteps, interval) * frameBytes > memoryBudgetBytes &&
    interval <= totalSteps
  ) {
    interval *= 2;
  }
  return interval;
}

/** Captures the current simulation state as a display frame. */
export function captureFrame(state: SimState): PlaybackFrame {
  const { grid, fields, plates, work } = state;
  const cellCount = grid.cellCount;

  // Correspondence table: every active plate (so velocity
  // arrows exist even for a plate owning no cell this step),
  // plus any inactive id still present in the fields, in id
  // order. Plate capacity is 128 by default, well under the
  // 255 the Uint8 index allows (spec 7.2).
  const present = new Uint8Array(plates.capacity);
  for (let cell = 0; cell < cellCount; cell += 1) {
    const plate = fields.plateId[cell]!;
    if (plate < plates.capacity) present[plate] = 1;
  }
  const plateIdsList: number[] = [];
  const indexById = new Int16Array(plates.capacity).fill(-1);
  for (let plate = 0; plate < plates.count; plate += 1) {
    if (plates.active[plate] === 1 || present[plate] === 1) {
      indexById[plate] = plateIdsList.length;
      plateIdsList.push(plate);
    }
  }
  if (plateIdsList.length > 255) {
    throw new RangeError(
      `Frame plate index cannot represent ${plateIdsList.length} plates`,
    );
  }
  const plateCount = plateIdsList.length;
  const plateIds = new Uint16Array(plateIdsList);
  const plateActive = new Uint8Array(plateCount);
  const omega = new Float32Array(plateCount * 3);
  const quaternion = new Float32Array(plateCount * 4);
  const forceByType = new Float32Array(plateCount * 9);
  for (let index = 0; index < plateCount; index += 1) {
    const plate = plateIdsList[index]!;
    plateActive[index] = plates.active[plate]!;
    omega.set(plates.omega.subarray(plate * 3, plate * 3 + 3), index * 3);
    quaternion.set(
      plates.quaternion.subarray(plate * 4, plate * 4 + 4),
      index * 4,
    );
    forceByType.set(
      work.plateForceByType.subarray(plate * 9, plate * 9 + 9),
      index * 9,
    );
  }

  const elevationM = new Int16Array(cellCount);
  const plateIndex = new Uint8Array(cellCount);
  const packedTypes = new Uint8Array(cellCount);
  for (let cell = 0; cell < cellCount; cell += 1) {
    const elevation = Math.round(fields.elevation[cell]!);
    elevationM[cell] = Math.max(-32768, Math.min(32767, elevation));
    const index = indexById[fields.plateId[cell]!]!;
    if (index < 0) {
      throw new RangeError(
        `Cell ${cell} belongs to unknown plate ${fields.plateId[cell]}`,
      );
    }
    plateIndex[cell] = index;
    packedTypes[cell] =
      (fields.crustType[cell]! & 1) | ((fields.boundaryType[cell]! & 3) << 1);
  }

  return {
    step: state.step,
    timeMyr: state.timeMyr,
    seaLevelM: state.seaLevelM,
    elevationM,
    plateIndex,
    packedTypes,
    plateIds,
    plateActive,
    omega,
    quaternion,
    forceByType,
  };
}

/** Buffers to transfer (not copy) with a frameReady message. */
export function frameTransferables(frame: PlaybackFrame): ArrayBuffer[] {
  return [
    frame.elevationM.buffer as ArrayBuffer,
    frame.plateIndex.buffer as ArrayBuffer,
    frame.packedTypes.buffer as ArrayBuffer,
    frame.plateIds.buffer as ArrayBuffer,
    frame.plateActive.buffer as ArrayBuffer,
    frame.omega.buffer as ArrayBuffer,
    frame.quaternion.buffer as ArrayBuffer,
    frame.forceByType.buffer as ArrayBuffer,
  ];
}

export interface FrameStoreAddResult {
  /** True when retained frames were thinned to fit the budget. */
  thinned: boolean;
  /**
   * Capture interval the worker should use from now on so the
   * retained spacing stays uniform after thinning.
   */
  suggestedIntervalSteps: number;
}

/**
 * Main-thread frame history with a hard memory budget
 * (spec 7.2/7.8f). The worker already picks an interval whose
 * estimate fits; as a guarantee, if actual retained bytes ever
 * exceed the budget the store drops every second frame
 * (keeping the first and the latest), doubling the retained
 * spacing, and reports the interval the worker should adopt.
 */
export class FrameStore {
  private frames: PlaybackFrame[] = [];
  private bytes = 0;
  private thinningCount = 0;
  private nominalIntervalSteps = 1;

  constructor(private readonly memoryBudgetBytes: number) {
    if (!(memoryBudgetBytes > 0)) {
      throw new RangeError('Frame memory budget must be positive');
    }
  }

  clear(nominalIntervalSteps = 1): void {
    this.frames = [];
    this.bytes = 0;
    this.thinningCount = 0;
    this.nominalIntervalSteps = nominalIntervalSteps;
  }

  get length(): number {
    return this.frames.length;
  }

  get byteLength(): number {
    return this.bytes;
  }

  get budgetBytes(): number {
    return this.memoryBudgetBytes;
  }

  get suggestedIntervalSteps(): number {
    return this.nominalIntervalSteps * 2 ** this.thinningCount;
  }

  get first(): PlaybackFrame | null {
    return this.frames[0] ?? null;
  }

  get latest(): PlaybackFrame | null {
    return this.frames[this.frames.length - 1] ?? null;
  }

  frameAt(index: number): PlaybackFrame | null {
    return this.frames[index] ?? null;
  }

  /** All retained frames, ascending (history snapshot). */
  allFrames(): PlaybackFrame[] {
    return [...this.frames];
  }

  /** Drops frames after step (resume-from-here, stage C). */
  truncateAfter(step: number): void {
    while (this.frames.length > 0 && this.latest!.step > step) {
      this.bytes -= frameByteLength(this.latest!);
      this.frames.pop();
    }
  }

  add(frame: PlaybackFrame): FrameStoreAddResult {
    const frameBytes = frameByteLength(frame);
    if (frameBytes > this.memoryBudgetBytes) {
      throw new RangeError(
        `One frame (${frameBytes} bytes) exceeds the frame memory budget (${this.memoryBudgetBytes} bytes)`,
      );
    }
    const latest = this.latest;
    if (latest !== null && frame.step < latest.step) {
      throw new RangeError('Frames must arrive in step order');
    }
    if (latest !== null && frame.step === latest.step) {
      this.bytes += frameBytes - frameByteLength(latest);
      this.frames[this.frames.length - 1] = frame;
    } else {
      this.frames.push(frame);
      this.bytes += frameBytes;
    }
    let thinned = false;
    while (this.bytes > this.memoryBudgetBytes && this.frames.length > 2) {
      this.thinOnce();
      thinned = true;
    }
    if (this.bytes > this.memoryBudgetBytes && this.frames.length === 2) {
      // Only reachable with a budget under two frames: keeping
      // the latest frame honours the budget; the start of the
      // history is lost. The default 400 MB budget never gets
      // here (one n=8 frame is about 2.6 MB).
      this.bytes -= frameByteLength(this.frames[0]!);
      this.frames.shift();
      thinned = true;
    }
    return { thinned, suggestedIntervalSteps: this.suggestedIntervalSteps };
  }

  private thinOnce(): void {
    const kept: PlaybackFrame[] = [];
    for (let index = 0; index < this.frames.length; index += 2) {
      kept.push(this.frames[index]!);
    }
    const latest = this.latest!;
    if (kept[kept.length - 1] !== latest) kept.push(latest);
    this.frames = kept;
    this.bytes = kept.reduce((sum, frame) => sum + frameByteLength(frame), 0);
    this.thinningCount += 1;
  }

  /**
   * Index of the last frame at or before timeMyr, or -1 when
   * the time precedes the first retained frame.
   */
  indexAtOrBefore(timeMyr: number): number {
    let low = 0;
    let high = this.frames.length - 1;
    let result = -1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (this.frames[middle]!.timeMyr <= timeMyr) {
        result = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return result;
  }

  /** Time of the next retained frame in the given direction. */
  adjacentFrameTime(positionMyr: number, direction: 1 | -1): number | null {
    const epsilon = 1e-9;
    if (direction > 0) {
      const index = this.indexAtOrBefore(positionMyr + epsilon);
      return this.frames[index + 1]?.timeMyr ?? null;
    }
    const index = this.indexAtOrBefore(positionMyr - epsilon);
    return index >= 0 ? this.frames[index]!.timeMyr : null;
  }
}

/**
 * Preallocated display buffers in the shape the renderers
 * already consume. Thickness/age/volcanic/sediment stay zero:
 * frames do not retain them (see the file header).
 */
export type DisplayBuffers = GeneratedInitialState;

export function createDisplayBuffers(
  cellCount: number,
  plateCapacity: number,
  hotspots: HotspotSnapshot,
): DisplayBuffers {
  return {
    crustType: new Uint8Array(cellCount),
    thickness: new Float32Array(cellCount),
    age: new Float32Array(cellCount),
    plateId: new Uint16Array(cellCount),
    plateCount: 0,
    seedPositions: new Float32Array(0),
    targetFractions: new Float32Array(0),
    omega0: new Float64Array(plateCapacity * 3),
    elevationM: new Float32Array(cellCount),
    boundaryType: new Uint8Array(cellCount),
    volcanic: new Float32Array(cellCount),
    sediment: new Float32Array(cellCount),
    hotspots,
    plateActive: new Uint8Array(plateCapacity),
    plateForceByType: new Float64Array(plateCapacity * 9),
    seaLevelM: 0,
  };
}

/**
 * Decodes a frame into the display buffers. When nextFrame and
 * alpha (0..1) are given, elevation is linearly interpolated
 * toward the next frame while plate/crust/boundary/sea level
 * stay with the base frame (spec 7.2). Returns the base step.
 */
export function decodeFrame(
  frame: PlaybackFrame,
  nextFrame: PlaybackFrame | null,
  alpha: number,
  display: DisplayBuffers,
): number {
  const cellCount = display.elevationM.length;
  if (
    frame.elevationM.length !== cellCount ||
    frame.plateIndex.length !== cellCount ||
    frame.packedTypes.length !== cellCount
  ) {
    throw new RangeError('Frame does not match the display grid');
  }
  const plateActive = display.plateActive!;
  const omega = display.omega0;
  const forceByType = display.plateForceByType!;
  plateActive.fill(0);
  omega.fill(0);
  forceByType.fill(0);
  let plateCount = 0;
  for (let index = 0; index < frame.plateIds.length; index += 1) {
    const plate = frame.plateIds[index]!;
    if (plate >= plateActive.length) {
      throw new RangeError(`Frame plate ${plate} exceeds display capacity`);
    }
    plateActive[plate] = frame.plateActive[index]!;
    omega.set(frame.omega.subarray(index * 3, index * 3 + 3), plate * 3);
    forceByType.set(
      frame.forceByType.subarray(index * 9, index * 9 + 9),
      plate * 9,
    );
    if (plate + 1 > plateCount) plateCount = plate + 1;
  }
  display.plateCount = plateCount;
  display.seaLevelM = frame.seaLevelM;

  const interpolate =
    nextFrame !== null &&
    alpha > 0 &&
    nextFrame.elevationM.length === cellCount;
  const amount = Math.min(1, Math.max(0, alpha));
  for (let cell = 0; cell < cellCount; cell += 1) {
    const elevation = frame.elevationM[cell]!;
    display.elevationM[cell] = interpolate
      ? elevation + (nextFrame.elevationM[cell]! - elevation) * amount
      : elevation;
    display.plateId[cell] = frame.plateIds[frame.plateIndex[cell]!]!;
    const packed = frame.packedTypes[cell]!;
    display.crustType[cell] = packed & 1;
    display.boundaryType[cell] = (packed >> 1) & 3;
  }
  return frame.step;
}
