// Temporary diagnostic: desired sea level vs elevation quantile.
import { createSphereGrid } from '../src/core/grid.ts';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
} from '../src/core/init/index.ts';
import { createSimState, stepSimulation } from '../src/core/sim.ts';

const grid = createSphereGrid(6);
const state = createSimState(
  generateInitialState(grid, DEFAULT_INITIAL_GENERATION_CONFIG, 1771396682),
  grid,
  { erosionEnabled: false },
  1771396682,
);
function report(label: string): void {
  const cells: { elevation: number; area: number }[] = [];
  let total = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    cells.push({
      elevation: state.fields.elevation[cell]!,
      area: grid.areas[cell]!,
    });
    total += grid.areas[cell]!;
  }
  cells.sort((a, b) => b.elevation - a.elevation);
  let remaining = state.targetLandFraction * total;
  let quantile = cells[cells.length - 1]!.elevation;
  for (const cell of cells) {
    if (remaining <= cell.area) {
      quantile = cell.elevation;
      break;
    }
    remaining -= cell.area;
  }
  const landAt = (sea: number): number => {
    let land = 0;
    for (const cell of cells) if (cell.elevation > sea) land += cell.area;
    return (land / total) * 100;
  };
  console.log(
    `${label}: step=${state.step} sea=${state.seaLevelM} clamp=${state.diagnostics.seaLevelClampedCount} ` +
      `target=${(state.targetLandFraction * 100).toFixed(3)} quantileElev=${quantile.toFixed(1)} ` +
      `land@0=${landAt(0).toFixed(2)} land@-50=${landAt(-50).toFixed(2)} land@-500=${landAt(-500).toFixed(2)} ` +
      `land@sea=${landAt(state.seaLevelM).toFixed(2)}`,
  );
}
report('initial');
for (let step = 0; step < 5; step += 1) {
  stepSimulation(state);
  report('after step');
}

{
  const bins = new Map<string, { area: number; elevArea: number; land500: number; land0: number }>();
  let total = 0;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    total += grid.areas[cell]!;
    if (state.fields.crustType[cell] !== 1) continue;
    const t = state.fields.thickness[cell]!;
    const key = t < 31 ? '<31' : t < 35 ? '31-35' : '>=35';
    const bin = bins.get(key) ?? { area: 0, elevArea: 0, land500: 0, land0: 0 };
    bin.area += grid.areas[cell]!;
    bin.elevArea += grid.areas[cell]! * state.fields.elevation[cell]!;
    if (state.fields.elevation[cell]! > -500) bin.land500 += grid.areas[cell]!;
    if (state.fields.elevation[cell]! > 0) bin.land0 += grid.areas[cell]!;
    bins.set(key, bin);
  }
  for (const [key, bin] of bins) {
    console.log(
      `cont thickness ${key}: area ${(bin.area / total * 100).toFixed(2)}% meanElev ${(bin.elevArea / bin.area).toFixed(0)} m ` +
      `land@-500 ${(bin.land500 / total * 100).toFixed(2)}% land@0 ${(bin.land0 / total * 100).toFixed(2)}%`,
    );
  }
}
