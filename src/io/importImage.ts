// Image import (spec 9.5, 4.3; M7 stage B): equirectangular
// elevation / land-sea mask images sampled onto grid cells.
//
// Supported: 16-bit and 8-bit PNG (grayscale, RGB, RGBA,
// palette; non-interlaced), JPEG and other browser-decodable
// 8-bit images via createImageBitmap + canvas, and RAW
// Int16/Float32 with explicit dimensions. The aspect ratio
// must be 2:1 (spec 9.5); failures are errors with reasons,
// never partial application.
//
// Conversion: linear (sample 0..1 mapped to the specified
// min/max elevation) or land-sea mask (luminance threshold).
// Each cell's latitude/longitude bilinearly samples the
// image, wrapping at the left/right edges; the polar rows
// converge naturally because cells are the sampling points
// (spec 9.5). Returned elevation values are metres above
// the sea level at import time; the caller adds the current
// sea level to store absolute values in the edit log.

import { unzlibSync } from 'fflate';
import { EDIT_DEFAULTS } from '../config/defaults.ts';
import type { SphereGrid } from '../core/grid.ts';

export class ImageImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageImportError';
  }
}

export interface DecodedImage {
  width: number;
  height: number;
  /** Luminance samples, 0..1, row-major from the top. */
  luminance: Float32Array;
  /** Source bit depth (16 for 16-bit PNG). */
  bitDepth: number;
}

export interface ImageImportOptions {
  mode: 'elevation' | 'landSeaMask';
  /** Linear conversion range, m above sea level. */
  elevationMinM?: number;
  elevationMaxM?: number;
  /** Mask threshold on luminance 0..1. */
  maskThreshold?: number;
  /** Invert luminance before conversion. */
  invert?: boolean;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes a non-interlaced PNG (gray/RGB/RGBA/palette,
 * 8/16-bit; 1/2/4-bit grayscale expanded) to luminance.
 * Exported for tests; the UI entry is decodeImageFile.
 */
export function decodePng(bytes: Uint8Array): DecodedImage {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (
    bytes.length < 8 ||
    signature.some((value, index) => bytes[index] !== value)
  ) {
    throw new ImageImportError('PNGファイルではありません');
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset);
    const length = view.getUint32(0);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (data.length < length) {
      throw new ImageImportError('PNGが途中で切れています');
    }
    if (type === 'IHDR') {
      const header = new DataView(data.buffer, data.byteOffset);
      width = header.getUint32(0);
      height = header.getUint32(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      interlace = data[12]!;
    } else if (type === 'PLTE') {
      palette = data.slice();
    } else if (type === 'IDAT') {
      idat.push(data.slice());
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (width === 0 || height === 0 || idat.length === 0) {
    throw new ImageImportError('PNGのヘッダまたは画像データがありません');
  }
  if (interlace !== 0) {
    throw new ImageImportError(
      'インターレースPNGは未対応です。非インターレースで保存し直してください',
    );
  }
  const channels =
    colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (channels === 0) {
    throw new ImageImportError(`未対応のPNGカラータイプです: ${colorType}`);
  }
  if (![1, 2, 4, 8, 16].includes(bitDepth)) {
    throw new ImageImportError(`未対応のPNGビット深度です: ${bitDepth}`);
  }
  if (colorType === 3 && palette === null) {
    throw new ImageImportError('パレットPNGにPLTEがありません');
  }
  const compressedLength = idat.reduce((sum, part) => sum + part.length, 0);
  const compressed = new Uint8Array(compressedLength);
  let writeOffset = 0;
  for (const part of idat) {
    compressed.set(part, writeOffset);
    writeOffset += part.length;
  }
  let raw: Uint8Array;
  try {
    raw = unzlibSync(compressed);
  } catch (caught) {
    throw new ImageImportError(
      `PNGを展開できません: ${caught instanceof Error ? caught.message : String(caught)}`,
    );
  }
  const bitsPerPixel = channels * bitDepth;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const filterBpp = Math.max(1, Math.floor(bitsPerPixel / 8));
  if (raw.length < height * (rowBytes + 1)) {
    throw new ImageImportError('PNGの画像データが不足しています');
  }
  // Unfilter scanlines in place into a fresh buffer.
  const pixels = new Uint8Array(height * rowBytes);
  for (let row = 0; row < height; row += 1) {
    const filter = raw[row * (rowBytes + 1)]!;
    const source = raw.subarray(
      row * (rowBytes + 1) + 1,
      row * (rowBytes + 1) + 1 + rowBytes,
    );
    const target = pixels.subarray(row * rowBytes, (row + 1) * rowBytes);
    const previous =
      row > 0
        ? pixels.subarray((row - 1) * rowBytes, row * rowBytes)
        : null;
    for (let index = 0; index < rowBytes; index += 1) {
      const left = index >= filterBpp ? target[index - filterBpp]! : 0;
      const up = previous !== null ? previous[index]! : 0;
      const upLeft =
        previous !== null && index >= filterBpp
          ? previous[index - filterBpp]!
          : 0;
      let value = source[index]!;
      if (filter === 1) value = (value + left) & 0xff;
      else if (filter === 2) value = (value + up) & 0xff;
      else if (filter === 3) value = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) value = (value + paeth(left, up, upLeft)) & 0xff;
      else if (filter !== 0) {
        throw new ImageImportError(`未対応のPNGフィルタです: ${filter}`);
      }
      target[index] = value;
    }
  }
  const luminance = new Float32Array(width * height);
  const maxSample = 2 ** bitDepth - 1;
  const sampleAt = (pixel: number, channel: number): number => {
    if (bitDepth === 16) {
      const byteIndex = (pixel * channels + channel) * 2;
      const row = Math.floor(pixel / width);
      const rowStart = row * rowBytes;
      const withinRow = byteIndex - row * width * channels * 2;
      const index = rowStart + withinRow;
      return ((pixels[index]! << 8) | pixels[index + 1]!) / maxSample;
    }
    if (bitDepth === 8) {
      const row = Math.floor(pixel / width);
      const withinRow = (pixel - row * width) * channels + channel;
      return pixels[row * rowBytes + withinRow]! / maxSample;
    }
    // Sub-byte grayscale/palette indices, packed MSB first.
    const bitIndex = pixel * bitDepth;
    const row = Math.floor(pixel / width);
    const rowBitIndex = (pixel - row * width) * bitDepth;
    void bitIndex;
    const byte = pixels[row * rowBytes + Math.floor(rowBitIndex / 8)]!;
    const shift = 8 - bitDepth - (rowBitIndex % 8);
    return ((byte >> shift) & maxSample) / maxSample;
  };
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    if (colorType === 0 || colorType === 4) {
      luminance[pixel] = sampleAt(pixel, 0);
    } else if (colorType === 3) {
      const index = Math.round(sampleAt(pixel, 0) * maxSample) * 3;
      const red = palette![index] ?? 0;
      const green = palette![index + 1] ?? 0;
      const blue = palette![index + 2] ?? 0;
      luminance[pixel] =
        (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
    } else {
      const red = sampleAt(pixel, 0);
      const green = sampleAt(pixel, 1);
      const blue = sampleAt(pixel, 2);
      luminance[pixel] = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    }
  }
  return { width, height, luminance, bitDepth };
}

/** Decodes RAW Int16/Float32 (little-endian) height data. */
export function decodeRaw(
  bytes: Uint8Array,
  width: number,
  height: number,
  format: 'int16' | 'float32',
  elevationMinM: number,
  elevationMaxM: number,
): DecodedImage {
  const bytesPerSample = format === 'int16' ? 2 : 4;
  if (bytes.length < width * height * bytesPerSample) {
    throw new ImageImportError(
      `RAWデータが不足しています（${width}×${height} ${format} には ${width * height * bytesPerSample} バイト必要）`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const luminance = new Float32Array(width * height);
  const range = elevationMaxM - elevationMinM;
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const elevation =
      format === 'int16'
        ? view.getInt16(pixel * 2, true)
        : view.getFloat32(pixel * 4, true);
    // RAW values are elevations in metres; normalise into
    // the same 0..1 luminance the linear conversion maps
    // back through [min, max], so values round-trip.
    luminance[pixel] =
      range !== 0 ? (elevation - elevationMinM) / range : 0;
  }
  return { width, height, luminance, bitDepth: format === 'int16' ? 16 : 32 };
}

/**
 * Decodes an image file: PNG by the built-in decoder (keeps
 * 16-bit precision), anything else through the browser
 * (JPEG etc., 8-bit). RAW is handled by decodeRaw.
 */
export async function decodeImageFile(file: File): Promise<DecodedImage> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const isPng =
    bytes.length >= 8 &&
    bytes[0] === 137 &&
    bytes[1] === 80 &&
    bytes[2] === 78 &&
    bytes[3] === 71;
  if (isPng) return decodePng(bytes);
  if (typeof createImageBitmap === 'undefined') {
    throw new ImageImportError(
      'PNG以外の画像はこの環境では読めません（PNGで保存し直してください）',
    );
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch (caught) {
    throw new ImageImportError(
      `画像を読めません: ${caught instanceof Error ? caught.message : String(caught)}`,
    );
  }
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext('2d');
  if (context === null) {
    throw new ImageImportError('canvasが使えません');
  }
  context.drawImage(bitmap, 0, 0);
  const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
  const luminance = new Float32Array(bitmap.width * bitmap.height);
  for (let pixel = 0; pixel < luminance.length; pixel += 1) {
    luminance[pixel] =
      (0.2126 * data[pixel * 4]! +
        0.7152 * data[pixel * 4 + 1]! +
        0.0722 * data[pixel * 4 + 2]!) /
      255;
  }
  return {
    width: bitmap.width,
    height: bitmap.height,
    luminance,
    bitDepth: 8,
  };
}

/**
 * Samples a decoded equirectangular image onto grid cells
 * (spec 9.5): bilinear interpolation at each cell centre,
 * longitude wrapping, polar rows clamped. Returns per-cell
 * elevation (m above sea level) or land/sea mask (1/0).
 */
export function sampleImageToCells(
  grid: SphereGrid,
  image: DecodedImage,
  options: ImageImportOptions,
): Int16Array | Uint8Array {
  if (image.width !== image.height * 2) {
    throw new ImageImportError(
      `画像の比率が2:1ではありません（${image.width}×${image.height}）。正距円筒図法の2:1画像を指定してください`,
    );
  }
  const { width, height, luminance } = image;
  const minM = options.elevationMinM ?? EDIT_DEFAULTS.importElevationMinM;
  const maxM = options.elevationMaxM ?? EDIT_DEFAULTS.importElevationMaxM;
  const threshold = options.maskThreshold ?? EDIT_DEFAULTS.importMaskThreshold;
  const invert = options.invert === true;
  const elevation =
    options.mode === 'elevation' ? new Int16Array(grid.cellCount) : null;
  const mask =
    options.mode === 'landSeaMask' ? new Uint8Array(grid.cellCount) : null;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const latitude = grid.lat[cell]!;
    const longitude = grid.lon[cell]!;
    const x = ((longitude + Math.PI) / (2 * Math.PI)) * width - 0.5;
    const y = ((Math.PI / 2 - latitude) / Math.PI) * height - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.min(height - 2, Math.max(0, Math.floor(y)));
    const fx = x - x0;
    const fy = Math.min(1, Math.max(0, y - y0));
    const wrapX = (column: number): number =>
      ((column % width) + width) % width;
    const valueAt = (column: number, row: number): number =>
      luminance[row * width + wrapX(column)]!;
    let value =
      (valueAt(x0, y0) * (1 - fx) + valueAt(x0 + 1, y0) * fx) * (1 - fy) +
      (valueAt(x0, y0 + 1) * (1 - fx) + valueAt(x0 + 1, y0 + 1) * fx) * fy;
    if (invert) value = 1 - value;
    if (elevation !== null) {
      const metres = minM + value * (maxM - minM);
      elevation[cell] = Math.round(
        Math.min(32767, Math.max(-32768, metres)),
      );
    } else {
      mask![cell] = value >= threshold ? 1 : 0;
    }
  }
  return elevation ?? mask!;
}
