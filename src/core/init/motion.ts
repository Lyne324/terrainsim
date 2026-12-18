import type { Rng } from '../rng.ts';
import type { MotionGenerationParams } from './types.ts';
import { PLANET_DEFAULTS } from '../../config/defaults.ts';

const KM_PER_MYR_PER_CM_PER_YR = 10;

export interface EulerPole {
  latDeg: number;
  lonDeg: number;
  maxSpeedCmYr: number;
  clockwise: boolean;
}

export function poleToOmega(
  poleLatDeg: number,
  poleLonDeg: number,
  maxSpeedCmYr: number,
  clockwise: boolean,
  radiusKm: number = PLANET_DEFAULTS.radiusKm,
): [number, number, number] {
  if (
    !Number.isFinite(poleLatDeg) ||
    poleLatDeg < -90 ||
    poleLatDeg > 90 ||
    !Number.isFinite(poleLonDeg) ||
    !Number.isFinite(maxSpeedCmYr) ||
    maxSpeedCmYr < 0 ||
    !Number.isFinite(radiusKm) ||
    radiusKm <= 0
  ) {
    throw new RangeError('Invalid Euler pole or speed');
  }
  const latitude = (poleLatDeg * Math.PI) / 180;
  const longitude = (poleLonDeg * Math.PI) / 180;
  const direction = clockwise ? -1 : 1;
  const magnitude =
    (maxSpeedCmYr * KM_PER_MYR_PER_CM_PER_YR) / radiusKm;
  return [
    direction * magnitude * Math.cos(latitude) * Math.cos(longitude),
    direction * magnitude * Math.cos(latitude) * Math.sin(longitude),
    direction * magnitude * Math.sin(latitude),
  ];
}

export function omegaToPole(
  omega: ArrayLike<number>,
  radiusKm: number = PLANET_DEFAULTS.radiusKm,
): EulerPole {
  if (
    omega.length !== 3 ||
    !Number.isFinite(omega[0]) ||
    !Number.isFinite(omega[1]) ||
    !Number.isFinite(omega[2]) ||
    !Number.isFinite(radiusKm) ||
    radiusKm <= 0
  ) {
    throw new RangeError('Angular velocity must be a finite 3-vector');
  }
  const x = omega[0]!;
  const y = omega[1]!;
  const z = omega[2]!;
  const magnitude = Math.sqrt(x * x + y * y + z * z);
  if (magnitude === 0) {
    return { latDeg: 0, lonDeg: 0, maxSpeedCmYr: 0, clockwise: false };
  }
  return {
    latDeg: (Math.asin(z / magnitude) * 180) / Math.PI,
    lonDeg: (Math.atan2(y, x) * 180) / Math.PI,
    maxSpeedCmYr:
      (magnitude * radiusKm) / KM_PER_MYR_PER_CM_PER_YR,
    clockwise: false,
  };
}

export function surfaceSpeedCmYr(
  omega: ArrayLike<number>,
  pointUnitVector: ArrayLike<number>,
  radiusKm: number,
): number {
  if (
    omega.length !== 3 ||
    pointUnitVector.length !== 3 ||
    !Number.isFinite(omega[0]) ||
    !Number.isFinite(omega[1]) ||
    !Number.isFinite(omega[2]) ||
    !Number.isFinite(pointUnitVector[0]) ||
    !Number.isFinite(pointUnitVector[1]) ||
    !Number.isFinite(pointUnitVector[2]) ||
    !Number.isFinite(radiusKm) ||
    radiusKm <= 0
  ) {
    throw new RangeError('Invalid angular velocity, point, or radius');
  }
  const crossX =
    omega[1]! * pointUnitVector[2]! -
    omega[2]! * pointUnitVector[1]!;
  const crossY =
    omega[2]! * pointUnitVector[0]! -
    omega[0]! * pointUnitVector[2]!;
  const crossZ =
    omega[0]! * pointUnitVector[1]! -
    omega[1]! * pointUnitVector[0]!;
  return (
    (Math.sqrt(crossX * crossX + crossY * crossY + crossZ * crossZ) *
      radiusKm) /
    KM_PER_MYR_PER_CM_PER_YR
  );
}

export function generateMotion(
  plateCount: number,
  rng: Rng,
  params: MotionGenerationParams,
): Float64Array {
  if (
    !Number.isInteger(plateCount) ||
    plateCount < 1 ||
    !Number.isFinite(params.minSpeedCmYr) ||
    !Number.isFinite(params.maxSpeedCmYr) ||
    params.minSpeedCmYr <= 0 ||
    params.maxSpeedCmYr < params.minSpeedCmYr ||
    !Number.isFinite(params.radiusKm) ||
    params.radiusKm <= 0
  ) {
    throw new RangeError('Invalid motion generation parameters');
  }
  const omega0 = new Float64Array(plateCount * 3);
  const logMinimum = Math.log(params.minSpeedCmYr);
  const logMaximum = Math.log(params.maxSpeedCmYr);
  for (let plate = 0; plate < plateCount; plate += 1) {
    const z = rng.nextRange(-1, 1);
    const longitude = rng.nextRange(-Math.PI, Math.PI);
    const latitude = Math.asin(z);
    const speed = Math.exp(rng.nextRange(logMinimum, logMaximum));
    const clockwise = rng.nextInt(2) === 1;
    const omega = poleToOmega(
      (latitude * 180) / Math.PI,
      (longitude * 180) / Math.PI,
      speed,
      clockwise,
      params.radiusKm,
    );
    const offset = plate * 3;
    omega0[offset] = omega[0];
    omega0[offset + 1] = omega[1];
    omega0[offset + 2] = omega[2];
  }
  return omega0;
}
