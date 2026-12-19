// M4 confirmation diagnostics (behaviour-neutral): elevation
// breakdown of the highest cells, sediment distribution and
// location, erosion/deposition sample write-back accounting,
// hotspot quantitative checks, and deposition bypass totals.
// Usage: npx tsx bench/m4-diagnostics.ts [--quick]
// Default runs n=6 seeds 1-3 x 300 steps and n=7 seed
// 3009679196 x 300 steps; --quick shortens to 30 steps for a
// smoke check. Output is JSON. This script only reads state
// (plus the diagnostic counters in diagnostics.ts); it does
// not change simulation behaviour or golden hashes.

import { createSphereGrid, type SphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  CRUST_CONTINENTAL,
  CRUST_OCEANIC,
  createSimState,
  stepSimulation,
  type SimInitInput,
  type SimState,
} from '../src/core/sim.ts';

const RADIUS_KM = 6371;
const quick = process.argv.includes('--quick');
const STEPS = quick ? 30 : 300;

function makeWorld(n: number, seed: number): SimState {
  const grid = createSphereGrid(n);
  const initial = generateInitialState(
    grid,
    DEFAULT_INITIAL_GENERATION_CONFIG,
    seed,
  );
  return createSimState(initial, grid, {}, seed);
}

// Multi-source Dijkstra over the neighbour graph; edge length is
// the chord distance in km. Diagnostic only (allocates freely).
function graphDistancesKm(
  state: SimState,
  isSource: (cell: number) => boolean,
): Float64Array {
  const { grid } = state;
  const distance = new Float64Array(grid.cellCount).fill(Infinity);
  const heap: number[] = [];
  const push = (cell: number): void => {
    heap.push(cell);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (distance[heap[index]!]! >= distance[heap[parent]!]!) break;
      [heap[index], heap[parent]] = [heap[parent]!, heap[index]!];
      index = parent;
    }
  };
  const pop = (): number => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < heap.length && distance[heap[left]!]! < distance[heap[smallest]!]!) {
          smallest = left;
        }
        if (right < heap.length && distance[heap[right]!]! < distance[heap[smallest]!]!) {
          smallest = right;
        }
        if (smallest === index) break;
        [heap[index], heap[smallest]] = [heap[smallest]!, heap[index]!];
        index = smallest;
      }
    }
    return top;
  };
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (isSource(cell)) {
      distance[cell] = 0;
      push(cell);
    }
  }
  while (heap.length > 0) {
    const cell = pop();
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      const neighbor = grid.neighborIndices[edge]!;
      const dx = grid.positions[neighbor * 3]! - grid.positions[cell * 3]!;
      const dy =
        grid.positions[neighbor * 3 + 1]! - grid.positions[cell * 3 + 1]!;
      const dz =
        grid.positions[neighbor * 3 + 2]! - grid.positions[cell * 3 + 2]!;
      const next =
        distance[cell]! +
        Math.sqrt(dx * dx + dy * dy + dz * dz) * RADIUS_KM;
      if (next < distance[neighbor]!) {
        distance[neighbor] = next;
        push(neighbor);
      }
    }
  }
  return distance;
}

interface TopCell {
  step: number;
  cell: number;
  elevationM: number;
  eBaseM: number;
  volcanicM: number;
  sedimentM: number;
  residualM: number;
  crustType: string;
  thicknessKm: number;
  volcanicKm: number;
  sedimentKm: number;
  plateId: number;
  latDeg: number;
  lonDeg: number;
}

interface WritebackTotals {
  fieldKm3: number;
  sampleKm3: number;
  noOwnerKm3: number;
  maxStepLossFraction: number;
  maxStepLossStep: number;
  maxStepFieldKm3: number;
  maxStepSampleKm3: number;
  minStepLossFraction: number;
  minStepLossStep: number;
}

function newWriteback(): WritebackTotals {
  return {
    fieldKm3: 0,
    sampleKm3: 0,
    noOwnerKm3: 0,
    maxStepLossFraction: -Infinity,
    maxStepLossStep: 0,
    maxStepFieldKm3: 0,
    maxStepSampleKm3: 0,
    minStepLossFraction: Infinity,
    minStepLossStep: 0,
  };
}

function addWriteback(
  totals: WritebackTotals,
  step: number,
  fieldKm3: number,
  sampleKm3: number,
  noOwnerKm3: number,
): void {
  totals.fieldKm3 += fieldKm3;
  totals.sampleKm3 += sampleKm3;
  totals.noOwnerKm3 += noOwnerKm3;
  if (fieldKm3 > 0) {
    const loss = 1 - sampleKm3 / fieldKm3;
    if (loss > totals.maxStepLossFraction) {
      totals.maxStepLossFraction = loss;
      totals.maxStepLossStep = step;
      totals.maxStepFieldKm3 = fieldKm3;
      totals.maxStepSampleKm3 = sampleKm3;
    }
    if (loss < totals.minStepLossFraction) {
      totals.minStepLossFraction = loss;
      totals.minStepLossStep = step;
    }
  }
}

function stats(values: number[]): Record<string, number> {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    mean: sum / values.length,
    median: sorted[Math.floor(sorted.length / 2)]!,
    max: sorted[sorted.length - 1]!,
    total: sum,
    nonzeroSteps: values.filter((value) => value > 0).length,
  };
}

function analyseFinalState(state: SimState): Record<string, unknown> {
  const { grid, fields, work, config } = state;
  const bins = [0, 0, 0, 0, 0, 0];
  const binEdges = [1, 3, 6, 10, 15];
  let oceanicAboveSeaDueSediment = 0;
  let oceanicAboveSea = 0;
  let maxSedimentKm = 0;
  let maxSedimentCell = -1;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const sediment = fields.sediment[cell]!;
    let bin = 0;
    while (bin < binEdges.length && sediment >= binEdges[bin]!) bin += 1;
    bins[bin] = bins[bin]! + 1;
    if (sediment > maxSedimentKm) {
      maxSedimentKm = sediment;
      maxSedimentCell = cell;
    }
    if (fields.crustType[cell] === CRUST_OCEANIC && fields.elevation[cell]! > 0) {
      oceanicAboveSea += 1;
      if (fields.elevation[cell]! - 500 * sediment <= 0) {
        oceanicAboveSeaDueSediment += 1;
      }
    }
  }

  // Location classification for thick sediment. Trench proxy:
  // within 300 km (graph distance) of a convergent-boundary
  // cell. Mouth proxy: within 300 km of a river-mouth receiver
  // sea cell from the final step's flow tree. Priority trench >
  // mouth > isolated; overlaps are reported separately.
  const trenchDistance = graphDistancesKm(
    state,
    (cell) => fields.boundaryType[cell] === 1,
  );
  const mouthReceivers = new Set<number>();
  for (let index = 0; index < work.flowOrderCount; index += 1) {
    const cell = work.flowOrder[index]!;
    const receiver = work.flowReceiver[cell]!;
    if (receiver >= 0 && fields.elevation[receiver]! <= config.seaLevelM) {
      mouthReceivers.add(receiver);
    }
  }
  const mouthDistance = graphDistancesKm(state, (cell) =>
    mouthReceivers.has(cell),
  );
  const landDistance = graphDistancesKm(
    state,
    (cell) => fields.elevation[cell]! > config.seaLevelM,
  );

  const thick = {
    total: 0,
    nearTrench: 0,
    nearMouth: 0,
    isolated: 0,
    nearBoth: 0,
    oceanicCrust: 0,
    continentalCrust: 0,
    aboveSeaLevel: 0,
    examples: [] as Record<string, unknown>[],
  };
  const thickCells: number[] = [];
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.sediment[cell]! < 15) continue;
    thickCells.push(cell);
    thick.total += 1;
    const nearTrench = trenchDistance[cell]! <= 300;
    const nearMouth = mouthDistance[cell]! <= 300;
    if (nearTrench && nearMouth) thick.nearBoth += 1;
    if (nearTrench) thick.nearTrench += 1;
    else if (nearMouth) thick.nearMouth += 1;
    else thick.isolated += 1;
    if (fields.crustType[cell] === CRUST_OCEANIC) thick.oceanicCrust += 1;
    else thick.continentalCrust += 1;
    if (fields.elevation[cell]! > 0) thick.aboveSeaLevel += 1;
  }
  thickCells.sort((a, b) => fields.sediment[b]! - fields.sediment[a]!);
  thick.examples = thickCells.slice(0, 10).map((cell) => ({
    cell,
    sedimentKm: fields.sediment[cell]!,
    elevationM: fields.elevation[cell]!,
    crustType:
      fields.crustType[cell] === CRUST_CONTINENTAL ? 'continental' : 'oceanic',
    latDeg: (grid.lat[cell]! * 180) / Math.PI,
    lonDeg: (grid.lon[cell]! * 180) / Math.PI,
    trenchDistanceKm: trenchDistance[cell]!,
    mouthDistanceKm: mouthDistance[cell]!,
    landDistanceKm: landDistance[cell]!,
  }));

  // 7a: oceanic-crust sea cells far from land.
  let farCount = 0;
  let farSum = 0;
  let farMax = 0;
  let farMaxCell = -1;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.crustType[cell] !== CRUST_OCEANIC) continue;
    if (fields.elevation[cell]! > config.seaLevelM) continue;
    if (landDistance[cell]! < 1000) continue;
    farCount += 1;
    farSum += fields.sediment[cell]!;
    if (fields.sediment[cell]! > farMax) {
      farMax = fields.sediment[cell]!;
      farMaxCell = cell;
    }
  }

  // 7b: land cells carrying thick sediment.
  const landSediment = {
    total: 0,
    continentalCrust: 0,
    oceanicCrust: 0,
    coastal: 0,
    inland: 0,
    nearTrench300Km: 0,
    maxSedimentKm: 0,
    examples: [] as Record<string, unknown>[],
  };
  const landSedimentCells: number[] = [];
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.elevation[cell]! <= config.seaLevelM) continue;
    if (fields.sediment[cell]! < 0.5) continue;
    landSedimentCells.push(cell);
    landSediment.total += 1;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      landSediment.continentalCrust += 1;
    } else {
      landSediment.oceanicCrust += 1;
    }
    let coastal = false;
    const start = grid.neighborOffsets[cell]!;
    const end = grid.neighborOffsets[cell + 1]!;
    for (let edge = start; edge < end; edge += 1) {
      if (fields.elevation[grid.neighborIndices[edge]!]! <= config.seaLevelM) {
        coastal = true;
        break;
      }
    }
    if (coastal) landSediment.coastal += 1;
    else landSediment.inland += 1;
    if (trenchDistance[cell]! <= 300) landSediment.nearTrench300Km += 1;
    landSediment.maxSedimentKm = Math.max(
      landSediment.maxSedimentKm,
      fields.sediment[cell]!,
    );
  }
  landSedimentCells.sort((a, b) => fields.sediment[b]! - fields.sediment[a]!);
  landSediment.examples = landSedimentCells.slice(0, 10).map((cell) => ({
    cell,
    sedimentKm: fields.sediment[cell]!,
    elevationM: fields.elevation[cell]!,
    crustType:
      fields.crustType[cell] === CRUST_CONTINENTAL ? 'continental' : 'oceanic',
    latDeg: (grid.lat[cell]! * 180) / Math.PI,
    lonDeg: (grid.lon[cell]! * 180) / Math.PI,
    trenchDistanceKm: trenchDistance[cell]!,
  }));

  return {
    cellCount: grid.cellCount,
    sedimentBinsKm: {
      '0-1': bins[0],
      '1-3': bins[1],
      '3-6': bins[2],
      '6-10': bins[3],
      '10-15': bins[4],
      '15+': bins[5],
    },
    maxSedimentKm,
    maxSedimentCell,
    thickSediment15Km: thick,
    oceanicCrustAboveSeaLevel: oceanicAboveSea,
    oceanicCrustAboveSeaLevelDueSediment: oceanicAboveSeaDueSediment,
    farOceanicSeaCells1000Km: {
      count: farCount,
      meanSedimentKm: farCount > 0 ? farSum / farCount : 0,
      maxSedimentKm: farMax,
      maxCell: farMaxCell,
    },
    landCellsSedimentAtLeast0p5Km: landSediment,
    mouthReceiverCellsFinalStep: mouthReceivers.size,
  };
}

function runWorld(n: number, seed: number): Record<string, unknown> {
  const state = makeWorld(n, seed);
  const { grid, fields, work } = state;
  const topCandidates: TopCell[] = [];
  const erosionWriteback = newWriteback();
  const depositionWriteback = newWriteback();
  const bypassVolumes: number[] = [];
  const bypassCellCounts: number[] = [];
  for (let step = 1; step <= STEPS; step += 1) {
    stepSimulation(state);
    const d = state.diagnostics;
    addWriteback(
      erosionWriteback,
      step,
      d.erosionErodedVolumeKm3,
      d.erosionSampleErodedVolumeKm3,
      d.erosionWritebackNoOwnerErodedVolumeKm3,
    );
    addWriteback(
      depositionWriteback,
      step,
      d.erosionDepositedVolumeKm3,
      d.erosionSampleDepositedVolumeKm3,
      d.erosionWritebackNoOwnerDepositedVolumeKm3,
    );
    bypassVolumes.push(d.depositionBypassVolumeKm3);
    bypassCellCounts.push(d.depositionBypassCells);
    // Keep each step's 10 highest cells; the overall top 10
    // cell-step observations are selected at the end.
    const stepTop: number[] = [];
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const elevation = fields.elevation[cell]!;
      if (stepTop.length < 10) {
        stepTop.push(cell);
        stepTop.sort((a, b) => fields.elevation[b]! - fields.elevation[a]!);
      } else if (elevation > fields.elevation[stepTop[9]!]!) {
        stepTop[9] = cell;
        stepTop.sort((a, b) => fields.elevation[b]! - fields.elevation[a]!);
      }
    }
    for (const cell of stepTop) {
      const eBaseM = work.elevationBase[cell]!;
      const volcanicM = 1000 * fields.volcanic[cell]!;
      const sedimentM = 500 * fields.sediment[cell]!;
      topCandidates.push({
        step,
        cell,
        elevationM: fields.elevation[cell]!,
        eBaseM,
        volcanicM,
        sedimentM,
        residualM: fields.elevation[cell]! - eBaseM - volcanicM - sedimentM,
        crustType:
          fields.crustType[cell] === CRUST_CONTINENTAL
            ? 'continental'
            : 'oceanic',
        thicknessKm: fields.thickness[cell]!,
        volcanicKm: fields.volcanic[cell]!,
        sedimentKm: fields.sediment[cell]!,
        plateId: fields.plateId[cell]!,
        latDeg: (grid.lat[cell]! * 180) / Math.PI,
        lonDeg: (grid.lon[cell]! * 180) / Math.PI,
      });
    }
  }
  topCandidates.sort((a, b) => b.elevationM - a.elevationM);
  return {
    n,
    seed,
    steps: STEPS,
    top10ElevationCellSteps: topCandidates.slice(0, 10),
    finalState: analyseFinalState(state),
    writeback: { erosion: erosionWriteback, deposition: depositionWriteback },
    bypassPerStep: {
      volumeKm3: stats(bypassVolumes),
      receiverCells: stats(bypassCellCounts),
    },
    hotspots: hotspotTable(state),
  };
}

function hotspotTable(state: SimState): Record<string, unknown>[] {
  const { grid, fields, samples, plates, hotspots } = state;
  const rows: Record<string, unknown>[] = [];
  for (let hotspot = 0; hotspot < hotspots.count; hotspot += 1) {
    const hx = hotspots.position[hotspot * 3]!;
    const hy = hotspots.position[hotspot * 3 + 1]!;
    const hz = hotspots.position[hotspot * 3 + 2]!;
    let nearestCell = -1;
    let nearestDot = -Infinity;
    let maxFieldVolcanic100Km = 0;
    let maxFieldVolcanic500Km = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const dot =
        hx * grid.positions[cell * 3]! +
        hy * grid.positions[cell * 3 + 1]! +
        hz * grid.positions[cell * 3 + 2]!;
      if (dot > nearestDot) {
        nearestDot = dot;
        nearestCell = cell;
      }
      const distanceKm = RADIUS_KM * Math.sqrt(Math.max(0, 2 - 2 * dot));
      if (distanceKm <= 100) {
        maxFieldVolcanic100Km = Math.max(
          maxFieldVolcanic100Km,
          fields.volcanic[cell]!,
        );
      }
      if (distanceKm <= 500) {
        maxFieldVolcanic500Km = Math.max(
          maxFieldVolcanic500Km,
          fields.volcanic[cell]!,
        );
      }
    }
    let maxSampleVolcanic500Km = 0;
    for (let index = 0; index < samples.aliveCount; index += 1) {
      const sample = samples.aliveList[index]!;
      const dot =
        hx * samples.world[sample * 3]! +
        hy * samples.world[sample * 3 + 1]! +
        hz * samples.world[sample * 3 + 2]!;
      const distanceKm = RADIUS_KM * Math.sqrt(Math.max(0, 2 - 2 * dot));
      if (distanceKm <= 500) {
        maxSampleVolcanic500Km = Math.max(
          maxSampleVolcanic500Km,
          samples.volcanic[sample]!,
        );
      }
    }
    const plate = fields.plateId[nearestCell]!;
    const omegaMagnitude = Math.hypot(
      plates.omega[plate * 3]!,
      plates.omega[plate * 3 + 1]!,
      plates.omega[plate * 3 + 2]!,
    );
    rows.push({
      hotspot,
      strength: hotspots.strength[hotspot]!,
      latDeg: (Math.asin(hz) * 180) / Math.PI,
      lonDeg: (Math.atan2(hy, hx) * 180) / Math.PI,
      nearestCell,
      nearestCellDistanceKm:
        RADIUS_KM * Math.sqrt(Math.max(0, 2 - 2 * nearestDot)),
      plateId: plate,
      plateMaxSurfaceSpeedCmYr: (omegaMagnitude * RADIUS_KM) / 10,
      nearestCellCrustType:
        fields.crustType[nearestCell] === CRUST_CONTINENTAL
          ? 'continental'
          : 'oceanic',
      nearestCellElevationM: fields.elevation[nearestCell]!,
      maxFieldVolcanicWithin100Km: maxFieldVolcanic100Km,
      maxFieldVolcanicWithin500Km: maxFieldVolcanic500Km,
      maxSampleVolcanicWithin500Km: maxSampleVolcanic500Km,
    });
  }
  return rows;
}

// --- Hotspot quantitative scenarios (single oceanic plate) ---

function singlePlateInit(
  grid: SphereGrid,
  omega: [number, number, number],
): SimInitInput {
  const omega0 = new Float64Array(3);
  omega0.set(omega);
  return {
    crustType: new Uint8Array(grid.cellCount).fill(CRUST_OCEANIC),
    thickness: new Float32Array(grid.cellCount).fill(7),
    age: new Float32Array(grid.cellCount).fill(50),
    plateId: new Uint16Array(grid.cellCount),
    plateCount: 1,
    omega0,
    elevationM: new Float32Array(grid.cellCount),
    boundaryType: new Uint8Array(grid.cellCount),
  };
}

function stationaryHotspot(): Record<string, unknown> {
  const grid = createSphereGrid(3);
  const centre: [number, number, number] = [
    grid.positions[0]!,
    grid.positions[1]!,
    grid.positions[2]!,
  ];
  const state = createSimState(
    singlePlateInit(grid, [0, 0, 0]),
    grid,
    {
      dtMyr: 1,
      erosionEnabled: false,
      resampleIntervalSteps: 0,
      hotspots: [{ position: centre, strength: 1 }],
    },
    1,
  );
  const trajectory: Record<string, number>[] = [];
  for (let step = 1; step <= 50; step += 1) {
    stepSimulation(state);
    if ([1, 2, 5, 10, 20, 24, 25, 30, 50].includes(step)) {
      trajectory.push({
        step,
        centreSampleVolcanicKm: state.samples.volcanic[0]!,
        centreFieldVolcanicKm: state.fields.volcanic[0]!,
      });
    }
  }
  const a = Math.exp(-1 / 15);
  return {
    dtMyr: 1,
    strength: 1,
    analyticUncappedFixedPointKm: (0.4 * a) / (1 - a),
    cappedSteadyStateKm: 5 * a,
    trajectory,
  };
}

function passageHotspot(speedCmYr: number): Record<string, unknown> {
  const grid = createSphereGrid(3);
  const speedKmMyr = speedCmYr * 10;
  const omegaMagnitude = speedKmMyr / RADIUS_KM;
  // Track sample 0; place the hotspot on its trajectory (same
  // latitude, 300 km ahead in longitude) so it passes through
  // the centre. Erosion/resample off isolate the volcano rule.
  const probe = createSimState(
    singlePlateInit(grid, [0, 0, omegaMagnitude]),
    grid,
    { dtMyr: 0.1, erosionEnabled: false, resampleIntervalSteps: 0, hotspotCount: 0 },
    1,
  );
  const x = probe.samples.world[0]!;
  const y = probe.samples.world[1]!;
  const z = probe.samples.world[2]!;
  const lat = Math.asin(Math.max(-1, Math.min(1, z)));
  const lon = Math.atan2(y, x);
  const aheadRad = 300 / (RADIUS_KM * Math.cos(lat));
  const hotspotLon = lon + aheadRad;
  const hotspotPosition: [number, number, number] = [
    Math.cos(lat) * Math.cos(hotspotLon),
    Math.cos(lat) * Math.sin(hotspotLon),
    Math.sin(lat),
  ];
  const state = createSimState(
    singlePlateInit(grid, [0, 0, omegaMagnitude]),
    grid,
    {
      dtMyr: 0.1,
      erosionEnabled: false,
      resampleIntervalSteps: 0,
      hotspots: [{ position: hotspotPosition, strength: 1 }],
    },
    1,
  );
  const totalMyr = 700 / speedKmMyr;
  const steps = Math.ceil(totalMyr / 0.1);
  let peakKm = 0;
  let peakStep = 0;
  let peakDistanceKm = Infinity;
  for (let step = 1; step <= steps; step += 1) {
    stepSimulation(state);
    const volcanic = state.samples.volcanic[0]!;
    if (volcanic > peakKm) {
      peakKm = volcanic;
      peakStep = step;
      const dot =
        hotspotPosition[0] * state.samples.world[0]! +
        hotspotPosition[1] * state.samples.world[1]! +
        hotspotPosition[2] * state.samples.world[2]!;
      peakDistanceKm = RADIUS_KM * Math.sqrt(Math.max(0, 2 - 2 * dot));
    }
  }
  const analyticKm = (0.4 * Math.sqrt(Math.PI) * 50) / speedKmMyr;
  return {
    speedCmYr,
    speedKmMyr,
    dtMyr: 0.1,
    steps,
    trackedSampleLatitudeDeg: (lat * 180) / Math.PI,
    measuredPeakKm: peakKm,
    peakStep,
    peakTimeMyr: peakStep * 0.1,
    peakDistanceFromHotspotKm: peakDistanceKm,
    analyticNoDecayKm: analyticKm,
    ratioMeasuredToAnalytic: peakKm / analyticKm,
  };
}

const result = {
  steps: STEPS,
  n6Seeds1to3: [1, 2, 3].map((seed) => runWorld(6, seed)),
  hotspotStationary: stationaryHotspot(),
  hotspotPassage: [1, 3, 5, 10].map((speed) => passageHotspot(speed)),
  n7Seed3009679196: runWorld(7, 3009679196),
};
console.log(JSON.stringify(result, null, 1));
