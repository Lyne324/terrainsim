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
  /**
   * Manual initial motion per plate (spec 4.6, M7-C2):
   * plates listed here take this omega0 (world frame,
   * rad/Myr) instead of the random draw; unlisted plates
   * keep the auto draw from the same RNG stream, so adding
   * a manual entry never shifts other plates' draws.
   */
  manualMotion?: readonly ManualPlateMotion[];
}

/** Manual initial motion for one plate (spec 4.6). */
export interface ManualPlateMotion {
  plateId: number;
  /** Angular velocity, world frame, rad/Myr. */
  omega: readonly [number, number, number];
  /** Motion lock (spec 4.7): omega stays at omega0. */
  velocityLocked?: boolean;
}

/**
 * Manual initial-state data that lives in project `layers`
 * / locks rather than generation params (spec 4.5/4.7,
 * M7-C2). The saved plate-ID layer is authoritative for
 * plate shape; seed points (params.manualSeeds) are only
 * an editing aid that produces such a layer.
 */
export interface ManualInitialSpec {
  /**
   * Authoritative initial plate ID per cell. When present
   * it replaces the generated shapes entirely (after the
   * spec 4.4 step-6 connectivity correction, which never
   * reassigns shape-locked cells). Plate count is
   * max(id)+1; every id in range must own at least one
   * cell after correction.
   */
  plateId?: Uint16Array;
  /**
   * Previous initial plate ID layer, used only for
   * regeneration: cells of shape-locked plates are copied
   * over the newly generated shapes, everything else is
   * re-rolled with the new seed.
   */
  lockedPlateId?: Uint16Array;
  /** Plates whose shape regeneration must not change. */
  shapeLockedPlateIds?: readonly number[];
  /** Plates whose motion is locked (omega = omega0). */
  velocityLockedPlateIds?: readonly number[];
  /**
   * Crust lock region (spec 4.7): 1 = locked cell. Locked
   * cells take their crust from crustLockElevationM via
   * the spec 4.3 inference, whatever regeneration drew.
   */
  crustLockMask?: Uint8Array;
  /** Locked absolute elevation per cell, m. */
  crustLockElevationM?: Int16Array;
  /**
   * Whether the crust lock was applied when this initial
   * state was generated (M7 finishing). Locking a region
   * after computation no longer regenerates the initial
   * state: the mask is recorded for the next regeneration
   * with crustLockApplied=false, and generation must not
   * re-derive the locked crust (thickness/age would change
   * under the retained history). Absent means applied
   * (pre-finishing files and regeneration paths).
   */
  crustLockApplied?: boolean;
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
  /** 1 = motion-locked plate (spec 4.7), per plate id. */
  velocityLocked?: Uint8Array;
  /** 1 = shape-locked plate (spec 4.7), per plate id. */
  shapeLocked?: Uint8Array;
  plateForceByType?: Float64Array;
  /** Current sea level, m (stage (7)); display heights are relative. */
  seaLevelM?: number;
}
