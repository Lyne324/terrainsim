import {
  INITIAL_GENERATION_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../config/defaults.ts';
import { findNearestCell } from '../core/grid.ts';
import type { SphereGrid } from '../core/grid.ts';
import type { GeneratedInitialState } from '../core/init/types.ts';

export type MapProjection =
  'equirectangular' | 'robinson' | 'mollweide' | 'orthographic';

export type DisplayLayer =
  | 'elevation'
  | 'plateId'
  | 'crustType'
  | 'thickness'
  | 'age'
  | 'boundaryType'
  | 'volcanic'
  | 'sediment';

export interface MapOverlays {
  boundaries: boolean;
  velocity: boolean;
  forces: boolean;
  graticule: boolean;
  hotspots: boolean;
}

export interface Map2DOptions {
  layer: DisplayLayer;
  projection: MapProjection;
  overlays: MapOverlays;
  onSelectCell?: (cell: number) => void;
  onCenterChange?: (latitudeDeg: number, longitudeDeg: number) => void;
  /** Brush point on the sphere (unit vector, z north). */
  onPaintPoint?: (
    center: [number, number, number],
    phase: 'hover' | 'start' | 'move' | 'end',
  ) => void;
}

export interface Map2D {
  updateState(state: GeneratedInitialState): void;
  setLayer(layer: DisplayLayer): void;
  setProjection(projection: MapProjection): void;
  setOverlays(overlays: MapOverlays): void;
  setSelectedCell(cell: number | null): void;
  setCenter(latitudeDeg: number, longitudeDeg: number): void;
  /** Hand-drawing mode: drag paints instead of panning. */
  setPaintMode(
    enabled: boolean,
    brushRadiusKm: number,
    planetRadiusKm: number,
  ): void;
  dispose(): void;
}

const MAP_DEFAULTS = INITIAL_GENERATION_DEFAULTS.map;
const ROBINSON_X = new Float32Array([
  1, 0.9986, 0.9954, 0.99, 0.9822, 0.973, 0.96, 0.9427, 0.9216, 0.8962, 0.8679,
  0.835, 0.7986, 0.7597, 0.7186, 0.6732, 0.6213, 0.5722, 0.5322,
]);
const ROBINSON_Y = new Float32Array([
  0, 0.062, 0.124, 0.186, 0.248, 0.31, 0.372, 0.434, 0.4958, 0.5571, 0.6176,
  0.6769, 0.7346, 0.7903, 0.8435, 0.8936, 0.9394, 0.9761, 1,
]);
const PROJECTION_LATITUDE_STEPS = 90 / MAP_DEFAULTS.robinsonLatitudeStepDeg;
const PALETTE = [
  [42, 116, 176],
  [226, 126, 54],
  [95, 155, 91],
  [174, 116, 190],
  [212, 184, 64],
  [44, 166, 157],
  [204, 91, 112],
  [123, 133, 147],
  [120, 166, 67],
  [74, 126, 209],
  [198, 139, 86],
  [78, 159, 134],
] as const;

function interpolateRobinson(
  table: Float32Array,
  absoluteLatitude: number,
): number {
  const index = Math.min(
    PROJECTION_LATITUDE_STEPS,
    absoluteLatitude / MAP_DEFAULTS.robinsonLatitudeStepDeg,
  );
  const lowerIndex = Math.floor(index);
  const upperIndex = Math.min(PROJECTION_LATITUDE_STEPS, lowerIndex + 1);
  const amount = index - lowerIndex;
  return (
    table[lowerIndex]! + (table[upperIndex]! - table[lowerIndex]!) * amount
  );
}

function inverseLocalProjection(
  projection: MapProjection,
  x: number,
  y: number,
): readonly [number, number] | null {
  if (projection === 'equirectangular') {
    if (Math.abs(x) > 1 || Math.abs(y) > 1) return null;
    return [(y * Math.PI) / 2, x * Math.PI];
  }
  if (projection === 'robinson') {
    if (Math.abs(x) > 1 || Math.abs(y) > 1) return null;
    const sign = y < 0 ? -1 : 1;
    const targetY = Math.abs(y);
    let lower = 0;
    let upper = ROBINSON_Y.length - 1;
    while (upper - lower > 1) {
      const middle = Math.floor((lower + upper) / 2);
      if (ROBINSON_Y[middle]! < targetY) lower = middle;
      else upper = middle;
    }
    const amount =
      (targetY - ROBINSON_Y[lower]!) /
      (ROBINSON_Y[upper]! - ROBINSON_Y[lower]!);
    const latitudeDegrees =
      (lower + amount) * MAP_DEFAULTS.robinsonLatitudeStepDeg;
    const xCoefficient =
      ROBINSON_X[lower]! + (ROBINSON_X[upper]! - ROBINSON_X[lower]!) * amount;
    const latitude = (latitudeDegrees * sign * Math.PI) / 180;
    const longitude = (x * Math.PI) / xCoefficient;
    if (Math.abs(longitude) > Math.PI) return null;
    return [latitude, longitude];
  }
  if (projection === 'mollweide') {
    if (Math.abs(x) > 1 || Math.abs(y) > 1) return null;
    const theta = Math.asin(Math.max(-1, Math.min(1, y)));
    const cosine = Math.cos(theta);
    const longitude = Math.abs(cosine) < 1e-7 ? 0 : (x * Math.PI) / cosine;
    if (Math.abs(longitude) > Math.PI) return null;
    const latitude = Math.asin(
      Math.max(-1, Math.min(1, (2 * theta + Math.sin(2 * theta)) / Math.PI)),
    );
    return [latitude, longitude];
  }
  if (x * x + y * y > 1) return null;
  const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
  return [Math.asin(Math.max(-1, Math.min(1, y))), Math.atan2(x, z)];
}

function localToWorld(
  latitude: number,
  longitude: number,
  centerLatitude: number,
  centerLongitude: number,
): readonly [number, number] {
  const localX = Math.cos(latitude) * Math.cos(longitude);
  const localY = Math.cos(latitude) * Math.sin(longitude);
  const localZ = Math.sin(latitude);
  const cosCenterLatitude = Math.cos(centerLatitude);
  const sinCenterLatitude = Math.sin(centerLatitude);
  const cosCenterLongitude = Math.cos(centerLongitude);
  const sinCenterLongitude = Math.sin(centerLongitude);
  const x =
    localX * cosCenterLatitude * cosCenterLongitude -
    localY * sinCenterLongitude -
    localZ * sinCenterLatitude * cosCenterLongitude;
  const y =
    localX * cosCenterLatitude * sinCenterLongitude +
    localY * cosCenterLongitude -
    localZ * sinCenterLatitude * sinCenterLongitude;
  const z = localX * sinCenterLatitude + localZ * cosCenterLatitude;
  return [Math.asin(Math.max(-1, Math.min(1, z))), Math.atan2(y, x)];
}

function worldToLocal(
  latitude: number,
  longitude: number,
  centerLatitude: number,
  centerLongitude: number,
): readonly [number, number] {
  const x = Math.cos(latitude) * Math.cos(longitude);
  const y = Math.cos(latitude) * Math.sin(longitude);
  const z = Math.sin(latitude);
  const centerX = Math.cos(centerLatitude) * Math.cos(centerLongitude);
  const centerY = Math.cos(centerLatitude) * Math.sin(centerLongitude);
  const centerZ = Math.sin(centerLatitude);
  const eastX = -Math.sin(centerLongitude);
  const eastY = Math.cos(centerLongitude);
  const northX = -Math.sin(centerLatitude) * Math.cos(centerLongitude);
  const northY = -Math.sin(centerLatitude) * Math.sin(centerLongitude);
  const northZ = Math.cos(centerLatitude);
  const localX = x * centerX + y * centerY + z * centerZ;
  const localY = x * eastX + y * eastY;
  const localZ = x * northX + y * northY + z * northZ;
  return [
    Math.asin(Math.max(-1, Math.min(1, localZ))),
    Math.atan2(localY, localX),
  ];
}

export function inverseProjection(
  projection: MapProjection,
  x: number,
  y: number,
  centerLatitude = 0,
  centerLongitude = 0,
): readonly [number, number] | null {
  const local = inverseLocalProjection(projection, x, y);
  if (local === null) return null;
  return localToWorld(local[0], local[1], centerLatitude, centerLongitude);
}

export function forwardProjection(
  projection: MapProjection,
  latitude: number,
  longitude: number,
  centerLatitude = 0,
  centerLongitude = 0,
): readonly [number, number] | null {
  const [localLatitude, localLongitude] = worldToLocal(
    latitude,
    longitude,
    centerLatitude,
    centerLongitude,
  );
  if (projection === 'equirectangular') {
    return [localLongitude / Math.PI, (2 * localLatitude) / Math.PI];
  }
  if (projection === 'robinson') {
    const absoluteLatitude = (Math.abs(localLatitude) * 180) / Math.PI;
    const xCoefficient = interpolateRobinson(ROBINSON_X, absoluteLatitude);
    const yCoefficient = interpolateRobinson(ROBINSON_Y, absoluteLatitude);
    return [
      (localLongitude * xCoefficient) / Math.PI,
      Math.sign(localLatitude) * yCoefficient,
    ];
  }
  if (projection === 'mollweide') {
    let theta = localLatitude;
    for (let iteration = 0; iteration < 8; iteration += 1) {
      const denominator = 2 + 2 * Math.cos(2 * theta);
      if (denominator < 1e-10) break;
      theta -=
        (2 * theta + Math.sin(2 * theta) - Math.PI * Math.sin(localLatitude)) /
        denominator;
    }
    return [(localLongitude * Math.cos(theta)) / Math.PI, Math.sin(theta)];
  }
  const cosLatitude = Math.cos(localLatitude);
  const visibility = cosLatitude * Math.cos(localLongitude);
  if (visibility < -1e-10) return null;
  return [cosLatitude * Math.sin(localLongitude), Math.sin(localLatitude)];
}

function normalizeLongitude(longitude: number): number {
  return (
    (((longitude + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
  );
}

// Boundary colours (spec 5.5): convergent red, divergent blue,
// transform green. Index by boundaryType (0 = interior).
const BOUNDARY_COLORS: readonly (readonly [number, number, number])[] = [
  [36, 61, 73],
  [244, 104, 88],
  [64, 140, 242],
  [76, 217, 115],
];

// Elevation colour stops, identical to the 3D globe (globe.ts
// OCEAN_STOPS / LAND_STOPS) and to ELEVATION_COLOR_LEGEND, so 2D and
// 3D agree and the legend describes both. The previous 2D formula
// interpolated land from green (43,120,42) toward (248,15,252):
// red and blue rose with elevation while green fell, so high land
// turned magenta (bright pink above ~3000 m) even though the legend
// promises brown highland and white peaks. That was the magenta
// speckle on continents at step 300; a 555 m continental cell was
// itself greenish, surrounded by higher magenta cells.
const ELEVATION_STOPS: readonly (readonly [number, number, number, number])[] =
  [
    // [elevationM, red, green, blue] with RGB in 0..1.
    [-6000, 0.02, 0.08, 0.24],
    [-3000, 0.04, 0.27, 0.53],
    [0, 0.18, 0.68, 0.78],
    [0, 0.18, 0.46, 0.22],
    [1200, 0.48, 0.58, 0.25],
    [2800, 0.48, 0.31, 0.19],
    [4500, 0.72, 0.68, 0.61],
    [6000, 0.97, 0.98, 1],
  ];

/** Elevation colour as [red, green, blue] in 0..255 (2D map). */
export function elevationColorRgb(
  elevationM: number,
): readonly [number, number, number] {
  // Ocean stops are indices 0..2, land stops 3..7; the duplicated
  // 0 m stop keeps the coastline discontinuity.
  const first = elevationM < 0 ? 0 : 3;
  const last = elevationM < 0 ? 2 : ELEVATION_STOPS.length - 1;
  let lower = ELEVATION_STOPS[first]!;
  let upper = ELEVATION_STOPS[last]!;
  for (let index = first + 1; index <= last; index += 1) {
    if (elevationM <= ELEVATION_STOPS[index]![0]) {
      upper = ELEVATION_STOPS[index]!;
      lower = ELEVATION_STOPS[index - 1]!;
      break;
    }
  }
  const amount =
    upper[0] === lower[0]
      ? 0
      : Math.min(
          1,
          Math.max(0, (elevationM - lower[0]) / (upper[0] - lower[0])),
        );
  return [
    Math.round(255 * (lower[1] + (upper[1] - lower[1]) * amount)),
    Math.round(255 * (lower[2] + (upper[2] - lower[2]) * amount)),
    Math.round(255 * (lower[3] + (upper[3] - lower[3]) * amount)),
  ];
}

function writeColor(
  layer: DisplayLayer,
  cell: number,
  state: GeneratedInitialState,
  target: Uint8ClampedArray,
  offset: number,
): void {
  if (layer === 'elevation') {
    const color = elevationColorRgb(
      state.elevationM[cell]! - (state.seaLevelM ?? 0),
    );
    target[offset] = color[0];
    target[offset + 1] = color[1];
    target[offset + 2] = color[2];
  } else if (layer === 'plateId') {
    const color = PALETTE[state.plateId[cell]! % PALETTE.length]!;
    target[offset] = color[0];
    target[offset + 1] = color[1];
    target[offset + 2] = color[2];
  } else if (layer === 'crustType') {
    const continental = state.crustType[cell] === 1;
    target[offset] = continental ? 213 : 47;
    target[offset + 1] = continental ? 157 : 122;
    target[offset + 2] = continental ? 83 : 177;
  } else if (layer === 'thickness') {
    const amount = Math.min(1, Math.max(0, (state.thickness[cell]! - 7) / 63));
    target[offset] = 40 + amount * 205;
    target[offset + 1] = 110 + (1 - amount) * 90;
    target[offset + 2] = 215 - amount * 170;
  } else if (layer === 'age') {
    const amount = Math.min(1, Math.max(0, state.age[cell]! / 100));
    target[offset] = 38 + amount * 200;
    target[offset + 1] = 180 - amount * 115;
    target[offset + 2] = 220 - amount * 70;
  } else if (layer === 'volcanic') {
    // Volcanic body 0..5 km (hotspot cap): dark basalt to
    // bright orange-red. Absent field (initial state) is 0.
    const amount = Math.min(1, Math.max(0, (state.volcanic?.[cell] ?? 0) / 5));
    target[offset] = 36 + amount * 219;
    target[offset + 1] = 40 + amount * 80;
    target[offset + 2] = 52 - amount * 20;
  } else if (layer === 'sediment') {
    // Sediment thickness, square-root scale saturating at
    // 2 km: deep teal to pale yellow.
    const amount = Math.min(
      1,
      Math.sqrt(Math.max(0, (state.sediment?.[cell] ?? 0) / 2)),
    );
    target[offset] = 24 + amount * 216;
    target[offset + 1] = 70 + amount * 150;
    target[offset + 2] = 90 - amount * 10;
  } else {
    const color = BOUNDARY_COLORS[state.boundaryType[cell]!]!;
    target[offset] = color[0];
    target[offset + 1] = color[1];
    target[offset + 2] = color[2];
  }
  target[offset + 3] = 255;
}

/**
 * Writes one cell's display-layer colour as RGBA bytes.
 * Shared by the 2D map and colour-image export (spec 9.4)
 * so exported images match the on-screen layer colours.
 */
export function writeLayerColor(
  layer: DisplayLayer,
  cell: number,
  state: GeneratedInitialState,
  target: Uint8ClampedArray,
  offset: number,
): void {
  writeColor(layer, cell, state, target, offset);
}

function projectToPixel(
  projection: MapProjection,
  latitude: number,
  longitude: number,
  centerLatitude: number,
  centerLongitude: number,
  width: number,
  height: number,
): readonly [number, number] | null {
  const projected = forwardProjection(
    projection,
    latitude,
    longitude,
    centerLatitude,
    centerLongitude,
  );
  if (projected === null) return null;
  if (projection === 'orthographic') {
    return [
      width / 2 + projected[0] * (height / 2),
      height / 2 - projected[1] * (height / 2),
    ];
  }
  return [((projected[0] + 1) / 2) * width, ((1 - projected[1]) / 2) * height];
}

function drawGraticules(
  context: CanvasRenderingContext2D,
  projection: MapProjection,
  centerLatitude: number,
  centerLongitude: number,
  width: number,
  height: number,
): void {
  const step = MAP_DEFAULTS.graticuleSpacingDeg;
  const sampleStep = MAP_DEFAULTS.graticuleSampleStepDeg;
  context.save();
  context.strokeStyle = '#d7e4ea55';
  context.lineWidth = 0.75;
  context.beginPath();

  for (let longitudeDeg = -180; longitudeDeg <= 180; longitudeDeg += step) {
    let previousX = -1;
    let previousY = -1;
    for (let latitudeDeg = -90; latitudeDeg <= 90; latitudeDeg += sampleStep) {
      const point = projectToPixel(
        projection,
        (latitudeDeg * Math.PI) / 180,
        (longitudeDeg * Math.PI) / 180,
        centerLatitude,
        centerLongitude,
        width,
        height,
      );
      if (point === null) {
        previousX = -1;
        continue;
      }
      if (previousX >= 0 && Math.abs(point[0] - previousX) < width / 3) {
        context.moveTo(previousX, previousY);
        context.lineTo(point[0], point[1]);
      }
      previousX = point[0];
      previousY = point[1];
    }
  }
  for (let latitudeDeg = -75; latitudeDeg <= 75; latitudeDeg += step) {
    let previousX = -1;
    let previousY = -1;
    for (
      let longitudeDeg = -180;
      longitudeDeg <= 180;
      longitudeDeg += sampleStep
    ) {
      const point = projectToPixel(
        projection,
        (latitudeDeg * Math.PI) / 180,
        (longitudeDeg * Math.PI) / 180,
        centerLatitude,
        centerLongitude,
        width,
        height,
      );
      if (point === null) {
        previousX = -1;
        continue;
      }
      if (previousX >= 0 && Math.abs(point[0] - previousX) < width / 3) {
        context.moveTo(previousX, previousY);
        context.lineTo(point[0], point[1]);
      }
      previousX = point[0];
      previousY = point[1];
    }
  }
  context.stroke();
  context.restore();
}

function drawPlateArrows(
  kind: 'velocity' | 'forces',
  context: CanvasRenderingContext2D,
  grid: SphereGrid,
  state: GeneratedInitialState,
  projection: MapProjection,
  centerLatitude: number,
  centerLongitude: number,
  width: number,
  height: number,
  centroid: Float64Array,
  totalArea: Float64Array,
): void {
  centroid.fill(0, 0, state.plateCount * 3);
  totalArea.fill(0, 0, state.plateCount);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = state.plateId[cell]!;
    const area = grid.areas[cell]!;
    const offset = cell * 3;
    const target = plate * 3;
    centroid[target] = centroid[target]! + grid.positions[offset]! * area;
    centroid[target + 1] =
      centroid[target + 1]! + grid.positions[offset + 1]! * area;
    centroid[target + 2] =
      centroid[target + 2]! + grid.positions[offset + 2]! * area;
    totalArea[plate] = totalArea[plate]! + area;
  }
  context.save();
  const color = kind === 'forces' ? MAP_DEFAULTS.forceArrowColor : '#fff4bd';
  context.strokeStyle = color;
  context.fillStyle = color;
  context.lineWidth = MAP_DEFAULTS.velocityArrowLineWidthPx;
  for (let plate = 0; plate < state.plateCount; plate += 1) {
    const offset = plate * 3;
    const length = Math.hypot(
      centroid[offset]!,
      centroid[offset + 1]!,
      centroid[offset + 2]!,
    );
    if (length === 0 || totalArea[plate] === 0) continue;
    const x = centroid[offset]! / length;
    const y = centroid[offset + 1]! / length;
    const z = centroid[offset + 2]! / length;
    const latitude = Math.asin(Math.max(-1, Math.min(1, z)));
    const longitude = Math.atan2(y, x);
    const center = projectToPixel(
      projection,
      latitude,
      longitude,
      centerLatitude,
      centerLongitude,
      width,
      height,
    );
    if (center === null) continue;

    if (state.plateActive !== undefined && state.plateActive[plate] !== 1) {
      continue;
    }
    let velocityX: number;
    let velocityY: number;
    let velocityZ: number;
    if (kind === 'forces') {
      if (state.plateForceByType === undefined) continue;
      let fx = 0;
      let fy = 0;
      let fz = 0;
      for (let type = 0; type < 3; type += 1) {
        const forceOffset = plate * 9 + type * 3;
        fx += state.plateForceByType[forceOffset]!;
        fy += state.plateForceByType[forceOffset + 1]!;
        fz += state.plateForceByType[forceOffset + 2]!;
      }
      const radial = fx * x + fy * y + fz * z;
      velocityX = fx - radial * x;
      velocityY = fy - radial * y;
      velocityZ = fz - radial * z;
    } else {
      const omegaOffset = plate * 3;
      const omegaX = state.omega0[omegaOffset]!;
      const omegaY = state.omega0[omegaOffset + 1]!;
      const omegaZ = state.omega0[omegaOffset + 2]!;
      velocityX = omegaY * z - omegaZ * y;
      velocityY = omegaZ * x - omegaX * z;
      velocityZ = omegaX * y - omegaY * x;
    }
    const velocityLength = Math.hypot(velocityX, velocityY, velocityZ);
    if (velocityLength === 0) continue;
    const tangentX = velocityX / velocityLength;
    const tangentY = velocityY / velocityLength;
    const tangentZ = velocityZ / velocityLength;
    const arrowAngle = MAP_DEFAULTS.velocityArrowAngleRad;
    const destinationX =
      Math.cos(arrowAngle) * x + Math.sin(arrowAngle) * tangentX;
    const destinationY =
      Math.cos(arrowAngle) * y + Math.sin(arrowAngle) * tangentY;
    const destinationZ =
      Math.cos(arrowAngle) * z + Math.sin(arrowAngle) * tangentZ;
    const destination = projectToPixel(
      projection,
      Math.asin(Math.max(-1, Math.min(1, destinationZ))),
      Math.atan2(destinationY, destinationX),
      centerLatitude,
      centerLongitude,
      width,
      height,
    );
    if (destination === null) continue;
    const dx = destination[0] - center[0];
    const dy = destination[1] - center[1];
    if (Math.abs(dx) > width / 3) continue;
    const arrowHead = Math.max(
      MAP_DEFAULTS.velocityArrowHeadMinPx,
      Math.min(
        MAP_DEFAULTS.velocityArrowHeadMaxPx,
        Math.hypot(dx, dy) * MAP_DEFAULTS.velocityArrowHeadScale,
      ),
    );
    const angle = Math.atan2(dy, dx);
    context.beginPath();
    context.moveTo(center[0], center[1]);
    context.lineTo(destination[0], destination[1]);
    context.moveTo(
      destination[0] -
        arrowHead * Math.cos(angle - MAP_DEFAULTS.velocityArrowHeadAngleRad),
      destination[1] -
        arrowHead * Math.sin(angle - MAP_DEFAULTS.velocityArrowHeadAngleRad),
    );
    context.lineTo(destination[0], destination[1]);
    context.lineTo(
      destination[0] -
        arrowHead * Math.cos(angle + MAP_DEFAULTS.velocityArrowHeadAngleRad),
      destination[1] -
        arrowHead * Math.sin(angle + MAP_DEFAULTS.velocityArrowHeadAngleRad),
    );
    context.stroke();
    context.beginPath();
    context.arc(
      center[0],
      center[1],
      MAP_DEFAULTS.velocityArrowCenterRadiusPx,
      0,
      Math.PI * 2,
    );
    context.fill();
  }
  context.restore();
}

function drawHotspots(
  context: CanvasRenderingContext2D,
  state: GeneratedInitialState,
  projection: MapProjection,
  centerLatitude: number,
  centerLongitude: number,
  width: number,
  height: number,
): void {
  const hotspots = state.hotspots;
  if (hotspots === undefined || hotspots.count === 0) {
    return;
  }
  context.save();
  for (let index = 0; index < hotspots.count; index += 1) {
    const offset = index * 3;
    const x = hotspots.position[offset]!;
    const y = hotspots.position[offset + 1]!;
    const z = hotspots.position[offset + 2]!;
    const latitude = Math.asin(Math.max(-1, Math.min(1, z)));
    const longitude = Math.atan2(y, x);
    const point = projectToPixel(
      projection,
      latitude,
      longitude,
      centerLatitude,
      centerLongitude,
      width,
      height,
    );
    if (point === null) {
      continue;
    }
    const radius =
      MAP_DEFAULTS.hotspotMarkerRadiusPx *
      (0.6 + 0.4 * hotspots.strength[index]!);
    context.beginPath();
    context.arc(point[0], point[1], radius, 0, Math.PI * 2);
    context.fillStyle = '#ff5a2a';
    context.fill();
    context.lineWidth = 1.5;
    context.strokeStyle = '#fff3e0';
    context.stroke();
    context.beginPath();
    context.arc(point[0], point[1], radius * 0.35, 0, Math.PI * 2);
    context.fillStyle = '#ffe9a8';
    context.fill();
  }
  context.restore();
}

export function createMap2D(
  container: HTMLElement,
  grid: SphereGrid,
  state: GeneratedInitialState,
  options: Map2DOptions,
): Map2D {
  if (state.plateId.length !== grid.cellCount) {
    throw new RangeError('Map state does not match the sphere grid');
  }
  const canvas = document.createElement('canvas');
  canvas.className = 'map2d-canvas';
  canvas.setAttribute('aria-label', '2D 地図');
  container.appendChild(canvas);
  const context = canvas.getContext('2d', { alpha: false });
  if (context === null) {
    canvas.remove();
    throw new Error('Unable to create a 2D canvas context');
  }

  const lookupWidth = MAP_DEFAULTS.lookupWidth;
  const lookupHeight = MAP_DEFAULTS.lookupHeight;
  const nearestCells = new Uint32Array(lookupWidth * lookupHeight);
  let hint = 0;
  for (let row = 0; row < lookupHeight; row += 1) {
    const latitude = Math.PI / 2 - (row / (lookupHeight - 1)) * Math.PI;
    const cosLatitude = Math.cos(latitude);
    for (let column = 0; column < lookupWidth; column += 1) {
      const longitude = -Math.PI + (column / (lookupWidth - 1)) * 2 * Math.PI;
      const index = row * lookupWidth + column;
      hint = findNearestCell(
        grid,
        cosLatitude * Math.cos(longitude),
        cosLatitude * Math.sin(longitude),
        Math.sin(latitude),
        hint,
      );
      nearestCells[index] = hint;
    }
  }

  canvas.width = MAP_DEFAULTS.canvasWidth;
  canvas.height = MAP_DEFAULTS.canvasHeight;
  const image = context.createImageData(canvas.width, canvas.height);
  let currentState = state;
  let layer = options.layer;
  let projection = options.projection;
  let overlays = { ...options.overlays };
  let centerLatitude = 0;
  let centerLongitude = 0;
  let pointerX = -1;
  let pointerY = -1;
  let pointerStartX = -1;
  let pointerStartY = -1;
  let dragging = false;
  // Preallocated arrow-centroid scratch, reused every render.
  const arrowCentroid = new Float64Array(
    SIMULATION_PROCESS_DEFAULTS.plateCapacity * 3,
  );
  const arrowTotalArea = new Float64Array(
    SIMULATION_PROCESS_DEFAULTS.plateCapacity,
  );
  let disposed = false;
  let selectedCell = -1;
  let paintMode = false;
  let painting = false;
  let brushRadiusKm = 300;
  let planetRadiusKm = 6371;
  let brushCenter: [number, number, number] | null = null;

  const render = (): void => {
    if (disposed) return;
    const width = canvas.width;
    const height = canvas.height;
    const pixels = image.data;
    pixels.fill(0);
    for (let row = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1) {
        const x =
          projection === 'orthographic'
            ? (column + 0.5 - width / 2) / (height / 2)
            : ((column + 0.5) / width) * 2 - 1;
        const y =
          projection === 'orthographic'
            ? (height / 2 - row - 0.5) / (height / 2)
            : 1 - ((row + 0.5) / height) * 2;
        const position = inverseProjection(
          projection,
          x,
          y,
          centerLatitude,
          centerLongitude,
        );
        if (position === null) continue;
        const lookupX = Math.floor(
          (normalizeLongitude(position[1]) / (2 * Math.PI)) * (lookupWidth - 1),
        );
        const lookupY = Math.min(
          lookupHeight - 1,
          Math.max(
            0,
            Math.round(
              ((Math.PI / 2 - position[0]) / Math.PI) * (lookupHeight - 1),
            ),
          ),
        );
        const cell = nearestCells[lookupY * lookupWidth + lookupX]!;
        const offset = (row * width + column) * 4;
        writeColor(layer, cell, currentState, pixels, offset);
        if (overlays.boundaries && currentState.boundaryType[cell] !== 0) {
          const color = BOUNDARY_COLORS[currentState.boundaryType[cell]!]!;
          pixels[offset] = color[0];
          pixels[offset + 1] = color[1];
          pixels[offset + 2] = color[2];
        }
      }
    }
    context.putImageData(image, 0, 0);
    if (overlays.graticule) {
      drawGraticules(
        context,
        projection,
        centerLatitude,
        centerLongitude,
        width,
        height,
      );
    }
    if (overlays.hotspots) {
      drawHotspots(
        context,
        currentState,
        projection,
        centerLatitude,
        centerLongitude,
        width,
        height,
      );
    }
    if (overlays.velocity) {
      drawPlateArrows(
        'velocity',
        context,
        grid,
        currentState,
        projection,
        centerLatitude,
        centerLongitude,
        width,
        height,
        arrowCentroid,
        arrowTotalArea,
      );
    }
    if (overlays.forces) {
      drawPlateArrows(
        'forces',
        context,
        grid,
        currentState,
        projection,
        centerLatitude,
        centerLongitude,
        width,
        height,
        arrowCentroid,
        arrowTotalArea,
      );
    }
    if (paintMode && brushCenter !== null) {
      // Brush preview: project the geodesic small circle.
      const [cx, cy, cz] = brushCenter;
      const helper: [number, number, number] =
        Math.abs(cz) < 0.9 ? [0, 0, 1] : [1, 0, 0];
      let ux = cy * helper[2] - cz * helper[1];
      let uy = cz * helper[0] - cx * helper[2];
      let uz = cx * helper[1] - cy * helper[0];
      const uLength = Math.hypot(ux, uy, uz) || 1;
      ux /= uLength; uy /= uLength; uz /= uLength;
      const vx = cy * uz - cz * uy;
      const vy = cz * ux - cx * uz;
      const vz = cx * uy - cy * ux;
      const angular = brushRadiusKm / planetRadiusKm;
      const cosA = Math.cos(angular);
      const sinA = Math.sin(angular);
      context.beginPath();
      let previous: readonly [number, number] | null = null;
      for (let index = 0; index <= 64; index += 1) {
        const theta = (index / 64) * Math.PI * 2;
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);
        const x = cx * cosA + (ux * cosT + vx * sinT) * sinA;
        const y = cy * cosA + (uy * cosT + vy * sinT) * sinA;
        const z = cz * cosA + (uz * cosT + vz * sinT) * sinA;
        const latitude = Math.asin(Math.max(-1, Math.min(1, z)));
        const longitude = Math.atan2(y, x);
        const position = projectToPixel(
          projection,
          latitude,
          longitude,
          centerLatitude,
          centerLongitude,
          width,
          height,
        );
        if (
          position === null ||
          (previous !== null &&
            Math.abs(position[0] - previous[0]) > width / 2)
        ) {
          previous = null;
          continue;
        }
        if (previous === null) context.moveTo(position[0], position[1]);
        else context.lineTo(position[0], position[1]);
        previous = position;
      }
      context.strokeStyle = '#fff';
      context.lineWidth = 1.5;
      context.stroke();
    }
    if (selectedCell >= 0) {
      const position = projectToPixel(
        projection,
        grid.lat[selectedCell]!,
        grid.lon[selectedCell]!,
        centerLatitude,
        centerLongitude,
        width,
        height,
      );
      if (position !== null) {
        context.beginPath();
        context.arc(position[0], position[1], 6, 0, Math.PI * 2);
        context.strokeStyle = '#fff';
        context.lineWidth = 2;
        context.stroke();
      }
    }
  };

  const resizeObserver = new ResizeObserver(() => render());
  resizeObserver.observe(container);

  const pickPoint = (
    event: PointerEvent,
  ): [number, number, number] | null => {
    const bounds = canvas.getBoundingClientRect();
    const x =
      projection === 'orthographic'
        ? ((event.clientX - bounds.left - bounds.width / 2) /
            (bounds.height / 2)) *
          (canvas.height / bounds.height)
        : ((event.clientX - bounds.left) / bounds.width) * 2 - 1;
    const y =
      projection === 'orthographic'
        ? ((bounds.height / 2 - (event.clientY - bounds.top)) /
            (bounds.height / 2)) *
          (canvas.height / bounds.height)
        : 1 - ((event.clientY - bounds.top) / bounds.height) * 2;
    const position = inverseProjection(
      projection,
      x,
      y,
      centerLatitude,
      centerLongitude,
    );
    if (position === null) return null;
    const [latitude, longitude] = position;
    return [
      Math.cos(latitude) * Math.cos(longitude),
      Math.cos(latitude) * Math.sin(longitude),
      Math.sin(latitude),
    ];
  };
  const pointerDown = (event: PointerEvent): void => {
    if (paintMode) {
      const center = pickPoint(event);
      brushCenter = center;
      if (center !== null) {
        painting = true;
        canvas.setPointerCapture(event.pointerId);
        options.onPaintPoint?.(center, 'start');
      }
      render();
      return;
    }
    dragging = true;
    pointerX = event.clientX;
    pointerY = event.clientY;
    pointerStartX = event.clientX;
    pointerStartY = event.clientY;
    canvas.setPointerCapture(event.pointerId);
  };
  const pointerMove = (event: PointerEvent): void => {
    if (paintMode) {
      const center = pickPoint(event);
      brushCenter = center;
      if (center !== null) {
        options.onPaintPoint?.(center, painting ? 'move' : 'hover');
      }
      render();
      return;
    }
    if (!dragging) return;
    const deltaX = event.clientX - pointerX;
    const deltaY = event.clientY - pointerY;
    pointerX = event.clientX;
    pointerY = event.clientY;
    centerLongitude -= (deltaX / canvas.clientWidth) * 2 * Math.PI;
    centerLatitude += (deltaY / canvas.clientHeight) * Math.PI;
    centerLatitude = Math.max(
      -Math.PI / 2,
      Math.min(Math.PI / 2, centerLatitude),
    );
    options.onCenterChange?.(
      (centerLatitude * 180) / Math.PI,
      (centerLongitude * 180) / Math.PI,
    );
    render();
  };
  const pointerUp = (event: PointerEvent): void => {
    if (paintMode) {
      if (painting) {
        painting = false;
        const center = pickPoint(event);
        if (center !== null) options.onPaintPoint?.(center, 'end');
      }
      return;
    }
    if (!dragging) {
      return;
    }
    const movement = Math.hypot(
      event.clientX - pointerStartX,
      event.clientY - pointerStartY,
    );
    dragging = false;
    if (movement < 4) {
      const bounds = canvas.getBoundingClientRect();
      const x =
        projection === 'orthographic'
          ? ((event.clientX - bounds.left - bounds.width / 2) /
              (bounds.height / 2)) *
            (canvas.height / bounds.height)
          : ((event.clientX - bounds.left) / bounds.width) * 2 - 1;
      const y =
        projection === 'orthographic'
          ? ((bounds.height / 2 - (event.clientY - bounds.top)) /
              (bounds.height / 2)) *
            (canvas.height / bounds.height)
          : 1 - ((event.clientY - bounds.top) / bounds.height) * 2;
      const position = inverseProjection(
        projection,
        x,
        y,
        centerLatitude,
        centerLongitude,
      );
      if (position !== null) {
        const lookupX = Math.floor(
          (normalizeLongitude(position[1]) / (2 * Math.PI)) * (lookupWidth - 1),
        );
        const lookupY = Math.min(
          lookupHeight - 1,
          Math.max(
            0,
            Math.round(
              ((Math.PI / 2 - position[0]) / Math.PI) * (lookupHeight - 1),
            ),
          ),
        );
        selectedCell = nearestCells[lookupY * lookupWidth + lookupX]!;
        options.onSelectCell?.(selectedCell);
        render();
      }
    }
  };
  canvas.addEventListener('pointerdown', pointerDown);
  canvas.addEventListener('pointermove', pointerMove);
  canvas.addEventListener('pointerup', pointerUp);

  render();
  return {
    updateState(nextState): void {
      if (nextState.plateId.length !== grid.cellCount) {
        throw new RangeError('Map state does not match the sphere grid');
      }
      currentState = nextState;
      selectedCell = selectedCell >= grid.cellCount ? -1 : selectedCell;
      render();
    },
    setLayer(nextLayer): void {
      layer = nextLayer;
      render();
    },
    setProjection(nextProjection): void {
      projection = nextProjection;
      render();
    },
    setOverlays(nextOverlays): void {
      overlays = { ...nextOverlays };
      render();
    },
    setSelectedCell(cell): void {
      if (
        cell !== null &&
        (!Number.isInteger(cell) || cell < 0 || cell >= grid.cellCount)
      ) {
        throw new RangeError('Selected cell must be a valid grid index');
      }
      selectedCell = cell ?? -1;
      render();
    },
    setCenter(latitudeDeg, longitudeDeg): void {
      if (
        !Number.isFinite(latitudeDeg) ||
        latitudeDeg < -90 ||
        latitudeDeg > 90 ||
        !Number.isFinite(longitudeDeg)
      ) {
        throw new RangeError(
          'Map center must use a valid latitude and longitude',
        );
      }
      centerLatitude = (latitudeDeg * Math.PI) / 180;
      centerLongitude = (longitudeDeg * Math.PI) / 180;
      render();
    },
    setPaintMode(enabled, nextBrushRadiusKm, nextPlanetRadiusKm): void {
      paintMode = enabled;
      brushRadiusKm = nextBrushRadiusKm;
      planetRadiusKm = nextPlanetRadiusKm;
      if (!enabled) {
        painting = false;
        brushCenter = null;
      }
      render();
    },
    dispose(): void {
      disposed = true;
      resizeObserver.disconnect();
      canvas.removeEventListener('pointerdown', pointerDown);
      canvas.removeEventListener('pointermove', pointerMove);
      canvas.removeEventListener('pointerup', pointerUp);
      canvas.remove();
    },
  };
}
