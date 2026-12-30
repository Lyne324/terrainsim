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

// Time management and playback (spec chapter 7, M6 stage A).
// Frame memory is budgeted in decimal MB, matching the spec's
// 0.65 MB/frame estimate at n=7. The frame interval starts at
// one step and doubles (1, 2, 4, ...) until the estimated frame
// history fits the budget; the main-thread frame store also
// thins retained frames if actual bytes ever exceed it.
export const PLAYBACK_DEFAULTS = {
  frameMemoryBudgetBytes: 400_000_000,
  /** Checkpoint capture interval, steps (spec 7.3, stage B). */
  checkpointIntervalSteps: 50,
  /** Retained checkpoint memory budget (spec 7.3, stage B). */
  checkpointMemoryBudgetBytes: 200_000_000,
  bytesPerMegabyte: 1_000_000,
  /** 1x playback speed, Myr per real second (spec 7.5). */
  baseMyrPerSecond: 10,
  speedMin: 0.1,
  speedMax: 50,
  speedPresets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 50],
  /** Worker progress events are throttled to this step interval. */
  progressIntervalSteps: 10,
  /**
   * The worker yields to its message loop after roughly this
   * much compute so pause/cancel/edit commands are received at
   * a step boundary without waiting for the whole run.
   */
  workerYieldIntervalMs: 16,
  /**
   * At high playback speeds, display updates are thinned to
   * about 30 fps (spec 7.5); the playback position itself
   * always advances by real elapsed time.
   */
  maxDisplayUpdatesPerSecond: 30,
  /**
   * IndexedDB storage budgets for a saved history (stage C).
   * Frames and checkpoints are each thinned to fit; see
   * src/io/history.ts for the measured sizes behind this.
   */
  historyFrameStorageBudgetBytes: 128_000_000,
  historyCheckpointStorageBudgetBytes: 128_000_000,
  /**
   * Total retained history memory cap (M6-C finishing):
   * active frames (<= frameMemoryBudgetBytes) plus worker
   * checkpoints (<= checkpointMemoryBudgetBytes) must stay
   * within this; the main thread keeps no checkpoint copies
   * and inactive branches live in IndexedDB, so branches do
   * not add retained memory. Checkpoint export for
   * branch/save is thinned so the transient copy also fits.
   */
  historyMemoryBudgetBytes: 600_000_000,
} as const;

// Climate provider (spec 6.6): M4 ships only the uniform provider
// (P = 1.0 relative to the reference P0 = 1.0, T = 15 C). A future
// climate module implements the same interface and is selected by
// type here.
export const CLIMATE_DEFAULTS = {
  type: 'uniform',
  uniformPrecipitation: 1,
  uniformTemperatureC: 15,
  precipitationReference: 1,
} as const;

// 暫定: 1000 kmにすると大陸が侵食される。M5のリフトイベント(5.4)で
// 置き換える予定。大陸リフトの薄化・海洋化を、長さこの値以上の連続
// 発散境界に限る条件 (spec 6.3)。M3 finishing diagnosis: at 1000 km
// ordinary continental-continental divergent boundaries kept
// re-qualifying and eroded continental area to 15.5% / volume -50.6%
// (n=6 seed 1, 300 steps); 3000 km kept area 30.0% / volume +1.7%.
// Retained in the M3 final-fix workaround review: removing the
// gate entirely (after gap classification, n=6 seed 1, 300
// steps) changed volume (cap truncation added back) -62.4% ->
// -79.4%, continental area 10.03% -> 8.41% and land area
// 5.72% -> 0.05%, because thinRiftMargins then thins every
// continental margin on any divergent boundary, not only
// genuine long rifts. The gate is the one workaround kept.
export const RIFT_MIN_BOUNDARY_LENGTH_KM = 3000;

// Continent integrity (spec 4.4 step 7): landmasses whose area is
// below this fraction of the globe are eligible for unification
// onto one plate. Kept at 0.10: 0.20 was tried in the M3 final
// fix and cut the internal boundary pair ratio to 0.158 (n=6) /
// 0.150 (n=7) from 0.558 / 0.532 at 0.10 (10 seeds, integrity
// 0.8; bench/continent-integrity.ts), but it was NOT adopted
// because the ocean-only area rebalancing breaks down at that
// threshold: a plate unifying a 15-19% landmass reaches ~2x its
// target area (measured max area deviation 1.043 / 1.026,
// against 0.300 / 0.292 at 0.10) and the plate boundaries
// become convoluted. The initial-generation quality test in
// tests/init.test.ts guards the 0.10 behaviour (it fails at
// 0.20); revisit only together with a rebalancing change.
export const INTEGRITY_MAX_LANDMASS_FRACTION = 0.1;

// Sediment handling (M4 final fix, spec 6.6/6.8). The elevation
// contribution of sediment is 300 m per km of thickness (was
// 500): diagnostics showed sediment supplying 80-88% of the
// highest cells' elevation and lifting 153-246 oceanic-crust
// cells above sea level on its own. Both the 6.8 elevation
// composition and the deposition accommodation capacity derive
// from this one constant. Sediment thickness is capped at 6 km
// (accommodation is min(capacity to sea level, cap - current)).
// Deposition overflow (bypass) may only reach sea cells within
// 1000 km of a river mouth; the remainder is discarded as
// far-ocean outflow (diagnostics.depositionOutflowVolumeKm3)
// instead of draping the whole ocean (29-40% of deposition used
// to reach ~80% of all cells every step).
export const SEDIMENT_ELEVATION_M_PER_KM = 300;
export const SEDIMENT_MAX_KM = 6;
export const SEDIMENT_BYPASS_RADIUS_KM = 1000;

// Deposition distribution loop guards (2026-12-28 infinite-loop
// fix). A cell filled exactly to its accommodation cap can keep
// a floating-point residue of capacity (measured 5.9e-18 km on
// the reference layout at step 410): it still counts as having
// capacity and weight, but one pass then distributes a
// negligible volume, so the remaining volume never shrinks and
// the loop never ends. A pass that distributes at most this
// fraction of the source volume is therefore treated as no
// progress and the remainder goes to the existing overflow
// (bypass/outflow) path instead. The value matches the
// pre-existing remainder tolerance (remaining <= volume * 1e-12
// counts as fully distributed), so normal distribution, where
// a pass either finishes or caps at least one cell with a
// macroscopic share, never triggers it. The iteration cap is a
// pure safety valve: each productive pass caps at least one
// recipient cell, and recipients within depositionRadiusKm
// number in the hundreds even at n=8, so 10000 passes is far
// beyond any legitimate distribution; hitting it also sends
// the remainder to overflow.
export const DEPOSITION_PROGRESS_TOLERANCE_RELATIVE = 1e-12;
export const DEPOSITION_MAX_ITERATIONS = 10_000;

// Volcanic bodies on continental crust (M5 stage (0), spec
// appendix C.5 handoff): capped at 2.5 km in total, whichever
// process built them. The effective cap in applyVolcano is the
// smaller of the process cap (hotspot 9 km, arc 3 km) and this
// value, and an existing body above it (e.g. an island arc that
// just continentalised) is truncated to it. Oceanic crust keeps
// the process caps unchanged, so saturated hotspot islands
// still reach ~8.7 km while continental volcanoes no longer
// set the maximum elevation.
export const VOLCANIC_MAX_KM_CONTINENTAL = 2.5;

// Physical plate-speed cap, cm/yr (M5 stage (2)): applied to
// omega_target in the motion update; see velocityMaxCmYr below.
export const VELOCITY_MAX_CM_YR = 15;

// Plate-count guard (M5 stage (3), provisional): merges
// (collision locking, small-plate merging) are skipped while
// the active plate count is at or below this, so events
// cannot collapse the world to one or two plates.
export const MIN_PLATE_COUNT = 4;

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
  // Width of the continental rift stretching zone, km (6.3):
  // margin crust thins by W / (W + opening) per step
  // (thinRiftMargins). Using the cell spacing as W thinned n=6
  // margins by up to ~47% per step; W=350 km with the 3000 km
  // rift-length gate below oceanizes a 38 km margin within
  // 20 Myr at 5 cm/yr relative opening (rift test) while keeping
  // normal-run continental area/volume in range (M3 finishing:
  // n=6 seed 1, 300 steps, area 30.0% and volume +1.7% with the
  // gate at 3000 km, versus area 15.5% / volume -50.6% at
  // 1000 km, where ordinary continental-continental divergent
  // boundaries kept re-qualifying and ate the margins).
  riftZoneWidthKm: 350,
  // (M3 final fix: the continental gap-fill thickness cap based
  // on cumulative opening w with exponential decay was removed.
  // Gap classification made it unnecessary: at n=6 seed 1,
  // 300 steps, removing the cap changed true-divergence
  // continental generation 2.15% -> 2.62% of the initial
  // continental volume, volume (cap truncation added back)
  // -62.4% -> -62.1%, area 10.03% -> 10.03%, roughness
  // 1.16% -> 0.99%.)
  // Gap-cell classification (M3 final fix, spec 6.2/6.3): a gap
  // cell is judged by the owner plates of determined cells within
  // this many neighbour rings. One plate only = a sample-density
  // hole inside that plate (filled by interpolation, not new
  // crust); two or more = a boundary gap, where only true
  // divergence (facing-pair v_n beyond the boundary epsilon)
  // creates new crust and convergence/transform gaps are filled
  // by interpolation from the nearer plate. Diagnosis behind
  // this: most continental gap fills were recreation of existing
  // crust at density holes (18,054 samples over 300 steps against
  // ~12,300 continental cells at n=6 seed 1), not new rift crust.
  gapClassificationRingDepth: 2,
  // Hole interpolation search radius as a multiple of r_s
  // (searchRadiusFactor * mean spacing): samples of the hole's
  // plate within gapHoleSearchRadiusFactor * r_s are IDW-averaged
  // (crustType and originTime from the nearest sample).
  gapHoleSearchRadiusFactor: 3,
  // (M3 final fix: the exception that kept non-qualifying
  // rift gap fills continental below riftOceanicThresholdKm was
  // also removed; true-divergence rift fills now oceanize below
  // the threshold regardless of boundary length. At n=6 seed 1,
  // 300 steps: generation 2.15% -> 1.16%, volume -62.4% ->
  // -62.1%, area 10.03% -> 9.96%, roughness 1.16% -> 0.89%.)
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
  // Fraction of subducting sediment accreted to the margin (6.4):
  // before an oceanic sample is deleted by subduction, this
  // fraction of its sediment thickness is added to the nearest
  // continental sample of the upper plate within
  // sedimentAccretionSearchRadiusKm (see converge.ts).
  sedimentAccretionFraction: 0.3,
  sedimentAccretionSearchRadiusKm: 300,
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
  // boundary rings are far shorter at n=5-7. The value lives in
  // RIFT_MIN_BOUNDARY_LENGTH_KM above (see its comment).
  riftMinDivergentBoundaryLengthKm: RIFT_MIN_BOUNDARY_LENGTH_KM,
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
  // where continental area also fell most). Raised to 0.5 on
  // 2026-12-30 (diag-land2, with write-back relaxation 0.25
  // below): at n=6/seeds 1-5/1000 Myr land held 21.8% (initial
  // 22.8%, versus 10.5% at 0.75/0.25) while the volume-balance
  // test stayed within bounds (volume+cap 0.73-0.86); transfer
  // 1.0 at the same relaxation broke that balance (1.31-1.38).
  continentalThicknessTransferFraction: 0.5,
  // M3 finishing: gravity-driven lateral diffusion of continental
  // thickness within a plate, km^2/Myr. The explicit update caps
  // the effective coefficient so D*dt/h^2 stays below the stability
  // limit (h = mean cell spacing in km); see diffuseContinentalCrust
  // in src/core/sim.ts. Diagnosis of the 1-cell thickness noise is
  // in bench/diagnose.ts (roughness columns). Calibrated to 150
  // (the provisional value was 300): at n=6/300 steps D=300 already
  // suppresses roughness to 0.31% of adjacent pairs differing by
  // >10 km, but continental volume (plus cap truncation) fell
  // -11.9% on seed 1, outside the +/-10% acceptance band, because
  // spreading the collision-thickened crust removes the cap
  // truncation that used to offset transfer loss. D=150 gives
  // roughness 0.44-0.89% and volume -6.0/-8.5/-7.2% on seeds 1-3.
  crustDiffusionKm2PerMyr: 150,
  crustDiffusionStabilityLimit: 0.15,
  // Sample write-back relaxation: sample += delta + r * (field -
  // sample) after diffusion. r=1 (set to field) erases the same
  // step's overlap-transfer thickening, which the field does
  // not yet reflect; r=0 (delta only) preserves transfer but
  // lets sample outliers persist (roughness 2.2-3.6% and volume
  // +7 to +22% at n=6/300 steps). r=0.75 measured roughness
  // 0.57-0.74% and volume +6.1/+7.0/+7.5% on seeds 1-3, while
  // r=1 gave roughness 0.33-0.55% but erased collision
  // thickening in the n=5 scenario test. Lowered to 0.25 on
  // 2026-12-30 (diag-land2, with transfer fraction 0.5 above):
  // the 0.75 write-back pulled collision-thickened samples
  // back toward the diffused field and land fell to 10.5% by
  // 1000 Myr at n=6/seeds 1-5; r=0.25 held land at 21.8% and
  // collision-band peaks near 3800 m with no cap exceedance
  // (the write-back is clamped at the cap). See
  // diffuseContinentalCrust.
  crustDiffusionWritebackRelaxation: 0.25,
  // Convergence thickening kernel (M3 finishing): 0 = BFS hop
  // distance to the nearest convergent segment with a hard
  // 150-300 km arc band (pre-finishing behaviour, kept for the
  // hypothesis experiments in bench/diagnose.ts), 1 = continuous
  // chord distance to the nearest segment midpoint with a smooth
  // raised-cosine kernel, 2 = weighted average over the nearest
  // few convergent segments (production).
  convergenceKernelMode: 2,
  // Half-width of the raised-cosine arc kernel, km, centred on
  // (arcInnerKm + arcOuterKm) / 2 = 225 km, so support is
  // 100-350 km and the peak rate matches the old band rate.
  arcKernelHalfWidthKm: 125,
  // Parallel world-field arc thickening in converge(). Default on
  // (production); off exists only for the hypothesis-(a) experiment
  // in bench/diagnose.ts --field-thickening off.
  fieldConvergenceThickeningEnabled: true,
  // Climate provider selection and uniform values (spec 6.6).
  climateType: CLIMATE_DEFAULTS.type,
  uniformPrecipitation: CLIMATE_DEFAULTS.uniformPrecipitation,
  uniformTemperatureC: CLIMATE_DEFAULTS.uniformTemperatureC,
  precipitationReference: CLIMATE_DEFAULTS.precipitationReference,
  // M4 process switches. Both default on; turning both off must
  // reproduce the M3 golden hashes exactly (tests/sim.golden.test.ts).
  volcanoEnabled: true,
  erosionEnabled: true,
  // Hotspots (spec 6.7): count default 4 (range 0-20 in
  // PARAMETER_RANGES), auto-generated uniformly on the sphere from
  // deriveSeed(seed, 'hotspots') unless a manual array is given in
  // the process config (hotspots: [{ position, strength }, ...],
  // which then overrides the count). Positions are unit vectors in
  // the mantle frame; they do not follow plates.
  hotspotCount: 4,
  hotspots: null,
  hotspotStrengthMin: 0.5,
  hotspotStrengthMax: 1.5,
  // Samples within this radius of a hotspot gain volcanic body,
  // Gaussian-weighted with the sigma below (spec 6.7):
  // volcanic += rate * strength * exp(-(d / sigma)^2) * dt,
  // capped at hotspotVolcanicMaxKm.
  // M4 final fix: the old coefficients (rate 0.4, cap 5, sigma
  // 50, reach 100, tau 15) gave passage peaks of only 0.33 km at
  // 10 cm/yr and no volcanic islands in real worlds. Rate 4.0,
  // cap 9, sigma 75 with a 1.5*sigma = 112.5 km cutoff and
  // tau 30 give a 10 cm/yr strength-1 passage peak in the
  // 4-6 km band (bench/m4-diagnostics.ts).
  hotspotRadiusKm: 112.5,
  hotspotGaussianSigmaKm: 75,
  hotspotVolcanicRateKmPerMyr: 4.0,
  hotspotVolcanicMaxKm: 9,
  // Arc volcanoes (spec 6.7) in the arcInnerKm..arcOuterKm band on
  // the upper plate: volcanic += rate * (v_n / referenceVn) * dt,
  // capped at arcVolcanicMaxKm.
  // Arc rate unchanged in the M4 final fix. With tau_v = 30 Myr
  // the arc-only fixed point at v_n = 5 cm/yr is
  // 0.1 * a / (1 - a) ~= 2.95 km (a = exp(-1/30)), still inside
  // the 3 km cap; faster convergence is held by the cap itself,
  // and a cap never lowers a hotspot body built above it.
  arcVolcanicRateKmPerMyr: 0.1,
  arcVolcanicReferenceVnCmYr: 5,
  arcVolcanicMaxKm: 3,
  // Continental-crust ceiling on the total volcanic body
  // (M5 stage (0)); see VOLCANIC_MAX_KM_CONTINENTAL above.
  volcanicMaxKmContinental: VOLCANIC_MAX_KM_CONTINENTAL,
  // Volcanic decay time constant tau_v, Myr (spec 6.7):
  // volcanic *= exp(-dt / tau_v) each step.
  volcanicDecayTauMyr: 30,
  // Priority-Flood epsilon, m (spec 6.6): filled elevation rises
  // by at least this much per cell inland, so flats and closed
  // depressions still drain to the sea along the flow tree.
  erosionFloodEpsilonM: 0.001,
  // Stream-power erosion coefficient K (spec 6.6): the implicit
  // solver uses F = K_eff * sqrt(A[km^2]) * dt / (1000 * L[km])
  // with K_eff = K * (P / P0). The erosion depth D[m] is applied
  // as a thickness decrease of D/1000 km, so the surface lowering
  // through isostasy is only ~15% of D for continental crust;
  // K is calibrated under that premise. M4 calibration on the
  // orogen-decay acceptance scenario (60 km continental cap,
  // omega = 0, volcano off, n=5, 200 Myr; tests/erosion.test.ts):
  // max elevation ratio after 200 Myr was 0.95 at K=100, 0.83 at
  // K=150, 0.62 at K=200, 0.39 at K=250 and 0.18 at K=300, so
  // the spec provisional 300 is retained (it is the smallest
  // tested value with a comfortable margin under the 0.5
  // criterion; the divide cells erode slowly until downstream
  // incision reaches them, hence the sharp threshold).
  erosionCoefficientK: 300,
  // Continental thickness floor under erosion, km (spec 6.6):
  // erosion never thins continental crust below this.
  erosionContinentalMinThicknessKm:
    PLANET_DEFAULTS.crustThicknessKm.continentalMin,
  // Deposition (spec 6.6): sediment leaving a river mouth is
  // spread over sea cells within depositionRadiusKm of the
  // mouth's receiver, weighted by exp(-d / depositionDecayKm).
  depositionRadiusKm: 300,
  depositionDecayKm: 150,
  // Sediment elevation contribution, thickness cap and bypass
  // reach (M4 final fix); see the SEDIMENT_* constants above.
  // Above-sea sediment is consolidated into crust thickness
  // every step (continental cap maxThicknessKm; oceanic crust
  // fills to oceanicThicknessKm, excess moves to adjacent sea
  // cells, and only with nowhere to go becomes consolidated
  // thickness beyond the oceanic cap).
  sedimentElevationMPerKm: SEDIMENT_ELEVATION_M_PER_KM,
  sedimentMaxKm: SEDIMENT_MAX_KM,
  sedimentBypassRadiusKm: SEDIMENT_BYPASS_RADIUS_KM,
  // Plate-motion automatic change (M5 stage (1), spec 5.2-5.3).
  // alpha = 0 disables the automatic change entirely (omega
  // frozen); alpha = 1 targets the force-balance equilibrium
  // omega_eq. tau is the relaxation time. One step may change a
  // plate's maximum surface speed by at most 0.5 cm/yr.
  // Trial default (adopt-motion, 2026-12-29): tau 8 -> 40 Myr.
  // The combination diagnosis (diag-combo) measured direction
  // reversals falling from 79 to 5 (5 seeds, 1000 Myr) at
  // tau 40, at a land/sea-level cost that the C_cr increase
  // below and the land parameters partly offset. Note spec
  // 5.2 still states the old default of 8 Myr (range 1-50);
  // the spec is read-only, so the discrepancy is reported,
  // not edited.
  motionAlpha: 1.0,
  motionRelaxationTauMyr: 40,
  // Scales the spin component (about the plate centroid) of
  // omega_eq. Stage (6) diagnostics: 0.2 nearly eliminates
  // spin edge speed; adopted as default in stage (7).
  motionSpinFactor: 0.2,
  // Sea level (M5 stage (7)): keepLandFraction moves sea
  // level so the land area fraction stays at its step-0
  // value; fixed keeps it at PLANET_DEFAULTS.seaLevelM.
  seaLevelMode: 'keepLandFraction',
  seaLevelMaxStepM: 50,
  seaLevelLimitM: 500,
  seaLevelHistogramBinM: 10,
  seaLevelHistogramMinM: -8000,
  seaLevelHistogramBins: 1600,
  motionMaxSurfaceSpeedChangeCmYr: 0.5,
  // Physical speed cap (M5 stage (2)): omega_target is scaled
  // down so its maximum surface speed never exceeds this. A
  // small plate with little basal drag can otherwise be pulled
  // far past any terrestrial plate speed (stage (1) diagnosis:
  // a 0.10%-area plate reached 20.64 cm/yr).
  velocityMaxCmYr: VELOCITY_MAX_CM_YR,
  // Explicit initial subduction pairs [subducting, upper]; null
  // = flag the oceanic side of every initial convergent
  // boundary (stage (1) behaviour). The reference preset sets
  // its five pairs (stage (2)).
  initialSubductionPairs: null,
  // Driving-force coefficients per unit boundary length (5.3b):
  // slab pull C_sp * min(age, 100) / 100 toward the boundary on
  // the subducting plate, ridge push C_rp away from divergent
  // boundaries on both plates, collision resistance
  // C_cr * max(v_n, 0) * (thickness / 35) against convergence
  // on both plates of a continental-continental boundary.
  // C_rp/C_cr were 0.2/0.5 in stages (1)-(2); the stage (2b)
  // search (C_rp x C_cr x mu slope, kappa optimised per
  // combination against terrestrial target speed ranges,
  // top 3 re-scored after 50 steps) adopted 0.8/0.1 with
  // mu slope 1 and kappa 5.737688 (bench/calibrate.ts).
  // Trial default (adopt-motion, 2026-12-29): C_cr 0.1 ->
  // 0.3. At tau 40 the combination diagnosis measured land
  // 8.8 -> 10.5% and sea-level clamp steps 690 -> 561 with
  // reversals nearly unchanged (5 -> 6); C_cr 1.0 broke the
  // speed range. kappa is unchanged.
  slabPullCoefficient: 1.0,
  ridgePushCoefficient: 0.8,
  collisionResistanceCoefficient: 0.3,
  slabPullAgeReferenceMyr: 100,
  collisionReferenceThicknessKm: 35,
  // Basal-drag resistance mu (5.3d): oceanic 1.0, continental
  // 1 + 1 * (thickness - 7) / 28 (2.0 at 35 km). The slope
  // was 2.0 in stage (1); stage (2) calibration swept 1..6 on
  // the reference configuration and the score (continent-
  // carrying equilibrium speeds vs 1-3 cm/yr) improved
  // monotonically toward 1, so 1.0 is adopted (bench/calibrate.ts).
  resistanceMuOceanic: 1.0,
  resistanceMuContinentalBase: 1.0,
  resistanceMuContinentalThicknessCoefficient: 1.0,
  resistanceMuContinentalThicknessOffsetKm: 7,
  resistanceMuContinentalThicknessScaleKm: 28,
  // Calibration factor kappa in omega_eq = kappa * M^-1 *
  // tau_drive (5.3e); absorbs the unit mismatch between the
  // dimensionless forces, km lengths and the R^3 resistance.
  // Stage (2) calibrated kappa = 18.48 (fastest plate Nazca
  // at 10 cm/yr), but that reference layout split continents
  // across plates and created false continental-continental
  // convergence. After the stage (2b) continent snap, the
  // coefficient search adopted kappa = 5.737688 with C_rp = 0.8,
  // C_cr = 0.1, mu slope 1: at step 100 the maximum speed is
  // 9.71 cm/yr and 2 of 8 plates are inside their terrestrial
  // target ranges (stage (2): 1 plate); see the stage (2b)
  // report.
  forceBalanceKappa: 5.737688,
  // A resistance matrix whose |det| is at most this fraction of
  // (largest entry)^3 is treated as singular: omega_eq = 0.
  forceSingularRelativeEpsilon: 1e-12,
  // Fixed plate-table capacity (M5): plate ids increase and are
  // never reused, so splits/merges consume slots; a split that
  // would exceed the capacity is skipped and recorded in
  // diagnostics (stage (3) events).
  plateCapacity: 128,
  // Discrete events (M5 stage (3), spec 5.4). Each event can
  // be switched off individually; alpha = 0 with all events
  // off reproduces the M4 golden hashes.
  minPlateCount: MIN_PLATE_COUNT,
  eventCollisionLockEnabled: true,
  // Continental-continental convergence slower than this
  // (mean v_n over the pair's segments) for the duration
  // below locks the two plates into one (new id).
  collisionLockVnMaxCmYr: 1,
  collisionLockDurationMyr: 15,
  // Minimum continental-continental contact length for the
  // locking timer to advance, km. Contact length is the
  // pair's continental-continental convergent segment count
  // times the grid mean spacing times the radius (the same
  // definition the M6 merge diagnostics report). While the
  // contact is shorter than this, the locking timer resets
  // to 0. Enabled at 1000 km in M6 (2026-12-26) after the
  // 0/1000/2000/3000 km comparison: at 0 the diagnostic runs
  // locked 15 times, 7 of them through contacts of at most
  // 1000 km (shortest 112 km), and the reference layout
  // collapsed 8 -> 3 plates through early short-contact
  // locks; at 1000 km the short-contact locks disappear
  // (8 locks, shortest 1674 km) and the reference layout
  // ends 8 -> 6. The cost is the supercontinent cycle,
  // 1/10 seeds at 0 and 0/10 at 1000 km and above: the one
  // assembling seed no longer assembles. Land loss and the
  // sea-level clamp persist at every value; this parameter
  // only stops over-merging through short contacts. See
  // docs/ARCHITECTURE.md. 0 restores the original
  // behaviour (any contact length can lock).
  collisionLockMinContactKm: 1000,
  eventSlabBreakoffEnabled: true,
  // This long after continental collision begins for a pair,
  // its subduction flags are cleared (slab pull becomes 0).
  slabBreakoffDelayMyr: 30,
  eventSmallPlateMergeEnabled: true,
  // Plates below this fraction of the globe area, or thin
  // slivers (the diagnostics definition: at least
  // thinSliverMinCells cells, every cell within
  // thinSliverMaxDistanceCells steps of another plate, at
  // least thinSliverBorderFraction of cells bordering
  // another plate), merge into their longest-contact
  // neighbour.
  smallPlateAreaFraction: 0.001,
  thinSliverMinCells: 20,
  thinSliverBorderFraction: 0.5,
  thinSliverMaxDistanceCells: 2,
  eventSubductionInitiationEnabled: true,
  // Oceanic crust older than this at a convergent boundary
  // starts subducting with this probability per Myr per
  // boundary cell.
  subductionInitiationAgeMyr: 120,
  subductionInitiationProbabilityPerMyr: 0.02,
  // Fixed-capacity event log (time, type, position, plates).
  eventLogCapacity: 1024,
  // Continental rifting (M5 stage (4), spec 5.4): a plate
  // whose continental area fraction exceeds the minimum and
  // whose maximum surface speed stays below the maximum for
  // the stagnation duration splits with this probability
  // per Myr. The split line is a noise-distorted great
  // circle through near the continent centre, at least the
  // minimum length; the two new plates separate at the
  // separation speed each, perpendicular to the line.
  eventContinentalRiftEnabled: true,
  riftContinentalAreaFractionMin: 0.4,
  riftMaxSpeedCmYr: 1,
  riftStagnationDurationMyr: 100,
  riftProbabilityPerMyr: 0.01,
  riftSeparationSpeedCmYr: 2,
  riftMinSplitLengthKm: 2000,
  // Split-line noise amplitude, in signed-distance units
  // (dot product with the split plane normal).
  riftSplitNoiseAmplitude: 0.05,
  // Each side of a split must keep at least this fraction
  // of the globe area, else another line is tried.
  riftMinSideAreaFraction: 0.01,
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
    // M4 prompt targets (spec 10.2 erosion budget; volcano is
    // part of the 10 ms isostasy+volcano line in the spec, but
    // the M4 prompt sets a separate 5 ms goal for volcano).
    volcano: 5,
    erosion: 60,
    // M5 prompt target: force/torque computation at n=7.
    forces: 5,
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
    // Continent integrity (spec 4.4 step 7, M3 final finishing):
    // probability that a landmass smaller than
    // INTEGRITY_MAX_LANDMASS_FRACTION (10%) of the globe is
    // moved wholesale (plus a 300 km ocean margin) onto the plate
    // it overlaps most, so initial plate boundaries avoid crossing
    // continent interiors. 0 reproduces the pre-integrity result
    // exactly.
    continentIntegrity: 0.8,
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
    // Continent-integrity step (4.4 step 7): the landmass area
    // threshold is INTEGRITY_MAX_LANDMASS_FRACTION above. The
    // ocean margin moved with the landmass is this wide, km.
    continentIntegrityMarginKm: 300,
    // After integrity moves, plate areas are rebalanced toward
    // their targets by moving oceanic boundary cells only (never
    // continental cells, so unified landmasses stay unified):
    // undersized plates below the correction target steal from
    // neighbours that stay above the minimum ratio. Diagnosis
    // without rebalancing (10 seeds, n=6/7, integrity 0.8): plate
    // fill ratios reached 0.15-1.87 of target, far outside the
    // +/-30% acceptance band.
    continentIntegrityAreaMinimumRatio: 0.7,
    continentIntegrityAreaCorrectionTargetRatio: 1,
    continentIntegrityAreaCorrectionPasses: 64,
    // Safety valve for the oceanic rebalance (initial-boundary
    // collapse diagnosis, 2026-12-27): a cell may move only
    // when at least this many of its neighbours already belong
    // to the receiver (was 2; with 2, roughening the boundary
    // created more movable cells and the loop fed on itself,
    // collapsing some seeds to a checkerboard), and the
    // rebalance stops after moving this fraction of all cells
    // even if a plate is still outside the band. The
    // landmass-move fill guard keeps fills inside the band
    // before rebalancing, so the cap is a backstop against
    // unknown seeds, not the mechanism that fixes the areas.
    // The cap is 10% of all cells: a 2% cap measurably hurt
    // plate areas (n=6/7 seed 14 area deviation 0.33/0.38,
    // back within +/-30% at 10%), while the collapse it
    // guards against moved ~29x all cells on seed 17.
    continentIntegrityAreaCorrectionMinReceiverNeighbors: 3,
    continentIntegrityAreaCorrectionMaxMovedFraction: 0.1,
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
    // Force arrows (M5 stage (5)): length scales with
    // log10(1 + |F| / reference) between min and max.
    forceArrowColor: '#ff8a5c',
    forceArrowReference: 1000,
    globeForceArrowMinLength: 0.04,
    globeForceArrowMaxLength: 0.2,
    forceArrowAngleRad: 0.09,
    // Hotspot overlay markers (M4): 2D circle radius in px
    // (scaled by strength) and 3D sphere radius / lift.
    hotspotMarkerRadiusPx: 6,
    globeHotspotMarkerRadius: 0.02,
    globeHotspotLift: 1.02,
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
  continentIntegrity: { min: 0, max: 1 },
  hotspotCount: { min: 0, max: 20 },
  erosionCoefficientK: { min: 0, max: 2000 },
  frameMemoryBudgetMb: { min: 16, max: 2000 },
  // Project-file validation ranges (spec 9.2, M7 stage A).
  // Values outside a range are clamped with a warning that
  // names the JSON path; wrong types fall back to defaults.
  seaLevelM: { min: -2000, max: 2000 },
  rotationPeriodHours: { min: 1, max: 1000 },
  motionAlpha: { min: 0, max: 1 },
  motionTauMyr: { min: 0.1, max: 100 },
  memoryBudgetBytes: { min: 1_000_000, max: 4_000_000_000 },
  frameIntervalSteps: { min: 1, max: 1024 },
  checkpointIntervalSteps: { min: 1, max: 1000 },
  exportImageWidth: { min: 64, max: 16384 },
  exportImageHeight: { min: 32, max: 8192 },
  exportElevationM: { min: -20000, max: 20000 },
  // Hand-drawing / image import (spec 4.3, 8.4, 9.5; M7-B).
  brushRadiusKm: { min: 10, max: 3000 },
  brushStrength: { min: 0, max: 1 },
  brushElevationM: { min: -11000, max: 9000 },
} as const;

// Hand-drawing, undo/redo and image import (spec 4.3, 7.7,
// 8.4, 9.5; M7 stage B). Edits are recorded in the edit log
// and applied to crust samples (the world grid is rebuilt
// from samples every step), never to world fields directly.
export const EDIT_DEFAULTS = {
  /** Brush radius, geodesic km (spec 4.3 default). */
  brushRadiusKm: 300,
  brushStrength: 1,
  /** Elevation brush target, m above sea level. */
  brushElevationM: 1000,
  /**
   * Elevation a crust-type brush / land-sea mask blends
   * toward, m above sea level: continental paint aims at
   * lowland, oceanic paint at abyssal depth. The spec 4.3
   * elevation -> crust inference then derives type,
   * thickness and age, so partial strength crosses the
   * -1000 m type threshold gradually.
   */
  continentalPaintElevationM: 500,
  oceanicPaintElevationM: -4000,
  /** Spec 4.3 continental thickness clamp, km. */
  paintContinentalThicknessMinKm: 20,
  paintContinentalThicknessMaxKm: 70,
  /** Spec 4.3 oceanic depth clamp for age inference, km. */
  paintOceanicDepthMinKm: 2.5,
  paintOceanicDepthMaxKm: 5.4,
  /** Spec 4.3 continental/oceanic elevation threshold, m. */
  paintCrustThresholdM: -1000,
  /** Undo/redo depth in edit groups (spec 8.4 default). */
  undoMaxGroups: 100,
  /**
   * Byte cap for the redo stack (edit-log entries only; no
   * sample/frame/checkpoint copies are kept for undo, so
   * undo adds no retained history beyond the log itself and
   * the 600 MB frame+checkpoint budget is untouched).
   * Oldest redo groups are dropped past this cap.
   */
  redoMemoryBudgetBytes: 16_000_000,
  /** Image-import linear conversion defaults (spec 9.5). */
  importElevationMinM: -11000,
  importElevationMaxM: 9000,
  importMaskThreshold: 0.5,
} as const;

// Project files, autosave and exports (spec chapter 9,
// M7 stage A). The project file is the reproducible source
// (settings + edit log); autosave keeps the most recent
// project states in IndexedDB; exports are derived views of
// one computed step and never feed back into the simulation.
export const IO_DEFAULTS = {
  /** App version stamped into project files (meta/appVersion). */
  appVersion: '0.1.0',
  /** Autosave debounce after an edit, ms (spec 9.3). */
  autosaveDebounceMs: 2000,
  /** Autosave generations retained (spec 9.3). */
  autosaveKeepVersions: 10,
  /** Default project name when the user has not named one. */
  defaultProjectName: 'my-world',
} as const;

export const EXPORT_DEFAULTS = {
  /** Heightmap / RAW image size (spec 9.4: 2:1 equirectangular). */
  heightmapWidth: 4096,
  heightmapHeight: 2048,
  /** Colour image size; projections keep the 2:1 canvas. */
  colorWidth: 2048,
  colorHeight: 1024,
  /** Elevation range mapped to 0..65535 in 16-bit PNG (spec 9.4). */
  elevationMinM: -11000,
  elevationMaxM: 9000,
  /**
   * Inverse-distance weighting exponent for grid -> image
   * sampling (spec 9.4: nearest 3 cells). Measured at
   * n=7, 4096x2048 (M7 stage A): power 2 gave a 16-bit PNG
   * round-trip max error of 0.5 m on smooth synthetic
   * terrain but 140 m on generated initial terrain (sharp
   * coasts); power 4 gave 0.15 m smooth and 3.3 m actual,
   * comfortably within the 50 m target (spec 9.7e), while
   * still interpolating between cells away from centres.
   */
  idwPower: 4,
  /** Rows encoded between yields to the event loop, so the
   * UI stays operable during a large export. */
  chunkRows: 64,
  /** Cells formatted between yields for CSV/JSON/OBJ text. */
  chunkCells: 8192,
} as const;

// Presets (spec 8.5, M7 stage C2). All preset numbers live
// in this one table; the UI applies a preset by copying
// these values into the generation form, and the project
// file then stores the resulting parameters (a preset is
// not a separate runtime mode). The spec names the four
// presets but gives no numbers, so the values are anchored
// to INITIAL_GENERATION_DEFAULTS: "earth" is exactly the
// defaults, and the others move one theme at a time within
// PARAMETER_RANGES.
export const PRESET_DEFAULTS = {
  earth: {
    label: '地球風',
    crust: { landFraction: 0.3, continentCount: 5, sizeVariation: 0.5, coastRoughness: 0.5 },
    plates: { plateCountMin: 8, plateCountMax: 14, sizeVariation: 0.8, minFraction: 0.005, maxFraction: 0.25, continentIntegrity: 0.8 },
    motion: { minSpeedCmYr: 1, maxSpeedCmYr: 10 },
  },
  manySmallContinents: {
    label: '小大陸が多数',
    crust: { landFraction: 0.3, continentCount: 10, sizeVariation: 0.3, coastRoughness: 0.6 },
    plates: { plateCountMin: 12, plateCountMax: 18, sizeVariation: 0.6, minFraction: 0.005, maxFraction: 0.18, continentIntegrity: 0.9 },
    motion: { minSpeedCmYr: 1, maxSpeedCmYr: 8 },
  },
  supercontinent: {
    label: '超大陸',
    crust: { landFraction: 0.35, continentCount: 1, sizeVariation: 0.2, coastRoughness: 0.4 },
    plates: { plateCountMin: 6, plateCountMax: 9, sizeVariation: 1.0, minFraction: 0.01, maxFraction: 0.4, continentIntegrity: 0.2 },
    motion: { minSpeedCmYr: 1, maxSpeedCmYr: 6 },
  },
  oceanPlanet: {
    label: '海が広い惑星',
    crust: { landFraction: 0.12, continentCount: 4, sizeVariation: 0.7, coastRoughness: 0.5 },
    plates: { plateCountMin: 10, plateCountMax: 16, sizeVariation: 0.9, minFraction: 0.005, maxFraction: 0.3, continentIntegrity: 0.8 },
    motion: { minSpeedCmYr: 2, maxSpeedCmYr: 10 },
  },
} as const;

export type PresetId = keyof typeof PRESET_DEFAULTS;

export const DEFAULTS = {
  planet: PLANET_DEFAULTS,
  simulation: SIMULATION_DEFAULTS,
  playback: PLAYBACK_DEFAULTS,
  climate: CLIMATE_DEFAULTS,
  simulationProcess: SIMULATION_PROCESS_DEFAULTS,
  performanceBudget: PERFORMANCE_BUDGET,
  render: RENDER_DEFAULTS,
  previewNoise: PREVIEW_NOISE_DEFAULTS,
  initialGeneration: INITIAL_GENERATION_DEFAULTS,
  ranges: PARAMETER_RANGES,
} as const;
