/** Manual continent centre (reference preset, M5 stage (2)). */
export interface ManualContinentCenter {
  latDeg: number;
  lonDeg: number;
  /** Relative size weight, as in the random centre weights. */
  size: number;
}

/** Manual plate seed (reference preset, M5 stage (2)). */
export interface ManualPlateSeed {
  latDeg: number;
  lonDeg: number;
  /** Relative target-area weight. */
  weight: number;
}

export interface CrustGenerationParams {
  landFraction: number;
  continentCount: number;
  sizeVariation: number;
  coastRoughness: number;
  radiusKm: number;
  /**
   * When set, continent centres are these manual positions
   * (count = length) instead of random placement; coast noise,
   * thickness and age still come from the RNG stream.
   */
  manualCenters?: readonly ManualContinentCenter[];
}

export interface PlateGenerationParams {
  plateCountMin: number;
  plateCountMax: number;
  sizeVariation: number;
  minFraction: number;
  maxFraction: number;
  /**
   * Continent integrity (spec 4.4 step 7), 0-1: probability that
   * a landmass below 10% of the globe is unified onto the plate
   * it overlaps most (plus a 300 km ocean margin). 0 = off,
   * reproducing the pre-integrity plate shapes exactly.
   */
  continentIntegrity: number;
  radiusKm: number;
  /**
   * When set, plate seeds and target fractions are these
   * manual positions/weights (count = length) instead of
   * random placement; boundary warp still comes from the RNG
   * stream.
   */
  manualSeeds?: readonly ManualPlateSeed[];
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
  // M4 display fields, present when the state comes from a
  // running simulation (App's display adapter shares the sim
  // field arrays); absent for a freshly generated initial
  // state, where both are zero everywhere.
  volcanic?: Float32Array;
  sediment?: Float32Array;
  /** Hotspots in use (mantle frame), for the overlay. */
  hotspots?: {
    count: number;
    position: Float64Array;
    strength: Float64Array;
  };
  // M5 display fields from a running simulation: active
  // plate slots and per-plate force by type
  // (plateForceByType layout: plate*9 + type*3 + axis,
  // types slab pull / ridge push / collision resistance).
  plateActive?: Uint8Array;
  plateForceByType?: Float64Array;
  /** Current sea level, m (stage (7)); display heights are relative. */
  seaLevelM?: number;
}
