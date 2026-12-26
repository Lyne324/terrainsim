// M6 diagnostic (no behaviour change): why land area falls
// and sea level clamps at -500 m under keepLandFraction.
//
// Two state quantities are tracked in parallel, because the
// simulation has two representations of continental crust:
//
// - field continental volume: sum over continental field
//   cells of thickness * cell area (km^3). This is the
//   quantity bench/m5-volume-balance.ts measures, and the
//   field (with elevation) is what land fraction reads.
// - sample continental thickness sum: sum of thickness over
//   alive continental samples (km summed over samples; one
//   sample ~ one mean cell area at density ~1). Samples are
//   the authoritative crust; fields are re-derived from
//   them at every assign.
//
// With --balance, sectionObserver measures both quantities
// after every step section and each section is credited
// with the difference since the previous section, so the
// contributions sum to the actual change by construction
// (closure is reported). Sections that only rewrite one
// representation show up as pure representation change:
// assign/filter move field volume with sample sum fixed,
// resample moves sample sum with field volume fixed,
// diffuse conserves field volume but its sample write-back
// relaxation moves the sample sum, and so on. Note the
// sea-level update has no section of its own: it sits
// between isostasy and erosion, so its (volume-neutral)
// interval is credited to erosion, or to events / the next
// forces when erosion is off.
//
// Ablation variants only use existing config switches
// (diagnostic only; defaults are the post-2026-12-26 state
// with collisionLockMinContactKm = 1000). Variants combine
// with '+', e.g. --variant erosion-off+diffuse-off.
//
// Usage:
//   npx tsx bench/m6-land-loss-diagnostics.ts --selfcheck
//   npx tsx bench/m6-land-loss-diagnostics.ts --n 6 \
//     --seed 1771396682 --steps 300 --variant base \
//     [--balance] --out <file.json>

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import {
  CRUST_CONTINENTAL,
  createSimState,
  stepSimulation,
  type SimState,
  type SimulationProcessConfig,
} from '../src/core/sim.ts';

const VARIANTS: Record<string, Partial<SimulationProcessConfig>> = {
  base: {},
  'erosion-off': { erosionEnabled: false },
  'volcano-off': { volcanoEnabled: false },
  'filter-off': { majorityFilterEnabled: false },
  'resample-off': { resampleIntervalSteps: 0 },
  'diffuse-off': { crustDiffusionKm2PerMyr: 0 },
  'diffuse-relax0': { crustDiffusionWritebackRelaxation: 0 },
  'diffuse-relax1': { crustDiffusionWritebackRelaxation: 1 },
  'field-thickening-off': { fieldConvergenceThickeningEnabled: false },
  'arc-thickening-off': { arcThickeningKmPerMyrPerCmYr: 0 },
  'transfer-full': { continentalThicknessTransferFraction: 1 },
  'transfer-zero': { continentalThicknessTransferFraction: 0 },
  'events-off': {
    eventCollisionLockEnabled: false,
    eventSlabBreakoffEnabled: false,
    eventSmallPlateMergeEnabled: false,
    eventSubductionInitiationEnabled: false,
    eventContinentalRiftEnabled: false,
  },
  'lock-off': { eventCollisionLockEnabled: false },
  'motion-alpha0': { motionAlpha: 0 },
  'sea-fixed': { seaLevelMode: 'fixed' },
  // Fix-proposal probes (diagnostic only).
  'erosion-k100': { erosionCoefficientK: 100 },
  'erosion-k50': { erosionCoefficientK: 50 },
  'sea-limit2000': { seaLevelLimitM: 2000 },
  'arc-x3': { arcThickeningKmPerMyrPerCmYr: 0.15 },
};

interface Metrics {
  step: number;
  seaLevelM: number;
  landPct: number;
  contAreaPct: number;
  contVolumeKm3: number;
  contMeanThicknessKm: number;
  // Continental area (percent of globe) by field thickness bin.
  contThickBinsPct: number[];
  sampleAlive: number;
  sampleContCount: number;
  sampleContThicknessSumKm: number;
  sampleContMeanThicknessKm: number;
  activePlates: number;
  // Series points only (null in section-observer calls):
  // elevation quantile that would give the target land
  // fraction, and land % at fixed sea levels.
  desiredSeaLevelM: number | null;
  landPctAtSea: Record<string, number> | null;
}

const THICK_BIN_EDGES = [20, 25, 28, 31, 35, 45];

function metrics(state: SimState, detailed = false): Metrics {
  const { grid, fields, samples, config } = state;
  const radiusSq = config.radiusKm * config.radiusKm;
  let totalArea = 0;
  let landArea = 0;
  let contArea = 0;
  let contVolume = 0;
  const bins = new Array<number>(THICK_BIN_EDGES.length + 1).fill(0);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const area = grid.areas[cell]!;
    totalArea += area;
    if (fields.elevation[cell]! > state.seaLevelM) landArea += area;
    if (fields.crustType[cell] === CRUST_CONTINENTAL) {
      contArea += area;
      const thickness = fields.thickness[cell]!;
      contVolume += thickness * area * radiusSq;
      let bin = 0;
      while (bin < THICK_BIN_EDGES.length && thickness >= THICK_BIN_EDGES[bin]!) {
        bin += 1;
      }
      bins[bin] = bins[bin]! + area;
    }
  }
  let contCount = 0;
  let contThicknessSum = 0;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = samples.aliveList[index]!;
    if (samples.crustType[sample] === CRUST_CONTINENTAL) {
      contCount += 1;
      contThicknessSum += samples.thickness[sample]!;
    }
  }
  return {
    step: state.step,
    seaLevelM: state.seaLevelM,
    landPct: (landArea / totalArea) * 100,
    contAreaPct: (contArea / totalArea) * 100,
    contVolumeKm3: contVolume,
    contMeanThicknessKm:
      contArea > 0 ? contVolume / (contArea * radiusSq) : 0,
    contThickBinsPct: bins.map((area) => (area / totalArea) * 100),
    sampleAlive: samples.aliveCount,
    sampleContCount: contCount,
    sampleContThicknessSumKm: contThicknessSum,
    sampleContMeanThicknessKm:
      contCount > 0 ? contThicknessSum / contCount : 0,
    activePlates: state.plates.activeCount,
    desiredSeaLevelM: detailed ? desiredSeaLevel(state) : null,
    landPctAtSea: detailed ? landPctAtSeaLevels(state) : null,
  };
}

function desiredSeaLevel(state: SimState): number {
  const { grid, fields } = state;
  const cells: { elevation: number; area: number }[] = [];
  let total = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    cells.push({
      elevation: fields.elevation[cell]!,
      area: grid.areas[cell]!,
    });
    total += grid.areas[cell]!;
  }
  cells.sort((a, b) => b.elevation - a.elevation);
  let remaining = state.targetLandFraction * total;
  for (const cell of cells) {
    if (remaining <= cell.area) return cell.elevation;
    remaining -= cell.area;
  }
  return cells[cells.length - 1]!.elevation;
}

function landPctAtSeaLevels(state: SimState): Record<string, number> {
  const { grid, fields } = state;
  const thresholds = [-2000, -1000, -500, 0, 500];
  const land = thresholds.map(() => 0);
  let total = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const area = grid.areas[cell]!;
    total += area;
    for (let index = 0; index < thresholds.length; index += 1) {
      if (fields.elevation[cell]! > thresholds[index]!) {
        land[index] = land[index]! + area;
      }
    }
  }
  const result: Record<string, number> = {};
  thresholds.forEach((threshold, index) => {
    result[String(threshold)] = (land[index]! / total) * 100;
  });
  return result;
}

// Diagnostics counters accumulated over the run (they reset
// every step except seaLevelClampedCount, read at the end).
const COUNTERS = [
  'gapCells',
  'overlapCells',
  'deletedOverlapSamples',
  'addedGapSamples',
  'thinnedSamples',
  'resampleAddedSamples',
  'deletedContinentalContContSamples',
  'deletedContinentalContContThicknessKm',
  'deletedOceanicOverlapSamples',
  'riftOceanizedGapSamples',
  'riftMarginOceanizedSamples',
  'thinnedContinentalSamples',
  'thinnedContinentalThicknessKm',
  'resampleAddedContinentalSamples',
  'resampleAddedContinentalThicknessKm',
  'islandArcContinentalizedSamples',
  'islandArcContinentalizedThicknessKm',
  'arcThickeningContinentalKm',
  'continentalThicknessTransferredMergeKm',
  'continentalThicknessTransferredThinningKm',
  'continentalThicknessCapTruncationKm',
  'continentalThicknessTransferLossKm',
  'riftOceanizedThicknessKm',
  'majorityFilteredCells',
  'protectedContinentalSamples',
  'diffusionVolumeDeltaKm3',
  'erosionErodedVolumeKm3',
  'erosionDepositedVolumeKm3',
  'erosionDepositedGrossVolumeKm3',
  'sedimentConsolidatedVolumeKm3',
  'depositionOutflowVolumeKm3',
  'erosionSampleErodedVolumeKm3',
  'erosionSampleDepositedVolumeKm3',
  'erosionSampleMeanErodedVolumeKm3',
  'erosionSampleMeanDepositedVolumeKm3',
  'erosionWritebackNoOwnerErodedVolumeKm3',
  'erosionWritebackNoOwnerDepositedVolumeKm3',
  'sedimentAccretedKm',
  'sedimentAccretionLostKm',
  'eventCollisionLockCount',
  'eventSmallPlateMergeCount',
  'eventRiftCount',
] as const;

type CounterName = (typeof COUNTERS)[number];

function hashState(state: SimState): string {
  const { fields, samples } = state;
  let hash = 14695981039346656037n;
  const prime = 1099511628211n;
  const mask = (1n << 64n) - 1n;
  const hashArray = (array: ArrayBufferView): void => {
    const bytes = new Uint8Array(
      array.buffer,
      array.byteOffset,
      array.byteLength,
    );
    for (let index = 0; index < bytes.length; index += 1) {
      hash ^= BigInt(bytes[index]!);
      hash = (hash * prime) & mask;
    }
  };
  hashArray(fields.elevation);
  hashArray(fields.plateId);
  hashArray(fields.crustType);
  hashArray(fields.thickness);
  hashArray(fields.age);
  hashArray(fields.volcanic);
  hashArray(fields.sediment);
  hashArray(fields.boundaryType);
  hashArray(samples.local);
  hashArray(samples.plate);
  hashArray(samples.crustType);
  hashArray(samples.thickness);
  return hash.toString(16).padStart(16, '0');
}

function makeState(
  n: number,
  seed: number,
  overrides: Partial<SimulationProcessConfig>,
): SimState {
  const grid = createSphereGrid(n);
  return createSimState(
    generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, seed),
    grid,
    overrides,
    seed,
  );
}

function selfcheck(): void {
  // The observer only reads state; verify the trajectory is
  // bit-identical with and without it on a short case.
  const plain = makeState(5, 3, {});
  const observed = makeState(5, 3, {});
  let sections = 0;
  observed.sectionObserver = (state) => {
    sections += 1;
    metrics(state);
  };
  for (let step = 0; step < 60; step += 1) {
    stepSimulation(plain);
    stepSimulation(observed);
  }
  const plainHash = hashState(plain);
  const observedHash = hashState(observed);
  console.log(`selfcheck sections observed: ${sections}`);
  console.log(`selfcheck hash plain:    ${plainHash}`);
  console.log(`selfcheck hash observed: ${observedHash}`);
  console.log(
    plainHash === observedHash
      ? 'selfcheck PASS: observer does not change the trajectory'
      : 'selfcheck FAIL: observer changed the trajectory',
  );
  if (plainHash !== observedHash) process.exitCode = 1;
}

interface SectionTotals {
  fieldVolumeDeltaKm3: number;
  fieldAreaDeltaPctPoints: number;
  sampleThicknessDeltaKm: number;
  sampleCountDelta: number;
}

function run(
  n: number,
  seed: number,
  steps: number,
  variant: string,
  balance: boolean,
  out: string | null,
): void {
  const overrides: Partial<SimulationProcessConfig> = {};
  for (const part of variant.split('+')) {
    const config = VARIANTS[part];
    if (!config) {
      throw new Error(
        `unknown variant ${part}; known: ${Object.keys(VARIANTS).join(', ')}`,
      );
    }
    Object.assign(overrides, config);
  }
  const state = makeState(n, seed, overrides);
  const initial = metrics(state, true);
  const series: Metrics[] = [initial];
  const counters = {} as Record<CounterName, number>;
  for (const name of COUNTERS) counters[name] = 0;
  const gapClassContThicknessKm = [0, 0, 0, 0];
  const gapClassContSamples = [0, 0, 0, 0];

  const sections = new Map<string, SectionTotals>();
  let previous = initial;
  if (balance) {
    state.sectionObserver = (observed, section) => {
      const current = metrics(observed);
      const totals = sections.get(section) ?? {
        fieldVolumeDeltaKm3: 0,
        fieldAreaDeltaPctPoints: 0,
        sampleThicknessDeltaKm: 0,
        sampleCountDelta: 0,
      };
      totals.fieldVolumeDeltaKm3 +=
        current.contVolumeKm3 - previous.contVolumeKm3;
      totals.fieldAreaDeltaPctPoints +=
        current.contAreaPct - previous.contAreaPct;
      totals.sampleThicknessDeltaKm +=
        current.sampleContThicknessSumKm -
        previous.sampleContThicknessSumKm;
      totals.sampleCountDelta +=
        current.sampleContCount - previous.sampleContCount;
      sections.set(section, totals);
      previous = current;
    };
  }

  const startedAt = new Date().toISOString();
  for (let step = 1; step <= steps; step += 1) {
    stepSimulation(state);
    for (const name of COUNTERS) {
      counters[name] += state.diagnostics[name];
    }
    for (let gapClass = 0; gapClass < 4; gapClass += 1) {
      gapClassContThicknessKm[gapClass] =
        gapClassContThicknessKm[gapClass]! +
        state.diagnostics.gapClassContinentalThicknessKm[gapClass]!;
      gapClassContSamples[gapClass] =
        gapClassContSamples[gapClass]! +
        state.diagnostics.gapClassContinentalSamples[gapClass]!;
    }
    if (step % 10 === 0 || step === steps) {
      series.push(metrics(state, true));
    }
  }
  state.sectionObserver = null;
  const final = metrics(state, true);

  let sectionFieldSum = 0;
  let sectionSampleSum = 0;
  const sectionRows = [...sections.entries()].map(([section, totals]) => {
    sectionFieldSum += totals.fieldVolumeDeltaKm3;
    sectionSampleSum += totals.sampleThicknessDeltaKm;
    return { section, ...totals };
  });
  const result = {
    n,
    seed,
    steps,
    variant,
    overrides,
    balance,
    startedAt,
    finishedAt: new Date().toISOString(),
    targetLandPct: state.targetLandFraction * 100,
    seaLevelClampedSteps: state.diagnostics.seaLevelClampedCount,
    initial,
    final,
    series,
    counters,
    gapClassContThicknessKm,
    gapClassContSamples,
    sections: sectionRows,
    closure: balance
      ? {
          fieldVolumeSectionsSumKm3: sectionFieldSum,
          fieldVolumeActualDeltaKm3:
            final.contVolumeKm3 - initial.contVolumeKm3,
          fieldVolumeClosureErrorKm3:
            sectionFieldSum - (final.contVolumeKm3 - initial.contVolumeKm3),
          sampleThicknessSectionsSumKm: sectionSampleSum,
          sampleThicknessActualDeltaKm:
            final.sampleContThicknessSumKm -
            initial.sampleContThicknessSumKm,
          sampleThicknessClosureErrorKm:
            sectionSampleSum -
            (final.sampleContThicknessSumKm -
              initial.sampleContThicknessSumKm),
        }
      : null,
    hash: hashState(state),
  };
  const summary =
    `n=${n} seed=${seed} steps=${steps} variant=${variant} ` +
    `land ${initial.landPct.toFixed(2)} -> ${final.landPct.toFixed(2)}% ` +
    `(target ${result.targetLandPct.toFixed(2)}), sea ${final.seaLevelM.toFixed(0)} m ` +
    `clamped ${result.seaLevelClampedSteps}, ` +
    `contArea ${initial.contAreaPct.toFixed(2)} -> ${final.contAreaPct.toFixed(2)}%, ` +
    `contVol ${(((final.contVolumeKm3 - initial.contVolumeKm3) / initial.contVolumeKm3) * 100).toFixed(2)}%, ` +
    `meanThick ${initial.contMeanThicknessKm.toFixed(2)} -> ${final.contMeanThicknessKm.toFixed(2)} km, ` +
    `sampleCont ${initial.sampleContCount} -> ${final.sampleContCount}, ` +
    `sampleThickSum ${(((final.sampleContThicknessSumKm - initial.sampleContThicknessSumKm) / initial.sampleContThicknessSumKm) * 100).toFixed(2)}%`;
  console.log(summary);
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
    console.log(`wrote ${out}`);
  } else {
    console.log(JSON.stringify(result, null, 1));
  }
}

const args = process.argv.slice(2);
function argValue(name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1]! : null;
}

if (args.includes('--selfcheck')) {
  selfcheck();
} else {
  run(
    Number(argValue('--n') ?? 6),
    Number(argValue('--seed') ?? 1),
    Number(argValue('--steps') ?? 300),
    argValue('--variant') ?? 'base',
    args.includes('--balance'),
    argValue('--out'),
  );
}
