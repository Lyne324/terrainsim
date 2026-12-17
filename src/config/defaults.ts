export const PLANET_DEFAULTS = {
  radiusKm: 6371,
  axialTiltDeg: 23.4,
  rotationPeriodHours: 24,
  seaLevelM: 0,
  densitiesKgM3: {
    continentalCrust: 2800,
    oceanicCrust: 3000,
    mantle: 3300,
    seawater: 1030,
  },
  crustThicknessKm: {
    continental: 35,
    oceanic: 7,
    continentalMin: 20,
    continentalMax: 70,
  },
} as const;

export const SIMULATION_DEFAULTS = {
  dtMyr: 1,
  durationMyr: 500,
  subdivision: 7,
} as const;

// M3 plate-motion / crust-process provisional values (spec 5.1, 5.3a,
// 6.2-6.5, 10.2). All process coefficients live here, not in src/core.
export const SIMULATION_PROCESS_DEFAULTS = {
  // 1 cm/yr = 10 km/Myr (AGENTS.md unit rule).
  kmPerMyrPerCmYr: 10,
  metersPerKilometer: 1000,
  // Crust-sample capacity relative to the cell count (M3 prompt).
  sampleCapacityFactor: 1.5,
  // Search radius r_s as a multiple of the mean cell spacing (6.2).
  // Spec 6.2 says 1.5, but long-run diagnosis (M3 repair) showed that
  // radius delays gap detection so much that divergent area is filled
  // by interpolated resample crust instead of young oceanic crust
  // (gap/subduction ratio ~0.11 at n=6). 0.75 restores the area
  // balance (50-step ratio ~0.9 at n=5; 0.8 was borderline low and
  // 0.7 overshot above 1.1); see bench/diagnose.ts.
  searchRadiusFactor: 0.75,
  // Boundary classification threshold epsilon, cm/yr (5.3a).
  boundaryEpsilonCmYr: 0.5,
  // Segment-graph depth used to fit the smoothed boundary direction
  // (PCA of nearby segment midpoints of the same plate pair) for
  // classification. Assumption: raw per-edge normals oscillate along
  // staircase boundaries; see smoothedVnCmYr in src/core/sim.ts.
  boundaryNormalSmoothingDepth: 12,
  // New oceanic crust at divergent gaps (6.3).
  oceanicThicknessKm: 7,
  // Continental rift crust thinner than this becomes oceanic (6.3).
  riftOceanicThresholdKm: 15,
  // Fallback rift opening width, as a multiple of the mean cell spacing,
  // when no divergent segment is adjacent to a gap cell (assumption).
  riftOpeningFallbackSpacingFactor: 1,
  // Continental collision deformation-zone width W, km (6.4).
  collisionWidthKm: 800,
  // Arc thickening band, km from the boundary (6.4).
  arcInnerKm: 150,
  arcOuterKm: 300,
  // Arc thickening rate: km/Myr per cm/yr of convergence (6.4).
  arcThickeningKmPerMyrPerCmYr: 0.05,
  // Island-arc crust thicker than this becomes continental, km (6.4).
  islandArcContinentalThresholdKm: 25,
  // Crust thickness cap, km (6.4).
  maxThicknessKm: 70,
  // Fraction of subducting sediment accreted to the margin (6.4).
  // Sediment itself arrives in M4, so this is currently unused (0 effect).
  sedimentAccretionFraction: 0.3,
  // Trench band width and depth on the oceanic side (6.5).
  trenchWidthKm: 100,
  trenchDepthKm: 2.5,
  // Sample redistribution cadence and crowding threshold (6.2, M3 prompt).
  resampleIntervalSteps: 10,
  resampleCrowdedThreshold: 4,
  // Alive crust samples per cell are kept at or below this density
  // (M3 final repair) by thinning crowded cells and capping
  // resample additions. Diagnosis showed density ~1.40 (capacity
  // usage ~93%) with the previous threshold-4 thinning; 1.25 keeps
  // assign candidates down without starving interior holes.
  sampleDensityTarget: 1.25,
  // At or above this sample-capacity usage, redistribution force-thins
  // cells holding at least capacityForcedThinThreshold alive samples
  // (keeping the nearest sample of each plate), and further additions
  // are skipped instead of throwing when capacity still runs out.
  capacityForcedThinUsageRatio: 0.9,
  capacityForcedThinThreshold: 2,
  // Inverse-distance weighting softening, as a fraction of the mean cell
  // spacing squared, so a sample at the cell centre stays finite.
  idwEpsilonSpacingSquaredFactor: 1e-6,
  // Rift thinning/oceanization (6.3) only on a continuous divergent
  // boundary at least this long, km (M3 repair 2). Diagnosis showed
  // every rift oceanization used the fallback opening width because
  // gap cells never carry a divergent-segment opening, so any
  // low-density gap facing continental crust thinned it by half and
  // repeatedly oceanized continent margins/interiors. Genuine
  // divergent boundaries are thousands of km long; isolated-fragment
  // boundary rings are far shorter at n=5-7.
  riftMinDivergentBoundaryLengthKm: 1000,
  // Majority filter (M3 repair 2 insurance): isolated plateId
  // components smaller than this fraction of all cells (0.1%) may be
  // reassigned to a majority neighbour plate when at most
  // majorityFilterSameNeighborMax neighbours share the cell's plate.
  // A plate's largest component is never filtered. Diagnosis at
  // n=6/300 steps: allowing 2 same-plate neighbours eroded
  // continental fronts (area -15 to -41%), while 1 kept area at
  // -6 to -37% with far fewer <10-cell fragments than no filter.
  isolatedFragmentMaxAreaFraction: 0.001,
  majorityFilterSameNeighborMax: 1,
  // Majority filter on/off. Default on (production behaviour); the
  // off position exists only so bench/diagnose.ts --filter off can
  // measure the filter's contribution to fragment counts.
  majorityFilterEnabled: true,
  // A facing plate counts as continental for gap filling when at
  // least this fraction of its assigned neighbour cells is
  // continental (M3 repair 2). The gap itself is filled with
  // continental crust only when both facing sides are continental
  // (continental rift) or it is interior to a single continental
  // plate; a gap with continental crust on one side only is
  // oceanic opening next to a margin and gets young oceanic crust.
  // Diagnosis: filling margin gaps (3 of 6 neighbours continental)
  // with continental crust made continents grow +110% in area over
  // 300 steps at n=6, while requiring 4 of 6 shrank them -63%.
  gapContinentalNeighborFraction: 0.5,
  // Ownership weight multiplier for continental samples in the
  // kernel-weighted majority (M3 repair 2). Long-run diagnosis at
  // n=6/300 steps: factors 2-8 changed continental area by only a
  // few points versus crust-blind 1 and worsened volume growth, so
  // ownership stays crust-blind and continental preservation is
  // done by deletion protection plus the crust-type winner rule in
  // assignCells. The knob remains for calibration.
  continentalOwnershipWeightFactor: 1,
  // Fraction of a deleted continental sample's thickness transferred
  // to surviving continental samples on overlap merge / thinning
  // (M3 repair 2). Full transfer (1) plus continental gap/resample
  // creation grew continental volume +34 to +37% over 300 steps at
  // n=6 (seeds 1-2); quarter transfer represents gravity-collapse
  // loss of over-thickened collision crust (6.4 cap simplification)
  // and brought volume to +3/+2% on seeds 1-2 (-22% on seed 3,
  // where continental area also fell most).
  continentalThicknessTransferFraction: 0.25,
} as const;

// Performance budget from spec 10.2 (provisional, reference machine).
// Section targets are for n=7; totals are per-step averages.
export const PERFORMANCE_BUDGET = {
  sectionTargetsMsN7: {
    rotate: 5,
    assign: 60,
    divergeConverge: 15,
    isostasy: 10,
    boundary: 10,
  },
  totalTargetMsBySubdivision: {
    6: 50,
    7: 200,
    8: 800,
  },
} as const;

export const RENDER_DEFAULTS = {
  elevationExaggeration: 30,
  maxPixelRatio: 1.5,
} as const;

export const PREVIEW_NOISE_DEFAULTS = {
  octaves: 5,
  frequency: 2,
  gain: 0.5,
  elevationAmplitudeM: 6000,
} as const;

export const INITIAL_GENERATION_DEFAULTS = {
  crust: {
    landFraction: 0.3,
    continentCount: 5,
    sizeVariation: 0.5,
    coastRoughness: 0.5,
  },
  plates: {
    plateCountMin: 8,
    plateCountMax: 14,
    sizeVariation: 0.8,
    minFraction: 0.005,
    maxFraction: 0.25,
  },
  motion: {
    minSpeedCmYr: 1,
    maxSpeedCmYr: 10,
  },
  continent: {
    minimumCenterSpacingDeg: 25,
    centerSpacingRelaxation: 0.9,
    centerPlacementAttempts: 100,
    proximityScaleRad: 0.35,
    areaThresholdIterations: 48,
    coastNoiseOctaves: 3,
    coastNoiseFrequency: 3,
    coastNoiseGain: 0.5,
    thicknessNoiseOctaves: 1,
    // Low frequency (M3 final repair): thickness varies smoothly
    // over continent-scale distances, not cell-to-cell.
    thicknessNoiseFrequency: 1.5,
    thicknessNoiseGain: 0.5,
    ageNoiseOctaves: 1,
    ageNoiseFrequency: 3,
    ageNoiseGain: 0.5,
    coastShelfWidthKm: 300,
    // Mean continental thickness 38 km +/- 2 km low-frequency noise
    // (M3 final repair; was 35 +/- 5). With the 35 km isostasy
    // reference, 36-40 km crust stands above sea level, so most of
    // the specified land fraction is actually land at step 0; the
    // 20 km shelf edge remains below sea level (continental shelf).
    continentalThicknessKm: 38,
    continentalThicknessVariationKm: 2,
    // Shelf-edge thickness. Was 20 km, but with a 300 km shelf the
    // thickness stayed below the ~34.3 km sea-level threshold over
    // most of the shelf, so only 8-19% of the surface was land at
    // step 0 against a 30% specified land fraction. 33.5 km at the
    // edge (elevation about -130 m, a submerged shelf) rising to
    // the 38 km interior over 300 km puts step-0 land in the
    // 70-95% of specified range (M3 final repair calibration).
    continentalThicknessMinKm: 33.5,
    oceanicThicknessKm: 7,
    oceanicAgeMaxMyr: 100,
  },
  platesAlgorithm: {
    minimumIterations: 1,
    maxWeightIterations: 8,
    weightCorrectionExponent: 0.5,
    areaToleranceFraction: 0.02,
    areaErrorImprovementThreshold: 0.005,
    maxNonImprovingWeightIterations: 4,
    emptyPlateWeightMultiplier: 2,
    minimumSeedSpacingRad: 0.3,
    seedPlacementAttempts: 100,
    domainWarpAmplitudeKm: 300,
    domainWarpFrequency: 2,
    unassignedPlateId: 65_535,
    minimumAcceptedAreaRatio: 0.8,
    areaCorrectionTargetRatio: 0.9,
    maximumAreaCorrectionPasses: 8,
  },
  isostasy: {
    continentalSlope: 0.1515,
    continentalReferenceThicknessKm: 35,
    continentalReferenceElevationKm: 0.1,
    oceanicReferenceDepthKm: 2.5,
    oceanicAgeSlopeKmPerSqrtMyr: 0.35,
    oceanicAgeLimitMyr: 70,
    metersPerKilometer: 1000,
  },
  map: {
    lookupWidth: 2048,
    lookupHeight: 1024,
    canvasWidth: 1024,
    canvasHeight: 512,
    robinsonLatitudeStepDeg: 5,
    graticuleSpacingDeg: 15,
    graticuleSampleStepDeg: 3,
    velocityArrowAngleRad: 0.09,
    velocityArrowHeadMinPx: 5,
    velocityArrowHeadMaxPx: 10,
    velocityArrowHeadScale: 0.35,
    velocityArrowHeadAngleRad: 0.55,
    velocityArrowCenterRadiusPx: 2.5,
    velocityArrowLineWidthPx: 1.5,
    globeBoundaryLift: 0.003,
    globeSelectionLift: 0.01,
    globeSelectionMarkerRadius: 0.012,
    globeArrowLift: 1.015,
    globeArrowLength: 0.12,
    globeArrowHeadLength: 0.04,
    globeArrowHeadWidth: 0.025,
  },
} as const;

export const PARAMETER_RANGES = {
  radiusKm: { min: 1000, max: 20000 },
  axialTiltDeg: { min: 0, max: 90 },
  dtMyr: { min: 0.5, max: 5 },
  durationMyr: { min: 10, max: 2000 },
  subdivision: { min: 6, max: 8 },
  elevationExaggeration: { min: 1, max: 100 },
  landFraction: { min: 0.05, max: 0.7 },
  continentCount: { min: 1, max: 12 },
  crustVariation: { min: 0, max: 1 },
  plateCount: { min: 6, max: 20 },
  plateSizeVariation: { min: 0, max: 1.5 },
  plateMinFraction: { min: 0.005, max: 0.05 },
  plateMaxFraction: { min: 0.05, max: 0.5 },
  plateSpeed: { min: 1, max: 10 },
} as const;

export const DEFAULTS = {
  planet: PLANET_DEFAULTS,
  simulation: SIMULATION_DEFAULTS,
  simulationProcess: SIMULATION_PROCESS_DEFAULTS,
  performanceBudget: PERFORMANCE_BUDGET,
  render: RENDER_DEFAULTS,
  previewNoise: PREVIEW_NOISE_DEFAULTS,
  initialGeneration: INITIAL_GENERATION_DEFAULTS,
  ranges: PARAMETER_RANGES,
} as const;
