// Checkpoints (spec 7.3, M6 stage B): capture and restore of
// every piece of SimState that can influence later steps, so
// resuming from a checkpoint reproduces the through-run bit
// for bit (spec 7.8b). The inventory below is the result of
// auditing each process module for reads of state written in
// an earlier step; docs/ARCHITECTURE.md carries the same list
// with the reasoning. In short:
//
// Saved (cross-step state):
// - step / timeMyr, the resolved process config, seaLevelM
//   and targetLandFraction (stage (7) sea level);
// - both RNG streams (simulation and events), including the
//   gaussian spare;
// - the plate table (count/activeCount and every slot below
//   count, inactive slots included: ids are never reused);
// - alive crust samples in aliveList order, plus the
//   aliveList / freeList sequences themselves (iteration and
//   slot-reuse order affect results). Dead slots are not
//   saved: addSample overwrites every field of a reused slot;
// - all world fields (assign re-derives most of them, but the
//   force balance at the start of a step reads the previous
//   step's final fields, and events rewrite plateId after the
//   last assign);
// - hotspots and their precomputed per-cell field addition /
//   near-cell flags (written only by initializeHotspots);
// - subduction flags, collision / lock timers, slab-breakoff
//   marks, rift stagnation timers, rift-qualified pairs and
//   the event log;
// - the previous step's boundary segments (the force balance
//   reads them before classifyBoundary runs again), sliced
//   to segmentCount, plus a tail of segmentKind /
//   segmentUpperPlate / segmentVnCmYr / segmentMidpoint up
//   to the largest segment index the stale convergence
//   candidates still reference (see below);
// - the convergence-distance buffers, stale values included
//   and deliberately not fixed: cells stamped by
//   buildConvergenceDistance but dropped from its BFS queue
//   (duplicate entries can overflow the queue) keep the
//   previous step's delta, and candidate sets are inherited
//   from a parent cell that may itself be missing from the
//   queue, so convergenceDelta* / convergenceCandidates /
//   convergenceCandidateDistSq are saved for every cell,
//   while boundaryDistanceKm / nearestConvergentSegment /
//   convergenceParent are only read for stamped cells and
//   are saved for those (with the stamp generation);
// - the segment adjacency / counts, sparsely (only indices
//   with a non-zero count): the partial finalize of gap-edge
//   segments in fillGaps smooths v_n over the adjacency left
//   by an earlier full finalize, stale entries included, so
//   this too is cross-step state and is saved as-is;
// - per-plate force work arrays (frame arrows and the
//   collision-merge resistance read them; they are small).
//
// Not saved (scratch, rewritten before any read each step;
// restore zeroes them so a dirty state cannot leak values):
// buckets, assign candidates and cellKind/cellSample/gap and
// overlap lists, majority-filter components, gap
// classification, segment buckets/adjacency/BFS, elevation
// base/smooth, resample sums, diffusion delta (also reused
// as rift opening), arc-volcano delta, erosion flow /
// deposition / write-back buffers, event pair/plate
// aggregates, the sea-level histogram, and every
// generation-stamp pair except convergence (each use
// increments the generation first, so resetting counter and
// stamps together is equivalent). Diagnostics are reset at
// the start of every step and are display-only between
// steps. The profiler and sectionObserver never affect
// results. The grid is immutable and shared; the climate
// provider is rebuilt from the saved config.

import { createClimateProvider } from '../climate.ts';
import type { RngState } from '../rng.ts';
import type { SimulationProcessConfig, SimState } from './state.ts';

export const CHECKPOINT_FORMAT_VERSION = 1;

const CHECKPOINT_MAGIC = 'TSIMCKPT';

/**
 * One captured checkpoint. Typed arrays are owned copies
 * (capture) or views into the deserialized buffer; restoring
 * copies out of them, so a checkpoint can be restored any
 * number of times.
 */
export interface CheckpointData {
  version: number;
  /** Grid subdivision n the checkpoint was captured on. */
  subdivision: number;
  cellCount: number;
  sampleCapacity: number;
  plateCapacity: number;
  eventLogCapacity: number;
  step: number;
  timeMyr: number;
  seaLevelM: number;
  targetLandFraction: number;
  config: SimulationProcessConfig;
  rngState: RngState;
  eventRngState: RngState;
  plateCount: number;
  plateActiveCount: number;
  plateId: Uint16Array;
  plateActive: Uint8Array;
  plateQuaternion: Float64Array;
  plateOmega: Float64Array;
  plateOmega0: Float64Array;
  plateVelocityLocked: Uint8Array;
  plateRotationMatrix: Float64Array;
  aliveCount: number;
  freeCount: number;
  /** Alive sample slot ids in aliveList order. */
  sampleAliveList: Int32Array;
  /** Free sample slot ids in freeList order (stack). */
  sampleFreeList: Int32Array;
  /** Per alive sample, in aliveList order (3 components). */
  sampleLocal: Float32Array;
  sampleWorld: Float32Array;
  samplePlate: Uint16Array;
  sampleCrustType: Uint8Array;
  sampleThickness: Float32Array;
  sampleAge: Float32Array;
  sampleVolcanic: Float32Array;
  sampleSediment: Float32Array;
  sampleOriginTimeMyr: Float32Array;
  sampleCell: Int32Array;
  fieldElevation: Float32Array;
  fieldPlateId: Uint16Array;
  fieldCrustType: Uint8Array;
  fieldThickness: Float32Array;
  fieldAge: Float32Array;
  fieldVolcanic: Float32Array;
  fieldSediment: Float32Array;
  fieldBoundaryType: Uint8Array;
  hotspotCount: number;
  hotspotPosition: Float64Array;
  hotspotStrength: Float64Array;
  hotspotFieldAdditionKm: Float64Array;
  hotspotNearCell: Uint8Array;
  subductionFlags: Uint8Array;
  collisionAgeMyr: Float32Array;
  collisionLockDurationMyr: Float32Array;
  slabBreakoffDone: Uint8Array;
  riftStagnationMyr: Float32Array;
  riftQualifiedPairs: Uint8Array;
  eventLogCount: number;
  eventLogOverflowCount: number;
  eventLogTimeMyr: Float64Array;
  eventLogType: Uint8Array;
  eventLogPosition: Float32Array;
  eventLogPlateA: Int32Array;
  eventLogPlateB: Int32Array;
  eventLogPlateNew: Int32Array;
  segmentCount: number;
  /**
   * Length of the segmentKind / segmentUpperPlate /
   * segmentVnCmYr / segmentMidpoint slices: at least
   * segmentCount, extended to cover stale convergence
   * candidate references.
   */
  segmentTailCount: number;
  segmentCellI: Int32Array;
  segmentCellJ: Int32Array;
  segmentPlateI: Int32Array;
  segmentPlateJ: Int32Array;
  segmentType: Uint8Array;
  segmentKind: Uint8Array;
  segmentVnCmYr: Float32Array;
  segmentMidpoint: Float32Array;
  segmentSmoothedNormal: Float32Array;
  segmentSubductingPlate: Int32Array;
  segmentUpperPlate: Int32Array;
  /** Segment indices with a non-zero adjacency count. */
  segmentAdjacencyIndices: Int32Array;
  /** Adjacency count per segmentAdjacencyIndices entry. */
  segmentAdjacencyCounts: Uint8Array;
  /** Flattened adjacency entries, counts in order. */
  segmentAdjacencyEntries: Int32Array;
  convergenceGeneration: number;
  /** Cells stamped by the latest buildConvergenceDistance. */
  convergenceCells: Int32Array;
  /** boundaryDistanceKm for convergenceCells, same order. */
  convergenceBoundaryDistanceKm: Float32Array;
  /** nearestConvergentSegment for convergenceCells. */
  convergenceNearestSegment: Int32Array;
  /** convergenceParent for convergenceCells. */
  convergenceParent: Int32Array;
  /** Full per-cell arrays; stale values are read (see header). */
  convergenceDeltaKm: Float32Array;
  convergenceDeltaKind: Uint8Array;
  convergenceDeltaUpperPlate: Int32Array;
  convergenceCandidates: Int32Array;
  convergenceCandidateDistSq: Float32Array;
  plateTorqueDrive: Float64Array;
  plateResistance: Float64Array;
  plateOmegaEq: Float64Array;
  plateForceByType: Float64Array;
  plateTorqueByType: Float64Array;
  plateOmegaTarget: Float64Array;
  /** Serialized size in bytes (budget accounting). */
  byteLength: number;
}

type CheckpointArray =
  Uint8Array | Uint16Array | Int32Array | Float32Array | Float64Array;

interface ArraySection {
  name: string;
  read: (data: CheckpointData) => CheckpointArray;
  write: (data: CheckpointData, array: CheckpointArray) => void;
  create: (
    buffer: ArrayBuffer,
    byteOffset: number,
    length: number,
  ) => CheckpointArray;
}

function section<T extends CheckpointArray>(
  name: string,
  read: (data: CheckpointData) => T,
  write: (data: CheckpointData, array: T) => void,
  create: (buffer: ArrayBuffer, byteOffset: number, length: number) => T,
): ArraySection {
  return {
    name,
    read,
    write: write as (data: CheckpointData, array: CheckpointArray) => void,
    create,
  };
}

const u8 = (buffer: ArrayBuffer, offset: number, length: number) =>
  new Uint8Array(buffer, offset, length);
const u16 = (buffer: ArrayBuffer, offset: number, length: number) =>
  new Uint16Array(buffer, offset, length);
const i32 = (buffer: ArrayBuffer, offset: number, length: number) =>
  new Int32Array(buffer, offset, length);
const f32 = (buffer: ArrayBuffer, offset: number, length: number) =>
  new Float32Array(buffer, offset, length);
const f64 = (buffer: ArrayBuffer, offset: number, length: number) =>
  new Float64Array(buffer, offset, length);

const ARRAY_SECTIONS: ArraySection[] = [
  section(
    'plateId',
    (d) => d.plateId,
    (d, a) => (d.plateId = a),
    u16,
  ),
  section(
    'plateActive',
    (d) => d.plateActive,
    (d, a) => (d.plateActive = a),
    u8,
  ),
  section(
    'plateQuaternion',
    (d) => d.plateQuaternion,
    (d, a) => (d.plateQuaternion = a),
    f64,
  ),
  section(
    'plateOmega',
    (d) => d.plateOmega,
    (d, a) => (d.plateOmega = a),
    f64,
  ),
  section(
    'plateOmega0',
    (d) => d.plateOmega0,
    (d, a) => (d.plateOmega0 = a),
    f64,
  ),
  section(
    'plateVelocityLocked',
    (d) => d.plateVelocityLocked,
    (d, a) => (d.plateVelocityLocked = a),
    u8,
  ),
  section(
    'plateRotationMatrix',
    (d) => d.plateRotationMatrix,
    (d, a) => (d.plateRotationMatrix = a),
    f64,
  ),
  section(
    'sampleAliveList',
    (d) => d.sampleAliveList,
    (d, a) => (d.sampleAliveList = a),
    i32,
  ),
  section(
    'sampleFreeList',
    (d) => d.sampleFreeList,
    (d, a) => (d.sampleFreeList = a),
    i32,
  ),
  section(
    'sampleLocal',
    (d) => d.sampleLocal,
    (d, a) => (d.sampleLocal = a),
    f32,
  ),
  section(
    'sampleWorld',
    (d) => d.sampleWorld,
    (d, a) => (d.sampleWorld = a),
    f32,
  ),
  section(
    'samplePlate',
    (d) => d.samplePlate,
    (d, a) => (d.samplePlate = a),
    u16,
  ),
  section(
    'sampleCrustType',
    (d) => d.sampleCrustType,
    (d, a) => (d.sampleCrustType = a),
    u8,
  ),
  section(
    'sampleThickness',
    (d) => d.sampleThickness,
    (d, a) => (d.sampleThickness = a),
    f32,
  ),
  section(
    'sampleAge',
    (d) => d.sampleAge,
    (d, a) => (d.sampleAge = a),
    f32,
  ),
  section(
    'sampleVolcanic',
    (d) => d.sampleVolcanic,
    (d, a) => (d.sampleVolcanic = a),
    f32,
  ),
  section(
    'sampleSediment',
    (d) => d.sampleSediment,
    (d, a) => (d.sampleSediment = a),
    f32,
  ),
  section(
    'sampleOriginTimeMyr',
    (d) => d.sampleOriginTimeMyr,
    (d, a) => (d.sampleOriginTimeMyr = a),
    f32,
  ),
  section(
    'sampleCell',
    (d) => d.sampleCell,
    (d, a) => (d.sampleCell = a),
    i32,
  ),
  section(
    'fieldElevation',
    (d) => d.fieldElevation,
    (d, a) => (d.fieldElevation = a),
    f32,
  ),
  section(
    'fieldPlateId',
    (d) => d.fieldPlateId,
    (d, a) => (d.fieldPlateId = a),
    u16,
  ),
  section(
    'fieldCrustType',
    (d) => d.fieldCrustType,
    (d, a) => (d.fieldCrustType = a),
    u8,
  ),
  section(
    'fieldThickness',
    (d) => d.fieldThickness,
    (d, a) => (d.fieldThickness = a),
    f32,
  ),
  section(
    'fieldAge',
    (d) => d.fieldAge,
    (d, a) => (d.fieldAge = a),
    f32,
  ),
  section(
    'fieldVolcanic',
    (d) => d.fieldVolcanic,
    (d, a) => (d.fieldVolcanic = a),
    f32,
  ),
  section(
    'fieldSediment',
    (d) => d.fieldSediment,
    (d, a) => (d.fieldSediment = a),
    f32,
  ),
  section(
    'fieldBoundaryType',
    (d) => d.fieldBoundaryType,
    (d, a) => (d.fieldBoundaryType = a),
    u8,
  ),
  section(
    'hotspotPosition',
    (d) => d.hotspotPosition,
    (d, a) => (d.hotspotPosition = a),
    f64,
  ),
  section(
    'hotspotStrength',
    (d) => d.hotspotStrength,
    (d, a) => (d.hotspotStrength = a),
    f64,
  ),
  section(
    'hotspotFieldAdditionKm',
    (d) => d.hotspotFieldAdditionKm,
    (d, a) => (d.hotspotFieldAdditionKm = a),
    f64,
  ),
  section(
    'hotspotNearCell',
    (d) => d.hotspotNearCell,
    (d, a) => (d.hotspotNearCell = a),
    u8,
  ),
  section(
    'subductionFlags',
    (d) => d.subductionFlags,
    (d, a) => (d.subductionFlags = a),
    u8,
  ),
  section(
    'collisionAgeMyr',
    (d) => d.collisionAgeMyr,
    (d, a) => (d.collisionAgeMyr = a),
    f32,
  ),
  section(
    'collisionLockDurationMyr',
    (d) => d.collisionLockDurationMyr,
    (d, a) => (d.collisionLockDurationMyr = a),
    f32,
  ),
  section(
    'slabBreakoffDone',
    (d) => d.slabBreakoffDone,
    (d, a) => (d.slabBreakoffDone = a),
    u8,
  ),
  section(
    'riftStagnationMyr',
    (d) => d.riftStagnationMyr,
    (d, a) => (d.riftStagnationMyr = a),
    f32,
  ),
  section(
    'riftQualifiedPairs',
    (d) => d.riftQualifiedPairs,
    (d, a) => (d.riftQualifiedPairs = a),
    u8,
  ),
  section(
    'eventLogTimeMyr',
    (d) => d.eventLogTimeMyr,
    (d, a) => (d.eventLogTimeMyr = a),
    f64,
  ),
  section(
    'eventLogType',
    (d) => d.eventLogType,
    (d, a) => (d.eventLogType = a),
    u8,
  ),
  section(
    'eventLogPosition',
    (d) => d.eventLogPosition,
    (d, a) => (d.eventLogPosition = a),
    f32,
  ),
  section(
    'eventLogPlateA',
    (d) => d.eventLogPlateA,
    (d, a) => (d.eventLogPlateA = a),
    i32,
  ),
  section(
    'eventLogPlateB',
    (d) => d.eventLogPlateB,
    (d, a) => (d.eventLogPlateB = a),
    i32,
  ),
  section(
    'eventLogPlateNew',
    (d) => d.eventLogPlateNew,
    (d, a) => (d.eventLogPlateNew = a),
    i32,
  ),
  section(
    'segmentCellI',
    (d) => d.segmentCellI,
    (d, a) => (d.segmentCellI = a),
    i32,
  ),
  section(
    'segmentCellJ',
    (d) => d.segmentCellJ,
    (d, a) => (d.segmentCellJ = a),
    i32,
  ),
  section(
    'segmentPlateI',
    (d) => d.segmentPlateI,
    (d, a) => (d.segmentPlateI = a),
    i32,
  ),
  section(
    'segmentPlateJ',
    (d) => d.segmentPlateJ,
    (d, a) => (d.segmentPlateJ = a),
    i32,
  ),
  section(
    'segmentType',
    (d) => d.segmentType,
    (d, a) => (d.segmentType = a),
    u8,
  ),
  section(
    'segmentKind',
    (d) => d.segmentKind,
    (d, a) => (d.segmentKind = a),
    u8,
  ),
  section(
    'segmentVnCmYr',
    (d) => d.segmentVnCmYr,
    (d, a) => (d.segmentVnCmYr = a),
    f32,
  ),
  section(
    'segmentMidpoint',
    (d) => d.segmentMidpoint,
    (d, a) => (d.segmentMidpoint = a),
    f32,
  ),
  section(
    'segmentSmoothedNormal',
    (d) => d.segmentSmoothedNormal,
    (d, a) => (d.segmentSmoothedNormal = a),
    f32,
  ),
  section(
    'segmentSubductingPlate',
    (d) => d.segmentSubductingPlate,
    (d, a) => (d.segmentSubductingPlate = a),
    i32,
  ),
  section(
    'segmentUpperPlate',
    (d) => d.segmentUpperPlate,
    (d, a) => (d.segmentUpperPlate = a),
    i32,
  ),
  section(
    'segmentAdjacencyIndices',
    (d) => d.segmentAdjacencyIndices,
    (d, a) => (d.segmentAdjacencyIndices = a),
    i32,
  ),
  section(
    'segmentAdjacencyCounts',
    (d) => d.segmentAdjacencyCounts,
    (d, a) => (d.segmentAdjacencyCounts = a),
    u8,
  ),
  section(
    'segmentAdjacencyEntries',
    (d) => d.segmentAdjacencyEntries,
    (d, a) => (d.segmentAdjacencyEntries = a),
    i32,
  ),
  section(
    'convergenceCells',
    (d) => d.convergenceCells,
    (d, a) => (d.convergenceCells = a),
    i32,
  ),
  section(
    'convergenceBoundaryDistanceKm',
    (d) => d.convergenceBoundaryDistanceKm,
    (d, a) => (d.convergenceBoundaryDistanceKm = a),
    f32,
  ),
  section(
    'convergenceNearestSegment',
    (d) => d.convergenceNearestSegment,
    (d, a) => (d.convergenceNearestSegment = a),
    i32,
  ),
  section(
    'convergenceParent',
    (d) => d.convergenceParent,
    (d, a) => (d.convergenceParent = a),
    i32,
  ),
  section(
    'convergenceDeltaKm',
    (d) => d.convergenceDeltaKm,
    (d, a) => (d.convergenceDeltaKm = a),
    f32,
  ),
  section(
    'convergenceDeltaKind',
    (d) => d.convergenceDeltaKind,
    (d, a) => (d.convergenceDeltaKind = a),
    u8,
  ),
  section(
    'convergenceDeltaUpperPlate',
    (d) => d.convergenceDeltaUpperPlate,
    (d, a) => (d.convergenceDeltaUpperPlate = a),
    i32,
  ),
  section(
    'convergenceCandidates',
    (d) => d.convergenceCandidates,
    (d, a) => (d.convergenceCandidates = a),
    i32,
  ),
  section(
    'convergenceCandidateDistSq',
    (d) => d.convergenceCandidateDistSq,
    (d, a) => (d.convergenceCandidateDistSq = a),
    f32,
  ),
  section(
    'plateTorqueDrive',
    (d) => d.plateTorqueDrive,
    (d, a) => (d.plateTorqueDrive = a),
    f64,
  ),
  section(
    'plateResistance',
    (d) => d.plateResistance,
    (d, a) => (d.plateResistance = a),
    f64,
  ),
  section(
    'plateOmegaEq',
    (d) => d.plateOmegaEq,
    (d, a) => (d.plateOmegaEq = a),
    f64,
  ),
  section(
    'plateForceByType',
    (d) => d.plateForceByType,
    (d, a) => (d.plateForceByType = a),
    f64,
  ),
  section(
    'plateTorqueByType',
    (d) => d.plateTorqueByType,
    (d, a) => (d.plateTorqueByType = a),
    f64,
  ),
  section(
    'plateOmegaTarget',
    (d) => d.plateOmegaTarget,
    (d, a) => (d.plateOmegaTarget = a),
    f64,
  ),
];

function cloneConfig(config: SimulationProcessConfig): SimulationProcessConfig {
  return JSON.parse(JSON.stringify(config)) as SimulationProcessConfig;
}

function align8(value: number): number {
  return Math.ceil(value / 8) * 8;
}

/** Exact serialized size of a checkpoint, header included. */
export function checkpointSerializedByteLength(data: CheckpointData): number {
  const headerBytes = checkpointHeaderBytes(data).length;
  let total = align8(16 + headerBytes);
  for (const entry of ARRAY_SECTIONS) {
    total = align8(total) + entry.read(data).byteLength;
  }
  return total;
}

// The header JSON is ASCII by construction (config keys,
// numbers, booleans and mode strings), so core needs no
// DOM text encoding API for serialization.
function encodeAscii(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code > 0x7f) {
      throw new RangeError('Checkpoint header is not ASCII');
    }
    bytes[index] = code;
  }
  return bytes;
}

function decodeAscii(bytes: Uint8Array): string {
  let text = '';
  for (let index = 0; index < bytes.length; index += 1) {
    text += String.fromCharCode(bytes[index]!);
  }
  return text;
}

function checkpointHeaderBytes(data: CheckpointData): Uint8Array {
  const header: Record<string, unknown> = { ...data };
  delete header.byteLength;
  for (const entry of ARRAY_SECTIONS) {
    header[entry.name] = entry.read(data).length;
  }
  return encodeAscii(JSON.stringify(header));
}

/** Captures every cross-step piece of state (see header). */
export function captureCheckpoint(state: SimState): CheckpointData {
  const { grid, config, fields, plates, samples, work } = state;
  const aliveCount = samples.aliveCount;
  const sampleLocal = new Float32Array(aliveCount * 3);
  const sampleWorld = new Float32Array(aliveCount * 3);
  const samplePlate = new Uint16Array(aliveCount);
  const sampleCrustType = new Uint8Array(aliveCount);
  const sampleThickness = new Float32Array(aliveCount);
  const sampleAge = new Float32Array(aliveCount);
  const sampleVolcanic = new Float32Array(aliveCount);
  const sampleSediment = new Float32Array(aliveCount);
  const sampleOriginTimeMyr = new Float32Array(aliveCount);
  const sampleCell = new Int32Array(aliveCount);
  for (let index = 0; index < aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    const from = sample * 3;
    const to = index * 3;
    sampleLocal[to] = samples.local[from]!;
    sampleLocal[to + 1] = samples.local[from + 1]!;
    sampleLocal[to + 2] = samples.local[from + 2]!;
    sampleWorld[to] = samples.world[from]!;
    sampleWorld[to + 1] = samples.world[from + 1]!;
    sampleWorld[to + 2] = samples.world[from + 2]!;
    samplePlate[index] = samples.plate[sample]!;
    sampleCrustType[index] = samples.crustType[sample]!;
    sampleThickness[index] = samples.thickness[sample]!;
    sampleAge[index] = samples.age[sample]!;
    sampleVolcanic[index] = samples.volcanic[sample]!;
    sampleSediment[index] = samples.sediment[sample]!;
    sampleOriginTimeMyr[index] = samples.originTimeMyr[sample]!;
    sampleCell[index] = samples.cell[sample]!;
  }

  // Stale convergence candidates can reference segment
  // indices from an earlier, longer segment list; the tail
  // keeps those entries readable after restore.
  let segmentTailCount = work.segmentCount;
  const candidates = work.convergenceCandidates;
  for (let index = 0; index < candidates.length; index += 1) {
    const segment = candidates[index]!;
    if (segment >= segmentTailCount) segmentTailCount = segment + 1;
  }
  // Sparse segment adjacency (see header): every index with
  // a non-zero count, which can extend past segmentCount
  // when an earlier classification was longer.
  const adjacencyIndices: number[] = [];
  const adjacencyCounts: number[] = [];
  const adjacencyEntries: number[] = [];
  for (
    let segment = 0;
    segment < work.segmentAdjacencyCount.length;
    segment += 1
  ) {
    const count = work.segmentAdjacencyCount[segment]!;
    if (count === 0) continue;
    adjacencyIndices.push(segment);
    adjacencyCounts.push(count);
    for (let index = 0; index < count; index += 1) {
      const other = work.segmentAdjacency[segment * 10 + index]!;
      adjacencyEntries.push(other);
      if (other >= segmentTailCount) segmentTailCount = other + 1;
    }
  }
  segmentTailCount = Math.min(segmentTailCount, work.segmentKind.length);

  const stampedCount = work.convergenceStampedCount;
  const convergenceCells = work.convergenceCells.slice(0, stampedCount);
  const convergenceBoundaryDistanceKm = new Float32Array(stampedCount);
  const convergenceNearestSegment = new Int32Array(stampedCount);
  const convergenceParent = new Int32Array(stampedCount);
  for (let index = 0; index < stampedCount; index += 1) {
    const cell = convergenceCells[index]!;
    convergenceBoundaryDistanceKm[index] = work.boundaryDistanceKm[cell]!;
    convergenceNearestSegment[index] = work.nearestConvergentSegment[cell]!;
    convergenceParent[index] = work.convergenceParent[cell]!;
  }

  const data: CheckpointData = {
    version: CHECKPOINT_FORMAT_VERSION,
    subdivision: grid.n,
    cellCount: grid.cellCount,
    sampleCapacity: samples.capacity,
    plateCapacity: plates.capacity,
    eventLogCapacity: state.eventLog.capacity,
    step: state.step,
    timeMyr: state.timeMyr,
    seaLevelM: state.seaLevelM,
    targetLandFraction: state.targetLandFraction,
    config: cloneConfig(config),
    rngState: state.rng.getState(),
    eventRngState: state.eventRng.getState(),
    plateCount: plates.count,
    plateActiveCount: plates.activeCount,
    plateId: plates.id.slice(0, plates.count),
    plateActive: plates.active.slice(0, plates.count),
    plateQuaternion: plates.quaternion.slice(0, plates.count * 4),
    plateOmega: plates.omega.slice(0, plates.count * 3),
    plateOmega0: plates.omega0.slice(0, plates.count * 3),
    plateVelocityLocked: plates.velocityLocked.slice(0, plates.count),
    plateRotationMatrix: plates.rotationMatrix.slice(0, plates.count * 9),
    aliveCount,
    freeCount: samples.freeCount,
    sampleAliveList: samples.aliveList.slice(0, aliveCount),
    sampleFreeList: samples.freeList.slice(0, samples.freeCount),
    sampleLocal,
    sampleWorld,
    samplePlate,
    sampleCrustType,
    sampleThickness,
    sampleAge,
    sampleVolcanic,
    sampleSediment,
    sampleOriginTimeMyr,
    sampleCell,
    fieldElevation: fields.elevation.slice(),
    fieldPlateId: fields.plateId.slice(),
    fieldCrustType: fields.crustType.slice(),
    fieldThickness: fields.thickness.slice(),
    fieldAge: fields.age.slice(),
    fieldVolcanic: fields.volcanic.slice(),
    fieldSediment: fields.sediment.slice(),
    fieldBoundaryType: fields.boundaryType.slice(),
    hotspotCount: state.hotspots.count,
    hotspotPosition: state.hotspots.position.slice(0, state.hotspots.count * 3),
    hotspotStrength: state.hotspots.strength.slice(0, state.hotspots.count),
    hotspotFieldAdditionKm: work.hotspotFieldAdditionKm.slice(),
    hotspotNearCell: work.hotspotNearCell.slice(),
    subductionFlags: state.subductionFlags.slice(),
    collisionAgeMyr: state.collisionAgeMyr.slice(),
    collisionLockDurationMyr: state.collisionLockDurationMyr.slice(),
    slabBreakoffDone: state.slabBreakoffDone.slice(),
    riftStagnationMyr: state.riftStagnationMyr.slice(),
    riftQualifiedPairs: state.riftQualifiedPairs.slice(),
    eventLogCount: state.eventLog.count,
    eventLogOverflowCount: state.eventLog.overflowCount,
    eventLogTimeMyr: state.eventLog.timeMyr.slice(0, state.eventLog.count),
    eventLogType: state.eventLog.type.slice(0, state.eventLog.count),
    eventLogPosition: state.eventLog.position.slice(
      0,
      state.eventLog.count * 3,
    ),
    eventLogPlateA: state.eventLog.plateA.slice(0, state.eventLog.count),
    eventLogPlateB: state.eventLog.plateB.slice(0, state.eventLog.count),
    eventLogPlateNew: state.eventLog.plateNew.slice(0, state.eventLog.count),
    segmentCount: work.segmentCount,
    segmentTailCount,
    segmentCellI: work.segmentCellI.slice(0, work.segmentCount),
    segmentCellJ: work.segmentCellJ.slice(0, work.segmentCount),
    segmentPlateI: work.segmentPlateI.slice(0, work.segmentCount),
    segmentPlateJ: work.segmentPlateJ.slice(0, work.segmentCount),
    segmentType: work.segmentType.slice(0, work.segmentCount),
    segmentKind: work.segmentKind.slice(0, segmentTailCount),
    segmentVnCmYr: work.segmentVnCmYr.slice(0, segmentTailCount),
    segmentMidpoint: work.segmentMidpoint.slice(0, segmentTailCount * 3),
    segmentSmoothedNormal: work.segmentSmoothedNormal.slice(
      0,
      work.segmentCount * 3,
    ),
    segmentSubductingPlate: work.segmentSubductingPlate.slice(
      0,
      work.segmentCount,
    ),
    segmentUpperPlate: work.segmentUpperPlate.slice(0, segmentTailCount),
    segmentAdjacencyIndices: new Int32Array(adjacencyIndices),
    segmentAdjacencyCounts: new Uint8Array(adjacencyCounts),
    segmentAdjacencyEntries: new Int32Array(adjacencyEntries),
    convergenceGeneration: work.convergenceGeneration,
    convergenceCells,
    convergenceBoundaryDistanceKm,
    convergenceNearestSegment,
    convergenceParent,
    convergenceDeltaKm: work.convergenceDeltaKm.slice(),
    convergenceDeltaKind: work.convergenceDeltaKind.slice(),
    convergenceDeltaUpperPlate: work.convergenceDeltaUpperPlate.slice(),
    convergenceCandidates: work.convergenceCandidates.slice(),
    convergenceCandidateDistSq: work.convergenceCandidateDistSq.slice(),
    plateTorqueDrive: work.plateTorqueDrive.slice(),
    plateResistance: work.plateResistance.slice(),
    plateOmegaEq: work.plateOmegaEq.slice(),
    plateForceByType: work.plateForceByType.slice(),
    plateTorqueByType: work.plateTorqueByType.slice(),
    plateOmegaTarget: work.plateOmegaTarget.slice(),
    byteLength: 0,
  };
  data.byteLength = checkpointSerializedByteLength(data);
  return data;
}

function requireLength(name: string, actual: number, expected: number): void {
  if (actual !== expected) {
    throw new RangeError(
      `Checkpoint ${name} has length ${actual}, expected ${expected}`,
    );
  }
}

/**
 * Restores a checkpoint into an existing state with the same
 * grid and structural capacities. Scratch buffers are zeroed
 * (see header), so the restored state continues exactly as
 * the captured one would have, even when the target state
 * had run past the checkpoint.
 */
export function restoreCheckpoint(state: SimState, data: CheckpointData): void {
  const { grid, fields, plates, samples, work } = state;
  if (data.version !== CHECKPOINT_FORMAT_VERSION) {
    throw new RangeError(`Unsupported checkpoint version ${data.version}`);
  }
  if (data.subdivision !== grid.n || data.cellCount !== grid.cellCount) {
    throw new RangeError(
      `Checkpoint grid n=${data.subdivision} does not match ` +
        `state grid n=${grid.n}`,
    );
  }
  if (data.sampleCapacity !== samples.capacity) {
    throw new RangeError('Checkpoint sample capacity does not match state');
  }
  if (data.plateCapacity !== plates.capacity) {
    throw new RangeError('Checkpoint plate capacity does not match state');
  }
  if (data.eventLogCapacity !== state.eventLog.capacity) {
    throw new RangeError('Checkpoint event log capacity does not match');
  }
  if (data.config.seaLevelHistogramBins !== work.seaLevelHistogram.length) {
    throw new RangeError(
      'Checkpoint sea-level histogram size does not match state',
    );
  }
  requireLength(
    'sampleAliveList',
    data.sampleAliveList.length,
    data.aliveCount,
  );
  requireLength('sampleFreeList', data.sampleFreeList.length, data.freeCount);
  requireLength('fieldElevation', data.fieldElevation.length, grid.cellCount);
  requireLength(
    'convergenceDeltaKm',
    data.convergenceDeltaKm.length,
    grid.cellCount,
  );
  requireLength(
    'convergenceCandidates',
    data.convergenceCandidates.length,
    grid.cellCount * 4,
  );
  if (data.segmentTailCount > work.segmentKind.length) {
    throw new RangeError('Checkpoint segment tail exceeds state capacity');
  }
  if (data.hotspotCount > state.hotspots.strength.length) {
    throw new RangeError('Checkpoint hotspot count exceeds state capacity');
  }

  // Zero every work buffer first; saved values are written
  // back below. cellAreaKm2 is a precomputed constant of the
  // grid and radius and is kept (recomputed for the restored
  // radius below).
  for (const value of Object.values(work)) {
    if (ArrayBuffer.isView(value)) {
      (value as Uint8Array).fill(0);
    }
  }
  work.gapCellCount = 0;
  work.overlapCellCount = 0;
  work.assignGeneration = 0;
  work.segmentCount = 0;
  work.segmentBfsGeneration = 0;
  work.convergenceGeneration = 0;
  work.convergenceStampedCount = 0;
  work.bfsGeneration = 0;
  work.flowOrderCount = 0;
  work.flowGeneration = 0;
  work.depositionGeneration = 0;
  work.composedElevationGeneration = 0;
  work.resampleNearestSample = -1;
  work.resampleNearestDistSq = Infinity;
  work.resampleNearestContinentalSample = -1;
  work.resampleNearestContinentalDistSq = Infinity;
  work.resampleFoundCount = 0;

  state.config = cloneConfig(data.config);
  state.climate = createClimateProvider(
    state.config.climateType,
    state.config.uniformPrecipitation,
    state.config.uniformTemperatureC,
  );
  state.step = data.step;
  state.timeMyr = data.timeMyr;
  state.seaLevelM = data.seaLevelM;
  state.targetLandFraction = data.targetLandFraction;
  state.rng.setState(data.rngState);
  state.eventRng.setState(data.eventRngState);

  plates.count = data.plateCount;
  plates.activeCount = data.plateActiveCount;
  plates.id.fill(0);
  plates.active.fill(0);
  plates.quaternion.fill(0);
  plates.omega.fill(0);
  plates.omega0.fill(0);
  plates.velocityLocked.fill(0);
  plates.rotationMatrix.fill(0);
  plates.id.set(data.plateId);
  plates.active.set(data.plateActive);
  plates.quaternion.set(data.plateQuaternion);
  plates.omega.set(data.plateOmega);
  plates.omega0.set(data.plateOmega0);
  plates.velocityLocked.set(data.plateVelocityLocked);
  plates.rotationMatrix.set(data.plateRotationMatrix);

  samples.aliveCount = data.aliveCount;
  samples.freeCount = data.freeCount;
  samples.local.fill(0);
  samples.world.fill(0);
  samples.plate.fill(0);
  samples.crustType.fill(0);
  samples.thickness.fill(0);
  samples.age.fill(0);
  samples.volcanic.fill(0);
  samples.sediment.fill(0);
  samples.originTimeMyr.fill(0);
  samples.cell.fill(0);
  samples.alive.fill(0);
  samples.aliveList.fill(0);
  samples.aliveIndex.fill(0);
  samples.freeList.fill(0);
  samples.aliveList.set(data.sampleAliveList);
  samples.freeList.set(data.sampleFreeList);
  for (let index = 0; index < data.aliveCount; index += 1) {
    const sample = data.sampleAliveList[index]!;
    const from = index * 3;
    const to = sample * 3;
    samples.local[to] = data.sampleLocal[from]!;
    samples.local[to + 1] = data.sampleLocal[from + 1]!;
    samples.local[to + 2] = data.sampleLocal[from + 2]!;
    samples.world[to] = data.sampleWorld[from]!;
    samples.world[to + 1] = data.sampleWorld[from + 1]!;
    samples.world[to + 2] = data.sampleWorld[from + 2]!;
    samples.plate[sample] = data.samplePlate[index]!;
    samples.crustType[sample] = data.sampleCrustType[index]!;
    samples.thickness[sample] = data.sampleThickness[index]!;
    samples.age[sample] = data.sampleAge[index]!;
    samples.volcanic[sample] = data.sampleVolcanic[index]!;
    samples.sediment[sample] = data.sampleSediment[index]!;
    samples.originTimeMyr[sample] = data.sampleOriginTimeMyr[index]!;
    samples.cell[sample] = data.sampleCell[index]!;
    samples.alive[sample] = 1;
    samples.aliveIndex[sample] = index;
  }

  fields.elevation.set(data.fieldElevation);
  fields.plateId.set(data.fieldPlateId);
  fields.crustType.set(data.fieldCrustType);
  fields.thickness.set(data.fieldThickness);
  fields.age.set(data.fieldAge);
  fields.volcanic.set(data.fieldVolcanic);
  fields.sediment.set(data.fieldSediment);
  fields.boundaryType.set(data.fieldBoundaryType);

  state.hotspots.count = data.hotspotCount;
  state.hotspots.position.fill(0);
  state.hotspots.strength.fill(0);
  state.hotspots.position.set(data.hotspotPosition);
  state.hotspots.strength.set(data.hotspotStrength);
  work.hotspotFieldAdditionKm.set(data.hotspotFieldAdditionKm);
  work.hotspotNearCell.set(data.hotspotNearCell);

  state.subductionFlags.set(data.subductionFlags);
  state.collisionAgeMyr.set(data.collisionAgeMyr);
  state.collisionLockDurationMyr.set(data.collisionLockDurationMyr);
  state.slabBreakoffDone.set(data.slabBreakoffDone);
  state.riftStagnationMyr.set(data.riftStagnationMyr);
  state.riftQualifiedPairs.set(data.riftQualifiedPairs);

  const log = state.eventLog;
  log.count = data.eventLogCount;
  log.overflowCount = data.eventLogOverflowCount;
  log.timeMyr.fill(0);
  log.type.fill(0);
  log.position.fill(0);
  log.plateA.fill(0);
  log.plateB.fill(0);
  log.plateNew.fill(0);
  log.timeMyr.set(data.eventLogTimeMyr);
  log.type.set(data.eventLogType);
  log.position.set(data.eventLogPosition);
  log.plateA.set(data.eventLogPlateA);
  log.plateB.set(data.eventLogPlateB);
  log.plateNew.set(data.eventLogPlateNew);

  work.segmentCount = data.segmentCount;
  work.segmentCellI.set(data.segmentCellI);
  work.segmentCellJ.set(data.segmentCellJ);
  work.segmentPlateI.set(data.segmentPlateI);
  work.segmentPlateJ.set(data.segmentPlateJ);
  work.segmentType.set(data.segmentType);
  work.segmentKind.set(data.segmentKind);
  work.segmentVnCmYr.set(data.segmentVnCmYr);
  work.segmentMidpoint.set(data.segmentMidpoint);
  work.segmentSmoothedNormal.set(data.segmentSmoothedNormal);
  work.segmentSubductingPlate.set(data.segmentSubductingPlate);
  work.segmentUpperPlate.set(data.segmentUpperPlate);
  {
    let entryOffset = 0;
    for (
      let index = 0;
      index < data.segmentAdjacencyIndices.length;
      index += 1
    ) {
      const segment = data.segmentAdjacencyIndices[index]!;
      const count = data.segmentAdjacencyCounts[index]!;
      work.segmentAdjacencyCount[segment] = count;
      for (let slot = 0; slot < count; slot += 1) {
        work.segmentAdjacency[segment * 10 + slot] =
          data.segmentAdjacencyEntries[entryOffset]!;
        entryOffset += 1;
      }
    }
  }

  work.convergenceGeneration = data.convergenceGeneration;
  work.convergenceStampedCount = data.convergenceCells.length;
  work.convergenceCells.set(data.convergenceCells);
  for (let index = 0; index < data.convergenceCells.length; index += 1) {
    const cell = data.convergenceCells[index]!;
    work.convergenceStamp[cell] = data.convergenceGeneration;
    work.boundaryDistanceKm[cell] = data.convergenceBoundaryDistanceKm[index]!;
    work.nearestConvergentSegment[cell] =
      data.convergenceNearestSegment[index]!;
    work.convergenceParent[cell] = data.convergenceParent[index]!;
  }
  work.convergenceDeltaKm.set(data.convergenceDeltaKm);
  work.convergenceDeltaKind.set(data.convergenceDeltaKind);
  work.convergenceDeltaUpperPlate.set(data.convergenceDeltaUpperPlate);
  work.convergenceCandidates.set(data.convergenceCandidates);
  work.convergenceCandidateDistSq.set(data.convergenceCandidateDistSq);

  work.plateTorqueDrive.set(data.plateTorqueDrive);
  work.plateResistance.set(data.plateResistance);
  work.plateOmegaEq.set(data.plateOmegaEq);
  work.plateForceByType.set(data.plateForceByType);
  work.plateTorqueByType.set(data.plateTorqueByType);
  work.plateOmegaTarget.set(data.plateOmegaTarget);

  // cellAreaKm2 = areas * radiusKm^2, as in createSimState.
  const radiusSq = state.config.radiusKm * state.config.radiusKm;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    work.cellAreaKm2[cell] = grid.areas[cell]! * radiusSq;
  }
}

/**
 * Serializes a checkpoint into one transferable buffer:
 * magic + header length + JSON header (scalars, config, RNG
 * states, array lengths), then each array 8-byte aligned.
 */
export function serializeCheckpoint(data: CheckpointData): ArrayBuffer {
  const headerBytes = checkpointHeaderBytes(data);
  const buffer = new ArrayBuffer(checkpointSerializedByteLength(data));
  const bytes = new Uint8Array(buffer);
  bytes.set(encodeAscii(CHECKPOINT_MAGIC), 0);
  new DataView(buffer).setUint32(8, headerBytes.length, true);
  bytes.set(headerBytes, 16);
  let offset = align8(16 + headerBytes.length);
  for (const entry of ARRAY_SECTIONS) {
    const array = entry.read(data);
    bytes.set(
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength),
      offset,
    );
    offset = align8(offset + array.byteLength);
  }
  return buffer;
}

/** Inverse of serializeCheckpoint; arrays view into the buffer. */
export function deserializeCheckpoint(buffer: ArrayBuffer): CheckpointData {
  if (buffer.byteLength < 16) {
    throw new RangeError('Checkpoint buffer is too small');
  }
  const bytes = new Uint8Array(buffer);
  const magic = decodeAscii(bytes.subarray(0, 8));
  if (magic !== CHECKPOINT_MAGIC) {
    throw new RangeError('Not a terrainsim checkpoint buffer');
  }
  const headerLength = new DataView(buffer).getUint32(8, true);
  if (16 + headerLength > buffer.byteLength) {
    throw new RangeError('Checkpoint header exceeds the buffer');
  }
  const header = JSON.parse(
    decodeAscii(bytes.subarray(16, 16 + headerLength)),
  ) as Record<string, unknown>;
  const data = header as unknown as CheckpointData;
  if (data.version !== CHECKPOINT_FORMAT_VERSION) {
    throw new RangeError(
      `Unsupported checkpoint version ${String(data.version)}`,
    );
  }
  let offset = align8(16 + headerLength);
  for (const entry of ARRAY_SECTIONS) {
    const length = header[entry.name];
    if (!Number.isInteger(length) || (length as number) < 0) {
      throw new RangeError(`Checkpoint section ${entry.name} is invalid`);
    }
    const array = entry.create(buffer, offset, length as number);
    if (offset + array.byteLength > buffer.byteLength) {
      throw new RangeError(`Checkpoint section ${entry.name} is truncated`);
    }
    entry.write(data, array);
    offset = align8(offset + array.byteLength);
  }
  data.byteLength = buffer.byteLength;
  return data;
}

const FNV_OFFSET = 14695981039346656037n;
const FNV_PRIME = 1099511628211n;
const MASK_64 = (1n << 64n) - 1n;

function hashBytes(hash: bigint, bytes: Uint8Array): bigint {
  let result = hash;
  for (let index = 0; index < bytes.length; index += 1) {
    result ^= BigInt(bytes[index]!);
    result = (result * FNV_PRIME) & MASK_64;
  }
  return result;
}

/**
 * FNV-1a 64-bit hash over the complete checkpoint contents
 * (every cross-step value; see header), for resume-equality
 * checks. Two states with the same hash continue identically
 * under the same config edits.
 */
export function hashCheckpoint(data: CheckpointData): string {
  let hash = FNV_OFFSET;
  hash = hashBytes(hash, checkpointHeaderBytes(data));
  for (const entry of ARRAY_SECTIONS) {
    const array = entry.read(data);
    hash = hashBytes(
      hash,
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength),
    );
  }
  return hash.toString(16).padStart(16, '0');
}

/** Hash of a live state's complete cross-step contents. */
export function hashSimState(state: SimState): string {
  return hashCheckpoint(captureCheckpoint(state));
}
