// Plate rotation (spec 5.1): quaternion update per plate,
// rotation matrices, and sample world positions.

import { type SimState } from './state.ts';

export function updateRotationMatrices(state: SimState): void {
  const { quaternion, rotationMatrix, count } = state.plates;
  for (let plate = 0; plate < count; plate += 1) {
    const q = plate * 4;
    const x = quaternion[q]!;
    const y = quaternion[q + 1]!;
    const z = quaternion[q + 2]!;
    const w = quaternion[q + 3]!;
    const m = plate * 9;
    rotationMatrix[m] = 1 - 2 * (y * y + z * z);
    rotationMatrix[m + 1] = 2 * (x * y - z * w);
    rotationMatrix[m + 2] = 2 * (x * z + y * w);
    rotationMatrix[m + 3] = 2 * (x * y + z * w);
    rotationMatrix[m + 4] = 1 - 2 * (x * x + z * z);
    rotationMatrix[m + 5] = 2 * (y * z - x * w);
    rotationMatrix[m + 6] = 2 * (x * z - y * w);
    rotationMatrix[m + 7] = 2 * (y * z + x * w);
    rotationMatrix[m + 8] = 1 - 2 * (x * x + y * y);
  }
}

// (a) Q <- dq (x) Q per plate (sin/cos once per plate), then every
// sample's world position from the rotation matrix, renormalized.
export function rotatePlates(state: SimState): void {
  const { plates, samples, config } = state;
  const dt = config.dtMyr;
  for (let plate = 0; plate < plates.count; plate += 1) {
    const o = plate * 3;
    const ox = plates.omega[o]!;
    const oy = plates.omega[o + 1]!;
    const oz = plates.omega[o + 2]!;
    const magnitude = Math.sqrt(ox * ox + oy * oy + oz * oz);
    if (magnitude === 0) {
      continue;
    }
    const halfAngle = (magnitude * dt) / 2;
    const scale = Math.sin(halfAngle) / magnitude;
    const dx = ox * scale;
    const dy = oy * scale;
    const dz = oz * scale;
    const dw = Math.cos(halfAngle);
    const q = plate * 4;
    const qx = plates.quaternion[q]!;
    const qy = plates.quaternion[q + 1]!;
    const qz = plates.quaternion[q + 2]!;
    const qw = plates.quaternion[q + 3]!;
    let nx = dw * qx + dx * qw + dy * qz - dz * qy;
    let ny = dw * qy - dx * qz + dy * qw + dz * qx;
    let nz = dw * qz + dx * qy - dy * qx + dz * qw;
    let nw = dw * qw - dx * qx - dy * qy - dz * qz;
    const inverse = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw);
    nx *= inverse;
    ny *= inverse;
    nz *= inverse;
    nw *= inverse;
    plates.quaternion[q] = nx;
    plates.quaternion[q + 1] = ny;
    plates.quaternion[q + 2] = nz;
    plates.quaternion[q + 3] = nw;
  }
  updateRotationMatrices(state);

  const matrix = plates.rotationMatrix;
  const aliveList = samples.aliveList;
  const samplePlate = samples.plate;
  const local = samples.local;
  const world = samples.world;
  for (let index = 0; index < samples.aliveCount; index += 1) {
    const sample = aliveList[index]!;
    const m = samplePlate[sample]! * 9;
    const offset = sample * 3;
    const lx = local[offset]!;
    const ly = local[offset + 1]!;
    const lz = local[offset + 2]!;
    const wx = matrix[m]! * lx + matrix[m + 1]! * ly + matrix[m + 2]! * lz;
    const wy = matrix[m + 3]! * lx + matrix[m + 4]! * ly + matrix[m + 5]! * lz;
    const wz = matrix[m + 6]! * lx + matrix[m + 7]! * ly + matrix[m + 8]! * lz;
    const inverse = 1 / Math.sqrt(wx * wx + wy * wy + wz * wz);
    world[offset] = wx * inverse;
    world[offset + 1] = wy * inverse;
    world[offset + 2] = wz * inverse;
  }
}
