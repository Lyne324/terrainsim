// Discrete events (M5 stage (3), spec 5.4): collision
// locking, slab breakoff, small-plate / thin-sliver merging
// and subduction initiation. Judged at the end of a step,
// after boundary reclassification. Each event can be
// switched off in config; alpha = 0 with all events off
// reproduces the M4 golden hashes.
//
// Plate ids are never reused: a collision merge allocates a
// fresh slot (new id) and deactivates the two old plates; a
// small plate merges into its longest-contact neighbour and
// keeps the neighbour's id. Merges are skipped while the
// active plate count is at or below minPlateCount, and a
// collision merge is skipped when the plate table is full;
// both are recorded in diagnostics.

import { computeForces, solveSymmetric3x3 } from './forces.ts';
import {
  BOUNDARY_CONVERGENT,
  CONVERGENCE_CONTINENTAL_CONTINENTAL,
  CRUST_OCEANIC,
  type SimState,
} from './state.ts';

export const EVENT_COLLISION_LOCK = 0;
export const EVENT_SLAB_BREAKOFF = 1;
export const EVENT_SMALL_PLATE_MERGE = 2;
export const EVENT_SUBDUCTION_INITIATION = 3;
/** Reserved for stage (4) continental rifting. */
export const EVENT_CONTINENTAL_RIFT = 4;

export function anyEventEnabled(state: SimState): boolean {
  const { config } = state;
  return (
    config.eventCollisionLockEnabled ||
    config.eventSlabBreakoffEnabled ||
    config.eventSmallPlateMergeEnabled ||
    config.eventSubductionInitiationEnabled
  );
}

function recordEvent(
  state: SimState,
  type: number,
  position: readonly [number, number, number],
  plateA: number,
  plateB: number,
  plateNew: number,
): void {
  const log = state.eventLog;
  if (log.count >= log.capacity) {
    log.overflowCount += 1;
    return;
  }
  const index = log.count;
  log.count += 1;
  log.timeMyr[index] = state.timeMyr;
  log.type[index] = type;
  log.position[index * 3] = position[0];
  log.position[index * 3 + 1] = position[1];
  log.position[index * 3 + 2] = position[2];
  log.plateA[index] = plateA;
  log.plateB[index] = plateB;
  log.plateNew[index] = plateNew;
}

function pairIndex(capacity: number, a: number, b: number): number {
  return a < b ? a * capacity + b : b * capacity + a;
}

/** Area-weighted centroid of the cells of the given plates. */
function platesCentroid(
  state: SimState,
  plateA: number,
  plateB: number,
): [number, number, number] {
  const { grid, fields } = state;
  let x = 0;
  let y = 0;
  let z = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = fields.plateId[cell]!;
    if (plate !== plateA && plate !== plateB) continue;
    const area = grid.areas[cell]!;
    x += area * grid.positions[cell * 3]!;
    y += area * grid.positions[cell * 3 + 1]!;
    z += area * grid.positions[cell * 3 + 2]!;
  }
  const norm = Math.hypot(x, y, z);
  if (norm === 0) return [1, 0, 0];
  return [x / norm, y / norm, z / norm];
}

/**
 * Moves every cell and sample of `from` plates to `to`,
 * transfers subduction flags to the surviving id, and
 * deactivates the `from` slots.
 */
function absorbPlates(
  state: SimState,
  from: readonly number[],
  to: number,
): void {
  const { grid, fields, samples, plates } = state;
  const capacity = plates.capacity;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (from.includes(fields.plateId[cell]!)) {
      fields.plateId[cell] = to;
    }
  }
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    if (from.includes(samples.plate[sample]!)) {
      samples.plate[sample] = to;
    }
  }
  // Transfer subduction flags to the surviving id.
  for (const old of from) {
    for (let other = 0; other < plates.count; other += 1) {
      if (other === old || other === to) continue;
      if (state.subductionFlags[old * capacity + other] === 1) {
        state.subductionFlags[to * capacity + other] = 1;
      }
      if (state.subductionFlags[other * capacity + old] === 1) {
        state.subductionFlags[other * capacity + to] = 1;
      }
    }
    for (let other = 0; other < capacity; other += 1) {
      state.subductionFlags[old * capacity + other] = 0;
      state.subductionFlags[other * capacity + old] = 0;
      const pair = pairIndex(capacity, old, other);
      state.collisionAgeMyr[pair] = 0;
      state.collisionLockDurationMyr[pair] = 0;
      state.slabBreakoffDone[pair] = 0;
    }
    plates.active[old] = 0;
    plates.activeCount -= 1;
  }
  state.subductionFlags[to * capacity + to] = 0;
}

/**
 * Collision locking merge: allocates a new plate id with
 * omega_new = (M1+M2)^-1 (M1 omega1 + M2 omega2) from the
 * current resistance matrices. Returns the new id, or -1
 * when skipped by a guard (recorded in diagnostics).
 */
export function mergePlatesCollision(
  state: SimState,
  plateA: number,
  plateB: number,
): number {
  const { plates, config, diagnostics, work } = state;
  if (plates.activeCount <= config.minPlateCount) {
    diagnostics.eventMergeGuardSkippedCount += 1;
    return -1;
  }
  if (plates.count >= plates.capacity) {
    diagnostics.eventCapacitySkippedCount += 1;
    return -1;
  }
  computeForces(state);
  const capacity = plates.capacity;
  const combined = new Float64Array(9);
  const rhs = new Float64Array(3);
  for (const plate of [plateA, plateB]) {
    const resistanceOffset = plate * 9;
    const omegaOffset = plate * 3;
    const omega = [
      plates.omega[omegaOffset]!,
      plates.omega[omegaOffset + 1]!,
      plates.omega[omegaOffset + 2]!,
    ];
    for (let index = 0; index < 9; index += 1) {
      combined[index] =
        combined[index]! + work.plateResistance[resistanceOffset + index]!;
    }
    // M is stored row-major with the upper triangle filled;
    // mirror it for the matrix-vector product.
    const m = work.plateResistance;
    const o = resistanceOffset;
    rhs[0] =
      rhs[0]! +
      m[o]! * omega[0]! +
      m[o + 1]! * omega[1]! +
      m[o + 2]! * omega[2]!;
    rhs[1] =
      rhs[1]! +
      m[o + 1]! * omega[0]! +
      m[o + 4]! * omega[1]! +
      m[o + 5]! * omega[2]!;
    rhs[2] =
      rhs[2]! +
      m[o + 2]! * omega[0]! +
      m[o + 5]! * omega[1]! +
      m[o + 8]! * omega[2]!;
  }
  const omegaNew = new Float64Array(3);
  const solved = solveSymmetric3x3(
    combined,
    0,
    rhs,
    0,
    omegaNew,
    0,
    config.forceSingularRelativeEpsilon,
  );
  if (!solved) {
    // Fall back to the plain mean (both resistances singular
    // means both plates are effectively empty).
    for (let axis = 0; axis < 3; axis += 1) {
      omegaNew[axis] =
        (plates.omega[plateA * 3 + axis]! + plates.omega[plateB * 3 + axis]!) /
        2;
    }
  }
  const position = platesCentroid(state, plateA, plateB);
  const newId = plates.count;
  plates.count += 1;
  plates.id[newId] = newId;
  plates.active[newId] = 1;
  plates.activeCount += 1;
  plates.quaternion[newId * 4] = 0;
  plates.quaternion[newId * 4 + 1] = 0;
  plates.quaternion[newId * 4 + 2] = 0;
  plates.quaternion[newId * 4 + 3] = 1;
  plates.velocityLocked[newId] =
    plates.velocityLocked[plateA]! & plates.velocityLocked[plateB]!;
  for (let axis = 0; axis < 3; axis += 1) {
    plates.omega[newId * 3 + axis] = omegaNew[axis]!;
    plates.omega0[newId * 3 + axis] = omegaNew[axis]!;
  }
  void capacity;
  absorbPlates(state, [plateA, plateB], newId);
  recordEvent(state, EVENT_COLLISION_LOCK, position, plateA, plateB, newId);
  diagnostics.eventCollisionLockCount += 1;
  return newId;
}

/**
 * Small-plate merge into the longest-contact neighbour
 * (neighbour id kept). Returns the neighbour id, or -1 when
 * skipped by the guard / no neighbour exists.
 */
export function mergeSmallPlate(
  state: SimState,
  plate: number,
  neighbour: number,
): number {
  const { plates, config, diagnostics } = state;
  if (plates.activeCount <= config.minPlateCount) {
    diagnostics.eventMergeGuardSkippedCount += 1;
    return -1;
  }
  if (neighbour < 0 || neighbour === plate) return -1;
  const position = platesCentroid(state, plate, plate);
  absorbPlates(state, [plate], neighbour);
  recordEvent(
    state,
    EVENT_SMALL_PLATE_MERGE,
    position,
    plate,
    neighbour,
    neighbour,
  );
  diagnostics.eventSmallPlateMergeCount += 1;
  return neighbour;
}

/**
 * Updates the per-pair continental-collision timers from the
 * current segments, fires slab breakoff, and returns the
 * pairs whose locking duration reached the threshold.
 */
function updateCollisionTimers(state: SimState): [number, number][] {
  const { config, work, plates, diagnostics } = state;
  const capacity = plates.capacity;
  work.eventPairVnSum.fill(0);
  work.eventPairSegmentCount.fill(0);
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    if (work.segmentType[segment] !== BOUNDARY_CONVERGENT) continue;
    if (work.segmentKind[segment] !== CONVERGENCE_CONTINENTAL_CONTINENTAL) {
      continue;
    }
    const a = work.segmentPlateI[segment]!;
    const b = work.segmentPlateJ[segment]!;
    if (plates.active[a] !== 1 || plates.active[b] !== 1) continue;
    const pair = pairIndex(capacity, a, b);
    work.eventPairVnSum[pair] =
      work.eventPairVnSum[pair]! + work.segmentVnCmYr[segment]!;
    work.eventPairSegmentCount[pair] = work.eventPairSegmentCount[pair]! + 1;
  }
  const readyToLock: [number, number][] = [];
  for (let a = 0; a < plates.count; a += 1) {
    if (plates.active[a] !== 1) continue;
    for (let b = a + 1; b < plates.count; b += 1) {
      if (plates.active[b] !== 1) continue;
      const pair = a * capacity + b;
      const segments = work.eventPairSegmentCount[pair]!;
      if (segments === 0) {
        state.collisionAgeMyr[pair] = 0;
        state.collisionLockDurationMyr[pair] = 0;
        state.slabBreakoffDone[pair] = 0;
        continue;
      }
      state.collisionAgeMyr[pair] = state.collisionAgeMyr[pair]! + config.dtMyr;
      const meanVn = work.eventPairVnSum[pair]! / segments;
      if (meanVn < config.collisionLockVnMaxCmYr) {
        state.collisionLockDurationMyr[pair] =
          state.collisionLockDurationMyr[pair]! + config.dtMyr;
      } else {
        state.collisionLockDurationMyr[pair] = 0;
      }
      if (
        config.eventSlabBreakoffEnabled &&
        state.slabBreakoffDone[pair] === 0 &&
        state.collisionAgeMyr[pair]! >= config.slabBreakoffDelayMyr
      ) {
        state.slabBreakoffDone[pair] = 1;
        const hadFlag =
          state.subductionFlags[a * capacity + b] === 1 ||
          state.subductionFlags[b * capacity + a] === 1;
        state.subductionFlags[a * capacity + b] = 0;
        state.subductionFlags[b * capacity + a] = 0;
        if (hadFlag) {
          recordEvent(
            state,
            EVENT_SLAB_BREAKOFF,
            platesCentroid(state, a, b),
            a,
            b,
            -1,
          );
          diagnostics.eventSlabBreakoffCount += 1;
        }
      }
      if (
        config.eventCollisionLockEnabled &&
        state.collisionLockDurationMyr[pair]! >= config.collisionLockDurationMyr
      ) {
        readyToLock.push([a, b]);
      }
    }
  }
  return readyToLock;
}

/** Subduction initiation on old oceanic convergent segments. */
function subductionInitiation(state: SimState): void {
  const { config, work, fields, plates, diagnostics } = state;
  const capacity = plates.capacity;
  const probability =
    1 - Math.exp(-config.subductionInitiationProbabilityPerMyr * config.dtMyr);
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    if (work.segmentType[segment] !== BOUNDARY_CONVERGENT) continue;
    if (work.segmentKind[segment] === CONVERGENCE_CONTINENTAL_CONTINENTAL) {
      continue;
    }
    const subducting = work.segmentSubductingPlate[segment]!;
    const upper = work.segmentUpperPlate[segment]!;
    if (subducting < 0 || upper < 0) continue;
    if (plates.active[subducting] !== 1 || plates.active[upper] !== 1) {
      continue;
    }
    if (state.subductionFlags[subducting * capacity + upper] === 1) {
      continue;
    }
    const cell =
      work.segmentPlateI[segment] === subducting
        ? work.segmentCellI[segment]!
        : work.segmentCellJ[segment]!;
    if (fields.crustType[cell] !== CRUST_OCEANIC) continue;
    if (fields.age[cell]! <= config.subductionInitiationAgeMyr) continue;
    if (state.eventRng.nextFloat() >= probability) continue;
    state.subductionFlags[subducting * capacity + upper] = 1;
    const offset = segment * 3;
    recordEvent(
      state,
      EVENT_SUBDUCTION_INITIATION,
      [
        work.segmentMidpoint[offset]!,
        work.segmentMidpoint[offset + 1]!,
        work.segmentMidpoint[offset + 2]!,
      ],
      subducting,
      upper,
      -1,
    );
    diagnostics.eventSubductionInitiationCount += 1;
  }
}

/**
 * Finds small / thin-sliver plates and merges each into its
 * longest-contact neighbour. One pass per step; plates that
 * became inactive during the pass are skipped.
 */
function smallPlateMerges(state: SimState): void {
  const { grid, fields, plates, config, work } = state;
  const capacity = plates.capacity;
  work.eventPlateArea.fill(0);
  work.eventPlateCellCount.fill(0);
  work.eventPlateBorderCount.fill(0);
  work.eventContactCount.fill(0);
  let totalArea = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = fields.plateId[cell]!;
    work.eventPlateArea[plate] =
      work.eventPlateArea[plate]! + grid.areas[cell]!;
    work.eventPlateCellCount[plate] = work.eventPlateCellCount[plate]! + 1;
    totalArea += grid.areas[cell]!;
    let borders = false;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbour = grid.neighborIndices[edge]!;
      const neighbourPlate = fields.plateId[neighbour]!;
      if (neighbourPlate !== plate) {
        borders = true;
        if (neighbour > cell) {
          const contact = plate * capacity + neighbourPlate;
          work.eventContactCount[contact] =
            work.eventContactCount[contact]! + 1;
          const reverse = neighbourPlate * capacity + plate;
          work.eventContactCount[reverse] =
            work.eventContactCount[reverse]! + 1;
        }
      }
    }
    if (borders) {
      work.eventPlateBorderCount[plate] =
        work.eventPlateBorderCount[plate]! + 1;
    }
  }

  // Distance (in cell steps) to the nearest foreign-plate
  // cell, for the thin-sliver test. Multi-source BFS from
  // border cells (distance 1 = borders another plate).
  const distance = work.bfsDistance;
  distance.fill(-1);
  let head = 0;
  let tail = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = fields.plateId[cell]!;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      if (fields.plateId[grid.neighborIndices[edge]!] !== plate) {
        distance[cell] = 1;
        work.bfsQueue[tail] = cell;
        tail += 1;
        break;
      }
    }
  }
  while (head < tail) {
    const cell = work.bfsQueue[head]!;
    head += 1;
    const plate = fields.plateId[cell]!;
    for (
      let edge = grid.neighborOffsets[cell]!;
      edge < grid.neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbour = grid.neighborIndices[edge]!;
      if (distance[neighbour] === -1 && fields.plateId[neighbour] === plate) {
        distance[neighbour] = distance[cell]! + 1;
        work.bfsQueue[tail] = neighbour;
        tail += 1;
      }
    }
  }
  const maxDistanceByPlate = new Int32Array(capacity);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = fields.plateId[cell]!;
    if (distance[cell]! > maxDistanceByPlate[plate]!) {
      maxDistanceByPlate[plate] = distance[cell]!;
    }
  }

  for (let plate = 0; plate < plates.count; plate += 1) {
    if (plates.active[plate] !== 1) continue;
    const cells = work.eventPlateCellCount[plate]!;
    if (cells === 0) continue;
    const areaFraction = work.eventPlateArea[plate]! / totalArea;
    const isSmall = areaFraction < config.smallPlateAreaFraction;
    const isThinSliver =
      cells >= config.thinSliverMinCells &&
      maxDistanceByPlate[plate]! <= config.thinSliverMaxDistanceCells &&
      work.eventPlateBorderCount[plate]! / cells >=
        config.thinSliverBorderFraction;
    if (!isSmall && !isThinSliver) continue;
    let neighbour = -1;
    let longest = 0;
    for (let other = 0; other < plates.count; other += 1) {
      if (other === plate || plates.active[other] !== 1) continue;
      const contact = work.eventContactCount[plate * capacity + other]!;
      if (contact > longest) {
        longest = contact;
        neighbour = other;
      }
    }
    if (neighbour >= 0) {
      mergeSmallPlate(state, plate, neighbour);
    }
  }
}

/**
 * Judges all discrete events for this step. The caller
 * reclassifies boundaries first (and again afterwards if a
 * merge changed plate ids).
 */
export function applyDiscreteEvents(state: SimState): void {
  const { config } = state;
  if (config.eventCollisionLockEnabled || config.eventSlabBreakoffEnabled) {
    const readyToLock = updateCollisionTimers(state);
    for (const [a, b] of readyToLock) {
      if (state.plates.active[a] !== 1 || state.plates.active[b] !== 1) {
        continue;
      }
      mergePlatesCollision(state, a, b);
    }
  }
  if (config.eventSmallPlateMergeEnabled) {
    smallPlateMerges(state);
  }
  if (config.eventSubductionInitiationEnabled) {
    subductionInitiation(state);
  }
}
