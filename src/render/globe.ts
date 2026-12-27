import {
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  Group,
  LineBasicMaterial,
  LineLoop,
  LineSegments,
  Mesh,
  MeshLambertMaterial,
  PerspectiveCamera,
  Raycaster,
  Scene,
  SRGBColorSpace,
  SphereGeometry,
  Vector2,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  INITIAL_GENERATION_DEFAULTS,
  PARAMETER_RANGES,
  RENDER_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../config/defaults.ts';
import type { SphereGrid } from '../core/grid.ts';
import { findNearestCell } from '../core/grid.ts';
import type { GeneratedInitialState } from '../core/init/types.ts';
import type { DisplayLayer, MapOverlays } from './map2d.ts';

interface ColorStop {
  elevationM: number;
  red: number;
  green: number;
  blue: number;
}

export interface ElevationLegendEntry {
  label: string;
  elevationM: number;
  color: string;
}

export type PaintPhase = 'hover' | 'start' | 'move' | 'end';

export interface GlobeOptions {
  radiusKm: number;
  exaggeration: number;
  onFps?: (fps: number) => void;
  onSelectCell?: (cell: number) => void;
  /** Brush point on the sphere (unit vector, z north). */
  onPaintPoint?: (center: [number, number, number], phase: PaintPhase) => void;
}

export interface Globe {
  updateElevation(elevationM: Float32Array): void;
  updateState(state: GeneratedInitialState): void;
  setLayer(layer: DisplayLayer): void;
  setOverlays(overlays: MapOverlays): void;
  setVisible(visible: boolean): void;
  setSelectedCell(cell: number | null): void;
  setExaggeration(exaggeration: number): void;
  /** Moves the camera to face a lat/lon (event markers). */
  focusOn(latitudeDeg: number, longitudeDeg: number): void;
  /** Hand-drawing mode: drag paints instead of rotating. */
  setPaintMode(enabled: boolean, brushRadiusKm: number): void;
  dispose(): void;
}

const OCEAN_STOPS: readonly ColorStop[] = [
  { elevationM: -6000, red: 0.02, green: 0.08, blue: 0.24 },
  { elevationM: -3000, red: 0.04, green: 0.27, blue: 0.53 },
  { elevationM: 0, red: 0.18, green: 0.68, blue: 0.78 },
];

const LAND_STOPS: readonly ColorStop[] = [
  { elevationM: 0, red: 0.18, green: 0.46, blue: 0.22 },
  { elevationM: 1200, red: 0.48, green: 0.58, blue: 0.25 },
  { elevationM: 2800, red: 0.48, green: 0.31, blue: 0.19 },
  { elevationM: 4500, red: 0.72, green: 0.68, blue: 0.61 },
  { elevationM: 6000, red: 0.97, green: 0.98, blue: 1 },
];

const LAYER_COLORS = [
  [0.16, 0.45, 0.69],
  [0.89, 0.49, 0.21],
  [0.37, 0.61, 0.36],
  [0.68, 0.45, 0.74],
  [0.83, 0.72, 0.25],
  [0.17, 0.65, 0.62],
  [0.8, 0.36, 0.44],
  [0.48, 0.52, 0.58],
  [0.47, 0.65, 0.26],
  [0.29, 0.49, 0.82],
  [0.78, 0.55, 0.34],
  [0.3, 0.62, 0.53],
] as const;

export const ELEVATION_COLOR_LEGEND: readonly ElevationLegendEntry[] = [
  { label: '深海 −6000 m', elevationM: -6000, color: '#05143d' },
  { label: '浅海 0 m', elevationM: 0, color: '#2eadd0' },
  { label: '低地 0 m', elevationM: 0, color: '#2e7638' },
  { label: '高地 2800 m', elevationM: 2800, color: '#7a4f30' },
  { label: '高山 +6000 m', elevationM: 6000, color: '#f8fafc' },
];

function assertExaggeration(exaggeration: number): void {
  const { min, max } = PARAMETER_RANGES.elevationExaggeration;
  if (
    !Number.isFinite(exaggeration) ||
    exaggeration < min ||
    exaggeration > max
  ) {
    throw new RangeError(
      `Elevation exaggeration must be between ${min} and ${max}`,
    );
  }
}

// Boundary colours (spec 5.5): convergent red, divergent blue,
// transform green. Index by boundaryType (0 = interior, unused).
const BOUNDARY_COLORS: readonly (readonly [number, number, number])[] = [
  [0.1, 0.16, 0.2],
  [0.96, 0.3, 0.23],
  [0.25, 0.55, 0.95],
  [0.3, 0.85, 0.45],
];

function writeColor(
  elevationM: number,
  state: GeneratedInitialState | null,
  layer: DisplayLayer,
  cell: number,
  boundaryOverlay: boolean,
  target: Float32Array,
  offset: number,
): void {
  if (boundaryOverlay && state !== null && state.boundaryType[cell] !== 0) {
    const color = BOUNDARY_COLORS[state.boundaryType[cell]!]!;
    target[offset] = color[0];
    target[offset + 1] = color[1];
    target[offset + 2] = color[2];
    return;
  }
  if (state !== null && layer === 'plateId') {
    const color = LAYER_COLORS[state.plateId[cell]! % LAYER_COLORS.length]!;
    target[offset] = color[0];
    target[offset + 1] = color[1];
    target[offset + 2] = color[2];
    return;
  }
  if (state !== null && layer === 'crustType') {
    const continental = state.crustType[cell] === 1;
    target[offset] = continental ? 0.83 : 0.18;
    target[offset + 1] = continental ? 0.61 : 0.48;
    target[offset + 2] = continental ? 0.32 : 0.69;
    return;
  }
  if (state !== null && layer === 'thickness') {
    const amount = Math.min(1, Math.max(0, (state.thickness[cell]! - 7) / 63));
    target[offset] = 0.16 + amount * 0.8;
    target[offset + 1] = 0.43 + (1 - amount) * 0.35;
    target[offset + 2] = 0.84 - amount * 0.67;
    return;
  }
  if (state !== null && layer === 'age') {
    const amount = Math.min(1, Math.max(0, state.age[cell]! / 100));
    target[offset] = 0.15 + amount * 0.78;
    target[offset + 1] = 0.71 - amount * 0.45;
    target[offset + 2] = 0.86 - amount * 0.27;
    return;
  }
  if (state !== null && layer === 'volcanic') {
    // Volcanic body 0..5 km: dark basalt to bright orange-red,
    // matching the 2D map.
    const amount = Math.min(1, Math.max(0, (state.volcanic?.[cell] ?? 0) / 5));
    target[offset] = 0.14 + amount * 0.86;
    target[offset + 1] = 0.16 + amount * 0.31;
    target[offset + 2] = 0.2 - amount * 0.08;
    return;
  }
  if (state !== null && layer === 'sediment') {
    // Sediment, square-root scale saturating at 2 km: deep
    // teal to pale yellow, matching the 2D map.
    const amount = Math.min(
      1,
      Math.sqrt(Math.max(0, (state.sediment?.[cell] ?? 0) / 2)),
    );
    target[offset] = 0.09 + amount * 0.85;
    target[offset + 1] = 0.27 + amount * 0.59;
    target[offset + 2] = 0.35 - amount * 0.04;
    return;
  }
  if (state !== null && layer === 'boundaryType') {
    const color = BOUNDARY_COLORS[state.boundaryType[cell]!]!;
    target[offset] = color[0];
    target[offset + 1] = color[1];
    target[offset + 2] = color[2];
    return;
  }
  const stops = elevationM < 0 ? OCEAN_STOPS : LAND_STOPS;
  let lower = stops[0]!;
  let upper = stops[stops.length - 1]!;
  for (let index = 1; index < stops.length; index += 1) {
    if (elevationM <= stops[index]!.elevationM) {
      upper = stops[index]!;
      lower = stops[index - 1]!;
      break;
    }
  }
  const amount =
    upper.elevationM === lower.elevationM
      ? 0
      : Math.min(
          1,
          Math.max(
            0,
            (elevationM - lower.elevationM) /
              (upper.elevationM - lower.elevationM),
          ),
        );
  target[offset] = lower.red + (upper.red - lower.red) * amount;
  target[offset + 1] = lower.green + (upper.green - lower.green) * amount;
  target[offset + 2] = lower.blue + (upper.blue - lower.blue) * amount;
}

export function createGlobe(
  container: HTMLElement,
  grid: SphereGrid,
  options: GlobeOptions,
): Globe {
  if (!Number.isFinite(options.radiusKm) || options.radiusKm <= 0) {
    throw new RangeError('Planet radius must be a positive finite number');
  }
  assertExaggeration(options.exaggeration);

  const scene = new Scene();
  scene.background = new Color('#101820');
  scene.add(new AmbientLight(0xffffff, 1.5));
  const sunlight = new DirectionalLight(0xffffff, 2.2);
  sunlight.position.set(-3, 4, 5);
  scene.add(sunlight);

  const camera = new PerspectiveCamera(38, 1, 0.01, 100);
  camera.position.set(0, 0, 3.2);

  const renderer = new WebGLRenderer({
    antialias: false,
    powerPreference: 'high-performance',
  });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.setPixelRatio(
    Math.min(window.devicePixelRatio || 1, RENDER_DEFAULTS.maxPixelRatio),
  );
  container.appendChild(renderer.domElement);

  const geometry = new BufferGeometry();
  const positionValues = new Float32Array(grid.positions.length);
  const colorValues = new Float32Array(grid.positions.length);
  const positionAttribute = new BufferAttribute(positionValues, 3);
  const colorAttribute = new BufferAttribute(colorValues, 3);
  geometry.setAttribute('position', positionAttribute);
  geometry.setAttribute('color', colorAttribute);
  geometry.setIndex(new BufferAttribute(grid.triangles, 1));

  const material = new MeshLambertMaterial({
    vertexColors: true,
  });
  const mesh = new Mesh(geometry, material);
  scene.add(mesh);

  const overlayGroup = new Group();
  scene.add(overlayGroup);
  const boundaryPositions = new Float32Array(
    (grid.neighborIndices.length / 2) * 6,
  );
  const boundaryColors = new Float32Array(boundaryPositions.length);
  const boundaryGeometry = new BufferGeometry();
  const boundaryAttribute = new BufferAttribute(boundaryPositions, 3);
  const boundaryColorAttribute = new BufferAttribute(boundaryColors, 3);
  boundaryGeometry.setAttribute('position', boundaryAttribute);
  boundaryGeometry.setAttribute('color', boundaryColorAttribute);
  const boundaryMaterial = new LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.9,
  });
  const boundaryLines = new LineSegments(boundaryGeometry, boundaryMaterial);
  overlayGroup.add(boundaryLines);

  const graticulePositions: number[] = [];
  const graticuleSpacingDeg =
    INITIAL_GENERATION_DEFAULTS.map.graticuleSpacingDeg;
  const graticuleSampleStepDeg =
    INITIAL_GENERATION_DEFAULTS.map.graticuleSampleStepDeg;
  const appendLinePair = (
    firstLatitudeDeg: number,
    firstLongitudeDeg: number,
    secondLatitudeDeg: number,
    secondLongitudeDeg: number,
  ): void => {
    for (const [latitudeDeg, longitudeDeg] of [
      [firstLatitudeDeg, firstLongitudeDeg],
      [secondLatitudeDeg, secondLongitudeDeg],
    ]) {
      const latitude = (latitudeDeg! * Math.PI) / 180;
      const longitude = (longitudeDeg! * Math.PI) / 180;
      graticulePositions.push(
        Math.cos(latitude) * Math.cos(longitude),
        Math.sin(latitude),
        -Math.cos(latitude) * Math.sin(longitude),
      );
    }
  };
  for (
    let longitudeDeg = -180;
    longitudeDeg <= 180;
    longitudeDeg += graticuleSpacingDeg
  ) {
    for (
      let latitudeDeg = -90;
      latitudeDeg < 90;
      latitudeDeg += graticuleSampleStepDeg
    ) {
      appendLinePair(
        latitudeDeg,
        longitudeDeg,
        Math.min(90, latitudeDeg + graticuleSampleStepDeg),
        longitudeDeg,
      );
    }
  }
  for (
    let latitudeDeg = -75;
    latitudeDeg <= 75;
    latitudeDeg += graticuleSpacingDeg
  ) {
    for (
      let longitudeDeg = -180;
      longitudeDeg < 180;
      longitudeDeg += graticuleSampleStepDeg
    ) {
      appendLinePair(
        latitudeDeg,
        longitudeDeg,
        latitudeDeg,
        Math.min(180, longitudeDeg + graticuleSampleStepDeg),
      );
    }
  }
  const graticuleGeometry = new BufferGeometry();
  graticuleGeometry.setAttribute(
    'position',
    new BufferAttribute(new Float32Array(graticulePositions), 3),
  );
  const graticuleMaterial = new LineBasicMaterial({
    color: '#d7e4ea',
    transparent: true,
    opacity: 0.3,
  });
  const graticuleLines = new LineSegments(graticuleGeometry, graticuleMaterial);
  overlayGroup.add(graticuleLines);

  const selectionMarker = new Mesh(
    new SphereGeometry(
      INITIAL_GENERATION_DEFAULTS.map.globeSelectionMarkerRadius,
      8,
      6,
    ),
    new MeshLambertMaterial({ color: '#fff3a8' }),
  );
  selectionMarker.visible = false;
  scene.add(selectionMarker);

  // Hotspot overlay markers (M4): a fixed pool of spheres at
  // the mantle-frame hotspot positions, scaled by strength.
  const hotspotMarkers: Mesh<SphereGeometry, MeshLambertMaterial>[] = [];
  for (let index = 0; index < PARAMETER_RANGES.hotspotCount.max; index += 1) {
    const marker = new Mesh(
      new SphereGeometry(
        INITIAL_GENERATION_DEFAULTS.map.globeHotspotMarkerRadius,
        12,
        8,
      ),
      new MeshLambertMaterial({ color: '#ff5a2a' }),
    );
    marker.visible = false;
    overlayGroup.add(marker);
    hotspotMarkers.push(marker);
  }

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 1.08;
  controls.maxDistance = 8;
  controls.zoomSpeed = 0.8;

  const resize = (): void => {
    const width = Math.max(container.clientWidth, 1);
    const height = Math.max(container.clientHeight, 1);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
  };
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);
  resize();

  let elevationM: Float32Array<ArrayBufferLike> = new Float32Array(
    grid.cellCount,
  );
  let state: GeneratedInitialState | null = null;
  let layer: DisplayLayer = 'elevation';
  let overlays: MapOverlays = {
    boundaries: false,
    velocity: false,
    forces: false,
    graticule: false,
    hotspots: false,
  };
  let selectedCell: number | null = null;
  let exaggeration = options.exaggeration;
  // Velocity/force arrows as one preallocated LineSegments
  // pool (two arrows per plate, three segments each): playback
  // updates attributes only and never recreates arrow meshes
  // (spec 10.3 rule 7).
  const maxArrows = SIMULATION_PROCESS_DEFAULTS.plateCapacity * 2;
  const arrowPositions = new Float32Array(maxArrows * 3 * 2 * 3);
  const arrowColors = new Float32Array(maxArrows * 3 * 2 * 3);
  const arrowGeometry = new BufferGeometry();
  const arrowPositionAttribute = new BufferAttribute(arrowPositions, 3);
  const arrowColorAttribute = new BufferAttribute(arrowColors, 3);
  arrowGeometry.setAttribute('position', arrowPositionAttribute);
  arrowGeometry.setAttribute('color', arrowColorAttribute);
  const arrowMaterial = new LineBasicMaterial({ vertexColors: true });
  const arrowLines = new LineSegments(arrowGeometry, arrowMaterial);
  arrowLines.frustumCulled = false;
  overlayGroup.add(arrowLines);
  // Brush preview circle (spec 8.4): a small circle of the
  // geodesic brush radius on the sphere, preallocated.
  const brushCirclePoints = 65;
  const brushPositions = new Float32Array(brushCirclePoints * 3);
  const brushGeometry = new BufferGeometry();
  const brushPositionAttribute = new BufferAttribute(brushPositions, 3);
  brushGeometry.setAttribute('position', brushPositionAttribute);
  const brushMaterial = new LineBasicMaterial({ color: '#ffffff' });
  const brushCircle = new LineLoop(brushGeometry, brushMaterial);
  brushCircle.frustumCulled = false;
  brushCircle.visible = false;
  overlayGroup.add(brushCircle);
  let paintMode = false;
  let brushRadiusKm = 300;
  let painting = false;
  const updateBrushCircle = (
    center: [number, number, number] | null,
  ): void => {
    if (center === null || !paintMode) {
      brushCircle.visible = false;
      return;
    }
    const [cx, cy, cz] = center;
    // Orthonormal basis around the centre.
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
    const angular = brushRadiusKm / options.radiusKm;
    const cosA = Math.cos(angular);
    const sinA = Math.sin(angular);
    const lift = 1.02;
    for (let index = 0; index < brushCirclePoints; index += 1) {
      const theta = (index / (brushCirclePoints - 1)) * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const x = (cx * cosA + (ux * cosT + vx * sinT) * sinA) * lift;
      const y = (cy * cosA + (uy * cosT + vy * sinT) * sinA) * lift;
      const z = (cz * cosA + (uz * cosT + vz * sinT) * sinA) * lift;
      brushPositions[index * 3] = x;
      brushPositions[index * 3 + 1] = z;
      brushPositions[index * 3 + 2] = -y;
    }
    brushPositionAttribute.needsUpdate = true;
    brushCircle.visible = true;
  };
  const arrowCentroids = new Float64Array(
    SIMULATION_PROCESS_DEFAULTS.plateCapacity * 3,
  );
  const arrowAreas = new Float64Array(
    SIMULATION_PROCESS_DEFAULTS.plateCapacity,
  );
  const velocityArrowColor = new Color('#fff3a8');
  const forceArrowColor = new Color(
    INITIAL_GENERATION_DEFAULTS.map.forceArrowColor,
  );
  const raycaster = new Raycaster();
  const pointer = new Vector2();
  let pointerStartX = -1;
  let pointerStartY = -1;
  const setArrowData = (): void => {
    let arrowCount = 0;
    const finish = (): void => {
      arrowGeometry.setDrawRange(0, arrowCount * 3 * 2);
      arrowLines.visible = arrowCount > 0;
      arrowPositionAttribute.needsUpdate = true;
      arrowColorAttribute.needsUpdate = true;
    };
    if ((!overlays.velocity && !overlays.forces) || state === null) {
      finish();
      return;
    }
    const centroids = arrowCentroids;
    const areas = arrowAreas;
    centroids.fill(0, 0, state.plateCount * 3);
    areas.fill(0, 0, state.plateCount);
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const plate = state.plateId[cell]!;
      const area = grid.areas[cell]!;
      const offset = cell * 3;
      const target = plate * 3;
      centroids[target] = centroids[target]! + grid.positions[offset]! * area;
      centroids[target + 1] =
        centroids[target + 1]! + grid.positions[offset + 1]! * area;
      centroids[target + 2] =
        centroids[target + 2]! + grid.positions[offset + 2]! * area;
      areas[plate] = areas[plate]! + area;
    }
    const writeVertex = (
      vertex: number,
      x: number,
      y: number,
      z: number,
      color: Color,
    ): void => {
      const offset = vertex * 3;
      // World (x, y, z-north) -> Three.js (x, z-north, -y).
      arrowPositions[offset] = x;
      arrowPositions[offset + 1] = z;
      arrowPositions[offset + 2] = -y;
      arrowColors[offset] = color.r;
      arrowColors[offset + 1] = color.g;
      arrowColors[offset + 2] = color.b;
    };
    for (let plate = 0; plate < state.plateCount; plate += 1) {
      if (state.plateActive !== undefined && state.plateActive[plate] !== 1) {
        continue;
      }
      const offset = plate * 3;
      const length = Math.hypot(
        centroids[offset]!,
        centroids[offset + 1]!,
        centroids[offset + 2]!,
      );
      if (length === 0 || areas[plate] === 0) continue;
      const x = centroids[offset]! / length;
      const y = centroids[offset + 1]! / length;
      const z = centroids[offset + 2]! / length;
      const lift = INITIAL_GENERATION_DEFAULTS.map.globeArrowLift;
      const originX = x * lift;
      const originY = y * lift;
      const originZ = z * lift;
      const addArrow = (
        vx: number,
        vy: number,
        vz: number,
        arrowLength: number,
        color: Color,
      ): void => {
        if (arrowCount >= maxArrows) return;
        const speed = Math.hypot(vx, vy, vz);
        if (speed === 0) return;
        const dx = vx / speed;
        const dy = vy / speed;
        const dz = vz / speed;
        const tipX = originX + dx * arrowLength;
        const tipY = originY + dy * arrowLength;
        const tipZ = originZ + dz * arrowLength;
        const headLength = INITIAL_GENERATION_DEFAULTS.map.globeArrowHeadLength;
        const headHalfWidth =
          INITIAL_GENERATION_DEFAULTS.map.globeArrowHeadWidth / 2;
        // Side vector perpendicular to the arrow and roughly
        // tangent to the sphere: cross(direction, centroid).
        let sideX = dy * z - dz * y;
        let sideY = dz * x - dx * z;
        let sideZ = dx * y - dy * x;
        const sideLength = Math.hypot(sideX, sideY, sideZ);
        if (sideLength === 0) return;
        sideX = (sideX / sideLength) * headHalfWidth;
        sideY = (sideY / sideLength) * headHalfWidth;
        sideZ = (sideZ / sideLength) * headHalfWidth;
        const baseX = tipX - dx * headLength;
        const baseY = tipY - dy * headLength;
        const baseZ = tipZ - dz * headLength;
        const vertex = arrowCount * 3 * 2;
        writeVertex(vertex, originX, originY, originZ, color);
        writeVertex(vertex + 1, tipX, tipY, tipZ, color);
        writeVertex(vertex + 2, tipX, tipY, tipZ, color);
        writeVertex(
          vertex + 3,
          baseX + sideX,
          baseY + sideY,
          baseZ + sideZ,
          color,
        );
        writeVertex(vertex + 4, tipX, tipY, tipZ, color);
        writeVertex(
          vertex + 5,
          baseX - sideX,
          baseY - sideY,
          baseZ - sideZ,
          color,
        );
        arrowCount += 1;
      };
      if (overlays.velocity) {
        const vx =
          state.omega0[offset + 1]! * z - state.omega0[offset + 2]! * y;
        const vy = state.omega0[offset + 2]! * x - state.omega0[offset]! * z;
        const vz = state.omega0[offset]! * y - state.omega0[offset + 1]! * x;
        addArrow(
          vx,
          vy,
          vz,
          INITIAL_GENERATION_DEFAULTS.map.globeArrowLength,
          velocityArrowColor,
        );
      }
      if (overlays.forces && state.plateForceByType !== undefined) {
        // Net driving force (slab pull + ridge push +
        // collision resistance), tangential component at
        // the plate centroid (M5 stage (5)).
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
        const tx = fx - radial * x;
        const ty = fy - radial * y;
        const tz = fz - radial * z;
        const magnitude = Math.hypot(tx, ty, tz);
        const mapDefaults = INITIAL_GENERATION_DEFAULTS.map;
        const scaled =
          mapDefaults.globeForceArrowMinLength +
          (mapDefaults.globeForceArrowMaxLength -
            mapDefaults.globeForceArrowMinLength) *
            Math.min(
              1,
              Math.log10(1 + magnitude / mapDefaults.forceArrowReference) / 2,
            );
        addArrow(tx, ty, tz, scaled, forceArrowColor);
      }
    }
    finish();
  };
  const updateHotspotMarkers = (): void => {
    const hotspots = state?.hotspots;
    for (let index = 0; index < hotspotMarkers.length; index += 1) {
      const marker = hotspotMarkers[index]!;
      if (
        !overlays.hotspots ||
        hotspots === undefined ||
        index >= hotspots.count
      ) {
        marker.visible = false;
        continue;
      }
      const offset = index * 3;
      const lift = INITIAL_GENERATION_DEFAULTS.map.globeHotspotLift;
      // World (x, y, z-north) -> Three.js (x, z-north, -y),
      // the same conversion as the cell positions.
      marker.position.set(
        hotspots.position[offset]! * lift,
        hotspots.position[offset + 2]! * lift,
        -hotspots.position[offset + 1]! * lift,
      );
      const scale = 0.6 + 0.4 * hotspots.strength[index]!;
      marker.scale.setScalar(scale);
      marker.visible = true;
    }
  };
  const updateGeometry = (): void => {
    const positions = positionValues;
    const colors = colorValues;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const elevation = elevationM[cell]!;
      if (!Number.isFinite(elevation)) {
        throw new RangeError(`Elevation for cell ${cell} must be finite`);
      }
      const sourceOffset = cell * 3;
      const scale = 1 + (elevation / 1000 / options.radiusKm) * exaggeration;
      positions[sourceOffset] = grid.positions[sourceOffset]! * scale;
      positions[sourceOffset + 1] = grid.positions[sourceOffset + 2]! * scale;
      positions[sourceOffset + 2] = -grid.positions[sourceOffset + 1]! * scale;
      writeColor(
        elevation - (state?.seaLevelM ?? 0),
        state,
        layer,
        cell,
        overlays.boundaries,
        colors,
        sourceOffset,
      );
    }
    positionAttribute.needsUpdate = true;
    colorAttribute.needsUpdate = true;
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
  };

  const updateBoundaryLines = (): void => {
    let lineCount = 0;
    if (state !== null && overlays.boundaries) {
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        for (
          let edge = grid.neighborOffsets[cell]!;
          edge < grid.neighborOffsets[cell + 1]!;
          edge += 1
        ) {
          const neighbor = grid.neighborIndices[edge]!;
          if (
            neighbor <= cell ||
            state.plateId[neighbor] === state.plateId[cell]
          ) {
            continue;
          }
          const first = cell * 3;
          const second = neighbor * 3;
          const target = lineCount * 6;
          const firstScale =
            1 +
            (elevationM[cell]! / 1000 / options.radiusKm) * exaggeration +
            INITIAL_GENERATION_DEFAULTS.map.globeBoundaryLift;
          const secondScale =
            1 +
            (elevationM[neighbor]! / 1000 / options.radiusKm) * exaggeration +
            INITIAL_GENERATION_DEFAULTS.map.globeBoundaryLift;
          boundaryPositions[target] = grid.positions[first]! * firstScale;
          boundaryPositions[target + 1] =
            grid.positions[first + 2]! * firstScale;
          boundaryPositions[target + 2] =
            -grid.positions[first + 1]! * firstScale;
          boundaryPositions[target + 3] = grid.positions[second]! * secondScale;
          boundaryPositions[target + 4] =
            grid.positions[second + 2]! * secondScale;
          boundaryPositions[target + 5] =
            -grid.positions[second + 1]! * secondScale;
          // Colour by the stronger boundary type of the two cells
          // (convergent > divergent > transform).
          const typeFirst = state.boundaryType[cell]!;
          const typeSecond = state.boundaryType[neighbor]!;
          const priority = (type: number): number =>
            type === 1 ? 3 : type === 2 ? 2 : type === 3 ? 1 : 0;
          const lineType =
            priority(typeFirst) >= priority(typeSecond)
              ? typeFirst
              : typeSecond;
          const lineColor = BOUNDARY_COLORS[lineType === 0 ? 1 : lineType]!;
          boundaryColors[target] = lineColor[0];
          boundaryColors[target + 1] = lineColor[1];
          boundaryColors[target + 2] = lineColor[2];
          boundaryColors[target + 3] = lineColor[0];
          boundaryColors[target + 4] = lineColor[1];
          boundaryColors[target + 5] = lineColor[2];
          lineCount += 1;
        }
      }
    }
    boundaryAttribute.needsUpdate = true;
    boundaryColorAttribute.needsUpdate = true;
    boundaryGeometry.setDrawRange(0, lineCount * 2);
    boundaryLines.visible = overlays.boundaries;
    graticuleLines.visible = overlays.graticule;
  };

  const setMarker = (cell: number | null): void => {
    if (cell === null) {
      selectionMarker.visible = false;
      return;
    }
    if (!Number.isInteger(cell) || cell < 0 || cell >= grid.cellCount) {
      throw new RangeError('Selected cell must be a valid grid index');
    }
    const offset = cell * 3;
    const scale =
      1 +
      (elevationM[cell]! / 1000 / options.radiusKm) * exaggeration +
      INITIAL_GENERATION_DEFAULTS.map.globeSelectionLift;
    selectionMarker.position.set(
      grid.positions[offset]! * scale,
      grid.positions[offset + 2]! * scale,
      -grid.positions[offset + 1]! * scale,
    );
    selectedCell = cell;
    selectionMarker.visible = true;
  };

  const pickPoint = (
    event: PointerEvent,
  ): [number, number, number] | null => {
    const bounds = renderer.domElement.getBoundingClientRect();
    pointer.set(
      ((event.clientX - bounds.left) / bounds.width) * 2 - 1,
      -((event.clientY - bounds.top) / bounds.height) * 2 + 1,
    );
    raycaster.setFromCamera(pointer, camera);
    const intersection = raycaster.intersectObject(mesh, false)[0];
    if (intersection === undefined) return null;
    const point = intersection.point;
    const length = Math.hypot(point.x, point.y, point.z) || 1;
    // Three.js (x, y-up, z) -> grid (x, -z, y), z north.
    return [point.x / length, -point.z / length, point.y / length];
  };
  const pointerDown = (event: PointerEvent): void => {
    pointerStartX = event.clientX;
    pointerStartY = event.clientY;
    if (paintMode) {
      const center = pickPoint(event);
      if (center !== null) {
        painting = true;
        renderer.domElement.setPointerCapture(event.pointerId);
        updateBrushCircle(center);
        options.onPaintPoint?.(center, 'start');
      }
    }
  };
  const pointerMove = (event: PointerEvent): void => {
    if (!paintMode) return;
    const center = pickPoint(event);
    updateBrushCircle(center);
    if (center !== null) {
      options.onPaintPoint?.(center, painting ? 'move' : 'hover');
    }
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
    if (
      Math.hypot(event.clientX - pointerStartX, event.clientY - pointerStartY) >
      4
    ) {
      return;
    }
    const center = pickPoint(event);
    if (center === null) return;
    const cell = findNearestCell(grid, center[0], center[1], center[2]);
    options.onSelectCell?.(cell);
  };
  renderer.domElement.addEventListener('pointerdown', pointerDown);
  renderer.domElement.addEventListener('pointermove', pointerMove);
  renderer.domElement.addEventListener('pointerup', pointerUp);

  updateGeometry();
  updateBoundaryLines();

  let frameCount = 0;
  let lastFpsTime = performance.now();
  const renderFrame = (): void => {
    controls.update();
    renderer.render(scene, camera);
    frameCount += 1;
    const currentTime = performance.now();
    const elapsed = currentTime - lastFpsTime;
    if (elapsed >= 1000) {
      options.onFps?.(Math.round((frameCount * 1000) / elapsed));
      frameCount = 0;
      lastFpsTime = currentTime;
    }
  };
  renderer.setAnimationLoop(renderFrame);

  return {
    updateElevation(nextElevation): void {
      if (nextElevation.length !== grid.cellCount) {
        throw new RangeError(
          `Expected ${grid.cellCount} elevation values, received ${nextElevation.length}`,
        );
      }
      elevationM = nextElevation;
      updateGeometry();
      updateBoundaryLines();
    },
    updateState(nextState): void {
      if (nextState.plateId.length !== grid.cellCount) {
        throw new RangeError('Globe state does not match the sphere grid');
      }
      state = nextState;
      elevationM = nextState.elevationM;
      updateGeometry();
      updateBoundaryLines();
      setArrowData();
      updateHotspotMarkers();
    },
    setLayer(nextLayer): void {
      layer = nextLayer;
      updateGeometry();
    },
    setOverlays(nextOverlays): void {
      overlays = { ...nextOverlays };
      updateBoundaryLines();
      setArrowData();
      updateGeometry();
      updateHotspotMarkers();
    },
    setVisible(visible): void {
      renderer.setAnimationLoop(visible ? renderFrame : null);
    },
    setSelectedCell(cell): void {
      selectedCell = cell;
      setMarker(cell);
    },
    focusOn(latitudeDeg, longitudeDeg): void {
      const latitude = (latitudeDeg * Math.PI) / 180;
      const longitude = (longitudeDeg * Math.PI) / 180;
      // Grid unit vector (z north) -> three.js (y up):
      // (x, y, z) -> (x, z, -y), as in the vertex buffers.
      const gx = Math.cos(latitude) * Math.cos(longitude);
      const gy = Math.cos(latitude) * Math.sin(longitude);
      const gz = Math.sin(latitude);
      const distance = Math.max(camera.position.length(), 1.2);
      camera.position.set(gx * distance, gz * distance, -gy * distance);
      camera.lookAt(0, 0, 0);
      controls.update();
    },
    setPaintMode(enabled, nextBrushRadiusKm): void {
      paintMode = enabled;
      brushRadiusKm = nextBrushRadiusKm;
      controls.enabled = !enabled;
      if (!enabled) {
        painting = false;
        brushCircle.visible = false;
      }
    },
    setExaggeration(nextExaggeration): void {
      assertExaggeration(nextExaggeration);
      exaggeration = nextExaggeration;
      updateGeometry();
      updateBoundaryLines();
      if (selectedCell !== null) setMarker(selectedCell);
    },
    dispose(): void {
      renderer.setAnimationLoop(null);
      renderer.domElement.removeEventListener('pointerdown', pointerDown);
      renderer.domElement.removeEventListener('pointermove', pointerMove);
      renderer.domElement.removeEventListener('pointerup', pointerUp);
      resizeObserver.disconnect();
      controls.dispose();
      geometry.dispose();
      material.dispose();
      boundaryGeometry.dispose();
      boundaryMaterial.dispose();
      graticuleGeometry.dispose();
      graticuleMaterial.dispose();
      selectionMarker.geometry.dispose();
      selectionMarker.material.dispose();
      for (const marker of hotspotMarkers) {
        marker.geometry.dispose();
        marker.material.dispose();
      }
      arrowGeometry.dispose();
      arrowMaterial.dispose();
      brushGeometry.dispose();
      brushMaterial.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
