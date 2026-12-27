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
    config.eventSubductionInitiationEnabled ||
    config.eventContinentalRiftEnabled
  );
}

/**
 * Effective plate count for the merge guard (stage (4)
 * fix): active plates with at least smallPlateAreaFraction
 * of the globe area. Tiny plates do not count, so cleaning
 * them up is never blocked by the guard.
 */
export function effectivePlateCount(state: SimState): number {
  const { grid, fields, plates, config, work } = state;
  const areas = work.eventPlateArea;
  areas.fill(0);
  let totalArea = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    areas[fields.plateId[cell]!] =
      areas[fields.plateId[cell]!]! + grid.areas[cell]!;
    totalArea += grid.areas[cell]!;
  }
  let count = 0;
  for (let plate = 0; plate < plates.count; plate += 1) {
    if (
      plates.active[plate] === 1 &&
      areas[plate]! / totalArea >= config.smallPlateAreaFraction
    ) {
      count += 1;
    }
  }
  return count;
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
 * Moves one sample to a new plate, converting its local
 * coordinates into the new plate's rotation frame:
 * local_new = Q[to]^-1 * world. The sample's world position
 * is unchanged by the ownership change, so the invariant
 * world == Q[plate] * local that rotatePlates relies on
 * keeps holding across merges and splits. (Without the
 * conversion the next rotation interprets the old frame's
 * local coordinates in the new frame and the sample
 * teleports by the old plate's accumulated rotation.)
 * Every sample ownership change in this module goes
 * through here; samples are otherwise only created by
 * addSample, which computes local from world the same way.
 */
function reassignSamplePlate(
  state: SimState,
  sample: number,
  to: number,
): void {
  const { samples, plates } = state;
  const offset = sample * 3;
  const wx = samples.world[offset]!;
  const wy = samples.world[offset + 1]!;
  const wz = samples.world[offset + 2]!;
  // Conjugate quaternion (inverse rotation), [x, y, z, w].
  const q = to * 4;
  const qx = -plates.quaternion[q]!;
  const qy = -plates.quaternion[q + 1]!;
  const qz = -plates.quaternion[q + 2]!;
  const qw = plates.quaternion[q + 3]!;
  const cx = qy * wz - qz * wy + qw * wx;
  const cy = qz * wx - qx * wz + qw * wy;
  const cz = qx * wy - qy * wx + qw * wz;
  samples.local[offset] = wx + 2 * (qy * cz - qz * cy);
  samples.local[offset + 1] = wy + 2 * (qz * cx - qx * cz);
  samples.local[offset + 2] = wz + 2 * (qx * cy - qy * cx);
  samples.plate[sample] = to;
}

/**
 * Resets a fresh plate slot's rotation to the identity,
 * including the derived rotation matrix, so the matrix is
 * never left as zeros between the event that creates the
 * plate and the next rotatePlates call (addSample reads
 * the matrix to compute a new sample's local coordinates).
 */
function resetPlateRotation(state: SimState, plate: number): void {
  const { plates } = state;
  plates.quaternion[plate * 4] = 0;
  plates.quaternion[plate * 4 + 1] = 0;
  plates.quaternion[plate * 4 + 2] = 0;
  plates.quaternion[plate * 4 + 3] = 1;
  const m = plate * 9;
  for (let index = 0; index < 9; index += 1) {
    plates.rotationMatrix[m + index] = index % 4 === 0 ? 1 : 0;
  }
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
  const fromA = from[0]!;
  const fromB = from.length > 1 ? from[1]! : -1;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = fields.plateId[cell]!;
    if (plate === fromA || plate === fromB) {
      fields.plateId[cell] = to;
    }
  }
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    const plate = samples.plate[sample]!;
    if (plate === fromA || plate === fromB) {
      reassignSamplePlate(state, sample, to);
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
  // Guard (stage (4) fix): only collision locking is
  // guarded, and only effective (>= 0.1% area) plates count.
  if (effectivePlateCount(state) <= config.minPlateCount) {
    diagnostics.eventMergeGuardSkippedCount += 1;
    diagnostics.eventCollisionGuardSkippedCount += 1;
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
  resetPlateRotation(state, newId);
  // Motion lock vs discrete events (M7-C2 decision): the
  // lock fixes omega = omega0 against force balance; it is
  // not immunity from events. A collision-locked merger
  // stays locked only when both parents were locked (the
  // merged omega becomes its omega0); with one unlocked
  // parent the merged plate follows force balance again.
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
  const { diagnostics } = state;
  // Small-plate cleanup is exempt from the guard (stage (4)
  // fix): a tiny plate merges away even at MIN_PLATE_COUNT.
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
  const { config, grid, work, plates, diagnostics } = state;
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
      // Contact length: continental-continental convergent
      // segment count times mean cell spacing (the M6 merge
      // diagnostics definition). Below the minimum contact
      // the locking timer does not advance and resets to 0.
      const contactKm = segments * grid.meanSpacing * config.radiusKm;
      if (
        meanVn < config.collisionLockVnMaxCmYr &&
        contactKm >= config.collisionLockMinContactKm
      ) {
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
 *
 * M5.5 performance: when the segment list still describes the
 * current fields (no collision merge earlier in this events
 * section), contact counts and border cells come from the
 * segments, which are exactly the inter-plate edges, instead
 * of a neighbour scan over every cell. The thin-sliver test
 * only needs to know whether every cell of a plate lies
 * within thinSliverMaxDistanceCells steps of a border cell,
 * so the distance BFS is capped at that depth and counts
 * reached cells per plate instead of labelling the whole
 * sphere. Both give the same judgement as the full scans:
 * a plate with a border cell has every cell reachable from
 * its border cells, and a plate without one covers the
 * sphere (maximum distance 0 in the old labelling).
 */
function smallPlateMerges(state: SimState, segmentsCurrent: boolean): void {
  const { grid, fields, plates, config, work } = state;
  const capacity = plates.capacity;
  const plateId = fields.plateId;
  const areas = grid.areas;
  const plateArea = work.eventPlateArea;
  const plateCellCount = work.eventPlateCellCount;
  const plateBorderCount = work.eventPlateBorderCount;
  const contactCount = work.eventContactCount;
  const reachedCount = work.eventPlateReachedCount;
  plateArea.fill(0);
  plateCellCount.fill(0);
  plateBorderCount.fill(0);
  contactCount.fill(0);
  reachedCount.fill(0);
  let totalArea = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = plateId[cell]!;
    plateArea[plate] = plateArea[plate]! + areas[cell]!;
    plateCellCount[plate] = plateCellCount[plate]! + 1;
    totalArea += areas[cell]!;
  }

  // Border cells are collected into bfsQueue (the BFS seed
  // list below), each once, via the generation stamp.
  work.bfsGeneration += 1;
  if (work.bfsGeneration >= 0x7fff_ffff) {
    work.bfsVisitedStamp.fill(0);
    work.bfsGeneration = 1;
  }
  const generation = work.bfsGeneration;
  const stamp = work.bfsVisitedStamp;
  const queue = work.bfsQueue;
  let tail = 0;
  if (segmentsCurrent) {
    const segmentPlateI = work.segmentPlateI;
    const segmentPlateJ = work.segmentPlateJ;
    const segmentCellI = work.segmentCellI;
    const segmentCellJ = work.segmentCellJ;
    for (let segment = 0; segment < work.segmentCount; segment += 1) {
      const plateI = segmentPlateI[segment]!;
      const plateJ = segmentPlateJ[segment]!;
      const contact = plateI * capacity + plateJ;
      contactCount[contact] = contactCount[contact]! + 1;
      const reverse = plateJ * capacity + plateI;
      contactCount[reverse] = contactCount[reverse]! + 1;
      const cellI = segmentCellI[segment]!;
      if (stamp[cellI] !== generation) {
        stamp[cellI] = generation;
        plateBorderCount[plateI] = plateBorderCount[plateI]! + 1;
        queue[tail] = cellI;
        tail += 1;
      }
      const cellJ = segmentCellJ[segment]!;
      if (stamp[cellJ] !== generation) {
        stamp[cellJ] = generation;
        plateBorderCount[plateJ] = plateBorderCount[plateJ]! + 1;
        queue[tail] = cellJ;
        tail += 1;
      }
    }
  } else {
    // Segments are stale (a collision merge changed plate ids
    // earlier in this section): scan the fields directly.
    const neighborOffsets = grid.neighborOffsets;
    const neighborIndices = grid.neighborIndices;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const plate = plateId[cell]!;
      let borders = false;
      for (
        let edge = neighborOffsets[cell]!;
        edge < neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbour = neighborIndices[edge]!;
        const neighbourPlate = plateId[neighbour]!;
        if (neighbourPlate !== plate) {
          borders = true;
          if (neighbour > cell) {
            const contact = plate * capacity + neighbourPlate;
            contactCount[contact] = contactCount[contact]! + 1;
            const reverse = neighbourPlate * capacity + plate;
            contactCount[reverse] = contactCount[reverse]! + 1;
          }
        }
      }
      if (borders) {
        stamp[cell] = generation;
        plateBorderCount[plate] = plateBorderCount[plate]! + 1;
        queue[tail] = cell;
        tail += 1;
      }
    }
  }

  // Capped multi-source BFS from the border cells (distance 1
  // = borders another plate), counting per plate the cells
  // reached within the thin-sliver distance cap.
  const maxDistance = config.thinSliverMaxDistanceCells;
  const distance = work.bfsDistance;
  const neighborOffsets = grid.neighborOffsets;
  const neighborIndices = grid.neighborIndices;
  for (let index = 0; index < tail; index += 1) {
    const cell = queue[index]!;
    distance[cell] = 1;
    const plate = plateId[cell]!;
    reachedCount[plate] = reachedCount[plate]! + 1;
  }
  let head = 0;
  while (head < tail) {
    const cell = queue[head]!;
    head += 1;
    const cellDistance = distance[cell]!;
    if (cellDistance >= maxDistance) {
      continue;
    }
    const plate = plateId[cell]!;
    for (
      let edge = neighborOffsets[cell]!;
      edge < neighborOffsets[cell + 1]!;
      edge += 1
    ) {
      const neighbour = neighborIndices[edge]!;
      if (stamp[neighbour] !== generation && plateId[neighbour] === plate) {
        stamp[neighbour] = generation;
        distance[neighbour] = cellDistance + 1;
        reachedCount[plate] = reachedCount[plate]! + 1;
        queue[tail] = neighbour;
        tail += 1;
      }
    }
  }

  for (let plate = 0; plate < plates.count; plate += 1) {
    if (plates.active[plate] !== 1) continue;
    const cells = plateCellCount[plate]!;
    if (cells === 0) continue;
    const areaFraction = plateArea[plate]! / totalArea;
    const isSmall = areaFraction < config.smallPlateAreaFraction;
    const withinDistance =
      plateBorderCount[plate] === 0
        ? maxDistance >= 0
        : maxDistance >= 1 && reachedCount[plate] === cells;
    const isThinSliver =
      cells >= config.thinSliverMinCells &&
      withinDistance &&
      plateBorderCount[plate]! / cells >= config.thinSliverBorderFraction;
    if (!isSmall && !isThinSliver) continue;
    let neighbour = -1;
    let longest = 0;
    for (let other = 0; other < plates.count; other += 1) {
      if (other === plate || plates.active[other] !== 1) continue;
      const contact = contactCount[plate * capacity + other]!;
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

export interface RiftSplitResult {
  plateA: number;
  plateB: number;
  /** Continent centroid the split line passes near. */
  midpoint: [number, number, number];
  /** Split-plane normal; separation is along this at midpoint. */
  normal: [number, number, number];
  /** Split-line direction at the midpoint. */
  lineDirection: [number, number, number];
  lengthKm: number;
}

type Vec3 = [number, number, number];

function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function normalize(v: Vec3): Vec3 {
  const norm = Math.hypot(v[0], v[1], v[2]);
  return norm === 0 ? [1, 0, 0] : [v[0] / norm, v[1] / norm, v[2] / norm];
}

/**
 * Splits a plate along a noise-distorted great circle
 * through near its continent centroid (stage (4), spec
 * 5.4). Both sides get fresh ids; the parent is
 * deactivated. Separation: at the midpoint (continent
 * centroid c) the split line runs along t = n x c, where n
 * is the split-plane normal (n perpendicular to c, so n is
 * tangent at c and perpendicular to the line). Each new
 * plate gets the parent omega plus/minus the rotation
 * delta = (c x v) / R with v = +/- separation speed along
 * n, so at c their surface velocities differ by exactly
 * twice the separation speed, perpendicular to the line.
 * Returns null when capacity or geometry prevents a split.
 */
export function splitPlateContinentalRift(
  state: SimState,
  parent: number,
): RiftSplitResult | null {
  const { grid, fields, samples, plates, config, diagnostics } = state;
  if (plates.count + 2 > plates.capacity) {
    diagnostics.eventRiftCapacitySkippedCount += 1;
    diagnostics.eventCapacitySkippedCount += 1;
    return null;
  }
  // Continent centroid of the parent plate.
  let cx = 0;
  let cy = 0;
  let cz = 0;
  let continentalArea = 0;
  let totalArea = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    totalArea += grid.areas[cell]!;
    if (fields.plateId[cell] === parent && fields.crustType[cell] === 1) {
      const area = grid.areas[cell]!;
      continentalArea += area;
      cx += area * grid.positions[cell * 3]!;
      cy += area * grid.positions[cell * 3 + 1]!;
      cz += area * grid.positions[cell * 3 + 2]!;
    }
  }
  if (continentalArea === 0) return null;
  const centroid = normalize([cx, cy, cz]);
  // Tangent basis at the centroid.
  const reference: Vec3 = Math.abs(centroid[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = normalize(cross(reference, centroid));
  const v = cross(centroid, u);
  const spacingKm = grid.meanSpacing * config.radiusKm;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const azimuth = state.eventRng.nextFloat() * 2 * Math.PI;
    const normal: Vec3 = [
      Math.cos(azimuth) * u[0] + Math.sin(azimuth) * v[0],
      Math.cos(azimuth) * u[1] + Math.sin(azimuth) * v[1],
      Math.cos(azimuth) * u[2] + Math.sin(azimuth) * v[2],
    ];
    const phases = [
      state.eventRng.nextFloat() * 2 * Math.PI,
      state.eventRng.nextFloat() * 2 * Math.PI,
      state.eventRng.nextFloat() * 2 * Math.PI,
    ];
    const signedDistance = (cell: number): number => {
      const x = grid.positions[cell * 3]!;
      const y = grid.positions[cell * 3 + 1]!;
      const z = grid.positions[cell * 3 + 2]!;
      const theta = Math.atan2(
        x * v[0] + y * v[1] + z * v[2],
        x * u[0] + y * u[1] + z * u[2],
      );
      const noise =
        (config.riftSplitNoiseAmplitude / 3) *
        (Math.sin(2 * theta + phases[0]!) +
          Math.sin(3 * theta + phases[1]!) +
          Math.sin(5 * theta + phases[2]!));
      return x * normal[0] + y * normal[1] + z * normal[2] + noise;
    };
    let areaA = 0;
    let areaB = 0;
    let boundaryPairs = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (fields.plateId[cell] !== parent) continue;
      const side = signedDistance(cell) >= 0;
      if (side) areaA += grid.areas[cell]!;
      else areaB += grid.areas[cell]!;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbour = grid.neighborIndices[edge]!;
        if (neighbour <= cell) continue;
        if (fields.plateId[neighbour] !== parent) continue;
        if (signedDistance(neighbour) >= 0 !== side) {
          boundaryPairs += 1;
        }
      }
    }
    const lengthKm = boundaryPairs * spacingKm;
    if (lengthKm < config.riftMinSplitLengthKm) continue;
    if (
      areaA / totalArea < config.riftMinSideAreaFraction ||
      areaB / totalArea < config.riftMinSideAreaFraction
    ) {
      continue;
    }

    const plateA = plates.count;
    const plateB = plates.count + 1;
    plates.count += 2;
    const separationKmPerMyr =
      config.riftSeparationSpeedCmYr * config.kmPerMyrPerCmYr;
    const velocity: Vec3 = [
      normal[0] * separationKmPerMyr,
      normal[1] * separationKmPerMyr,
      normal[2] * separationKmPerMyr,
    ];
    const delta = cross(centroid, velocity);
    for (let axis = 0; axis < 3; axis += 1) {
      delta[axis] = delta[axis]! / config.radiusKm;
    }
    for (const [plate, sign] of [
      [plateA, 1],
      [plateB, -1],
    ] as const) {
      plates.id[plate] = plate;
      plates.active[plate] = 1;
      plates.activeCount += 1;
      resetPlateRotation(state, plate);
      // Rift children inherit the parent's motion lock,
      // with omega0 = parent omega +/- separation delta
      // (M7-C2 decision, see collision lock above).
      plates.velocityLocked[plate] = plates.velocityLocked[parent]!;
      state.riftStagnationMyr[plate] = 0;
      for (let axis = 0; axis < 3; axis += 1) {
        const omega = plates.omega[parent * 3 + axis]! + sign * delta[axis]!;
        plates.omega[plate * 3 + axis] = omega;
        plates.omega0[plate * 3 + axis] = omega;
      }
    }
    // Transfer subduction flags to both children.
    const capacity = plates.capacity;
    for (let other = 0; other < plates.count; other += 1) {
      if (other === parent || other === plateA || other === plateB) {
        continue;
      }
      for (const child of [plateA, plateB]) {
        if (state.subductionFlags[parent * capacity + other] === 1) {
          state.subductionFlags[child * capacity + other] = 1;
        }
        if (state.subductionFlags[other * capacity + parent] === 1) {
          state.subductionFlags[other * capacity + child] = 1;
        }
      }
    }
    for (let other = 0; other < capacity; other += 1) {
      state.subductionFlags[parent * capacity + other] = 0;
      state.subductionFlags[other * capacity + parent] = 0;
      const pair = pairIndex(capacity, parent, other);
      state.collisionAgeMyr[pair] = 0;
      state.collisionLockDurationMyr[pair] = 0;
      state.slabBreakoffDone[pair] = 0;
    }
    // The split boundary qualifies as a rift regardless of
    // the 3000 km length gate.
    state.riftQualifiedPairs[plateA * capacity + plateB] = 1;
    state.riftQualifiedPairs[plateB * capacity + plateA] = 1;

    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      if (fields.plateId[cell] === parent) {
        fields.plateId[cell] = signedDistance(cell) >= 0 ? plateA : plateB;
      }
    }
    for (let index = 0; index < samples.aliveCount; index += 1) {
      const sample = samples.aliveList[index]!;
      if (samples.plate[sample] !== parent) continue;
      const cell = samples.cell[sample]!;
      // Samples without a cell follow their world position
      // side via the nearest-cell fallback: use cell when
      // present, else assign by world signed distance.
      if (cell >= 0) {
        reassignSamplePlate(
          state,
          sample,
          signedDistance(cell) >= 0 ? plateA : plateB,
        );
      } else {
        const offset = sample * 3;
        const dot =
          samples.world[offset]! * normal[0] +
          samples.world[offset + 1]! * normal[1] +
          samples.world[offset + 2]! * normal[2];
        reassignSamplePlate(state, sample, dot >= 0 ? plateA : plateB);
      }
    }
    plates.active[parent] = 0;
    plates.activeCount -= 1;
    state.riftStagnationMyr[parent] = 0;
    if (areaA / totalArea < config.smallPlateAreaFraction) {
      diagnostics.eventTinyPlateCreatedCount += 1;
    }
    if (areaB / totalArea < config.smallPlateAreaFraction) {
      diagnostics.eventTinyPlateCreatedCount += 1;
    }
    recordEvent(
      state,
      EVENT_CONTINENTAL_RIFT,
      centroid,
      parent,
      plateB,
      plateA,
    );
    diagnostics.eventRiftCount += 1;
    return {
      plateA,
      plateB,
      midpoint: centroid,
      normal,
      lineDirection: normalize(cross(normal, centroid)),
      lengthKm,
    };
  }
  return null;
}

/**
 * Continental rifting (stage (4)): plates with a high
 * continental fraction that have been slow for long split
 * with probability riftProbabilityPerMyr.
 */
function continentalRifting(state: SimState): void {
  const { grid, fields, plates, config, work } = state;
  work.eventPlateArea.fill(0);
  const continentalArea = work.eventPlateContinentalArea;
  continentalArea.fill(0);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = fields.plateId[cell]!;
    work.eventPlateArea[plate] =
      work.eventPlateArea[plate]! + grid.areas[cell]!;
    if (fields.crustType[cell] === 1) {
      continentalArea[plate] = continentalArea[plate]! + grid.areas[cell]!;
    }
  }
  const probability =
    1 - Math.exp(-config.riftProbabilityPerMyr * config.dtMyr);
  for (let plate = 0; plate < plates.count; plate += 1) {
    if (plates.active[plate] !== 1) continue;
    const area = work.eventPlateArea[plate]!;
    const fraction = area > 0 ? continentalArea[plate]! / area : 0;
    const offset = plate * 3;
    const speedCmYr =
      (Math.hypot(
        plates.omega[offset]!,
        plates.omega[offset + 1]!,
        plates.omega[offset + 2]!,
      ) *
        config.radiusKm) /
      config.kmPerMyrPerCmYr;
    if (
      fraction > config.riftContinentalAreaFractionMin &&
      speedCmYr < config.riftMaxSpeedCmYr
    ) {
      state.riftStagnationMyr[plate] =
        state.riftStagnationMyr[plate]! + config.dtMyr;
    } else {
      state.riftStagnationMyr[plate] = 0;
      continue;
    }
    if (
      state.riftStagnationMyr[plate]! >= config.riftStagnationDurationMyr &&
      state.eventRng.nextFloat() < probability
    ) {
      splitPlateContinentalRift(state, plate);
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
  let segmentsCurrent = true;
  if (config.eventCollisionLockEnabled || config.eventSlabBreakoffEnabled) {
    const readyToLock = updateCollisionTimers(state);
    for (const [a, b] of readyToLock) {
      if (state.plates.active[a] !== 1 || state.plates.active[b] !== 1) {
        continue;
      }
      if (mergePlatesCollision(state, a, b) >= 0) {
        segmentsCurrent = false;
      }
    }
  }
  if (config.eventSmallPlateMergeEnabled) {
    smallPlateMerges(state, segmentsCurrent);
  }
  if (config.eventSubductionInitiationEnabled) {
    subductionInitiation(state);
  }
  if (config.eventContinentalRiftEnabled) {
    continentalRifting(state);
  }
}
