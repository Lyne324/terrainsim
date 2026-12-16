import {
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  Mesh,
  MeshLambertMaterial,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { PARAMETER_RANGES, RENDER_DEFAULTS } from '../config/defaults.ts';
import type { SphereGrid } from '../core/grid.ts';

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

export interface GlobeOptions {
  radiusKm: number;
  exaggeration: number;
  onFps?: (fps: number) => void;
}

export interface Globe {
  updateElevation(elevationM: Float32Array): void;
  setExaggeration(exaggeration: number): void;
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

function writeColor(
  elevationM: number,
  target: Float32Array,
  offset: number,
): void {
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
  let exaggeration = options.exaggeration;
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
      writeColor(elevation, colors, sourceOffset);
    }
    positionAttribute.needsUpdate = true;
    colorAttribute.needsUpdate = true;
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
  };

  updateGeometry();

  let frameCount = 0;
  let lastFpsTime = performance.now();
  renderer.setAnimationLoop(() => {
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
  });

  return {
    updateElevation(nextElevation): void {
      if (nextElevation.length !== grid.cellCount) {
        throw new RangeError(
          `Expected ${grid.cellCount} elevation values, received ${nextElevation.length}`,
        );
      }
      elevationM = nextElevation;
      updateGeometry();
    },
    setExaggeration(nextExaggeration): void {
      assertExaggeration(nextExaggeration);
      exaggeration = nextExaggeration;
      updateGeometry();
    },
    dispose(): void {
      renderer.setAnimationLoop(null);
      resizeObserver.disconnect();
      controls.dispose();
      geometry.dispose();
      material.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
