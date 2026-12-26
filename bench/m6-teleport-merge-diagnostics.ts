// M6 diagnostic (no behaviour change): continental
// "teleportation" and plate-merge frequency, measured on
// core direct execution (no Worker / playback).
//
// Per step this records, for continental crust samples alive
// before and after the step, the world-coordinate
// displacement versus the displacement expected from
// |omega| * dt, the continental-cell change, the events of
// the step and of the previous step (events fire at the end
// of a step, so a position jump caused by an event is
// visible in the next step's rotation), and the invariant
// mismatch |world - Q[plate] * local| at the end of the
// step (zero while sample world positions agree with their
// plate-local coordinates).
//
// Jump definition (diagnostic threshold, defined here):
// a continental sample jumps when
//   displacement > expected + 3 * cellSpacing
//   and displacement > 3 * expected,
// where expected = max(|omega| before, |omega| after) * dt
// * R for the sample's plate. Normal motion is at most
// |omega| * dt * R (attained only at the equator of the
// rotation), so the expected value is already a generous
// upper bound; 3 cell spacings of excess is far beyond
// resampling/assignment noise.
//
// For every collision lock, the contact state is captured
// just before the events section via sectionObserver: the
// observer re-runs classifyBoundary (idempotent; the events
// section runs it again on unchanged fields) and aggregates
// the continental-continental convergent segments per plate
// pair exactly as updateCollisionTimers does, plus contact
// length, v_n distribution, plate areas and omegas.
// --selfcheck verifies that the observer does not change
// the trajectory (event log and field checksum identical
// with and without it).
//
// Usage:
//   npx tsx bench/m6-teleport-merge-diagnostics.ts \
//     --n 6 --seed 1 --steps 320 [--collision-off] \
//     [--min-contact-km 2000] [--reference] \
//     [--image-steps 28,126] --out <dir> --label <name>
// --min-contact-km sets collisionLockMinContactKm (locking
// timer resets while the continental-continental contact is
// shorter). --reference runs the M5 reference configuration
// (generateReferenceInitialState + referenceProcessConfig,
// seed 1) instead of a generated initial state. The output
// also carries a metrics series every 20 steps: plate count,
// land %, sea level, cumulative sea-level clamp steps,
// area-weighted mean surface speed over continental /
// oceanic crust cells, and the 5.6a plate-speed maxima
// (continent-carrying = continental fraction >= 35%).
// --image-steps forces a before/after map pair at the given
// steps even when no jump is detected there (used to image
// the same steps before and after the ownership fix).
//   npx tsx bench/m6-teleport-merge-diagnostics.ts --selfcheck
// Writes <out>/<label>.json and PNG map pairs for the
// largest jump steps.

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
  generateReferenceInitialState,
  referenceProcessConfig,
} from '../src/core/init/index.ts';
import { classifyBoundary } from '../src/core/sim/boundary.ts';
import {
  BOUNDARY_CONVERGENT,
  CONVERGENCE_CONTINENTAL_CONTINENTAL,
  CRUST_CONTINENTAL,
  EVENT_COLLISION_LOCK,
  EVENT_CONTINENTAL_RIFT,
  EVENT_SLAB_BREAKOFF,
  EVENT_SMALL_PLATE_MERGE,
  EVENT_SUBDUCTION_INITIATION,
  createSimState,
  stepSimulation,
  type SimState,
} from '../src/core/sim.ts';

const EVENT_NAMES: Record<number, string> = {
  [EVENT_COLLISION_LOCK]: 'collision-lock',
  [EVENT_SLAB_BREAKOFF]: 'slab-breakoff',
  [EVENT_SMALL_PLATE_MERGE]: 'small-plate-merge',
  [EVENT_SUBDUCTION_INITIATION]: 'subduction-initiation',
  [EVENT_CONTINENTAL_RIFT]: 'continental-rift',
};

// Diagnostic thresholds (see header).
const JUMP_EXCESS_SPACINGS = 3;
const JUMP_RATIO = 3;
const IMAGE_MIN_JUMP_SAMPLES = 50;
const MAX_IMAGE_PAIRS = 3;

interface Options {
  n: number;
  seed: number;
  steps: number;
  collisionOff: boolean;
  minContactKm: number;
  reference: boolean;
  outDir: string;
  label: string;
  selfcheck: boolean;
  imageSteps: number[];
}

function readOptions(args: string[]): Options {
  const options: Options = {
    n: 6,
    seed: 1,
    steps: 320,
    collisionOff: false,
    minContactKm: 0,
    reference: false,
    outDir: '.',
    label: 'run',
    selfcheck: false,
    imageSteps: [],
  };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index]!;
    if (key === '--collision-off') {
      options.collisionOff = true;
    } else if (key === '--reference') {
      options.reference = true;
    } else if (key === '--selfcheck') {
      options.selfcheck = true;
    } else if (
      key === '--n' ||
      key === '--seed' ||
      key === '--steps' ||
      key === '--out' ||
      key === '--label' ||
      key === '--min-contact-km' ||
      key === '--image-steps'
    ) {
      const value = args[index + 1]!;
      index += 1;
      if (key === '--n') options.n = Number(value);
      else if (key === '--seed') options.seed = Number(value);
      else if (key === '--steps') options.steps = Number(value);
      else if (key === '--out') options.outDir = value;
      else if (key === '--label') options.label = value;
      else if (key === '--min-contact-km')
        options.minContactKm = Number(value);
      else
        options.imageSteps = value
          .split(',')
          .map((part) => Number(part))
          .filter((step) => Number.isInteger(step) && step > 0);
    } else {
      throw new Error(`Unknown argument: ${key}`);
    }
  }
  return options;
}

function angleKm(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  radiusKm: number,
): number {
  // Chord length: acos(dot) is ill-conditioned for small
  // angles (Float32 component quantisation alone gives
  // ~km-scale noise), the chord form is not.
  const dx = ax - bx;
  const dy = ay - by;
  const dz = az - bz;
  const chord = Math.sqrt(dx * dx + dy * dy + dz * dz);
  return 2 * Math.asin(Math.min(1, chord / 2)) * radiusKm;
}

/** Max surface speed of a plate, cm/yr. */
function omegaSpeedCmYr(state: SimState, plate: number): number {
  const { plates, config } = state;
  const offset = plate * 3;
  const magnitude = Math.hypot(
    plates.omega[offset]!,
    plates.omega[offset + 1]!,
    plates.omega[offset + 2]!,
  );
  return (magnitude * config.radiusKm) / config.kmPerMyrPerCmYr;
}

interface MismatchStats {
  maxKm: number;
  meanKm: number;
  countOverSpacing: number;
  continentalSamples: number;
}

/**
 * Invariant check: world should equal Q[plate] * local for
 * every alive sample. Measured over continental samples.
 */
function worldLocalMismatch(
  state: SimState,
  spacingKm: number,
): MismatchStats {
  const { samples, plates, config } = state;
  let maxKm = 0;
  let sumKm = 0;
  let countOverSpacing = 0;
  let continentalSamples = 0;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    if (samples.crustType[sample] !== CRUST_CONTINENTAL) continue;
    continentalSamples += 1;
    const offset = sample * 3;
    const lx = samples.local[offset]!;
    const ly = samples.local[offset + 1]!;
    const lz = samples.local[offset + 2]!;
    const q = samples.plate[sample]! * 4;
    const qx = plates.quaternion[q]!;
    const qy = plates.quaternion[q + 1]!;
    const qz = plates.quaternion[q + 2]!;
    const qw = plates.quaternion[q + 3]!;
    // v' = v + 2 * cross(q.xyz, cross(q.xyz, v) + qw * v)
    const cx = qy * lz - qz * ly + qw * lx;
    const cy = qz * lx - qx * lz + qw * ly;
    const cz = qx * ly - qy * lx + qw * lz;
    const px = lx + 2 * (qy * cz - qz * cy);
    const py = ly + 2 * (qz * cx - qx * cz);
    const pz = lz + 2 * (qx * cy - qy * cx);
    const km = angleKm(
      samples.world[offset]!,
      samples.world[offset + 1]!,
      samples.world[offset + 2]!,
      px,
      py,
      pz,
      config.radiusKm,
    );
    if (km > maxKm) maxKm = km;
    sumKm += km;
    if (km > spacingKm) countOverSpacing += 1;
  }
  return {
    maxKm,
    meanKm: continentalSamples > 0 ? sumKm / continentalSamples : 0,
    countOverSpacing,
    continentalSamples,
  };
}

interface PairContact {
  a: number;
  b: number;
  ccSegments: number;
  vnMean: number;
  vnMin: number;
  vnMax: number;
  vnBelowLockMax: number;
  allContactSegments: number;
  collisionAgeMyr: number;
  lockDurationMyr: number;
  omegaACmYr: number;
  omegaBCmYr: number;
  areaFractionA: number;
  areaFractionB: number;
  continentalFractionA: number;
  continentalFractionB: number;
  borderSegmentsA: number;
  borderSegmentsB: number;
}

interface PreEventSnapshot {
  pairs: Map<number, PairContact>;
}

/** Aggregates pair contacts exactly as the events section sees them. */
function capturePreEvent(state: SimState): PreEventSnapshot {
  classifyBoundary(state);
  const { grid, fields, plates, work, config } = state;
  const capacity = plates.capacity;
  const plateArea = new Float64Array(capacity);
  const plateContinental = new Float64Array(capacity);
  let totalArea = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = fields.plateId[cell]!;
    const area = grid.areas[cell]!;
    plateArea[plate] = plateArea[plate]! + area;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      plateContinental[plate] = plateContinental[plate]! + area;
    }
    totalArea += area;
  }
  const borderSegments = new Int32Array(capacity);
  interface Accum {
    cc: number;
    vnSum: number;
    vnMin: number;
    vnMax: number;
    vnBelow: number;
    all: number;
  }
  const accum = new Map<number, Accum>();
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    const plateI = work.segmentPlateI[segment]!;
    const plateJ = work.segmentPlateJ[segment]!;
    borderSegments[plateI] = borderSegments[plateI]! + 1;
    borderSegments[plateJ] = borderSegments[plateJ]! + 1;
    const a = Math.min(plateI, plateJ);
    const b = Math.max(plateI, plateJ);
    const key = a * capacity + b;
    let entry = accum.get(key);
    if (entry === undefined) {
      entry = {
        cc: 0,
        vnSum: 0,
        vnMin: Number.POSITIVE_INFINITY,
        vnMax: Number.NEGATIVE_INFINITY,
        vnBelow: 0,
        all: 0,
      };
      accum.set(key, entry);
    }
    entry.all += 1;
    if (
      work.segmentType[segment] === BOUNDARY_CONVERGENT &&
      work.segmentKind[segment] === CONVERGENCE_CONTINENTAL_CONTINENTAL
    ) {
      const vn = work.segmentVnCmYr[segment]!;
      entry.cc += 1;
      entry.vnSum += vn;
      if (vn < entry.vnMin) entry.vnMin = vn;
      if (vn > entry.vnMax) entry.vnMax = vn;
      if (vn < config.collisionLockVnMaxCmYr) entry.vnBelow += 1;
    }
  }
  const pairs = new Map<number, PairContact>();
  for (const [key, entry] of accum) {
    if (entry.cc === 0) continue;
    const a = Math.floor(key / capacity);
    const b = key % capacity;
    pairs.set(key, {
      a,
      b,
      ccSegments: entry.cc,
      vnMean: entry.vnSum / entry.cc,
      vnMin: entry.vnMin,
      vnMax: entry.vnMax,
      vnBelowLockMax: entry.vnBelow,
      allContactSegments: entry.all,
      collisionAgeMyr: state.collisionAgeMyr[key]!,
      lockDurationMyr: state.collisionLockDurationMyr[key]!,
      omegaACmYr: omegaSpeedCmYr(state, a),
      omegaBCmYr: omegaSpeedCmYr(state, b),
      areaFractionA: plateArea[a]! / totalArea,
      areaFractionB: plateArea[b]! / totalArea,
      continentalFractionA:
        plateArea[a]! > 0 ? plateContinental[a]! / plateArea[a]! : 0,
      continentalFractionB:
        plateArea[b]! > 0 ? plateContinental[b]! / plateArea[b]! : 0,
      borderSegmentsA: borderSegments[a]!,
      borderSegmentsB: borderSegments[b]!,
    });
  }
  return { pairs };
}

// --- Minimal PNG writer (diagnostic images only) ---

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c;
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function writePng(
  path: string,
  width: number,
  height: number,
  rgb: Uint8Array,
): void {
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    raw[y * (1 + width * 3)] = 0;
    raw.set(
      rgb.subarray(y * width * 3, (y + 1) * width * 3),
      y * (1 + width * 3) + 1,
    );
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type RGB
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  writeFileSync(path, png);
}

interface FieldSnapshot {
  crustType: Uint8Array;
  elevation: Float32Array;
  boundaryType: Uint8Array;
  seaLevelM: number;
}

function snapshotFields(state: SimState): FieldSnapshot {
  return {
    crustType: state.fields.crustType.slice(),
    elevation: state.fields.elevation.slice(),
    boundaryType: state.fields.boundaryType.slice(),
    seaLevelM: state.seaLevelM,
  };
}

/** Equirectangular splat map: crust type + elevation + boundaries. */
function renderMap(
  grid: SphereGrid,
  fields: FieldSnapshot,
  width: number,
  height: number,
  splatRadius: number,
): Uint8Array {
  const rgb = new Uint8Array(width * height * 3);
  for (let index = 0; index < width * height; index += 1) {
    rgb[index * 3] = 10;
    rgb[index * 3 + 1] = 32;
    rgb[index * 3 + 2] = 58;
  }
  const draw = (cell: number, r: number, g: number, b: number): void => {
    const offset = cell * 3;
    const x = grid.positions[offset]!;
    const y = grid.positions[offset + 1]!;
    const z = grid.positions[offset + 2]!;
    const lon = Math.atan2(y, x);
    const lat = Math.asin(Math.min(1, Math.max(-1, z)));
    const px = Math.floor(((lon + Math.PI) / (2 * Math.PI)) * width);
    const py = Math.floor(((Math.PI / 2 - lat) / Math.PI) * height);
    for (let dy = -splatRadius; dy <= splatRadius; dy += 1) {
      const yy = py + dy;
      if (yy < 0 || yy >= height) continue;
      for (let dx = -splatRadius; dx <= splatRadius; dx += 1) {
        if (dx * dx + dy * dy > splatRadius * splatRadius) continue;
        const xx = (px + dx + width) % width;
        const target = (yy * width + xx) * 3;
        rgb[target] = r;
        rgb[target + 1] = g;
        rgb[target + 2] = b;
      }
    }
  };
  // Oceanic crust first, then continental, then boundaries.
  for (let pass = 0; pass < 3; pass += 1) {
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const continental = fields.crustType[cell] === CRUST_CONTINENTAL;
      const elevation = fields.elevation[cell]!;
      const land = elevation > fields.seaLevelM;
      if (pass === 0 && continental) continue;
      if (pass === 1 && !continental) continue;
      if (pass === 2 && fields.boundaryType[cell] === 0) continue;
      if (pass === 2) {
        draw(cell, 180, 60, 60);
      } else if (!continental) {
        const depth = Math.min(1, Math.max(0, -elevation / 6000));
        draw(
          cell,
          Math.round(42 - 24 * depth),
          Math.round(110 - 62 * depth),
          Math.round(165 - 72 * depth),
        );
      } else if (land) {
        const high = Math.min(1, Math.max(0, elevation / 3000));
        draw(
          cell,
          Math.round(74 + 127 * high),
          Math.round(154 + 26 * high),
          Math.round(79 - 25 * high),
        );
      } else {
        draw(cell, 138, 122, 74);
      }
    }
  }
  return rgb;
}

// --- Main run ---

interface EventRecord {
  step: number;
  type: string;
  plateA: number;
  plateB: number;
  plateNew: number;
}

interface MetricsSnapshot {
  step: number;
  plates: number;
  landPct: number;
  continentalPct: number;
  seaLevelM: number;
  clampSteps: number;
  meanSpeedContinentalCmYr: number;
  meanSpeedOceanicCmYr: number;
  continentCarryingMaxCmYr: number;
  oceanicMaxCmYr: number;
}

/**
 * Land/sea-level/speed snapshot. Mean speeds are the
 * area-weighted surface speed |omega x r| over cells of
 * each crust type; the maxima follow the 5.6a definition
 * (continent-carrying plate = continental fraction >= 35%).
 */
function snapshotMetrics(state: SimState): MetricsSnapshot {
  const { grid, fields, plates, config } = state;
  const plateArea = new Float64Array(plates.capacity);
  const plateContinental = new Float64Array(plates.capacity);
  let totalArea = 0;
  let landArea = 0;
  let continentalArea = 0;
  let speedSumContinental = 0;
  let speedSumOceanic = 0;
  let areaOceanic = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const area = grid.areas[cell]!;
    const plate = fields.plateId[cell]!;
    totalArea += area;
    plateArea[plate] = plateArea[plate]! + area;
    if (fields.elevation[cell]! > state.seaLevelM) landArea += area;
    const offset = plate * 3;
    const wx = plates.omega[offset]!;
    const wy = plates.omega[offset + 1]!;
    const wz = plates.omega[offset + 2]!;
    const rx = grid.positions[cell * 3]!;
    const ry = grid.positions[cell * 3 + 1]!;
    const rz = grid.positions[cell * 3 + 2]!;
    const vx = wy * rz - wz * ry;
    const vy = wz * rx - wx * rz;
    const vz = wx * ry - wy * rx;
    const speedCmYr =
      (Math.sqrt(vx * vx + vy * vy + vz * vz) * config.radiusKm) /
      config.kmPerMyrPerCmYr;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      continentalArea += area;
      plateContinental[plate] = plateContinental[plate]! + area;
      speedSumContinental += speedCmYr * area;
    } else {
      areaOceanic += area;
      speedSumOceanic += speedCmYr * area;
    }
  }
  let continentCarryingMax = 0;
  let oceanicMax = 0;
  for (let plate = 0; plate < plates.count; plate += 1) {
    if (plates.active[plate] !== 1 || plateArea[plate] === 0) continue;
    const fraction = plateContinental[plate]! / plateArea[plate]!;
    const speed = omegaSpeedCmYr(state, plate);
    if (fraction >= 0.35) {
      continentCarryingMax = Math.max(continentCarryingMax, speed);
    } else {
      oceanicMax = Math.max(oceanicMax, speed);
    }
  }
  return {
    step: state.step,
    plates: plates.activeCount,
    landPct: (landArea / totalArea) * 100,
    continentalPct: (continentalArea / totalArea) * 100,
    seaLevelM: state.seaLevelM,
    clampSteps: state.diagnostics.seaLevelClampedCount,
    meanSpeedContinentalCmYr:
      continentalArea > 0 ? speedSumContinental / continentalArea : 0,
    meanSpeedOceanicCmYr:
      areaOceanic > 0 ? speedSumOceanic / areaOceanic : 0,
    continentCarryingMaxCmYr: continentCarryingMax,
    oceanicMaxCmYr: oceanicMax,
  };
}

function runDiagnostic(options: Options): Record<string, unknown> {
  const startedAt = Date.now();
  const grid = createSphereGrid(options.n);
  const initial = options.reference
    ? generateReferenceInitialState(grid)
    : generateInitialState(
        grid,
        DEFAULT_INITIAL_GENERATION_CONFIG,
        options.seed,
      );
  const state = createSimState(
    initial,
    grid,
    {
      ...(options.reference ? referenceProcessConfig() : {}),
      ...(options.collisionOff
        ? { eventCollisionLockEnabled: false }
        : {}),
      collisionLockMinContactKm: options.minContactKm,
    },
    options.seed,
  );
  const { config, samples, plates } = state;
  const spacingKm = grid.meanSpacing * config.radiusKm;
  const capacity = plates.capacity;
  const lastPreEventSection = config.erosionEnabled
    ? 'elevationAfterErosion'
    : 'isostasy';
  let preEvent: PreEventSnapshot = { pairs: new Map() };
  state.sectionObserver = (observed, section) => {
    if (section === lastPreEventSection) {
      preEvent = capturePreEvent(observed);
    }
  };

  mkdirSync(options.outDir, { recursive: true });

  // Track initial continental samples for travel distance.
  // A sample slot deleted and re-added is a different sample.
  // Identity across a step is judged in the displacement
  // loop: local coordinates unchanged, or changed exactly by
  // the ownership conversion local = Q[new]^-1 * prevWorld.
  // (originTimeMyr alone is not an identity: interpolated
  // gap fills inherit the source sample's origin time.)
  const tracked = new Map<
    number,
    { x: number; y: number; z: number; originTimeMyr: number }
  >();
  const travelPathKm = new Map<number, number>();
  const travelPathExclJumpKm = new Map<number, number>();
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    if (samples.crustType[sample] !== CRUST_CONTINENTAL) continue;
    const offset = sample * 3;
    tracked.set(sample, {
      x: samples.world[offset]!,
      y: samples.world[offset + 1]!,
      z: samples.world[offset + 2]!,
      originTimeMyr: samples.originTimeMyr[sample]!,
    });
    travelPathKm.set(sample, 0);
    travelPathExclJumpKm.set(sample, 0);
  }

  const plateSeries: [number, number][] = [[0, plates.activeCount]];
  const metricsSeries: MetricsSnapshot[] = [snapshotMetrics(state)];
  const events: EventRecord[] = [];
  const jumpSteps: Record<string, unknown>[] = [];
  const topSteps: Record<string, unknown>[] = [];
  const lockDetails: Record<string, unknown>[] = [];
  const images: Record<string, unknown>[] = [];
  const guardSkipped = {
    merge: 0,
    collision: 0,
    capacity: 0,
    tinyPlatesCreated: 0,
  };
  let prevEvents: EventRecord[] = [];
  let prevMismatch = worldLocalMismatch(state, spacingKm);
  let prevFields = snapshotFields(state);
  let imagePairsSaved = 0;
  let largestImagedJumpKm = 0;

  for (let step = 1; step <= options.steps; step += 1) {
    const prevWorld = samples.world.slice();
    const prevLocal = samples.local.slice();
    const prevOriginTime = samples.originTimeMyr.slice();
    const prevAlive = samples.alive.slice();
    const prevPlate = samples.plate.slice();
    const prevCrust = samples.crustType.slice();
    const prevOmega = plates.omega.slice();
    const prevFieldCrust = state.fields.crustType.slice();
    const prevFieldElevation = state.fields.elevation.slice();
    const prevSeaLevelM = state.seaLevelM;
    const eventLogBefore = state.eventLog.count;

    stepSimulation(state);

    // Events fired at the end of this step.
    const stepEvents: EventRecord[] = [];
    for (
      let index = eventLogBefore;
      index < state.eventLog.count;
      index += 1
    ) {
      const record: EventRecord = {
        step,
        type: EVENT_NAMES[state.eventLog.type[index]!] ?? 'unknown',
        plateA: state.eventLog.plateA[index]!,
        plateB: state.eventLog.plateB[index]!,
        plateNew: state.eventLog.plateNew[index]!,
      };
      stepEvents.push(record);
      events.push(record);
      if (record.type === 'collision-lock') {
        const a = Math.min(record.plateA, record.plateB);
        const b = Math.max(record.plateA, record.plateB);
        const contact = preEvent.pairs.get(a * capacity + b);
        lockDetails.push({
          step,
          plateA: record.plateA,
          plateB: record.plateB,
          plateNew: record.plateNew,
          contact:
            contact === undefined
              ? null
              : {
                  ...contact,
                  contactKm: contact.ccSegments * spacingKm,
                  contactFractionOfSmallerBorder:
                    contact.ccSegments /
                    Math.min(
                      contact.borderSegmentsA,
                      contact.borderSegmentsB,
                    ),
                  // Timer values after this step's update.
                  collisionAgeAfterMyr:
                    contact.collisionAgeMyr + config.dtMyr,
                  lockDurationAfterMyr:
                    contact.lockDurationMyr + config.dtMyr,
                },
          omegaAfterCmYr: omegaSpeedCmYr(state, record.plateNew),
        });
      }
    }
    guardSkipped.merge += state.diagnostics.eventMergeGuardSkippedCount;
    guardSkipped.collision +=
      state.diagnostics.eventCollisionGuardSkippedCount;
    guardSkipped.capacity += state.diagnostics.eventCapacitySkippedCount;
    guardSkipped.tinyPlatesCreated +=
      state.diagnostics.eventTinyPlateCreatedCount;

    // Continental sample displacement this step.
    const displacements: number[] = [];
    let jumpSamples = 0;
    let maxDispKm = 0;
    let maxExpectedKm = 0;
    let sumDispKm = 0;
    for (let index = 0; index < samples.aliveCount; index += 1) {
      const sample = samples.aliveList[index]!;
      if (prevAlive[sample] !== 1 || prevCrust[sample] !== CRUST_CONTINENTAL) {
        tracked.delete(sample);
        continue;
      }
      const offset = sample * 3;
      // Slot deleted and re-added within the step: a
      // different sample, not a moved one. Its local
      // coordinates change without the plate-change
      // conversion explaining the change: a genuine ownership
      // change sets local = Q[new]^-1 * prevWorld (and the
      // pre-fix bug left local untouched, which also passes
      // this identity check and shows up as a jump below).
      const localChanged =
        Math.abs(samples.local[offset]! - prevLocal[offset]!) > 1e-6 ||
        Math.abs(samples.local[offset + 1]! - prevLocal[offset + 1]!) >
          1e-6 ||
        Math.abs(samples.local[offset + 2]! - prevLocal[offset + 2]!) > 1e-6;
      if (localChanged) {
        let converted = false;
        if (samples.plate[sample] !== prevPlate[sample]) {
          const q = samples.plate[sample]! * 4;
          const qx = -plates.quaternion[q]!;
          const qy = -plates.quaternion[q + 1]!;
          const qz = -plates.quaternion[q + 2]!;
          const qw = plates.quaternion[q + 3]!;
          const wx = prevWorld[offset]!;
          const wy = prevWorld[offset + 1]!;
          const wz = prevWorld[offset + 2]!;
          const cx = qy * wz - qz * wy + qw * wx;
          const cy = qz * wx - qx * wz + qw * wy;
          const cz = qx * wy - qy * wx + qw * wz;
          converted =
            angleKm(
              wx + 2 * (qy * cz - qz * cy),
              wy + 2 * (qz * cx - qx * cz),
              wz + 2 * (qx * cy - qy * cx),
              samples.local[offset]!,
              samples.local[offset + 1]!,
              samples.local[offset + 2]!,
              config.radiusKm,
            ) < spacingKm;
        }
        if (!converted) {
          tracked.delete(sample);
          continue;
        }
      }
      if (samples.originTimeMyr[sample] !== prevOriginTime[sample]) {
        tracked.delete(sample);
        continue;
      }
      const dispKm = angleKm(
        prevWorld[offset]!,
        prevWorld[offset + 1]!,
        prevWorld[offset + 2]!,
        samples.world[offset]!,
        samples.world[offset + 1]!,
        samples.world[offset + 2]!,
        config.radiusKm,
      );
      const omegaBefore = Math.hypot(
        prevOmega[prevPlate[sample]! * 3]!,
        prevOmega[prevPlate[sample]! * 3 + 1]!,
        prevOmega[prevPlate[sample]! * 3 + 2]!,
      );
      const plateNow = samples.plate[sample]!;
      const omegaAfter = Math.hypot(
        plates.omega[plateNow * 3]!,
        plates.omega[plateNow * 3 + 1]!,
        plates.omega[plateNow * 3 + 2]!,
      );
      const expectedKm =
        Math.max(omegaBefore, omegaAfter) * config.dtMyr * config.radiusKm;
      displacements.push(dispKm);
      sumDispKm += dispKm;
      if (dispKm > maxDispKm) maxDispKm = dispKm;
      if (expectedKm > maxExpectedKm) maxExpectedKm = expectedKm;
      const jumped =
        dispKm > expectedKm + JUMP_EXCESS_SPACINGS * spacingKm &&
        dispKm > JUMP_RATIO * expectedKm;
      if (jumped) jumpSamples += 1;
      const trackedStart = tracked.get(sample);
      if (
        trackedStart !== undefined &&
        samples.originTimeMyr[sample] !== trackedStart.originTimeMyr
      ) {
        tracked.delete(sample); // slot reused earlier
      } else if (trackedStart !== undefined) {
        travelPathKm.set(sample, travelPathKm.get(sample)! + dispKm);
        if (!jumped) {
          travelPathExclJumpKm.set(
            sample,
            travelPathExclJumpKm.get(sample)! + dispKm,
          );
        }
      }
    }
    displacements.sort((x, y) => x - y);
    const p99DispKm =
      displacements.length > 0
        ? displacements[
            Math.min(
              displacements.length - 1,
              Math.floor(displacements.length * 0.99),
            )
          ]!
        : 0;

    // Continental / land cell change.
    let continentalSymDiff = 0;
    let continentalCells = 0;
    let landSymDiff = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const before = prevFieldCrust[cell] === CRUST_CONTINENTAL;
      const after = state.fields.crustType[cell] === CRUST_CONTINENTAL;
      if (before !== after) continentalSymDiff += 1;
      if (after) continentalCells += 1;
      const landBefore = prevFieldElevation[cell]! > prevSeaLevelM;
      const landAfter = state.fields.elevation[cell]! > state.seaLevelM;
      if (landBefore !== landAfter) landSymDiff += 1;
    }

    const mismatch = worldLocalMismatch(state, spacingKm);
    const stepRecord: Record<string, unknown> = {
      step,
      activePlates: plates.activeCount,
      continentalSamples: displacements.length,
      jumpSamples,
      maxDispKm,
      p99DispKm,
      meanDispKm:
        displacements.length > 0 ? sumDispKm / displacements.length : 0,
      maxExpectedKm,
      continentalCellSymDiff: continentalSymDiff,
      continentalCells,
      landCellSymDiff: landSymDiff,
      resampleStep:
        config.resampleIntervalSteps > 0 &&
        step % config.resampleIntervalSteps === 0,
      eventsPrevStep: prevEvents,
      eventsThisStep: stepEvents,
      mismatchPrevEnd: prevMismatch,
      mismatchThisEnd: mismatch,
    };
    if (jumpSamples > 0) jumpSteps.push(stepRecord);
    topSteps.push(stepRecord);
    topSteps.sort(
      (x, y) => (y['maxDispKm'] as number) - (x['maxDispKm'] as number),
    );
    if (topSteps.length > 15) topSteps.length = 15;

    // Map pair for large jumps (previous end-of-step fields
    // versus this end-of-step fields).
    if (
      options.imageSteps.includes(step) ||
      (jumpSamples >= IMAGE_MIN_JUMP_SAMPLES &&
        imagePairsSaved < MAX_IMAGE_PAIRS &&
        maxDispKm > largestImagedJumpKm * 1.5)
    ) {
      const width = 1440;
      const height = 720;
      const splatRadius = options.n <= 6 ? 3 : 2;
      const beforeName = `${options.label}-step${step}-before.png`;
      const afterName = `${options.label}-step${step}-after.png`;
      writePng(
        join(options.outDir, beforeName),
        width,
        height,
        renderMap(grid, prevFields, width, height, splatRadius),
      );
      writePng(
        join(options.outDir, afterName),
        width,
        height,
        renderMap(grid, snapshotFields(state), width, height, splatRadius),
      );
      images.push({
        step,
        jumpSamples,
        maxDispKm,
        before: beforeName,
        after: afterName,
        eventsPrevStep: prevEvents,
      });
      imagePairsSaved += 1;
      largestImagedJumpKm = maxDispKm;
    }

    if (step % 10 === 0 || step === options.steps) {
      plateSeries.push([step, plates.activeCount]);
    }
    if (step % 20 === 0 || step === options.steps) {
      metricsSeries.push(snapshotMetrics(state));
    }
    prevEvents = stepEvents;
    prevMismatch = mismatch;
    prevFields = snapshotFields(state);
  }

  // Travel summary over tracked samples still alive.
  let trackedAlive = 0;
  let pathSum = 0;
  let pathExclSum = 0;
  let netSum = 0;
  for (const [sample, start] of tracked) {
    if (samples.alive[sample] !== 1) continue;
    if (samples.originTimeMyr[sample] !== start.originTimeMyr) {
      continue; // slot was reused: not the tracked sample
    }
    trackedAlive += 1;
    pathSum += travelPathKm.get(sample)!;
    pathExclSum += travelPathExclJumpKm.get(sample)!;
    const offset = sample * 3;
    netSum += angleKm(
      start.x,
      start.y,
      start.z,
      samples.world[offset]!,
      samples.world[offset + 1]!,
      samples.world[offset + 2]!,
      config.radiusKm,
    );
  }

  let continentalArea = 0;
  let landArea = 0;
  let totalArea = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const area = grid.areas[cell]!;
    totalArea += area;
    if (state.fields.crustType[cell] === CRUST_CONTINENTAL) {
      continentalArea += area;
    }
    if (state.fields.elevation[cell]! > state.seaLevelM) {
      landArea += area;
    }
  }

  const eventCounts: Record<string, number> = {};
  for (const event of events) {
    eventCounts[event.type] = (eventCounts[event.type] ?? 0) + 1;
  }

  return {
    label: options.label,
    n: options.n,
    seed: options.seed,
    steps: options.steps,
    collisionLockEnabled: !options.collisionOff,
    collisionLockMinContactKm: options.minContactKm,
    reference: options.reference,
    spacingKm,
    dtMyr: config.dtMyr,
    radiusKm: config.radiusKm,
    jumpDefinition: `disp > expected + ${JUMP_EXCESS_SPACINGS}*spacing and disp > ${JUMP_RATIO}*expected`,
    initialActivePlates: plateSeries[0]![1],
    finalActivePlates: plates.activeCount,
    plateSeries,
    metricsSeries,
    eventCounts,
    events,
    guardSkipped,
    jumpStepCount: jumpSteps.length,
    jumpSteps,
    topStepsByMaxDisp: topSteps,
    lockDetails,
    images,
    travel: {
      trackedInitial: tracked.size,
      trackedAlive,
      meanPathKm: trackedAlive > 0 ? pathSum / trackedAlive : 0,
      meanPathExclJumpKm:
        trackedAlive > 0 ? pathExclSum / trackedAlive : 0,
      meanNetKm: trackedAlive > 0 ? netSum / trackedAlive : 0,
    },
    final: {
      continentalAreaFraction: continentalArea / totalArea,
      landAreaFraction: landArea / totalArea,
      seaLevelM: state.seaLevelM,
      seaLevelClampedSteps: state.diagnostics.seaLevelClampedCount,
    },
    elapsedSec: (Date.now() - startedAt) / 1000,
  };
}

/** Observer must not change the trajectory. */
function selfcheck(): void {
  const run = (withObserver: boolean): string => {
    const grid = createSphereGrid(5);
    const initial = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      1,
    );
    const state = createSimState(initial, grid, {}, 1);
    if (withObserver) {
      const section = state.config.erosionEnabled
        ? 'elevationAfterErosion'
        : 'isostasy';
      state.sectionObserver = (observed, name) => {
        if (name === section) capturePreEvent(observed);
      };
    }
    for (let step = 0; step < 80; step += 1) stepSimulation(state);
    let checksum = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      checksum +=
        state.fields.plateId[cell]! * 31 +
        state.fields.crustType[cell]! * 7 +
        state.fields.elevation[cell]!;
    }
    const log: string[] = [];
    for (let index = 0; index < state.eventLog.count; index += 1) {
      log.push(
        `${state.eventLog.timeMyr[index]}:${state.eventLog.type[index]}:` +
          `${state.eventLog.plateA[index]},${state.eventLog.plateB[index]}` +
          `->${state.eventLog.plateNew[index]}`,
      );
    }
    return `${checksum}|${state.plates.activeCount}|${log.join(';')}`;
  };
  const without = run(false);
  const withObserver = run(true);
  console.log(`selfcheck without observer: ${without}`);
  console.log(`selfcheck with observer:    ${withObserver}`);
  console.log(
    without === withObserver
      ? 'selfcheck OK: observer does not change the trajectory'
      : 'selfcheck FAILED: observer changes the trajectory',
  );
  if (without !== withObserver) process.exitCode = 1;
}

const options = readOptions(process.argv.slice(2));
if (options.selfcheck) {
  selfcheck();
} else {
  const result = runDiagnostic(options);
  mkdirSync(options.outDir, { recursive: true });
  const path = join(options.outDir, `${options.label}.json`);
  writeFileSync(path, JSON.stringify(result, null, 1));
  console.log(
    `${options.label}: plates ${result['initialActivePlates']} -> ` +
      `${result['finalActivePlates']}, events ` +
      `${JSON.stringify(result['eventCounts'])}, jump steps ` +
      `${result['jumpStepCount']}, elapsed ` +
      `${(result['elapsedSec'] as number).toFixed(1)}s -> ${path}`,
  );
}
