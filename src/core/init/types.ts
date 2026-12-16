export interface CrustGenerationParams {
  landFraction: number;
  continentCount: number;
  sizeVariation: number;
  coastRoughness: number;
  radiusKm: number;
}

export interface PlateGenerationParams {
  plateCountMin: number;
  plateCountMax: number;
  sizeVariation: number;
  minFraction: number;
  maxFraction: number;
  radiusKm: number;
}

export interface MotionGenerationParams {
  minSpeedCmYr: number;
  maxSpeedCmYr: number;
  radiusKm: number;
}

export interface InitialGenerationConfig {
  planet: {
    radiusKm: number;
    crustThicknessKm: {
      continental: number;
      oceanic: number;
      continentalMin: number;
      continentalMax: number;
    };
  };
  initial: {
    crust: Omit<CrustGenerationParams, 'radiusKm'>;
    plates: Omit<PlateGenerationParams, 'radiusKm'>;
    motion: Omit<MotionGenerationParams, 'radiusKm'>;
  };
}

export interface GeneratedInitialState {
  crustType: Uint8Array;
  thickness: Float32Array;
  age: Float32Array;
  plateId: Uint16Array;
  plateCount: number;
  seedPositions: Float32Array;
  targetFractions: Float32Array;
  omega0: Float64Array;
  elevationM: Float32Array;
  boundaryType: Uint8Array;
}
