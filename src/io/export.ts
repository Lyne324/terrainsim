// Exports (spec 9.4, M7 stage A): 16-bit PNG heightmap,
// RAW heightmap, colour image, GLB/OBJ sphere mesh, cell
// CSV/JSON and plate-info JSON, all for one computed step.
//
// The worker supplies an ExportSnapshot (full fields,
// recomputed from a checkpoint when the step is not the
// computation tip, because frames do not retain thickness
// or age); everything here is pure encoding on the main
// thread. Encoders run in chunks and yield to the event
// loop between chunks (progress callback + cancellation),
// so the UI stays operable during a large export.
//
// Grid -> image sampling follows spec 9.4: each pixel's
// latitude/longitude is found through the projection
// inverse (render/map2d.ts, shared with the 2D view), and
// scalar values are inverse-distance weighted from the
// nearest 3 cells. Categorical layers (plate, crust,
// boundary) and colour images use the nearest cell, which
// keeps boundaries sharp and colours exact.

import { zlib } from 'fflate';
import { EXPORT_DEFAULTS } from '../config/defaults.ts';
import { findNearestCell, type SphereGrid } from '../core/grid.ts';
import type { GeneratedInitialState } from '../core/init/types.ts';
import type { PlaybackFrame } from '../playback/frame.ts';
import {
  elevationColorRgb,
  inverseProjection,
  writeLayerColor,
  type DisplayLayer,
  type MapProjection,
} from '../render/map2d.ts';
import type { ExportSnapshot, SimEventRecord } from '../worker/protocol.ts';

export class ExportCancelledError extends Error {
  constructor() {
    super('書き出しを中止しました');
    this.name = 'ExportCancelledError';
  }
}

export interface ExportControl {
  /** 0..1 progress with a human-readable phase. */
  onProgress?: (fraction: number, message: string) => void;
  /** Set `cancelled = true` to abort between chunks. */
  signal?: { cancelled: boolean };
  /** Yield implementation; injectable for tests. */
  yieldNow?: () => Promise<void>;
}

const defaultYield = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

async function checkpoint(
  control: ExportControl,
  fraction: number,
  message: string,
): Promise<void> {
  if (control.signal?.cancelled) throw new ExportCancelledError();
  control.onProgress?.(Math.min(1, Math.max(0, fraction)), message);
  await (control.yieldNow ?? defaultYield)();
  if (control.signal?.cancelled) throw new ExportCancelledError();
}

export interface RasterOptions {
  width: number;
  height: number;
  projection?: MapProjection;
  centerLatitudeDeg?: number;
  centerLongitudeDeg?: number;
}

function validateRasterOptions(options: RasterOptions): void {
  if (
    !Number.isInteger(options.width) ||
    !Number.isInteger(options.height) ||
    options.width < 2 ||
    options.height < 2
  ) {
    throw new RangeError('画像サイズが不正です');
  }
}

/**
 * Pixel-centre latitude/longitude (radians) or null outside
 * the projection. Equirectangular follows spec 9.6: left
 * edge -180 degrees, top edge +90 degrees.
 */
function pixelLatLon(
  options: RasterOptions,
  column: number,
  row: number,
): readonly [number, number] | null {
  const projection = options.projection ?? 'equirectangular';
  if (
    projection === 'equirectangular' &&
    (options.centerLatitudeDeg ?? 0) === 0 &&
    (options.centerLongitudeDeg ?? 0) === 0
  ) {
    const longitude = -Math.PI + ((column + 0.5) / options.width) * 2 * Math.PI;
    const latitude = Math.PI / 2 - ((row + 0.5) / options.height) * Math.PI;
    return [latitude, longitude];
  }
  const x = ((column + 0.5) / options.width) * 2 - 1;
  const y = 1 - ((row + 0.5) / options.height) * 2;
  return inverseProjection(
    projection,
    x,
    y,
    ((options.centerLatitudeDeg ?? 0) * Math.PI) / 180,
    ((options.centerLongitudeDeg ?? 0) * Math.PI) / 180,
  );
}

/**
 * Inverse-distance-weighted scalar raster (nearest 3
 * cells, spec 9.4). Returns values and a mask (1 = inside
 * the projection). The nearest-cell search walks the
 * neighbour graph from the previous pixel's cell, so a
 * 4096x2048 raster needs only a few steps per pixel.
 */
export async function rasterizeScalar(
  grid: SphereGrid,
  values: Float32Array,
  options: RasterOptions,
  control: ExportControl = {},
): Promise<{ values: Float32Array; mask: Uint8Array }> {
  validateRasterOptions(options);
  const { width, height } = options;
  const raster = new Float32Array(width * height);
  const mask = new Uint8Array(width * height);
  const power = EXPORT_DEFAULTS.idwPower;
  const positions = grid.positions;
  // Equirectangular fast path: column longitudes and row
  // latitudes repeat, so their trig is precomputed once
  // instead of per pixel (4096x2048 = 8.4M pixels).
  const equirect =
    (options.projection ?? 'equirectangular') === 'equirectangular' &&
    (options.centerLatitudeDeg ?? 0) === 0 &&
    (options.centerLongitudeDeg ?? 0) === 0;
  const columnCos = new Float64Array(width);
  const columnSin = new Float64Array(width);
  if (equirect) {
    for (let column = 0; column < width; column += 1) {
      const longitude = -Math.PI + ((column + 0.5) / width) * 2 * Math.PI;
      columnCos[column] = Math.cos(longitude);
      columnSin[column] = Math.sin(longitude);
    }
  }
  let hint = 0;
  for (let row = 0; row < height; row += 1) {
    const rowLatitude = Math.PI / 2 - ((row + 0.5) / height) * Math.PI;
    const rowCos = Math.cos(rowLatitude);
    const rowSin = Math.sin(rowLatitude);
    for (let column = 0; column < width; column += 1) {
      let x: number;
      let y: number;
      let z: number;
      if (equirect) {
        x = rowCos * columnCos[column]!;
        y = rowCos * columnSin[column]!;
        z = rowSin;
      } else {
        const latLon = pixelLatLon(options, column, row);
        if (latLon === null) continue;
        const cosLatitude = Math.cos(latLon[0]);
        x = cosLatitude * Math.cos(latLon[1]);
        y = cosLatitude * Math.sin(latLon[1]);
        z = Math.sin(latLon[0]);
      }
      const nearest = findNearestCell(grid, x, y, z, hint);
      hint = nearest;
      // Nearest 3 among the nearest cell and its neighbours,
      // selected inline (no per-pixel closure/array).
      let bestCell = -1;
      let bestDistSq = Infinity;
      let secondCell = -1;
      let secondDistSq = Infinity;
      let thirdCell = -1;
      let thirdDistSq = Infinity;
      const edgeEnd = grid.neighborOffsets[nearest + 1]!;
      for (
        let edge = grid.neighborOffsets[nearest]! - 1;
        edge < edgeEnd;
        edge += 1
      ) {
        const cell =
          edge < grid.neighborOffsets[nearest]!
            ? nearest
            : grid.neighborIndices[edge]!;
        const offset = cell * 3;
        const dot =
          positions[offset]! * x +
          positions[offset + 1]! * y +
          positions[offset + 2]! * z;
        const distSq = Math.max(0, 2 - 2 * dot);
        if (distSq < bestDistSq) {
          thirdCell = secondCell;
          thirdDistSq = secondDistSq;
          secondCell = bestCell;
          secondDistSq = bestDistSq;
          bestCell = cell;
          bestDistSq = distSq;
        } else if (distSq < secondDistSq) {
          thirdCell = secondCell;
          thirdDistSq = secondDistSq;
          secondCell = cell;
          secondDistSq = distSq;
        } else if (distSq < thirdDistSq) {
          thirdCell = cell;
          thirdDistSq = distSq;
        }
      }
      const index = row * width + column;
      mask[index] = 1;
      if (bestDistSq < 1e-12) {
        raster[index] = values[bestCell]!;
        continue;
      }
      const bestWeight = bestDistSq ** (-power / 2);
      const secondWeight = secondCell >= 0 ? secondDistSq ** (-power / 2) : 0;
      const thirdWeight = thirdCell >= 0 ? thirdDistSq ** (-power / 2) : 0;
      raster[index] =
        (bestWeight * values[bestCell]! +
          secondWeight * (secondCell >= 0 ? values[secondCell]! : 0) +
          thirdWeight * (thirdCell >= 0 ? values[thirdCell]! : 0)) /
        (bestWeight + secondWeight + thirdWeight);
    }
    if (row % EXPORT_DEFAULTS.chunkRows === EXPORT_DEFAULTS.chunkRows - 1) {
      await checkpoint(
        control,
        (row + 1) / height,
        `画像を生成しています（${row + 1}/${height} 行）`,
      );
    }
  }
  return { values: raster, mask };
}

/** Nearest cell per pixel (-1 outside the projection). */
export async function rasterizeNearestCell(
  grid: SphereGrid,
  options: RasterOptions,
  control: ExportControl = {},
): Promise<Int32Array> {
  validateRasterOptions(options);
  const { width, height } = options;
  const cells = new Int32Array(width * height).fill(-1);
  let hint = 0;
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const latLon = pixelLatLon(options, column, row);
      if (latLon === null) continue;
      const [latitude, longitude] = latLon;
      const cosLatitude = Math.cos(latitude);
      const nearest = findNearestCell(
        grid,
        cosLatitude * Math.cos(longitude),
        cosLatitude * Math.sin(longitude),
        Math.sin(latitude),
        hint,
      );
      hint = nearest;
      cells[row * width + column] = nearest;
    }
    if (row % EXPORT_DEFAULTS.chunkRows === EXPORT_DEFAULTS.chunkRows - 1) {
      await checkpoint(
        control,
        (row + 1) / height,
        `画像を生成しています（${row + 1}/${height} 行）`,
      );
    }
  }
  return cells;
}

// ---- PNG encoding (own encoder; canvas is 8-bit only) ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength);
  for (let index = 0; index < 4; index += 1) {
    chunk[4 + index] = type.charCodeAt(index);
  }
  chunk.set(data, 8);
  view.setUint32(
    8 + data.byteLength,
    crc32(chunk.subarray(4, 8 + data.byteLength)),
  );
  return chunk;
}

function zlibAsync(data: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    zlib(data, { level: 6 }, (error, compressed) => {
      if (error) reject(error);
      else resolve(compressed);
    });
  });
}

async function encodePng(
  width: number,
  height: number,
  bitDepth: 8 | 16,
  colorType: 0 | 6,
  scanlines: Uint8Array,
): Promise<Uint8Array> {
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  // compression, filter, interlace stay 0.
  const idat = await zlibAsync(scanlines);
  const chunks = [
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0)),
  ];
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    png.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return png;
}

/** 16-bit grayscale PNG from row-major samples (filter 0). */
export async function encodePng16(
  width: number,
  height: number,
  samples: Uint16Array,
  control: ExportControl = {},
): Promise<Uint8Array> {
  if (samples.length !== width * height) {
    throw new RangeError('サンプル数が画像サイズと一致しません');
  }
  const scanlines = new Uint8Array(height * (1 + width * 2));
  for (let row = 0; row < height; row += 1) {
    const rowOffset = row * (1 + width * 2);
    scanlines[rowOffset] = 0;
    for (let column = 0; column < width; column += 1) {
      const sample = samples[row * width + column]!;
      const offset = rowOffset + 1 + column * 2;
      scanlines[offset] = sample >> 8;
      scanlines[offset + 1] = sample & 0xff;
    }
    if (row % EXPORT_DEFAULTS.chunkRows === EXPORT_DEFAULTS.chunkRows - 1) {
      await checkpoint(control, (row + 1) / height, 'PNGを符号化しています');
    }
  }
  return encodePng(width, height, 16, 0, scanlines);
}

/** 8-bit RGBA PNG from row-major pixels (filter 0). */
export async function encodePngRgba(
  width: number,
  height: number,
  rgba: Uint8ClampedArray,
  control: ExportControl = {},
): Promise<Uint8Array> {
  if (rgba.length !== width * height * 4) {
    throw new RangeError('ピクセル数が画像サイズと一致しません');
  }
  const scanlines = new Uint8Array(height * (1 + width * 4));
  for (let row = 0; row < height; row += 1) {
    const rowOffset = row * (1 + width * 4);
    scanlines[rowOffset] = 0;
    scanlines.set(
      rgba.subarray(row * width * 4, (row + 1) * width * 4),
      rowOffset + 1,
    );
    if (row % EXPORT_DEFAULTS.chunkRows === EXPORT_DEFAULTS.chunkRows - 1) {
      await checkpoint(control, (row + 1) / height, 'PNGを符号化しています');
    }
  }
  return encodePng(width, height, 8, 6, scanlines);
}

// ---- heightmap / RAW / colour ----

export interface HeightmapOptions extends RasterOptions {
  elevationMinM?: number;
  elevationMaxM?: number;
  /**
   * 'elevation' (default): the smoothed surface elevation,
   * unchanged from M7 stage A. 'base' (M7-C1 trial): the
   * base elevation e_base before transition smoothing,
   * trench deepening and volcanic/sediment composition,
   * exported as a separate re-import kind distinguished by
   * filename and metadata. Re-importing it re-derives crust
   * from e_base and re-applies smoothing once, instead of
   * double-counting the smoothing already in the default
   * export (the M7-B round-trip error). Measured at n=7 it
   * still exceeds the 50 m target on generated terrain
   * (trench placement and crust-type flips on re-derivation
   * dominate), so adoption is on hold; see the M7-C1 report.
   */
  source?: 'elevation' | 'base';
}

export interface ExportMetadata {
  format: string;
  step: number;
  timeMyr: number;
  subdivision: number;
  radiusKm: number;
  seaLevelM: number;
  [key: string]: unknown;
}

function baseMetadata(
  snapshot: ExportSnapshot,
  format: string,
): ExportMetadata {
  return {
    format,
    step: snapshot.step,
    timeMyr: snapshot.timeMyr,
    subdivision: snapshot.subdivision,
    radiusKm: snapshot.radiusKm,
    seaLevelM: snapshot.seaLevelM,
    elevationReference: 'sea level at export step (elevationM - seaLevelM)',
    coordinates:
      'latitude north positive, longitude east positive, -180..180 (spec 9.6)',
  };
}

/** Elevation relative to the export step's sea level, m. */
export function relativeElevation(snapshot: ExportSnapshot): Float32Array {
  const relative = new Float32Array(snapshot.elevationM.length);
  for (let cell = 0; cell < relative.length; cell += 1) {
    relative[cell] = snapshot.elevationM[cell]! - snapshot.seaLevelM;
  }
  return relative;
}

export async function exportHeightmapPng16(
  grid: SphereGrid,
  snapshot: ExportSnapshot,
  options: HeightmapOptions,
  control: ExportControl = {},
): Promise<{ png: Uint8Array; metadata: ExportMetadata }> {
  const min = options.elevationMinM ?? EXPORT_DEFAULTS.elevationMinM;
  const max = options.elevationMaxM ?? EXPORT_DEFAULTS.elevationMaxM;
  if (!(max > min)) throw new RangeError('標高範囲が不正です');
  const reimport = options.source === 'base';
  const sourceElevation =
    reimport && snapshot.elevationBaseM !== undefined
      ? snapshot.elevationBaseM
      : snapshot.elevationM;
  const relative = new Float32Array(sourceElevation.length);
  for (let cell = 0; cell < relative.length; cell += 1) {
    relative[cell] = sourceElevation[cell]! - snapshot.seaLevelM;
  }
  const { values } = await rasterizeScalar(
    grid,
    relative,
    { ...options, projection: 'equirectangular' },
    control,
  );
  const samples = new Uint16Array(values.length);
  for (let index = 0; index < values.length; index += 1) {
    const amount = (values[index]! - min) / (max - min);
    samples[index] = Math.round(Math.min(1, Math.max(0, amount)) * 65535);
    if (index % (EXPORT_DEFAULTS.chunkCells * 64) === 0 && index > 0) {
      await checkpoint(
        control,
        index / values.length,
        '標高を16bitに変換しています',
      );
    }
  }
  const png = await encodePng16(
    options.width,
    options.height,
    samples,
    control,
  );
  return {
    png,
    metadata: {
      ...baseMetadata(
        snapshot,
        reimport
          ? 'tectosim-heightmap-png16-reimport'
          : 'tectosim-heightmap-png16',
      ),
      elevationSource: reimport
        ? 'base elevation e_base before transition smoothing, trench deepening and volcanic/sediment composition (re-import trial, M7-C1)'
        : 'smoothed surface elevation',
      width: options.width,
      height: options.height,
      projection: 'equirectangular',
      pixelConvention: 'pixel centres; left edge -180 deg, top edge +90 deg',
      elevationMinM: min,
      elevationMaxM: max,
      encoding:
        'value = round(clamp((elevationM - min) / (max - min)) * 65535)',
      sampling: `inverse-distance weighting from nearest 3 cells (power ${EXPORT_DEFAULTS.idwPower})`,
    },
  };
}

export async function exportHeightmapRaw(
  grid: SphereGrid,
  snapshot: ExportSnapshot,
  options: RasterOptions & { dataType: 'int16' | 'float32' },
  control: ExportControl = {},
): Promise<{ raw: Uint8Array; metadata: ExportMetadata }> {
  const { values } = await rasterizeScalar(
    grid,
    relativeElevation(snapshot),
    { ...options, projection: 'equirectangular' },
    control,
  );
  const bytesPerValue = options.dataType === 'int16' ? 2 : 4;
  const raw = new Uint8Array(values.length * bytesPerValue);
  const view = new DataView(raw.buffer);
  for (let index = 0; index < values.length; index += 1) {
    if (options.dataType === 'int16') {
      view.setInt16(
        index * 2,
        Math.max(-32768, Math.min(32767, Math.round(values[index]!))),
        true,
      );
    } else {
      view.setFloat32(index * 4, values[index]!, true);
    }
    if (index % (EXPORT_DEFAULTS.chunkCells * 64) === 0 && index > 0) {
      await checkpoint(control, index / values.length, 'RAWを生成しています');
    }
  }
  return {
    raw,
    metadata: {
      ...baseMetadata(snapshot, 'tectosim-heightmap-raw'),
      width: options.width,
      height: options.height,
      projection: 'equirectangular',
      pixelConvention: 'pixel centres; left edge -180 deg, top edge +90 deg',
      dataType: options.dataType,
      byteOrder: 'little-endian',
      unit: 'm above sea level at export step',
      sampling: `inverse-distance weighting from nearest 3 cells (power ${EXPORT_DEFAULTS.idwPower})`,
    },
  };
}

/** Adapts an export snapshot to the renderers' state shape. */
export function snapshotDisplayState(
  snapshot: ExportSnapshot,
): GeneratedInitialState {
  const plateCapacity =
    snapshot.plates.reduce(
      (max, plate) => Math.max(max, plate.plateId + 1),
      0,
    ) || 1;
  const plateActive = new Uint8Array(plateCapacity);
  const omega0 = new Float64Array(plateCapacity * 3);
  for (const plate of snapshot.plates) {
    plateActive[plate.plateId] = plate.active ? 1 : 0;
    omega0.set(plate.omega, plate.plateId * 3);
  }
  return {
    crustType: snapshot.crustType,
    thickness: snapshot.thicknessKm,
    age: snapshot.ageMyr,
    plateId: snapshot.plateId,
    plateCount: plateCapacity,
    seedPositions: new Float32Array(0),
    targetFractions: new Float32Array(0),
    omega0,
    elevationM: snapshot.elevationM,
    boundaryType: snapshot.boundaryType,
    volcanic: snapshot.volcanicKm,
    sediment: snapshot.sedimentKm,
    hotspots: snapshot.hotspots,
    plateActive,
    seaLevelM: snapshot.seaLevelM,
  };
}

export async function exportColorImage(
  grid: SphereGrid,
  snapshot: ExportSnapshot,
  options: RasterOptions & { layer: DisplayLayer },
  control: ExportControl = {},
): Promise<{
  rgba: Uint8ClampedArray<ArrayBuffer>;
  png: Uint8Array;
  metadata: ExportMetadata;
}> {
  const cells = await rasterizeNearestCell(grid, options, control);
  const state = snapshotDisplayState(snapshot);
  const rgba: Uint8ClampedArray<ArrayBuffer> = new Uint8ClampedArray(
    options.width * options.height * 4,
  );
  for (let index = 0; index < cells.length; index += 1) {
    const cell = cells[index]!;
    if (cell < 0) continue; // transparent outside projection
    writeLayerColor(options.layer, cell, state, rgba, index * 4);
    if (index % (EXPORT_DEFAULTS.chunkCells * 64) === 0 && index > 0) {
      await checkpoint(
        control,
        index / cells.length,
        'カラー画像を生成しています',
      );
    }
  }
  const png = await encodePngRgba(options.width, options.height, rgba, control);
  return {
    rgba,
    png,
    metadata: {
      ...baseMetadata(snapshot, 'tectosim-color-image'),
      width: options.width,
      height: options.height,
      layer: options.layer,
      projection: options.projection ?? 'equirectangular',
      centerLatitudeDeg: options.centerLatitudeDeg ?? 0,
      centerLongitudeDeg: options.centerLongitudeDeg ?? 0,
      sampling: 'nearest cell',
    },
  };
}

// ---- sphere mesh (GLB / OBJ) ----

/**
 * Displaced vertex positions and colours. Coordinates use
 * the renderers' conversion (internal x,y,z with z north
 * -> x, z, -y, y up) and a unit sphere: radius
 * 1 + elevationKm / radiusKm * exaggeration, elevation
 * relative to sea level. Vertex count equals cell count
 * (spec 9.4).
 */
function meshVertices(
  grid: SphereGrid,
  snapshot: ExportSnapshot,
  exaggeration: number,
): { positions: Float32Array; colors: Float32Array } {
  const positions = new Float32Array(grid.cellCount * 3);
  const colors = new Float32Array(grid.cellCount * 3);
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const elevationM = snapshot.elevationM[cell]! - snapshot.seaLevelM;
    const radius = 1 + (elevationM / 1000 / snapshot.radiusKm) * exaggeration;
    const offset = cell * 3;
    positions[offset] = grid.positions[offset]! * radius;
    positions[offset + 1] = grid.positions[offset + 2]! * radius;
    positions[offset + 2] = -grid.positions[offset + 1]! * radius;
    const [red, green, blue] = elevationColorRgb(elevationM);
    colors[offset] = red / 255;
    colors[offset + 1] = green / 255;
    colors[offset + 2] = blue / 255;
  }
  return { positions, colors };
}

async function meshNormals(
  grid: SphereGrid,
  positions: Float32Array,
  control: ExportControl,
): Promise<Float32Array> {
  const normals = new Float32Array(positions.length);
  const triangles = grid.triangles;
  for (let face = 0; face < triangles.length; face += 3) {
    const a = triangles[face]! * 3;
    const b = triangles[face + 1]! * 3;
    const c = triangles[face + 2]! * 3;
    const abx = positions[b]! - positions[a]!;
    const aby = positions[b + 1]! - positions[a + 1]!;
    const abz = positions[b + 2]! - positions[a + 2]!;
    const acx = positions[c]! - positions[a]!;
    const acy = positions[c + 1]! - positions[a + 1]!;
    const acz = positions[c + 2]! - positions[a + 2]!;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    for (const offset of [a, b, c]) {
      normals[offset] = normals[offset]! + nx;
      normals[offset + 1] = normals[offset + 1]! + ny;
      normals[offset + 2] = normals[offset + 2]! + nz;
    }
    if (face % (EXPORT_DEFAULTS.chunkCells * 12) === 0 && face > 0) {
      await checkpoint(
        control,
        face / triangles.length,
        '法線を計算しています',
      );
    }
  }
  for (let offset = 0; offset < normals.length; offset += 3) {
    const length = Math.hypot(
      normals[offset]!,
      normals[offset + 1]!,
      normals[offset + 2]!,
    );
    if (length > 0) {
      normals[offset] = normals[offset]! / length;
      normals[offset + 1] = normals[offset + 1]! / length;
      normals[offset + 2] = normals[offset + 2]! / length;
    } else {
      normals[offset + 1] = 1;
    }
  }
  return normals;
}

function minMax(values: Float32Array, stride: number, component: number) {
  let min = Infinity;
  let max = -Infinity;
  for (let offset = component; offset < values.length; offset += stride) {
    const value = values[offset]!;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return [min, max] as const;
}

/** glTF 2.0 binary (GLB), vertex count = cell count. */
export async function exportGlb(
  grid: SphereGrid,
  snapshot: ExportSnapshot,
  options: { exaggeration: number },
  control: ExportControl = {},
): Promise<Uint8Array> {
  const { positions, colors } = meshVertices(
    grid,
    snapshot,
    options.exaggeration,
  );
  const normals = await meshNormals(grid, positions, control);
  const indices = grid.triangles;
  const binaryParts: Uint8Array[] = [];
  const bufferViews: Record<string, unknown>[] = [];
  let binaryLength = 0;
  const addView = (bytes: Uint8Array, target: number): number => {
    const padding = (4 - (binaryLength % 4)) % 4;
    if (padding > 0) {
      binaryParts.push(new Uint8Array(padding));
      binaryLength += padding;
    }
    bufferViews.push({
      buffer: 0,
      byteOffset: binaryLength,
      byteLength: bytes.byteLength,
      target,
    });
    binaryParts.push(bytes);
    binaryLength += bytes.byteLength;
    return bufferViews.length - 1;
  };
  const positionView = addView(
    new Uint8Array(
      positions.buffer,
      positions.byteOffset,
      positions.byteLength,
    ),
    34962,
  );
  const normalView = addView(
    new Uint8Array(normals.buffer, normals.byteOffset, normals.byteLength),
    34962,
  );
  const colorView = addView(
    new Uint8Array(colors.buffer, colors.byteOffset, colors.byteLength),
    34962,
  );
  const indexView = addView(
    new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength),
    34963,
  );
  const [minX, maxX] = minMax(positions, 3, 0);
  const [minY, maxY] = minMax(positions, 3, 1);
  const [minZ, maxZ] = minMax(positions, 3, 2);
  const gltf = {
    asset: { version: '2.0', generator: 'tectosim M7-A' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: `tectosim step ${snapshot.step}` }],
    meshes: [
      {
        primitives: [
          {
            attributes: {
              POSITION: 0,
              NORMAL: 1,
              COLOR_0: 2,
            },
            indices: 3,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          metallicFactor: 0,
          roughnessFactor: 1,
        },
      },
    ],
    accessors: [
      {
        bufferView: positionView,
        componentType: 5126,
        count: grid.cellCount,
        type: 'VEC3',
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
      },
      {
        bufferView: normalView,
        componentType: 5126,
        count: grid.cellCount,
        type: 'VEC3',
      },
      {
        bufferView: colorView,
        componentType: 5126,
        count: grid.cellCount,
        type: 'VEC3',
      },
      {
        bufferView: indexView,
        componentType: 5125,
        count: indices.length,
        type: 'SCALAR',
      },
    ],
    bufferViews,
    buffers: [{ byteLength: binaryLength }],
    extras: {
      ...baseMetadata(snapshot, 'tectosim-glb'),
      exaggeration: options.exaggeration,
      coordinates:
        'unit sphere, y up: (x, z, -y) of internal frame (z north); radius = 1 + elevationKm/radiusKm*exaggeration',
      vertexCount: grid.cellCount,
    },
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPadding = (4 - (jsonBytes.byteLength % 4)) % 4;
  const binaryPadding = (4 - (binaryLength % 4)) % 4;
  const totalLength =
    12 +
    8 +
    jsonBytes.byteLength +
    jsonPadding +
    8 +
    binaryLength +
    binaryPadding;
  const glb = new Uint8Array(totalLength);
  const view = new DataView(glb.buffer);
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLength, true);
  let offset = 12;
  view.setUint32(offset, jsonBytes.byteLength + jsonPadding, true);
  view.setUint32(offset + 4, 0x4e4f534a, true); // 'JSON'
  glb.set(jsonBytes, offset + 8);
  for (let index = 0; index < jsonPadding; index += 1) {
    glb[offset + 8 + jsonBytes.byteLength + index] = 0x20;
  }
  offset += 8 + jsonBytes.byteLength + jsonPadding;
  view.setUint32(offset, binaryLength + binaryPadding, true);
  view.setUint32(offset + 4, 0x004e4942, true); // 'BIN\0'
  let binaryOffset = offset + 8;
  for (const part of binaryParts) {
    glb.set(part, binaryOffset);
    binaryOffset += part.byteLength;
  }
  await checkpoint(control, 1, 'GLBを生成しました');
  return glb;
}

/** Wavefront OBJ with vertex colours (v x y z r g b). */
export async function exportObj(
  grid: SphereGrid,
  snapshot: ExportSnapshot,
  options: { exaggeration: number },
  control: ExportControl = {},
): Promise<string> {
  const { positions, colors } = meshVertices(
    grid,
    snapshot,
    options.exaggeration,
  );
  const normals = await meshNormals(grid, positions, control);
  const parts: string[] = [
    `# tectosim OBJ export, step ${snapshot.step}, time ${snapshot.timeMyr} Myr\n`,
    `# unit sphere, y up, exaggeration ${options.exaggeration}, vertex count = cell count ${grid.cellCount}\n`,
  ];
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const offset = cell * 3;
    parts.push(
      `v ${positions[offset]!.toFixed(6)} ${positions[offset + 1]!.toFixed(6)} ${positions[offset + 2]!.toFixed(6)} ${colors[offset]!.toFixed(4)} ${colors[offset + 1]!.toFixed(4)} ${colors[offset + 2]!.toFixed(4)}\n`,
    );
    if (cell % EXPORT_DEFAULTS.chunkCells === 0 && cell > 0) {
      await checkpoint(
        control,
        cell / grid.cellCount / 2,
        'OBJを生成しています',
      );
    }
  }
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const offset = cell * 3;
    parts.push(
      `vn ${normals[offset]!.toFixed(6)} ${normals[offset + 1]!.toFixed(6)} ${normals[offset + 2]!.toFixed(6)}\n`,
    );
  }
  const triangles = grid.triangles;
  for (let face = 0; face < triangles.length; face += 3) {
    const a = triangles[face]! + 1;
    const b = triangles[face + 1]! + 1;
    const c = triangles[face + 2]! + 1;
    parts.push(`f ${a}//${a} ${b}//${b} ${c}//${c}\n`);
    if (face % (EXPORT_DEFAULTS.chunkCells * 3) === 0 && face > 0) {
      await checkpoint(
        control,
        0.5 + face / triangles.length / 2,
        'OBJを生成しています',
      );
    }
  }
  return parts.join('');
}

// ---- cell data / plate info ----

const BOUNDARY_NAMES = ['interior', 'convergent', 'divergent', 'transform'];

function cellRecord(
  grid: SphereGrid,
  snapshot: ExportSnapshot,
  cell: number,
): Record<string, number | string> {
  return {
    cell,
    latitudeDeg: (grid.lat[cell]! * 180) / Math.PI,
    longitudeDeg: (grid.lon[cell]! * 180) / Math.PI,
    elevationM: snapshot.elevationM[cell]! - snapshot.seaLevelM,
    plateId: snapshot.plateId[cell]!,
    crustType: snapshot.crustType[cell] === 1 ? 'continental' : 'oceanic',
    thicknessKm: snapshot.thicknessKm[cell]!,
    ageMyr: snapshot.ageMyr[cell]!,
    boundaryType:
      BOUNDARY_NAMES[snapshot.boundaryType[cell]!] ??
      String(snapshot.boundaryType[cell]),
    volcanicKm: snapshot.volcanicKm[cell]!,
    sedimentKm: snapshot.sedimentKm[cell]!,
  };
}

export async function exportCellsCsv(
  grid: SphereGrid,
  snapshot: ExportSnapshot,
  control: ExportControl = {},
): Promise<string> {
  const parts: string[] = [
    'cell,latitudeDeg,longitudeDeg,elevationM,plateId,crustType,thicknessKm,ageMyr,boundaryType,volcanicKm,sedimentKm\n',
  ];
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const record = cellRecord(grid, snapshot, cell);
    parts.push(
      `${record.cell},${(record.latitudeDeg as number).toFixed(6)},${(record.longitudeDeg as number).toFixed(6)},${(record.elevationM as number).toFixed(2)},${record.plateId},${record.crustType},${(record.thicknessKm as number).toFixed(4)},${(record.ageMyr as number).toFixed(4)},${record.boundaryType},${(record.volcanicKm as number).toFixed(4)},${(record.sedimentKm as number).toFixed(4)}\n`,
    );
    if (cell % EXPORT_DEFAULTS.chunkCells === 0 && cell > 0) {
      await checkpoint(control, cell / grid.cellCount, 'CSVを生成しています');
    }
  }
  return parts.join('');
}

export async function exportCellsJson(
  grid: SphereGrid,
  snapshot: ExportSnapshot,
  control: ExportControl = {},
): Promise<string> {
  const parts: string[] = [
    `{"metadata":${JSON.stringify(baseMetadata(snapshot, 'tectosim-cells'))},"cells":[`,
  ];
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    if (cell > 0) parts.push(',');
    parts.push(JSON.stringify(cellRecord(grid, snapshot, cell)));
    if (cell % EXPORT_DEFAULTS.chunkCells === 0 && cell > 0) {
      await checkpoint(control, cell / grid.cellCount, 'JSONを生成しています');
    }
  }
  parts.push(']}\n');
  return parts.join('');
}

function omegaPole(
  omega: readonly [number, number, number],
  radiusKm: number,
): {
  poleLatitudeDeg: number;
  poleLongitudeDeg: number;
  angularSpeedDegPerMyr: number;
  maxSurfaceSpeedCmYr: number;
} {
  const magnitude = Math.hypot(omega[0], omega[1], omega[2]);
  if (magnitude === 0) {
    return {
      poleLatitudeDeg: 0,
      poleLongitudeDeg: 0,
      angularSpeedDegPerMyr: 0,
      maxSurfaceSpeedCmYr: 0,
    };
  }
  return {
    poleLatitudeDeg:
      (Math.asin(Math.max(-1, Math.min(1, omega[2] / magnitude))) * 180) /
      Math.PI,
    poleLongitudeDeg: (Math.atan2(omega[1], omega[0]) * 180) / Math.PI,
    angularSpeedDegPerMyr: (magnitude * 180) / Math.PI,
    // |omega| * R is km/Myr; 1 cm/yr = 10 km/Myr.
    maxSurfaceSpeedCmYr: (magnitude * radiusKm) / 10,
  };
}

/**
 * Plate information JSON (spec 9.4): per retained frame,
 * each plate's omega, pole, area and speed (area from the
 * frame's plate index and cell areas), plus the detailed
 * plate table and event log at the export step.
 */
export async function exportPlateInfoJson(
  grid: SphereGrid,
  snapshot: ExportSnapshot,
  frames: PlaybackFrame[],
  events: SimEventRecord[],
  control: ExportControl = {},
): Promise<string> {
  const radiusSquared = snapshot.radiusKm * snapshot.radiusKm;
  const history: unknown[] = [];
  for (let frameIndex = 0; frameIndex < frames.length; frameIndex += 1) {
    const frame = frames[frameIndex]!;
    const areaByIndex = new Float64Array(frame.plateIds.length);
    for (let cell = 0; cell < frame.plateIndex.length; cell += 1) {
      const index = frame.plateIndex[cell]!;
      areaByIndex[index] =
        areaByIndex[index]! + grid.areas[cell]! * radiusSquared;
    }
    const plates = [];
    for (let index = 0; index < frame.plateIds.length; index += 1) {
      const omega: [number, number, number] = [
        frame.omega[index * 3]!,
        frame.omega[index * 3 + 1]!,
        frame.omega[index * 3 + 2]!,
      ];
      plates.push({
        plateId: frame.plateIds[index]!,
        active: frame.plateActive[index] === 1,
        omegaRadPerMyr: omega,
        ...omegaPole(omega, snapshot.radiusKm),
        areaKm2: areaByIndex[index]!,
        areaFraction: areaByIndex[index]! / (4 * Math.PI * radiusSquared),
      });
    }
    history.push({
      step: frame.step,
      timeMyr: frame.timeMyr,
      seaLevelM: frame.seaLevelM,
      plates,
    });
    if (frameIndex % 16 === 0 && frameIndex > 0) {
      await checkpoint(
        control,
        frameIndex / frames.length,
        'プレート情報を生成しています',
      );
    }
  }
  const document = {
    metadata: baseMetadata(snapshot, 'tectosim-plate-info'),
    exportStep: {
      step: snapshot.step,
      timeMyr: snapshot.timeMyr,
      plates: snapshot.plates.map((plate) => ({
        ...plate,
        ...omegaPole(plate.omega, snapshot.radiusKm),
      })),
    },
    history,
    events,
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
