// M5 stage (3) discrete-event diagnostics (spec 5.4):
// n=6, seeds 1-3, 300 steps, plus the reference
// configuration for 500 steps, all at alpha = 1 with events
// on (defaults). Reports per run:
// - event counts by type and the steps they fired at;
// - every 100 steps: flagged convergent segments, total
//   slab-pull torque, active plate count, the five smallest
//   plate areas, plate connectivity / plateId fragmentation,
//   continental area and volume (with cap-loss added back);
// - continental area/volume next to a fixed-omega
//   (alpha = 0, events off) run of the same seed (M4 table).
//
// Usage: npx tsx bench/m5-events-diagnostics.ts

import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
  generateReferenceInitialState,
  referenceProcessConfig,
} from '../src/core/init/index.ts';
import {
  BOUNDARY_CONVERGENT,
  CONVERGENCE_CONTINENTAL_CONTINENTAL,
  CRUST_CONTINENTAL,
  EVENT_COLLISION_LOCK,
  EVENT_SLAB_BREAKOFF,
  EVENT_SMALL_PLATE_MERGE,
  EVENT_CONTINENTAL_RIFT,
  EVENT_SUBDUCTION_INITIATION,
  computeForces,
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

function formatRow(cells: (string | number)[]): string {
  return `| ${cells.join(' | ')} |`;
}

interface Snapshot {
  step: number;
  flaggedSegments: number;
  slabTorque: number;
  activePlates: number;
  smallestAreas: number[];
  fragmentedFraction: number;
  disconnectedPlates: number;
  fragmentedPlates: number[];
  continentalAreaFraction: number;
  continentalVolumeKm3: number;
  landAreaFraction: number;
  roughnessPercent: number;
  riftCount: number;
}

function snapshot(state: SimState, capLostCumulativeKm: number): Snapshot {
  computeForces(state);
  const { grid, fields, plates, work } = state;
  const capacity = plates.capacity;
  let flaggedSegments = 0;
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    if (work.segmentType[segment] !== BOUNDARY_CONVERGENT) continue;
    if (work.segmentKind[segment] === CONVERGENCE_CONTINENTAL_CONTINENTAL) {
      continue;
    }
    const subducting = work.segmentSubductingPlate[segment]!;
    const upper = work.segmentUpperPlate[segment]!;
    if (
      subducting >= 0 &&
      upper >= 0 &&
      state.subductionFlags[subducting * capacity + upper] === 1
    ) {
      flaggedSegments += 1;
    }
  }
  let slabTorque = 0;
  for (let plate = 0; plate < plates.count; plate += 1) {
    if (plates.active[plate] !== 1) continue;
    const offset = plate * 9;
    slabTorque += Math.hypot(
      work.plateTorqueByType[offset]!,
      work.plateTorqueByType[offset + 1]!,
      work.plateTorqueByType[offset + 2]!,
    );
  }
  const areas = new Float64Array(capacity);
  let continentalArea = 0;
  let continentalVolume = 0;
  let totalArea = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const area = grid.areas[cell]!;
    totalArea += area;
    areas[fields.plateId[cell]!] = areas[fields.plateId[cell]!]! + area;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      continentalArea += area;
      continentalVolume +=
        fields.thickness[cell]! *
        area *
        state.config.radiusKm *
        state.config.radiusKm;
    }
  }
  // Cap-loss add-back: diagnostics sum thickness over samples
  // (one sample ~ one mean cell).
  const meanCellAreaKm2 =
    (totalArea * state.config.radiusKm * state.config.radiusKm) /
    grid.cellCount;
  continentalVolume += capLostCumulativeKm * meanCellAreaKm2;

  // Connectivity: same-plate components; fragmentation is
  // the fraction of cells outside their plate's largest
  // component.
  const componentId = new Int32Array(grid.cellCount).fill(-1);
  const queue = new Uint32Array(grid.cellCount);
  const componentSizes: number[] = [];
  const componentPlates: number[] = [];
  for (let start = 0; start < grid.cellCount; start += 1) {
    if (componentId[start] !== -1) continue;
    const plate = fields.plateId[start]!;
    const id = componentSizes.length;
    let size = 0;
    let head = 0;
    let tail = 0;
    queue[tail] = start;
    tail += 1;
    componentId[start] = id;
    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      size += 1;
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbour = grid.neighborIndices[edge]!;
        if (
          componentId[neighbour] === -1 &&
          fields.plateId[neighbour] === plate
        ) {
          componentId[neighbour] = id;
          queue[tail] = neighbour;
          tail += 1;
        }
      }
    }
    componentSizes.push(size);
    componentPlates.push(plate);
  }
  const largestByPlate = new Map<number, number>();
  const componentsByPlate = new Map<number, number>();
  componentSizes.forEach((size, id) => {
    const plate = componentPlates[id]!;
    largestByPlate.set(plate, Math.max(largestByPlate.get(plate) ?? 0, size));
    componentsByPlate.set(plate, (componentsByPlate.get(plate) ?? 0) + 1);
  });
  let fragmentedCells = 0;
  const plateCells = new Map<number, number>();
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = fields.plateId[cell]!;
    plateCells.set(plate, (plateCells.get(plate) ?? 0) + 1);
  }
  for (const [plate, cells] of plateCells) {
    fragmentedCells += cells - (largestByPlate.get(plate) ?? 0);
  }
  const disconnectedPlates = [...componentsByPlate.values()].filter(
    (count) => count > 1,
  ).length;
  const fragmentedPlates = [...componentsByPlate.entries()]
    .filter(([, count]) => count > 1)
    .map(([plate]) => plate);

  let landArea = 0;
  let thicknessSum = 0;
  let thicknessSqSum = 0;
  let continentalCells = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (fields.elevation[cell]! > 0) landArea += grid.areas[cell]!;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      continentalCells += 1;
      thicknessSum += fields.thickness[cell]!;
      thicknessSqSum += fields.thickness[cell]! ** 2;
    }
  }
  const meanThickness =
    continentalCells > 0 ? thicknessSum / continentalCells : 0;
  const roughnessPercent =
    meanThickness > 0
      ? (Math.sqrt(
          Math.max(0, thicknessSqSum / continentalCells - meanThickness ** 2),
        ) /
          meanThickness) *
        100
      : 0;
  let riftCount = 0;
  for (let index = 0; index < state.eventLog.count; index += 1) {
    if (state.eventLog.type[index] === EVENT_CONTINENTAL_RIFT) {
      riftCount += 1;
    }
  }
  const smallestAreas = [...areas]
    .map((area, plate) => ({ area, plate }))
    .filter(({ plate }) => plates.active[plate] === 1)
    .map(({ area }) => (area / totalArea) * 100)
    .sort((a, b) => a - b)
    .slice(0, 5);

  return {
    step: state.step,
    flaggedSegments,
    slabTorque,
    activePlates: plates.activeCount,
    smallestAreas,
    fragmentedFraction: fragmentedCells / grid.cellCount,
    disconnectedPlates,
    fragmentedPlates,
    continentalAreaFraction: continentalArea / totalArea,
    continentalVolumeKm3: continentalVolume,
    landAreaFraction: landArea / totalArea,
    roughnessPercent,
    riftCount,
  };
}

interface RunResult {
  snapshots: Snapshot[];
  state: SimState;
  guardSkipped: number;
  collisionGuardSkipped: number;
  smallPlateGuardSkipped: number;
  capacitySkipped: number;
  tinyPlatesCreated: number;
  nonFiniteCells: number;
  sampleBalanceOk: boolean;
  balanceKm: Record<string, number>;
  balanceKm3: Record<string, number>;
  firstFragmentationStep: Map<number, number>;
}

function run(state: SimState, steps: number): RunResult {
  const snapshots: Snapshot[] = [];
  let capLostCumulativeKm = 0;
  let guardSkipped = 0;
  let collisionGuardSkipped = 0;
  let smallPlateGuardSkipped = 0;
  let capacitySkipped = 0;
  let tinyPlatesCreated = 0;
  const balanceKm: Record<string, number> = {
    gapNewContinental: 0,
    collisionThickeningTransferred: 0,
    islandArc: 0,
    arcThickening: 0,
    capTruncation: 0,
    transferLoss: 0,
    deletedContCont: 0,
    thinned: 0,
    resampleAdded: 0,
  };
  const balanceKm3: Record<string, number> = {
    consolidation: 0,
    erosion: 0,
  };
  const firstFragmentationStep = new Map<number, number>();
  snapshots.push(snapshot(state, 0));
  for (let step = 1; step <= steps; step += 1) {
    stepSimulation(state);
    const d = state.diagnostics;
    capLostCumulativeKm += d.continentalThicknessCapLostKm;
    guardSkipped += d.eventMergeGuardSkippedCount;
    collisionGuardSkipped += d.eventCollisionGuardSkippedCount;
    smallPlateGuardSkipped += d.eventSmallPlateGuardSkippedCount;
    capacitySkipped += d.eventCapacitySkippedCount;
    tinyPlatesCreated += d.eventTinyPlateCreatedCount;
    balanceKm.gapNewContinental! += d.gapClassContinentalThicknessKm[2]!;
    balanceKm.collisionThickeningTransferred! +=
      d.continentalThicknessTransferredMergeKm;
    balanceKm.islandArc! += d.islandArcContinentalizedThicknessKm;
    balanceKm.arcThickening! += d.arcThickeningContinentalKm;
    balanceKm.capTruncation! += d.continentalThicknessCapTruncationKm;
    balanceKm.transferLoss! += d.continentalThicknessTransferLossKm;
    balanceKm.deletedContCont! += d.deletedContinentalContContThicknessKm;
    balanceKm.thinned! += d.thinnedContinentalThicknessKm;
    balanceKm.resampleAdded! += d.resampleAddedContinentalThicknessKm;
    balanceKm3.consolidation! += d.sedimentConsolidatedVolumeKm3;
    balanceKm3.erosion! += d.erosionErodedVolumeKm3;
    if (step % 50 === 0) {
      const snap = snapshot(state, capLostCumulativeKm);
      snapshots.push(snap);
      for (const plate of snap.fragmentedPlates) {
        if (!firstFragmentationStep.has(plate)) {
          firstFragmentationStep.set(plate, step);
        }
      }
    }
  }
  let nonFiniteCells = 0;
  for (let cell = 0; cell < state.grid.cellCount; cell += 1) {
    if (
      !Number.isFinite(state.fields.thickness[cell]!) ||
      !Number.isFinite(state.fields.elevation[cell]!) ||
      state.plates.active[state.fields.plateId[cell]!] !== 1
    ) {
      nonFiniteCells += 1;
    }
  }
  // Sample-count balance: alive + free = capacity, and the
  // alive list contains each alive sample exactly once.
  const seen = new Uint8Array(state.samples.capacity);
  let balanceOk =
    state.samples.aliveCount + state.samples.freeCount ===
    state.samples.capacity;
  for (let index = 0; index < state.samples.aliveCount; index += 1) {
    const sample = state.samples.aliveList[index]!;
    if (state.samples.alive[sample] !== 1 || seen[sample] === 1) {
      balanceOk = false;
    }
    seen[sample] = 1;
  }
  return {
    snapshots,
    state,
    guardSkipped,
    collisionGuardSkipped,
    smallPlateGuardSkipped,
    capacitySkipped,
    tinyPlatesCreated,
    nonFiniteCells,
    sampleBalanceOk: balanceOk,
    balanceKm,
    balanceKm3,
    firstFragmentationStep,
  };
}

function fragmentBreakdown(result: RunResult): void {
  const { state } = result;
  const { grid, fields } = state;
  const componentId = new Int32Array(grid.cellCount).fill(-1);
  const queue = new Uint32Array(grid.cellCount);
  interface Fragment {
    plate: number;
    cells: number[];
    continental: number;
    neighbours: Map<number, number>;
  }
  const components: Fragment[] = [];
  for (let start = 0; start < grid.cellCount; start += 1) {
    if (componentId[start] !== -1) continue;
    const plate = fields.plateId[start]!;
    const id = components.length;
    const fragment: Fragment = {
      plate,
      cells: [],
      continental: 0,
      neighbours: new Map(),
    };
    let head = 0;
    let tail = 0;
    queue[tail] = start;
    tail += 1;
    componentId[start] = id;
    while (head < tail) {
      const cell = queue[head]!;
      head += 1;
      fragment.cells.push(cell);
      if (fields.crustType[cell] === CRUST_CONTINENTAL) {
        fragment.continental += 1;
      }
      for (
        let edge = grid.neighborOffsets[cell]!;
        edge < grid.neighborOffsets[cell + 1]!;
        edge += 1
      ) {
        const neighbour = grid.neighborIndices[edge]!;
        const neighbourPlate = fields.plateId[neighbour]!;
        if (neighbourPlate !== plate) {
          fragment.neighbours.set(
            neighbourPlate,
            (fragment.neighbours.get(neighbourPlate) ?? 0) + 1,
          );
        } else if (componentId[neighbour] === -1) {
          componentId[neighbour] = id;
          queue[tail] = neighbour;
          tail += 1;
        }
      }
    }
    components.push(fragment);
  }
  const largestByPlate = new Map<number, number>();
  for (const component of components) {
    largestByPlate.set(
      component.plate,
      Math.max(
        largestByPlate.get(component.plate) ?? 0,
        component.cells.length,
      ),
    );
  }
  const fragments = components
    .filter(
      (component) =>
        component.cells.length >= 20 &&
        component.cells.length < (largestByPlate.get(component.plate) ?? 0),
    )
    .sort((a, b) => b.cells.length - a.cells.length)
    .slice(0, 5);
  console.log('fragment breakdown (non-largest, >=20 cells, top 5):');
  console.log(
    formatRow([
      'plate',
      'cells',
      'continental/oceanic cells',
      'adjacent plates',
      'plate first fragmented (step, 50-step checks)',
    ]),
  );
  console.log(formatRow(['---:', '---:', '---', '---', '---:']));
  for (const fragment of fragments) {
    const neighbours = [...fragment.neighbours.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([plate, count]) => `${plate} (${count})`)
      .join(', ');
    console.log(
      formatRow([
        fragment.plate,
        fragment.cells.length,
        `${fragment.continental}/${fragment.cells.length - fragment.continental}`,
        neighbours || '-',
        result.firstFragmentationStep.get(fragment.plate) ?? '-',
      ]),
    );
  }
  if (fragments.length === 0) console.log('(none)');
}

function reportRun(label: string, result: RunResult): void {
  const { state, snapshots } = result;
  console.log(`## ${label}`);
  const byType = new Map<number, number[]>();
  for (let index = 0; index < state.eventLog.count; index += 1) {
    const type = state.eventLog.type[index]!;
    const step = Math.round(
      state.eventLog.timeMyr[index]! / state.config.dtMyr,
    );
    const list = byType.get(type) ?? [];
    list.push(step);
    byType.set(type, list);
  }
  console.log(formatRow(['event', 'count', 'steps']));
  console.log(formatRow(['---', '---:', '---']));
  for (const type of [
    EVENT_COLLISION_LOCK,
    EVENT_SLAB_BREAKOFF,
    EVENT_SMALL_PLATE_MERGE,
    EVENT_SUBDUCTION_INITIATION,
    EVENT_CONTINENTAL_RIFT,
  ]) {
    const steps = byType.get(type) ?? [];
    console.log(
      formatRow([EVENT_NAMES[type]!, steps.length, steps.join(', ') || '-']),
    );
  }
  console.log(
    `guard-skipped merges: ${result.guardSkipped} ` +
      `(collision ${result.collisionGuardSkipped}, ` +
      `small-plate ${result.smallPlateGuardSkipped}), ` +
      `capacity-skipped: ${result.capacitySkipped}, ` +
      `tiny plates created by splits: ${result.tinyPlatesCreated}, ` +
      `event log overflow: ${state.eventLog.overflowCount}, ` +
      `non-finite/inactive cells: ${result.nonFiniteCells}, ` +
      `sample balance: ${result.sampleBalanceOk ? 'ok' : 'BROKEN'}`,
  );
  const initialVolume = snapshots[0]!.continentalVolumeKm3;
  console.log(
    formatRow([
      'step',
      'flagged seg',
      'slab torque (1e7)',
      'plates',
      'smallest areas %',
      'fragmented %',
      'disconnected plates',
      'continental area %',
      'continental volume % of initial',
    ]),
  );
  console.log(
    formatRow([
      '---:',
      '---:',
      '---:',
      '---:',
      '---',
      '---:',
      '---:',
      '---:',
      '---:',
    ]),
  );
  for (const snap of snapshots.filter((s) => s.step % 100 === 0)) {
    console.log(
      formatRow([
        snap.step,
        snap.flaggedSegments,
        (snap.slabTorque / 1e7).toFixed(2),
        snap.activePlates,
        snap.smallestAreas.map((area) => area.toFixed(2)).join(', '),
        (snap.fragmentedFraction * 100).toFixed(2),
        snap.disconnectedPlates,
        (snap.continentalAreaFraction * 100).toFixed(2),
        ((snap.continentalVolumeKm3 / initialVolume) * 100).toFixed(1),
      ]),
    );
  }
  console.log(
    `fragmented % every 50 steps: ${snapshots
      .map(
        (snap) => `${snap.step}:${(snap.fragmentedFraction * 100).toFixed(2)}`,
      )
      .join(', ')}`,
  );
  fragmentBreakdown(result);
  const meanCellAreaKm2 =
    (4 * Math.PI * state.config.radiusKm ** 2) / state.grid.cellCount;
  const balanceRows: [string, number][] = [
    [
      'gap new continental (true-divergence rift)',
      result.balanceKm.gapNewContinental! * meanCellAreaKm2,
    ],
    [
      'collision thickening transferred',
      result.balanceKm.collisionThickeningTransferred! * meanCellAreaKm2,
    ],
    [
      'island-arc continentalization',
      result.balanceKm.islandArc! * meanCellAreaKm2,
    ],
    ['arc thickening', result.balanceKm.arcThickening! * meanCellAreaKm2],
    ['sediment consolidation', result.balanceKm3.consolidation!],
    ['erosion (eroded volume)', -result.balanceKm3.erosion!],
    [
      '70 km cap truncation',
      -result.balanceKm.capTruncation! * meanCellAreaKm2,
    ],
    ['transfer loss', -result.balanceKm.transferLoss! * meanCellAreaKm2],
    [
      'deleted cont-cont thickness',
      -result.balanceKm.deletedContCont! * meanCellAreaKm2,
    ],
    ['thinned continental', -result.balanceKm.thinned! * meanCellAreaKm2],
    [
      'resample added continental',
      result.balanceKm.resampleAdded! * meanCellAreaKm2,
    ],
  ];
  console.log('continental volume balance (cumulative, % of initial volume):');
  console.log(formatRow(['term', '% of initial']));
  console.log(formatRow(['---', '---:']));
  for (const [name, volume] of balanceRows) {
    console.log(formatRow([name, ((volume / initialVolume) * 100).toFixed(2)]));
  }
  console.log('');
}

function main(): void {
  const grid = createSphereGrid(6);
  // Optional: --seeds 2 runs one seed and skips the reference.
  const seedArg = process.argv.indexOf('--seeds');
  const seeds =
    seedArg >= 0
      ? process.argv[seedArg + 1]!.split(',').map(Number)
      : [1, 2, 3];
  console.log('# M5 stage (3) event diagnostics (n=6, alpha=1, events on)');
  for (const seed of seeds) {
    const initial = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      seed,
    );
    const state = createSimState(initial, grid, { motionAlpha: 1 }, seed);
    const initialPlates = state.plates.activeCount;
    const result = run(state, 300);
    reportRun(
      `seed ${seed}, 300 steps (initial plates ${initialPlates})`,
      result,
    );
    // Fixed-omega comparison (M4 table): alpha = 0, events off.
    const fixedInitial = generateInitialState(
      grid,
      DEFAULT_INITIAL_GENERATION_CONFIG,
      seed,
    );
    const fixed = createSimState(
      fixedInitial,
      grid,
      {
        motionAlpha: 0,
        eventCollisionLockEnabled: false,
        eventSlabBreakoffEnabled: false,
        eventSmallPlateMergeEnabled: false,
        eventSubductionInitiationEnabled: false,
        eventContinentalRiftEnabled: false,
      },
      seed,
    );
    const fixedResult = run(fixed, 300);
    const initialVolume = fixedResult.snapshots[0]!.continentalVolumeKm3;
    console.log(`### seed ${seed} fixed omega (alpha=0, events off)`);
    console.log(
      formatRow(['step', 'continental area %', 'continental volume %']),
    );
    console.log(formatRow(['---:', '---:', '---:']));
    for (const snap of fixedResult.snapshots.filter(
      (s) => s.step % 100 === 0,
    )) {
      console.log(
        formatRow([
          snap.step,
          (snap.continentalAreaFraction * 100).toFixed(2),
          ((snap.continentalVolumeKm3 / initialVolume) * 100).toFixed(1),
        ]),
      );
    }
    console.log('');
  }
  if (process.argv.includes('--compare-rift-gate')) {
    // Stage (4): 3000 km rift-length gate on (default) vs
    // removed (0 km), same seeds / reference.
    console.log('## Rift-length gate comparison');
    console.log(
      formatRow([
        'run',
        'gate km',
        'continental area %',
        'volume % initial',
        'roughness %',
        'land %',
        'rifts',
        'plates',
      ]),
    );
    console.log(
      formatRow([
        '---',
        '---:',
        '---:',
        '---:',
        '---:',
        '---:',
        '---:',
        '---:',
      ]),
    );
    const compare = (
      label: string,
      makeState: (gateKm: number) => SimState,
      steps: number,
    ): void => {
      for (const gateKm of [3000, 0]) {
        const result = run(makeState(gateKm), steps);
        const first = result.snapshots[0]!;
        const last = result.snapshots[result.snapshots.length - 1]!;
        console.log(
          formatRow([
            label,
            gateKm,
            (last.continentalAreaFraction * 100).toFixed(2),
            (
              (last.continentalVolumeKm3 / first.continentalVolumeKm3) *
              100
            ).toFixed(1),
            last.roughnessPercent.toFixed(2),
            (last.landAreaFraction * 100).toFixed(2),
            last.riftCount,
            last.activePlates,
          ]),
        );
      }
    };
    for (const seed of [1, 2, 3]) {
      compare(
        `seed ${seed} 300 steps`,
        (gateKm) =>
          createSimState(
            generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed),
            grid,
            { motionAlpha: 1, riftMinDivergentBoundaryLengthKm: gateKm },
            seed,
          ),
        300,
      );
    }
    compare(
      'reference 500 steps',
      (gateKm) =>
        createSimState(
          generateReferenceInitialState(grid),
          grid,
          {
            ...referenceProcessConfig(),
            riftMinDivergentBoundaryLengthKm: gateKm,
          },
          1,
        ),
      500,
    );
    return;
  }
  if (process.argv.includes('--long')) {
    for (const seed of [1, 2, 3]) {
      const state = createSimState(
        generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed),
        grid,
        { motionAlpha: 1 },
        seed,
      );
      const result = run(state, 1000);
      console.log(`## seed ${seed}, 1000 steps (fragmentation)`);
      console.log(
        `fragmented % every 100 steps: ${result.snapshots
          .filter((snap) => snap.step % 100 === 0)
          .map(
            (snap) =>
              `${snap.step}:${(snap.fragmentedFraction * 100).toFixed(2)}`,
          )
          .join(', ')}`,
      );
      console.log(
        `plates: ${result.snapshots
          .filter((snap) => snap.step % 100 === 0)
          .map((snap) => `${snap.step}:${snap.activePlates}`)
          .join(', ')}`,
      );
      fragmentBreakdown(result);
      console.log('');
    }
    return;
  }
  if (seedArg >= 0) return;
  const reference = createSimState(
    generateReferenceInitialState(grid),
    grid,
    referenceProcessConfig(),
    1,
  );
  reportRun('reference configuration, 500 steps', run(reference, 500));
}

main();
