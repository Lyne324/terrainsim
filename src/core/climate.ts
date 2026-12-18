// Climate provider interface (spec 6.6): the connection point for a
// future climate module. Erosion reads precipitation through this
// interface; M4 ships only the uniform provider.

import { CLIMATE_DEFAULTS } from '../config/defaults.ts';

export type ClimateType = typeof CLIMATE_DEFAULTS.type;

export interface ClimateProvider {
  /** Relative precipitation (reference P0 = 1.0, spec 6.6). */
  precipitation(cell: number, t: number): number;
  /** Temperature in degrees Celsius. */
  temperature(cell: number, t: number): number;
}

/** Uniform climate: P = 1.0 and T = 15 C on every cell (spec 6.6). */
export class UniformClimate implements ClimateProvider {
  private readonly precipitationValue: number;
  private readonly temperatureValue: number;

  constructor(
    precipitationValue: number = CLIMATE_DEFAULTS.uniformPrecipitation,
    temperatureValue: number = CLIMATE_DEFAULTS.uniformTemperatureC,
  ) {
    if (!Number.isFinite(precipitationValue) || precipitationValue < 0) {
      throw new RangeError('Uniform precipitation must be finite and >= 0');
    }
    if (!Number.isFinite(temperatureValue)) {
      throw new RangeError('Uniform temperature must be finite');
    }
    this.precipitationValue = precipitationValue;
    this.temperatureValue = temperatureValue;
  }

  precipitation(cell: number, t: number): number {
    void cell;
    void t;
    return this.precipitationValue;
  }

  temperature(cell: number, t: number): number {
    void cell;
    void t;
    return this.temperatureValue;
  }
}

export function createClimateProvider(
  type: ClimateType,
  precipitationValue?: number,
  temperatureValue?: number,
): ClimateProvider {
  switch (type) {
    case 'uniform':
      return new UniformClimate(precipitationValue, temperatureValue);
    default:
      throw new RangeError(`Unknown climate type: ${String(type)}`);
  }
}
